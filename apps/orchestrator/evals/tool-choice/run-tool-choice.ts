import { chat, DISCOVERY_TOOL_NAME, EventType, maxIterations } from '@tanstack/ai';

import { LAZY_TOOLS_CONFIG, tanstackTools } from '../../src/agent/execution/tanstack-tools.js';
import { ToolCallIds } from '../../src/agent/execution/tool-call-ids.js';
import { parseToolInput, type ToolSet } from '../../src/agent/tool-contract.js';
import { reasoningChatOptions } from '../../src/models/reasoning-policy.js';
import { normalizeUsage } from '../../src/models/tanstack/usage.js';
import { reportedUsageFields, type ReportedCallUsage } from '../../src/telemetry/ai-telemetry.js';
import {
  asResolvedTextModel,
  EvalTelemetryCollector,
  type EvalModelSpec,
} from '../shared/model-env.js';
import type { EvalCaseResult } from '../shared/report.js';
import { runCases, type LiveSuite } from '../shared/run-suites.js';
import { TOOL_CHOICE_EVAL_CASES, type ToolCallTrace, type ToolChoiceEvalCase } from './cases.js';
import { buildEvalToolCatalog, evalSystemPrompt, isLazyTool, isMcpTool } from './catalog.js';
import { mockToolResult } from './mock-results.js';
import { scoreToolChoiceTranscript } from './score.js';

const TURN_TIMEOUT_MS = 180_000;
/** Room for a tool search, a few tools and a correction, but not for a runaway loop. */
const MAX_MODEL_CALLS = 12;

/**
 * The catalog as a live run offers it: every call is held to the tool's real
 * argument schema, and `ran` learns the ids of the calls that got past it.
 */
function executableTools(toolSet: ToolSet, ran: Set<string>): ToolSet {
  return Object.fromEntries(
    Object.entries(toolSet).map(([name, definition]) => [
      name,
      {
        ...definition,
        execute: async (args, options) => {
          await parseToolInput(definition.inputSchema, args);
          ran.add(options.toolCallId);
          return isMcpTool(name) ? definition.execute?.(args, options) : mockToolResult(name, args);
        },
      } satisfies ToolSet[string],
    ]),
  );
}

function readArguments(raw: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : {};
  } catch {
    return {};
  }
}

/**
 * Runs one case as a chat turn: the production prompt, tool schemas, tool search
 * and reasoning effort, with stand-in tool results. Throws when the turn did not
 * finish, so a provider failure is never scored as the model's answer.
 */
export async function runToolChoiceCase(
  spec: EvalModelSpec,
  evalCase: ToolChoiceEvalCase,
  options: {
    readonly deferred: boolean;
    readonly telemetry: EvalTelemetryCollector;
    readonly timeoutMs?: number | undefined;
  },
): Promise<EvalCaseResult> {
  const { deferred, telemetry, timeoutMs = TURN_TIMEOUT_MS } = options;
  const { toolSet } = buildEvalToolCatalog();
  const ran = new Set<string>();
  const calls = new Map<string, { readonly name: string; args: string; result?: string }>();
  let reply = '';
  let usage: ReportedCallUsage | null = null;
  let finished = false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const stream = chat({
      adapter: new ToolCallIds().wrap(spec.adapter),
      debug: false,
      threadId: `eval-${evalCase.id}`,
      systemPrompts: [evalSystemPrompt(toolSet, evalCase.memoryContext)],
      messages: [{ role: 'user', content: evalCase.userPrompt }],
      tools: tanstackTools(executableTools(toolSet, ran), {
        lazy: (name) => isLazyTool(name, deferred),
      }),
      lazyToolsConfig: LAZY_TOOLS_CONFIG,
      ...reasoningChatOptions(asResolvedTextModel(spec), 'standard'),
      agentLoopStrategy: maxIterations(MAX_MODEL_CALLS),
      abortController: controller,
      middleware: [
        {
          name: 'crewaid-eval-usage',
          onUsage: (_ctx, reported) => {
            const call = normalizeUsage(reported);
            if (call === null) return;
            usage = {
              inputTokens: (usage?.inputTokens ?? 0) + call.inputTokens,
              outputTokens: (usage?.outputTokens ?? 0) + call.outputTokens,
              cachedInputTokens: (usage?.cachedInputTokens ?? 0) + call.cachedInputTokens,
              cacheCreationTokens: (usage?.cacheCreationTokens ?? 0) + call.cacheCreationTokens,
            };
          },
        },
      ],
    });

    for await (const chunk of stream) {
      if (chunk.type === EventType.TEXT_MESSAGE_START) {
        // Messages are read as separate blocks, so one that opens with a table
        // must not be glued to the end of the sentence before it.
        if (reply !== '') reply += '\n\n';
      } else if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        reply += chunk.delta;
      } else if (chunk.type === EventType.TOOL_CALL_START) {
        calls.set(chunk.toolCallId, { name: chunk.toolCallName, args: '' });
      } else if (chunk.type === EventType.TOOL_CALL_ARGS) {
        const call = calls.get(chunk.toolCallId);
        if (call !== undefined) call.args += chunk.delta;
      } else if (chunk.type === EventType.TOOL_CALL_RESULT) {
        const call = calls.get(chunk.toolCallId);
        if (call !== undefined) {
          call.result =
            typeof chunk.content === 'string' ? chunk.content : JSON.stringify(chunk.content);
        }
      } else if (chunk.type === EventType.RUN_ERROR) {
        throw new Error(chunk.message);
      }
    }
    // A cancelled chat loop ends its stream normally, with whatever it had so far.
    if (controller.signal.aborted) {
      throw new Error(`The turn timed out after ${String(Math.round(timeoutMs / 1000))}s.`);
    }
    finished = true;
  } finally {
    clearTimeout(timer);
    telemetry.record({
      schemaVersion: 1,
      event: 'ai.model-call',
      outcome: finished ? 'success' : controller.signal.aborted ? 'interrupted' : 'error',
      provider: spec.kind,
      model: spec.upstreamModelId,
      ...reportedUsageFields(spec.kind, spec.upstreamModelId, usage),
      latencyMs: Date.now() - started,
    });
  }

  const trace = [...calls].map(([id, call]): ToolCallTrace => ({
    name: call.name,
    args: readArguments(call.args),
    // The SDK runs its own tool search, so that call never reaches our handlers.
    ...(ran.has(id) || call.name === DISCOVERY_TOOL_NAME
      ? {}
      : { rejected: call.result?.slice(0, 300) ?? 'the turn ended before it ran' }),
  }));

  return scoreToolChoiceTranscript(
    evalCase,
    { calls: trace, reply: reply.trim(), deferredMode: deferred },
    telemetry.summarize(),
  );
}

/** The tool-choice suite, with built-in tools up front or `deferred` behind the tool search. */
export function toolChoiceSuite(deferred: boolean): LiveSuite {
  return {
    name: deferred ? 'tool-choice-deferred' : 'tool-choice-eager',
    caseIds: TOOL_CHOICE_EVAL_CASES.map((c) => c.id),
    run: (spec, selected) => {
      const telemetry = new EvalTelemetryCollector();
      return runCases(TOOL_CHOICE_EVAL_CASES, selected, telemetry, (evalCase) =>
        runToolChoiceCase(spec, evalCase, { deferred, telemetry }),
      );
    },
  };
}
