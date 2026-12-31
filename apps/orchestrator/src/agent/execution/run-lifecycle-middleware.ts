import { EventType, type ChatMiddleware, type ModelMessage } from '@tanstack/ai';
import { withPersistence } from '@tanstack/ai-persistence';
import type { StructuredLogger } from '../../logging/structured-logger.js';
import type { ResolvedTextModel } from '../../models/model-resolution.service.js';
import {
  httpStatusOf,
  normalizeModelError,
  providerLogDetail,
} from '../../models/normalize-error.js';
import { normalizeUsage, type NormalizedUsage } from '../../models/tanstack/usage.js';
import { failureCopy } from '../../models/failure-copy.js';
import {
  productionCostEstimate,
  projectUsageForEvent,
  safeCostEstimate,
  type AiTelemetryCostResolver,
  type AiTelemetryEvent,
  type AiTelemetrySink,
} from '../../telemetry/ai-telemetry.js';
import { endedOnQuestion } from '../ask-user-tool.js';
import { wrapUpCopy, wrapUpDue, type TurnLimitAccount } from '../turn-limits.js';
import { leakedToolMarkup } from './tool-markup.js';
import {
  scanForStall,
  stallBlockCopy,
  stallToolFailureBlockCopy,
  stallWarnCopy,
} from './stall-guard.js';
import type { ExecutionPorts, ExecutionRequest } from './execution-backend.port.js';
import type { RunExecutionState, TanStackExecutionPersistence } from './run-execution-state.js';
import type { CloseRunBoundary, RunCheckpointer } from './run-checkpoint.js';

/** AG-UI custom event emitted when live steering messages are folded in at a step boundary (D-248). */
export const TURN_STEERED_EVENT = 'crewaid.turn.steered' as const;

type ModelCallRecorder = {
  readonly markStart: (iteration: number) => void;
  readonly record: (
    iteration: number,
    outcome: AiTelemetryEvent['outcome'],
    reported: NormalizedUsage | null,
    errorCode?: string,
  ) => void;
  readonly recordOpen: (outcome: AiTelemetryEvent['outcome'], errorCode?: string) => void;
};

function createModelCallRecorder(input: {
  readonly request: Pick<ExecutionRequest, 'botId' | 'threadId' | 'runId'>;
  readonly resolved: Pick<ResolvedTextModel, 'kind' | 'upstreamModelId'>;
  readonly telemetry: AiTelemetrySink | undefined;
  readonly costResolver: AiTelemetryCostResolver | undefined;
  readonly now: () => number;
}): ModelCallRecorder {
  const { request, resolved, telemetry, now } = input;
  const costResolver = input.costResolver ?? productionCostEstimate;
  const callStarts = new Map<number, number>();
  const callsRecorded = new Set<number>();

  const record: ModelCallRecorder['record'] = (iteration, outcome, reported, errorCode) => {
    const started = callStarts.get(iteration);
    if (telemetry === undefined || started === undefined || callsRecorded.has(iteration)) return;
    callsRecorded.add(iteration);
    try {
      const usage = {
        inputTokens: reported?.inputTokens,
        outputTokens: reported?.outputTokens,
        totalTokens: reported === null ? undefined : reported.inputTokens + reported.outputTokens,
        cacheReadTokens: reported?.cachedInputTokens,
        cacheWriteTokens: reported?.cacheCreationTokens,
        usageUnknown: reported === null,
      };
      const event: AiTelemetryEvent = {
        schemaVersion: 1,
        event: 'ai.model-call',
        outcome,
        provider: resolved.kind,
        model: resolved.upstreamModelId,
        ...projectUsageForEvent(usage),
        latencyMs: Math.max(0, now() - started),
        estimatedCostUsd: safeCostEstimate(
          costResolver,
          resolved.kind,
          resolved.upstreamModelId,
          usage,
        ),
        botId: request.botId,
        conversationId: request.threadId,
        runId: request.runId,
        ...(errorCode === undefined ? {} : { errorCode }),
      };
      // Observational: never awaited and never allowed to fail the run.
      void Promise.resolve(telemetry.record(event)).catch(() => undefined);
    } catch {
      // A malformed telemetry record must not affect run execution.
    }
  };

  return {
    markStart: (iteration) => {
      callStarts.set(iteration, now());
    },
    record,
    recordOpen: (outcome, errorCode) => {
      for (const iteration of callStarts.keys()) record(iteration, outcome, null, errorCode);
    },
  };
}

