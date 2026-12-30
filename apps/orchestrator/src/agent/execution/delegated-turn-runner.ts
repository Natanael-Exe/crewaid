import { randomUUID } from 'node:crypto';
import {
  chat,
  EventType,
  type ChatMiddleware,
  type ModelMessage,
  type SystemPrompt,
} from '@tanstack/ai';
import { projectPublicSpeech, type ReasoningEffort } from '@crewaid/shared';
import type { StructuredLogger } from '../../logging/structured-logger.js';
import { withChildModelRetry } from './model-call-retry.js';
import { ToolCallIds } from './tool-call-ids.js';
import { createSessionSummarizer } from './session-summary.js';
import type { ResolvedTextModel } from '../../models/model-resolution.service.js';
import { normalizeModelError, normalizeRunError } from '../../models/normalize-error.js';
import { reasoningChatOptions } from '../../models/reasoning-policy.js';
import { normalizeUsage, type NormalizedUsage } from '../../models/tanstack/usage.js';
import {
  productionCostEstimate,
  projectUsageForEvent,
  safeCostEstimate,
  type AiTelemetryCostResolver,
  type AiTelemetryEvent,
  type AiTelemetrySink,
} from '../../telemetry/ai-telemetry.js';
import { safePreviewSlice } from '../safe-preview-slice.js';
import type { ToolSet } from '../tool-contract.js';
import {
  EPHEMERAL_CACHE,
  promptCacheOption,
  promptCacheTail,
  sendsCacheBreakpoints,
} from './prompt-cache.js';
import { LAZY_TOOLS_CONFIG, tanstackTools } from './tanstack-tools.js';
import { PrivacyVault } from './privacy-vault.js';
import { providerCompaction } from './context-compaction.js';
import { readContextTrimTokens } from '../agent-loop.config.js';
import { compactionBudget, estimateFixedOverhead } from '../../models/context-budget.js';
import {
  scanForStall,
  stallWarnCopy,
  stallBlockCopy,
  stallToolFailureBlockCopy,
} from './stall-guard.js';
import {
  placeToolImages,
  toolImagePlacement,
  projectToolHistory,
} from './tool-history-projection.js';

export const DEFAULT_DELEGATE_MAX_STEPS = 8;
export const MAX_DELEGATE_STEPS = 20;
export const DEFAULT_DELEGATE_MAX_DURATION_MS = 120_000;
export const MAX_HANDOFF_SUMMARY_CHARS = 32_000;
export const STEP_LIMIT_HANDOFF_NOTICE =
  "You have reached this task's step limit. Write your handoff now, without tools: what you found (keep the exact facts, figures and names from your tool results), what is still open, and where you stopped.";
const EVIDENCE_DIGEST_CHARS = 4_000;
const EVIDENCE_DIGEST_MAX_ENTRIES = 8;
const EVIDENCE_ENTRY_MAX_CHARS = 400;

function extractToolMessageText(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === 'text' && typeof part.content === 'string') {
      parts.push(part.content);
    }
  }
  return parts.join(' ');
}

/**
 * Deterministic digest of the last 8 tool results gathered by a delegated
 * specialist, newest last, capped at `maxChars`. Used as a fallback whenever a
 * specialist hits its step or wall-clock limit without writing a real handoff
 * so the parent still receives the facts gathered so far.
 */
export function evidenceDigest(messages: readonly ModelMessage[], maxChars: number): string {
  if (maxChars <= 0) return '';
  const namesById = new Map<string, string>();
  const lines: string[] = [];

  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) {
        if (typeof call.id === 'string' && typeof call.function?.name === 'string') {
          namesById.set(call.id, call.function.name);
        }
      }
      continue;
    }
    if (message.role !== 'tool') continue;
    const collapsed = extractToolMessageText(message.content)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (collapsed === '') continue;
    const toolName =
      typeof message.toolCallId === 'string'
        ? (namesById.get(message.toolCallId) ?? 'tool')
        : 'tool';
    lines.push(`- ${toolName}: ${safePreviewSlice(collapsed, EVIDENCE_ENTRY_MAX_CHARS)}`);
  }

  const tail = lines.slice(-EVIDENCE_DIGEST_MAX_ENTRIES);
  if (tail.length === 0) return '';

  const kept: string[] = [];
  let total = 0;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const line = tail[i];
    if (line === undefined) continue;
    const sep = kept.length > 0 ? 1 : 0;
    if (total + sep + line.length <= maxChars) {
      kept.unshift(line);
      total += sep + line.length;
    } else if (kept.length === 0) {
      kept.push(safePreviewSlice(line, maxChars));
      break;
    } else {
      break;
    }
  }
  return kept.join('\n');
}

