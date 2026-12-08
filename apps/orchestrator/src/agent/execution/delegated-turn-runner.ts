import { randomUUID } from 'node:crypto';
import { chat, EventType, type ChatMiddleware, type ModelMessage, type SystemPrompt } from '@tanstack/ai';
import { projectPublicSpeech, type ReasoningEffort } from '@crewaid/shared';
import type { StructuredLogger } from '../../logging/structured-logger.js';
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
import type { ToolSet } from '../tool-contract.js';
import { EPHEMERAL_CACHE, promptCacheTail, sendsCacheBreakpoints } from './prompt-cache.js';
import { tanstackTools } from './tanstack-tools.js';
import { projectToolHistory } from './tool-history-projection.js';

export const DEFAULT_DELEGATE_MAX_STEPS = 8;
export const MAX_DELEGATE_STEPS = 20;
export const DEFAULT_DELEGATE_MAX_DURATION_MS = 120_000;
const MAX_HANDOFF_SUMMARY_CHARS = 4_000;

export interface DelegatedTurnInput {
  readonly userId: string;
  readonly botId: string;
  readonly botName: string;
  readonly chainId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly resolved: ResolvedTextModel;
  readonly reasoningEffort?: ReasoningEffort | null | undefined;
  readonly systemPrefix: string;
  readonly systemMemory?: string | null | undefined;
  readonly triggeredMemory?: string | null | undefined;
  readonly userPrompt: string;
  readonly toolSet: ToolSet;
  readonly maxSteps?: number | undefined;
  readonly maxDurationMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly logger?: (Pick<StructuredLogger, 'warn'> & Partial<Pick<StructuredLogger, 'info'>>) | undefined;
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
  readonly steps: number;
  readonly usage: DelegatedTurnUsage;
  readonly error?: string | undefined;
}

function buildDelegatedSystemPrompts(
  resolved: ResolvedTextModel,
  prefix: string,
  memory: string | null | undefined,
): SystemPrompt[] {
  const target = { kind: resolved.kind, upstreamModelId: resolved.upstreamModelId };
  const prompts: SystemPrompt[] = [
    sendsCacheBreakpoints(target)
      ? { content: prefix, metadata: EPHEMERAL_CACHE }
      : { content: prefix },
  ];
  if (memory !== null && memory !== undefined && memory.trim() !== '') {
    prompts.push({ content: memory });
  }
  return prompts;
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
  let lastStreamedText = '';
  let runError: string | undefined;
  let streamError: unknown;
  let hitMaxSteps = false;
  let triggeredEmitted = false;
  const callStarts = new Map<number, number>();
  const recordedIterations = new Set<number>();
  const sdkTools = tanstackTools(input.toolSet);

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

  const lifecycle: ChatMiddleware = {
    name: 'crewaid-delegated-lifecycle',
    async onConfig(ctx, config) {
      if (ctx.phase !== 'beforeModel') return;
      callStarts.set(ctx.iteration, Date.now());
      const baseMessages = config.providerMessages ?? config.messages;
      const projected = await projectToolHistory(baseMessages, input.toolSet);
      return { providerMessages: [...projected] };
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
    onBeforeToolCall(ctx) {
      if (ctx.signal?.aborted || controller.signal.aborted) {
        return { type: 'skip', result: 'TOOL_CANCELLED: delegation aborted.' };
      }
      return undefined;
    },
    onShouldContinue(ctx, loopState) {
      recordTelemetry(ctx.iteration, 'success', null);
      stepsDone += 1;
      if (loopState.finishReason != null && loopState.finishReason !== 'tool_calls') {
        return false;
      }
      if (stepsDone >= maxSteps) {
        hitMaxSteps = true;
        return false;
      }
      return !controller.signal.aborted;
    },
  };

  try {
    const initialUserMessage: ModelMessage = {
      role: 'user',
      content: input.userPrompt,
    };
    const systemPrompts = buildDelegatedSystemPrompts(
      input.resolved,
      input.systemPrefix,
      input.systemMemory,
    );

    for await (const chunk of chat({
      adapter: input.resolved.adapter,
      debug: false,
      // A delegated turn is a conversation of its own, started fresh and never stored.
      threadId: `delegated:${randomUUID()}`,
      messages: [initialUserMessage],
      systemPrompts,
      tools: sdkTools,
      ...reasoningChatOptions(input.resolved, 'standard', input.reasoningEffort),
      abortController: controller,
      agentLoopStrategy: ({ lastTurnToolCallCount }) =>
        lastTurnToolCallCount > 0 && stepsDone < maxSteps && !controller.signal.aborted,
      middleware: [
        lifecycle,
        promptCacheTail({
          target: { kind: input.resolved.kind, upstreamModelId: input.resolved.upstreamModelId },
          readTail: () => {
            if (triggeredEmitted || !input.triggeredMemory) return [];
            triggeredEmitted = true;
            return [input.triggeredMemory];
          },
          cacheKey: `${input.botId}:delegate`,
        }),
      ],
    })) {
      if (chunk.type === EventType.TEXT_MESSAGE_START) {
        lastStreamedText = '';
      } else if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        lastStreamedText += chunk.delta;
      } else if (chunk.type === EventType.RUN_ERROR) {
        const normalized = normalizeRunError(chunk, {
          modelId: input.resolved.modelId,
          modelLabel: input.resolved.label,
        });
        runError = normalized.message;
        recordTelemetry(stepsDone + 1, 'error', null, normalized.code);
      }
    }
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

  const cleaned = projectPublicSpeech(lastStreamedText).trim();
  const summary =
    cleaned.length <= MAX_HANDOFF_SUMMARY_CHARS
      ? cleaned
      : `${cleaned.slice(0, MAX_HANDOFF_SUMMARY_CHARS - 1)}…`;

  if (runError !== undefined || streamError !== undefined) {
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
    steps: stepsDone,
    usage: usageTotals,
  };
}