/**
 * Whether TanStack AI will never resume this message's calls: a failed or
 * aborted turn, or one the output limit cut (1.x answers those calls with an
 * error at once; history saved before 1.x has no such answer).
 */
function closedWithoutResume(message: ModelMessage): boolean {
  const metadata = message.metadata as
    | { readonly tanstack?: { readonly stopReason?: unknown; readonly finishReason?: unknown } }
    | undefined;
  const stopReason = metadata?.tanstack?.stopReason;
  return (
    stopReason === 'error' ||
    stopReason === 'aborted' ||
    metadata?.tanstack?.finishReason === 'length'
  );
}

function isSameAssistantSegment(baseId: string | undefined, message: ModelMessage): boolean {
  if (baseId === undefined || message.role !== 'assistant' || message.id === undefined) {
    return false;
  }
  return (
    message.id.startsWith(baseId) && /^-segment-[1-9]\d*$/.test(message.id.slice(baseId.length))
  );
}

/**
 * The user messages a continuation must hold back until its first model call.
 *
 * A continuation loads the run it resumes, where a message steered at that run
 * sorts straight after the parked tool call (its result's row is a reservation
 * no reader loads). TanStack AI reads a user message after a call as the person
 * moving on, so the call they just approved would never run. Held messages go
 * back at the tail once the engine has appended the call's result.
 */
export function holdPastParkedCall(messages: readonly ModelMessage[]): {
  readonly kept: ModelMessage[];
  readonly held: ModelMessage[];
} {
  const answered = new Set(
    messages.flatMap((message) => (message.role === 'tool' ? [message.toolCallId] : [])),
  );
  const parkedAt = messages.findLastIndex((message) => {
    if (message.role !== 'assistant' || closedWithoutResume(message)) return false;
    return (message.toolCalls ?? []).some((call) => !answered.has(call.id));
  });
  if (parkedAt === -1) return { kept: [...messages], held: [] };
  const parked = messages[parkedAt];
  // A later assistant turn already closed this batch: the unanswered call is a
  // historical orphan, not the parked call being resumed.
  for (let index = parkedAt + 1; index < messages.length; index += 1) {
    const later = messages[index];
    if (later?.role === 'assistant' && !isSameAssistantSegment(parked?.id, later)) {
      return { kept: [...messages], held: [] };
    }
  }
  const kept: ModelMessage[] = [];
  const held: ModelMessage[] = [];
  messages.forEach((message, index) =>
    (index > parkedAt && message.role === 'user' ? held : kept).push(message),
  );
  return { kept, held };
}

/**
 * First-win hooks that refuse tools on the closing call after a stall block,
 * and on every call of a request's closing summary run (D-259, `closing`).
 */
export function buildStallCloseMiddleware(
  state: RunExecutionState,
  closing: boolean,
): ChatMiddleware {
  const refusing = () => closing || state.stall !== undefined;
  return {
    name: 'crewaid-stall-close',
    onConfig: () => (refusing() ? { toolChoice: 'none' } : undefined),
    onBeforeToolCall: () =>
      refusing() ? { type: 'skip', result: 'STALL_STOPPED: no action was dispatched.' } : undefined,
  };
}