export interface DelegatedTurnInput {
  readonly userId: string;
  readonly botId: string;
  readonly botName: string;
  readonly chainId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly resolved: ResolvedTextModel;
  readonly resolveUtility?: () => Promise<ResolvedTextModel>;
  readonly observationTools?: readonly string[];
  readonly secretMaskedTools?: readonly string[];
  readonly reasoningEffort?: ReasoningEffort | null | undefined;
  readonly sharedPrefix?: string;
  readonly systemPrefix: string;
  readonly systemMemory?: string | null | undefined;
  readonly triggeredMemory?: string | null | undefined;
  readonly userPrompt: string;
  readonly toolSet: ToolSet;
  readonly lazyToolNames?: ReadonlySet<string>;
  readonly maxSteps?: number | undefined;
  readonly maxDurationMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly logger?:
    (Pick<StructuredLogger, 'warn'> & Partial<Pick<StructuredLogger, 'info'>>) | undefined;
  readonly telemetry?: AiTelemetrySink | undefined;
  readonly costResolver?: AiTelemetryCostResolver | undefined;
}

export interface DelegatedTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
}

export interface DelegatedTurnResult {
  readonly status: 'completed' | 'max_steps' | 'failed';
  readonly summary: string;
  /** Progress and tool excerpts are evidence, not a specialist's publication decision. */
  readonly usedFallback?: boolean;
  readonly steps: number;
  readonly usage: DelegatedTurnUsage;
  readonly error?: string | undefined;
}

function buildDelegatedSystemPrompts(
  { resolved, systemPrefix, sharedPrefix, systemMemory }: DelegatedTurnInput,
  vault: PrivacyVault | undefined,
): SystemPrompt[] {
  const target = { kind: resolved.kind, upstreamModelId: resolved.upstreamModelId };
  const redact = (text: string) => vault?.redactText(text) ?? text;
  const prefixes = (sharedPrefix ? [sharedPrefix, systemPrefix] : [systemPrefix]).map(redact);
  const prompts: SystemPrompt[] = sendsCacheBreakpoints(target)
    ? prefixes.map((content) => ({ content, metadata: { cache_control: EPHEMERAL_CACHE } }))
    : [{ content: prefixes.join('\n\n') }];
  if (systemMemory?.trim()) {
    prompts.push({ content: redact(systemMemory) });
  }
  return prompts;
}

function handoffText(text: string, vault: PrivacyVault | undefined, maxChars: number): string {
  if (!vault || text === '') return text;
  const redacted = vault.redactText(text);
  const masked = vault.resolveText(redacted, { maskSecrets: true });
  if (process.env['AGENT_PRIVACY_MASK_SECRETS'] === 'true') return masked;
  const resolved = vault.resolveText(redacted);
  if (resolved === masked) return resolved;
  // The coordinator has a separate vault. A bare OTP or bearer credential
  // can lose its identifying context, and truncation can split a key. Only
  // restore secrets when the coordinator can independently mask them again.
  if (resolved.length > maxChars) return masked;
  const parent = new PrivacyVault();
  const wire = JSON.stringify(resolved);
  const remasked = parent.resolveText(parent.redactText(wire), { maskSecrets: true });
  return remasked === JSON.stringify(masked) ? resolved : masked;
}

/**
 * Isolated ephemeral specialist turn loop backing `delegate_task` (D-250).
 *
 * Lives inside `agent/execution/` to honor the D-160 TanStack AI seam boundary.
 * Writes zero rows to the specialist's user conversation, preserves KV prompt
 * caching on the specialist's static persona prefix + rolling tail, enforces
 * `maxSteps` and `AbortSignal`, and returns compressed prose + token totals so
 * the parent coordinator turn can charge usage to its turn/chain budget.
 */