export function buildLifecycleMiddleware(input: {
  readonly request: ExecutionRequest;
  readonly ports: Pick<ExecutionPorts, 'status' | 'releaseForApproval'>;
  readonly persistence: TanStackExecutionPersistence;
  readonly resolved: ResolvedTextModel;
  readonly state: RunExecutionState;
  readonly limits: TurnLimitAccount;
  readonly maxStepsLimit: number;
  /**
   * Whether the model is told to wrap up as the step budget runs down. Off
   * when a step stop is continued automatically: the ceiling is then only a
   * checkpoint, and telling the model to produce its final answer there
   * ends long work early on every segment.
   */
  readonly wrapUp: boolean;
  readonly checkpointer: RunCheckpointer;
  readonly controller: AbortController;
  readonly logger: Pick<StructuredLogger, 'warn'> & Partial<Pick<StructuredLogger, 'info'>>;
  readonly now: () => number;
  readonly telemetry: AiTelemetrySink | undefined;
  readonly costResolver: AiTelemetryCostResolver | undefined;
}): ChatMiddleware {
  const {
    request,
    ports,
    persistence,
    resolved,
    state,
    limits,
    maxStepsLimit,
    wrapUp,
    checkpointer,
    controller,
    logger,
  } = input;
  const callRecorder = createModelCallRecorder({
    request,
    resolved,
    telemetry: input.telemetry,
    costResolver: input.costResolver,
    now: input.now,
  });
  const stallWarned = new Set<string>();
  let stallClosing = false;
  let wrapUpSent = false;
  let heldForResume: ModelMessage[] = [];
  const noteAbort = () => {
    if (state.corruptOutput !== undefined) {
      callRecorder.recordOpen('error', state.failure?.code ?? 'PROVIDER_UNAVAILABLE');
      state.status = 'failed';
      return;
    }
    callRecorder.recordOpen('interrupted');
    if (state.status === 'interrupted') return;
    state.status = limits.stopped() === undefined ? 'aborted' : 'completed';
  };

  return {
    name: 'crewaid-execution-lifecycle',
    async onStart() {
      await ports.status('THINKING');
    },
    async onConfig(ctx, config) {
      if (ctx.phase === 'init') {
        if (request.resume === undefined) return;
        const { kept, held } = holdPastParkedCall(config.messages);
        if (held.length === 0) return;
        heldForResume = held;
        return { messages: kept };
      }
      if (ctx.phase !== 'beforeModel') return;
      request.policy.invalidateCache?.();
      await persistence.assertLive();
      if (request.resume !== undefined && ctx.iteration === 0 && state.carried === 0) {
        await checkpointer.persistCarriedResumeStep(ctx);
      }
      const stepsDone = state.completedSteps(persistence.budget.steps);
      if (wrapUp && !wrapUpSent && wrapUpDue(stepsDone, maxStepsLimit)) {
        wrapUpSent = true;
        state.pendingNotices.push(wrapUpCopy(stepsDone, maxStepsLimit));
      }
      if (limits.check() !== undefined) {
        controller.abort('Execution budget exhausted.');
        ctx.abort('Execution budget exhausted.');
        return;
      }
      state.observedIterations.add(ctx.iteration);
      callRecorder.markStart(ctx.iteration);
      // Drain soft-steering messages queued while this run was executing (D-248).
      // Appended strictly at the tail of `config.messages` so earlier KV-cache prefixes stay intact.
      const drained = (await persistence.drainSteeredMessages?.()) ?? [];
      // Messages held back at init rejoin here, after the resumed call's result.
      const resumedHeld = heldForResume;
      heldForResume = [];
      if (drained.length === 0 && resumedHeld.length > 0) {
        return { messages: [...config.messages, ...resumedHeld] };
      }
      if (drained.length > 0) {
        const history = [...config.messages, ...resumedHeld];
        // A drained message the history already holds moves to the end rather
        // than staying put. A continuation loads the rows of the run it resumes,
        // where a message aimed at that run sorts straight after the parked tool
        // call — its result's row is a reservation no reader loads — and the
        // engine appends that result after it. Left there, the call and its
        // result would have a user message between them, which providers refuse.
        const drainedIds = new Set(
          drained.flatMap((message) => (message.id === undefined ? [] : [message.id])),
        );
        const held = new Map(
          history.flatMap((message) =>
            message.id !== undefined && drainedIds.has(message.id) ? [[message.id, message]] : [],
          ),
        );
        const kept = history.filter(
          (message) => message.id === undefined || !drainedIds.has(message.id),
        );
        ctx.emitCustomEvent(TURN_STEERED_EVENT, {
          messageIds: [...drainedIds],
          count: drained.length,
        });
        return {
          messages: [
            ...kept,
            ...drained.map((message) =>
              message.id === undefined ? message : (held.get(message.id) ?? message),
            ),
          ],
        };
      }
      return;
    },
    onIteration(ctx, info) {
      // The engine updates ctx.iteration after this hook; info names the new iteration.
      state.iterationStarts.set(info.iteration, ctx.messages.length);
      state.checkpointable.add(info.iteration);
    },
    onUsage(ctx, reported) {
      const normalized = normalizeUsage(reported);
      callRecorder.record(ctx.iteration, 'success', normalized);
      if (normalized === null) return;
      state.recordUsage(ctx.iteration, normalized);
    },
    async onInterruptBoundary(ctx) {
      await checkpointer.persistBeforeTools(ctx);
      return undefined;
    },
    async onBeforeToolCall() {
      await persistence.assertLive();
      await ports.status('ACTING');
    },
    async onToolPhaseComplete() {
      await ports.status('THINKING');
    },
    async onShouldContinue(ctx, loopState) {
      // A call that reported no usage is still a call: recorded as unknown, never zero.
      callRecorder.record(ctx.iteration, 'success', null);
      await checkpointer.checkpointStep(ctx, loopState.finishReason);
      // The person has the next word. This comes before the ceilings: a question
      // on the last allowed step would otherwise be recorded as a limit stop, and
      // settlement carries limit stops on without waiting for the answer.
      if (endedOnQuestion(ctx.messages)) return false;
      // A natural closing answer has no next step to refuse, so ceilings only gate
      // tool-calling steps (and resumed steps, whose finishReason is null).
      if (loopState.finishReason != null && loopState.finishReason !== 'tool_calls') return true;
      const found = scanForStall(
        ctx.messages,
        undefined,
        request.observationTools === undefined ? undefined : new Set(request.observationTools),
      );
      if (found.worst === 'block' && state.stall === undefined) {
        state.stall = { repeats: found.repeats, why: found.why, tool: found.tool };
        state.pendingNotices.push(
          found.why === 'same-result'
            ? stallBlockCopy(found.repeats)
            : stallToolFailureBlockCopy(found.tool, found.repeats),
        );
        logger.warn('turn.stall.blocked', {
          runId: request.runId,
          botId: request.botId,
          tool: found.tool,
          repeats: found.repeats,
          why: found.why,
        });
      } else if (found.worst === 'warn') {
        const warned = `${found.tool}:${String(found.repeats)}`;
        if (!stallWarned.has(warned)) {
          stallWarned.add(warned);
          state.pendingNotices.push(stallWarnCopy(found.repeats));
          logger.info?.('turn.stall.warned', {
            runId: request.runId,
            botId: request.botId,
            tool: found.tool,
            repeats: found.repeats,
          });
        }
      }
      if (
        state.stall !== undefined &&
        (loopState.finishReason === null || loopState.finishReason === 'tool_calls')
      ) {
        // The single closing call already ran and the model tried tools anyway: end the loop.
        if (stallClosing) return false;
        stallClosing = true;
      }
      return limits.check() === undefined;
    },
    async onChunk(_ctx, chunk) {
      if (chunk.type === EventType.TEXT_MESSAGE_START) {
        await persistence.reserve(request.threadId, { role: 'assistant', id: chunk.messageId });
      }
      if (chunk.type === EventType.TOOL_CALL_START) {
        if (chunk.parentMessageId !== undefined) {
          await persistence.reserve(request.threadId, {
            role: 'assistant',
            id: chunk.parentMessageId,
          });
        }
        await persistence.reserve(request.threadId, { role: 'tool', toolCallId: chunk.toolCallId });
      }
      if (chunk.type === EventType.RUN_FINISHED && chunk.outcome?.type === 'interrupt') {
        state.status = 'interrupted';
        limits.suspend();
        state.syncInputTokens(limits);
        await ports.releaseForApproval();
        await ports.status('AWAITING_APPROVAL');
      }
    },
    onFinish(_ctx, info) {
      callRecorder.recordOpen('success');
      if (state.status === 'interrupted') return;
      state.finishReason = info.finishReason;
      state.status = 'completed';
    },
    onAbort: noteAbort,
    onError(_ctx, info) {
      if (wasStopped(controller.signal, state, limits)) return noteAbort();
      state.status = 'failed';
      const normalized = normalizeModelError(info.error, state.errorContext(resolved.modelId));
      state.failure = { code: normalized.code, message: normalized.message };
      state.explanation = normalized.explanation;
      logger.warn('turn.execution.error', {
        runId: request.runId,
        botId: request.botId,
        errorName: info.error instanceof Error ? info.error.name : typeof info.error,
        errorCode: normalized.code,
        httpStatus: httpStatusOf(info.error),
        providerDetail: providerLogDetail(info.error),
      });
      callRecorder.recordOpen('error', normalized.code);
    },
  };
}

/**
 * Whether an error is only how the engine met a Stop. A stopped run may save
 * nothing but its own ending, so a tool that finishes after the Stop fails on
 * its next save. Closing the run as failed is refused for the same reason, and
 * whatever was waiting on the run would never start.
 */
function wasStopped(
  signal: AbortSignal,
  state: RunExecutionState,
  limits: TurnLimitAccount,
): boolean {
  return signal.aborted && state.corruptOutput === undefined && limits.stopped() === undefined;
}

/**
 * Wraps persistence terminal hooks inside the owned close boundary so checkpoint
 * validation and terminal commits succeed or fail together in one hook.
 */
export function buildPersistenceCommitMiddleware(input: {
  readonly request: Pick<ExecutionRequest, 'runId' | 'threadId'>;
  readonly persistence: TanStackExecutionPersistence;
  readonly state: RunExecutionState;
  readonly limits: TurnLimitAccount;
  readonly checkpointer: RunCheckpointer;
  readonly close: CloseRunBoundary;
  readonly signal: AbortSignal;
  /** Runs inside the closing `completed` transaction after `saveThread` has persisted the turn. */
  readonly onComplete?: () => Promise<void>;
}): ChatMiddleware {
  const { request, persistence, state, limits, checkpointer, close, signal, onComplete } = input;
  // TanStack's terminal usage only covers its own calls. Reconcile inside
  // the same fenced transaction, before making the run visible to readers.
  const saveProgress = (extraSteps = 0) =>
    persistence.progress({
      ...state.billingProgress(),
      steps: state.completedSteps(persistence.budget.steps) + extraSteps,
      workingMs: limits.elapsedMs(),
      usage: state.snapshotUsage(persistence.budget.usage.unreportedCalls),
    });
  const finishProgress = async () => {
    await saveProgress();
    await onComplete?.();
  };
  const persistenceMiddleware = withPersistence(persistence.persistence, {
    snapshotStreaming: false,
  });

  return {
    ...persistenceMiddleware,
    async onChunk(ctx, chunk) {
      if (chunk.type === EventType.RUN_FINISHED && chunk.outcome?.type === 'interrupt') {
        await close('interrupted', async () => {
          await persistenceMiddleware.onChunk?.(ctx, chunk);
          await finishProgress();
        });
      } else {
        await persistenceMiddleware.onChunk?.(ctx, chunk);
      }
    },
    async onFinish(ctx, info) {
      if (state.closedStatus === 'interrupted') return;
      // Withdraw replies that leak raw tool-call markup as text and fail the run instead of completing.
      const leaked = leakedToolMarkup(ctx.messages);
      if (leaked !== undefined) {
        const error = {
          code: 'PROVIDER_UNAVAILABLE' as const,
          message: failureCopy(state.language).garbledReply,
        };
        state.failure = error;
        await close('failed', async () => {
          await persistence.persistence.stores.messages.saveThread(
            request.threadId,
            ctx.messages.flatMap((message) =>
              message !== leaked
                ? [message]
                : leaked.id === undefined
                  ? [{ ...message, content: '' }]
                  : [],
            ),
          );
          if (leaked.id !== undefined) {
            await persistence.withdraw(request.threadId, leaked.id);
          }
          await saveProgress(1);
          await persistence.persistence.stores.runs.update(request.runId, {
            status: 'failed',
            finishedAt: Date.now(),
            error,
          });
        });
        return;
      }
      await close('completed', async () => {
        await checkpointer.checkpointStep(ctx, info.finishReason);
        await persistenceMiddleware.onFinish?.(ctx, info);
        await finishProgress();
      });
    },
    async onError(ctx, info) {
      if (state.closedStatus !== undefined) return;
      if (wasStopped(signal, state, limits)) {
        await close('aborted', async () => {
          await persistenceMiddleware.onAbort?.(ctx, { duration: info.duration });
          await saveProgress();
        });
        return;
      }
      await close('failed', async () => {
        await persistenceMiddleware.onError?.(ctx, info);
        await saveProgress();
      });
    },
    async onAbort(ctx, info) {
      // Once parked, cancel settles the run separately; a released producer cannot reclaim it.
      if (state.closedStatus !== undefined) return;
      if (state.corruptOutput !== undefined) {
        const corruptId = state.corruptOutput.messageId;
        const error = state.failure ?? {
          code: 'PROVIDER_UNAVAILABLE' as const,
          message: failureCopy(state.language).garbledReply,
        };
        state.failure = error;
        await close('failed', async () => {
          const preserved = ctx.messages.filter((message) => message.id !== corruptId);
          if (preserved.length > 0) {
            await persistence.persistence.stores.messages.saveThread(request.threadId, preserved);
          }
          await persistence.withdraw(request.threadId, corruptId).catch(() => undefined);
          await saveProgress();
          await persistence.persistence.stores.runs.update(request.runId, {
            status: 'failed',
            finishedAt: Date.now(),
            error,
          });
        });
        return;
      }
      if (limits.stopped() !== undefined) {
        await close('completed', async () => {
          await checkpointer.checkpointStep(ctx, state.finishReason);
          await persistenceMiddleware.onFinish?.(ctx, {
            finishReason: state.finishReason,
            duration: info.duration,
            content: '',
          });
          await finishProgress();
        });
      } else {
        await close('aborted', async () => {
          await persistenceMiddleware.onAbort?.(ctx, info);
          await saveProgress();
        });
      }
    },
  };
}