export async function runDelegatedTurn(input: DelegatedTurnInput): Promise<DelegatedTurnResult> {
  const vault = process.env['AGENT_PRIVACY_VAULT'] === 'false' ? undefined : new PrivacyVault();
  const maxSteps = Math.max(
    1,
    Math.min(MAX_DELEGATE_STEPS, input.maxSteps ?? DEFAULT_DELEGATE_MAX_STEPS),
  );
  const maxDurationMs = Math.max(1_000, input.maxDurationMs ?? DEFAULT_DELEGATE_MAX_DURATION_MS);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) {
    controller.abort(input.signal.reason);
  } else {
    input.signal?.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort('DELEGATED_TASK_TIMEOUT');
  }, maxDurationMs);
  timer.unref();

  const usageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
  };
  let stepsDone = 0;
  let currentStreamedText = '';
  let progress = '';
  let lastMessages: readonly ModelMessage[] = [];
  let runError: string | undefined;
  let streamError: unknown;
  let hitMaxSteps = false;
  let triggeredEmitted = false;
  const callStarts = new Map<number, number>();
  const recordedIterations = new Set<number>();

  const costResolver: AiTelemetryCostResolver = input.costResolver ?? productionCostEstimate;

  const recordTelemetry = (
    iteration: number,
    outcome: AiTelemetryEvent['outcome'],
    normalized: NormalizedUsage | null,
    errorCode?: string,
  ): void => {
    const startedAt = callStarts.get(iteration);
    if (
      input.telemetry === undefined ||
      startedAt === undefined ||
      recordedIterations.has(iteration)
    ) {
      return;
    }
    recordedIterations.add(iteration);
    try {
      const usage = {
        inputTokens: normalized?.inputTokens,
        outputTokens: normalized?.outputTokens,
        totalTokens:
          normalized === null ? undefined : normalized.inputTokens + normalized.outputTokens,
        cacheReadTokens: normalized?.cachedInputTokens,
        cacheWriteTokens: normalized?.cacheCreationTokens,
        usageUnknown: normalized === null,
      };
      const event: AiTelemetryEvent = {
        schemaVersion: 1,
        event: 'ai.model-call',
        outcome,
        provider: input.resolved.kind,
        model: input.resolved.upstreamModelId,
        ...projectUsageForEvent(usage),
        latencyMs: Math.max(0, Date.now() - startedAt),
        estimatedCostUsd: safeCostEstimate(
          costResolver,
          input.resolved.kind,
          input.resolved.upstreamModelId,
          usage,
        ),
        botId: input.botId,
        ...(input.chainId === undefined ? {} : { chainId: input.chainId }),
        ...(input.parentRunId === undefined ? {} : { runId: input.parentRunId }),
        ...(errorCode === undefined ? {} : { errorCode }),
      };
      void Promise.resolve(input.telemetry.record(event)).catch(() => undefined);
    } catch {
      // Telemetry is observational and never fails a delegated specialist turn.
    }
  };

  const pendingNotices: string[] = [];
  const observationTools = new Set(input.observationTools ?? ['capture_screen']);
  const secretMaskedTools = new Set(input.secretMaskedTools ?? []);
  const warned = new Set<string>();
  let closing = false;
  let closingStarted = false;
  const placement = toolImagePlacement(input.resolved.kind, input.resolved.capabilities.vision);
  const lifecycle: ChatMiddleware = {
    name: 'crewaid-delegated-lifecycle',
    async onConfig(ctx, config) {
      if (ctx.phase !== 'beforeModel') return;
      callStarts.set(ctx.iteration, Date.now());
      // Project each response once. A streaming prefix can look like public
      // speech until its reasoning tag or repeated text arrives in full.
      progress = projectPublicSpeech(currentStreamedText).trim() || progress;
      currentStreamedText = '';
      lastMessages = config.messages;
      if (closing) closingStarted = true;
      const baseMessages = config.providerMessages ?? config.messages;
      const projected = await projectToolHistory(baseMessages, input.toolSet, vault);
      const placed = placeToolImages(projected, placement);
      return {
        providerMessages: vault === undefined ? placed : vault.redactMessages(placed),
        ...(closing ? { toolChoice: 'none' as const } : {}),
      };
    },
    onUsage(ctx, reported) {
      const normalized = normalizeUsage(reported);
      recordTelemetry(ctx.iteration, 'success', normalized);
      if (normalized === null) return;
      usageTotals.inputTokens += normalized.inputTokens;
      usageTotals.outputTokens += normalized.outputTokens;
      usageTotals.cachedInputTokens += normalized.cachedInputTokens;
      usageTotals.cacheCreationTokens += normalized.cacheCreationTokens;
    },
    onBeforeToolCall(ctx, hook) {
      if (closing)
        return { type: 'skip', result: 'TOOL_CANCELLED: write the final answer without tools.' };
      if (ctx.signal?.aborted || controller.signal.aborted) {
        return { type: 'skip', result: 'TOOL_CANCELLED: delegation aborted.' };
      }
      // TanStack validates before it invokes execute. A placeholder may
      // fail the schema even when the real argument is valid.
      if (vault && Object.hasOwn(input.toolSet, hook.toolName)) {
        const maskSecrets = secretMaskedTools.has(hook.toolName);
        return {
          type: 'transformArgs',
          args: vault.resolveValue(hook.args, maskSecrets ? { maskSecrets: true } : undefined),
        };
      }
      return undefined;
    },
    onShouldContinue(ctx, loopState) {
      recordTelemetry(ctx.iteration, 'success', null);
      lastMessages = ctx.messages;
      stepsDone += 1;
      if (loopState.finishReason != null && loopState.finishReason !== 'tool_calls') {
        return false;
      }
      if (closing) return false;
      if (stepsDone >= maxSteps) {
        // Give the specialist one tool-free closing call to summarize what it
        // gathered rather than discarding tool results that never made it into prose.
        hitMaxSteps = true;
        closing = true;
        pendingNotices.push(STEP_LIMIT_HANDOFF_NOTICE);
        return !controller.signal.aborted;
      }
      const found = scanForStall(ctx.messages, undefined, observationTools);
      if (found.worst === 'block') {
        closing = true;
        pendingNotices.push(
          found.why === 'same-result'
            ? stallBlockCopy(found.repeats)
            : stallToolFailureBlockCopy(found.tool, found.repeats),
        );
        input.logger?.warn('interbot.delegate.stalled', {
          botId: input.botId,
          tool: found.tool,
          repeats: found.repeats,
        });
      } else if (found.worst === 'warn' && !warned.has(found.tool)) {
        warned.add(found.tool);
        pendingNotices.push(stallWarnCopy(found.repeats));
      }
      return !controller.signal.aborted;
    },
  };

  try {
    controller.signal.throwIfAborted();
    const sdkTools = tanstackTools(input.toolSet, {
      lazy: (name) => input.lazyToolNames?.has(name) === true,
      redactForPaging: (text) => vault?.redactForPaging(text) ?? text,
    });
    const eagerTools = sdkTools.filter((tool) => !tool.lazy);
    const initialUserMessage: ModelMessage = {
      role: 'user',
      content: input.userPrompt,
    };
    const systemPrompts = buildDelegatedSystemPrompts(input, vault);

    const threadId = `delegated:${randomUUID()}`;
    const budget = compactionBudget(
      input.resolved.contextWindow,
      readContextTrimTokens(process.env['AGENT_CONTEXT_TRIM_TOKENS']),
      estimateFixedOverhead(systemPrompts, eagerTools),
    );
    for await (const chunk of chat({
      adapter: new ToolCallIds().wrap(
        withChildModelRetry(input.resolved.adapter, input.resolved.modelId, input.logger),
      ),
      debug: false,
      // A delegated turn is a conversation of its own, started fresh and never stored.
      threadId,
      messages: [initialUserMessage],
      promptCache: promptCacheOption(`${input.botId}:delegate`),
      systemPrompts,
      tools: sdkTools,
      ...(eagerTools.length < sdkTools.length && { lazyToolsConfig: LAZY_TOOLS_CONFIG }),
      ...reasoningChatOptions(input.resolved, 'standard', input.reasoningEffort),
      abortController: controller,
      agentLoopStrategy: ({ lastTurnToolCallCount }) =>
        lastTurnToolCallCount > 0 &&
        (stepsDone < maxSteps || (closing && !closingStarted)) &&
        !controller.signal.aborted,
      middleware: [
        lifecycle,
        providerCompaction({
          ...budget,
          // The task this teammate was handed is its only brief.
          pinFirstMessage: true,
          ...(input.resolveUtility
            ? {
                summarize: createSessionSummarizer({
                  threadId,
                  resolve: input.resolveUtility,
                  logger: input.logger,
                }),
              }
            : {}),
        }),
        promptCacheTail({
          target: { kind: input.resolved.kind, upstreamModelId: input.resolved.upstreamModelId },
          vault,
          readTail: () => {
            const tail = pendingNotices.splice(0);
            if (!triggeredEmitted && input.triggeredMemory) tail.unshift(input.triggeredMemory);
            triggeredEmitted = true;
            return tail;
          },
        }),
      ],
    })) {
      if (chunk.type === EventType.TEXT_MESSAGE_START && currentStreamedText !== '') {
        currentStreamedText += '\n\n';
      } else if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        currentStreamedText += chunk.delta;
      } else if (chunk.type === EventType.RUN_ERROR) {
        const normalized = normalizeRunError(chunk, {
          modelId: input.resolved.modelId,
          modelLabel: input.resolved.label,
        });
        runError = normalized.message;
        recordTelemetry(stepsDone + 1, 'error', null, normalized.code);
      }
    }
    // TanStack can close the stream normally when a parent cancels during backoff.
    controller.signal.throwIfAborted();
  } catch (error: unknown) {
    streamError = error;
    const normalized = normalizeModelError(error, {
      modelId: input.resolved.modelId,
      modelLabel: input.resolved.label,
    });
    runError = controller.signal.aborted
      ? controller.signal.reason === 'DELEGATED_TASK_TIMEOUT'
        ? `Delegated task timed out after ${Math.round(maxDurationMs / 1000)}s.`
        : 'Delegated task was cancelled.'
      : normalized.message;
    recordTelemetry(
      stepsDone + 1,
      controller.signal.aborted ? 'interrupted' : 'error',
      null,
      normalized.code,
    );
    input.logger?.warn('interbot.delegate.failed', {
      botId: input.botId,
      error: runError,
    });
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onParentAbort);
  }

  const finalText = projectPublicSpeech(currentStreamedText).trim();
  const failed = runError !== undefined || streamError !== undefined;
  const usedFallback = finalText === '' || failed;
  // Canonical results can include raw media and fields omitted by toModelOutput.
  const projectedEvidence = usedFallback
    ? await projectToolHistory(lastMessages, input.toolSet, vault)
    : [];
  const rawDigest = usedFallback
    ? evidenceDigest(
        vault === undefined ? projectedEvidence : vault.redactMessages(projectedEvidence),
        EVIDENCE_DIGEST_CHARS,
      )
    : '';
  const digest = handoffText(rawDigest, vault, MAX_HANDOFF_SUMMARY_CHARS);
  const rawProse = finalText || progress;
  const evidence =
    digest === '' ? '' : `${rawProse === '' ? '' : '\n\n'}Tool results so far:\n${digest}`;
  const room = Math.max(0, MAX_HANDOFF_SUMMARY_CHARS - evidence.length);
  const prose = handoffText(rawProse, vault, room);
  const summary =
    prose.length <= room
      ? prose + evidence
      : `${safePreviewSlice(prose, room)}\n[handoff cut at ${room.toLocaleString('en-US')} characters]${evidence}`;

  if (failed) {
    return {
      status: 'failed',
      summary,
      steps: stepsDone,
      usage: usageTotals,
      error: runError ?? 'Delegated task failed.',
    };
  }
  return {
    status: hitMaxSteps ? 'max_steps' : 'completed',
    summary,
    ...(usedFallback && { usedFallback }),
    steps: stepsDone,
    usage: usageTotals,
  };
}
