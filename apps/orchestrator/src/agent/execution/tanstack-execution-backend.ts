import {
  chat,
  EventType,
  RUN_CANCEL_REASON,
  type ModelMessage,
  type StreamChunk,
} from '@tanstack/ai';
import {
  createPublicOutputGuard,
  isHiddenOperatorMessage,
  JsonSchema,
  openingMessageId,
  projectPublicSpeech,
  RUN_TRIGGER_EVENT,
  TEXT_WITHDRAWN_EVENT,
  type PublicOutputGuard,
  type PublicOutputGuardStep,
} from '@crewaid/shared';
import type { StructuredLogger } from '../../logging/structured-logger.js';
import { failureCopy } from '../../models/failure-copy.js';
import type { ResolvedTextModel } from '../../models/model-resolution.service.js';
import {
  httpStatusInBody,
  httpStatusOf,
  normalizeModelError,
  normalizeRunError,
  providerLogDetail,
} from '../../models/normalize-error.js';
import type { AiTelemetryCostResolver, AiTelemetrySink } from '../../telemetry/ai-telemetry.js';
import { compactionBudget, estimateFixedOverhead } from '../../models/context-budget.js';
import { createTurnLimitAccount, type TurnLimitAccount } from '../turn-limits.js';
import {
  readContextTrimTokens,
  readMaxContinuations,
  readMaxSteps,
  readMaxTurnMs,
  readMaxTurnTokens,
} from '../agent-loop.config.js';
import {
  executionSystemPrompts,
  providerContext,
  type ClaimedAttachmentLoader,
  type TeammateNameLoader,
} from './provider-context.js';
import { runLoopStrategy } from './loop-strategy.js';
import { LAZY_TOOLS_CONFIG, tanstackTools } from './tanstack-tools.js';
import { formatPlanForTail } from '../plan-tool.js';
import { promptCacheOption, promptCacheTail } from './prompt-cache.js';
import { createSessionSummarizer } from './session-summary.js';
import { withModelCallRetry } from './model-call-retry.js';
import { ToolCallIds } from './tool-call-ids.js';
import { pickPdfReader } from '../../models/pdf-page-model.js';
import { quickReplyReasoningOptions, reasoningChatOptions } from '../../models/reasoning-policy.js';
import { normalizeUsage } from '../../models/tanstack/usage.js';
import { resolveCoveredMessageId, resolveCoveredMessageIds } from './compaction-state.js';
import { RECALL_TOOL_NAME } from './recall-sources.js';
import { providerCompaction } from './context-compaction.js';
import { publicEventWriter } from './ag-ui-events.js';
import { PrivacyVault, type StreamTokenRehydrator } from './privacy-vault.js';
import { tanstackPolicy } from './tanstack-policy.js';
import { toolApproval } from './tool-approval-interrupt.js';
import type {
  ExecutionBackend,
  ExecutionOutcome,
  ExecutionPorts,
  ExecutionRequest,
} from './execution-backend.port.js';
import {
  explained,
  RunExecutionState,
  type TanStackExecutionPersistence,
} from './run-execution-state.js';
import {
  CrashCheckpointTracker,
  createBoundaryCloser,
  createRunCheckpointer,
  type CloseRunBoundary,
} from './run-checkpoint.js';
import {
  buildLifecycleMiddleware,
  buildPersistenceCommitMiddleware,
  buildStallCloseMiddleware,
} from './run-lifecycle-middleware.js';

export type { TanStackExecutionPersistence } from './run-execution-state.js';

export type TanStackExecutionDeps = {
  readonly resolveModel: (model: ExecutionRequest['model']) => Promise<ResolvedTextModel>;
  /** The model compaction summaries run on; absent means compaction never summarizes. */
  readonly resolveUtility?: (userId: string) => Promise<ResolvedTextModel>;
  readonly openPersistence: (request: ExecutionRequest) => Promise<TanStackExecutionPersistence>;
  readonly loadAttachments: ClaimedAttachmentLoader;
  /** Current name of each user row's sending bot, for inter-bot attribution. */
  readonly loadSenders?: TeammateNameLoader;
  readonly logger: Pick<StructuredLogger, 'warn'> & Partial<Pick<StructuredLogger, 'info'>>;
  readonly now?: () => number;
  /** One privacy-safe `ai.model-call` record per model call. */
  readonly telemetry?: AiTelemetrySink;
  readonly costResolver?: AiTelemetryCostResolver;
};

/** One library invocation, with its own iteration, typed interrupts, and canonical persistence. */
export class TanStackExecutionBackend implements ExecutionBackend {
  readonly id = 'tanstack-ai';
  readonly capabilities = { streaming: true, tools: true, approvals: true, background: true };

  constructor(private readonly deps: TanStackExecutionDeps) {}

  async execute(request: ExecutionRequest, ports: ExecutionPorts): Promise<ExecutionOutcome> {
    const runStart = performance.now();
    const timings = {
      openPersistenceMs: null as number | null,
      resolveModelMs: null as number | null,
      firstProviderRequestMs: null as number | null,
      firstVisibleTextMs: null as number | null,
      firstToolEventMs: null as number | null,
      retryCount: 0,
      toolCount: 0,
      visibleToolCount: 0,
    };
    const elapsedSinceStart = () => Math.max(0, Math.round(performance.now() - runStart));

    const controller = new AbortController();
    const cancel = () => controller.abort(RUN_CANCEL_REASON);
    ports.signal?.addEventListener('abort', cancel, { once: true });
    if (ports.signal?.aborted) cancel();

    const state = new RunExecutionState(request);
    const crashCheckpoint = new CrashCheckpointTracker();
    const close = createBoundaryCloser(state, crashCheckpoint, request.threadId);
    const append = createEventAppender(ports, state);

    await append({
      type: EventType.RUN_STARTED,
      runId: request.runId,
      threadId: request.threadId,
      timestamp: Date.now(),
    });
    // The run's streamed steps carry no metadata, so a client reading it live
    // learns here which request they answer (`triggerId` on its stored rows).
    await append({
      type: EventType.CUSTOM,
      name: RUN_TRIGGER_EVENT,
      value: {
        triggerMessageId: request.triggerMessageId,
        ...(request.initiativeId === undefined ? {} : { initiativeId: request.initiativeId }),
      },
      timestamp: Date.now(),
    });

    try {
      if (controller.signal.aborted) {
        // An already-cancelled request resolves no provider and opens no persistence;
        // the owned execution wrapper closes the run row immediately on return.
        state.status = 'aborted';
      } else {
        await this.runPersisted(
          request,
          ports,
          state,
          crashCheckpoint,
          close,
          append,
          controller,
          timings,
          elapsedSinceStart,
        );
      }
    } catch (error) {
      await this.handleExecutionError(error, request, state, close, controller);
      if (state.deliveryFailed) throw error;
    } finally {
      ports.signal?.removeEventListener('abort', cancel);
    }

    try {
      await ports.persistUsage(state.usage);
    } catch (error) {
      this.deps.logger.warn('turn.usage.persist.failed', {
        runId: request.runId,
        botId: request.botId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }

    await ports.status(state.botStatus());
    state.finalizeTerminal(request);
    if (state.terminal !== undefined) await append(state.terminal);
    this.deps.logger.info?.('turn.timings', {
      runId: request.runId,
      botId: request.botId,
      modelId: state.usage.modelId,
      status: state.status,
      totalMs: elapsedSinceStart(),
      ...(request.timings?.assemblyMs === undefined
        ? {}
        : { assemblyMs: request.timings.assemblyMs }),
      ...(request.timings?.queueWaitMs === undefined
        ? {}
        : { queueWaitMs: request.timings.queueWaitMs }),
      openPersistenceMs: timings.openPersistenceMs,
      resolveModelMs: timings.resolveModelMs,
      firstProviderRequestMs: timings.firstProviderRequestMs,
      firstVisibleTextMs: timings.firstVisibleTextMs,
      firstToolEventMs: timings.firstToolEventMs,
      missingTextLatency: timings.firstVisibleTextMs === null,
      retryCount: timings.retryCount,
      toolCount: timings.toolCount,
      visibleToolCount: timings.visibleToolCount,
    });
    return state.toOutcome(request.runId);
  }

  private async runPersisted(
    request: ExecutionRequest,
    ports: ExecutionPorts,
    state: RunExecutionState,
    crashCheckpoint: CrashCheckpointTracker,
    close: CloseRunBoundary,
    append: (event: StreamChunk) => Promise<void>,
    controller: AbortController,
    timings: {
      openPersistenceMs: number | null;
      resolveModelMs: number | null;
      firstProviderRequestMs: number | null;
      firstVisibleTextMs: number | null;
      firstToolEventMs: number | null;
      retryCount: number;
      toolCount: number;
      visibleToolCount: number;
    },
    elapsedSinceStart: () => number,
  ): Promise<void> {
    const openPersistenceStart = performance.now();
    const rawPersistence = await this.deps.openPersistence(request);
    timings.openPersistenceMs = Math.max(0, Math.round(performance.now() - openPersistenceStart));
    const vault = process.env['AGENT_PRIVACY_VAULT'] === 'false' ? undefined : new PrivacyVault();
    // Proxy saveThread once so canonical persistence (including TanStack's own
    // withPersistence hooks) always strips leaked model control tags and
    // resolves vault tokens before sealing at rest, without losing prototype
    // methods or bound `this` on class-backed stores.
    const persistence: TanStackExecutionPersistence = {
      ...rawPersistence,
      persistence: {
        ...rawPersistence.persistence,
        stores: {
          ...rawPersistence.persistence.stores,
          messages: wrapMessageStore(rawPersistence.persistence.stores.messages, vault),
        },
      },
    };
    state.runtime = persistence;
    await persistence.assertLive();

    const resolveModelStart = performance.now();
    const resolved = await this.deps.resolveModel(request.model);
    timings.resolveModelMs = Math.max(0, Math.round(performance.now() - resolveModelStart));
    state.attachResolvedModel(persistence, resolved);

    const resolveUtility = this.deps.resolveUtility;
    const maxStepsLimit = readMaxSteps(
      request.maxSteps === undefined ? process.env['AGENT_MAX_STEPS'] : String(request.maxSteps),
    );
    const limits = createTurnLimitAccount(
      {
        maxSteps: maxStepsLimit,
        maxTurnTokens: readMaxTurnTokens(
          request.maxTurnTokens === undefined
            ? process.env['AGENT_MAX_TURN_TOKENS']
            : String(request.maxTurnTokens),
        ),
        maxTurnMs: readMaxTurnMs(
          request.maxTurnMs === undefined
            ? process.env['AGENT_MAX_TURN_MS']
            : String(request.maxTurnMs),
        ),
      },
      this.deps.now,
      {
        steps: persistence.budget.steps,
        tokens: state.usage.inputTokens,
        elapsedMs: persistence.budget.workingMs,
      },
    );
    limits.resume();
    request.bindDelegatedUsage?.((usage) => {
      state.recordDelegatedUsage(usage);
      state.syncInputTokens(limits);
    });

    const checkpointer = createRunCheckpointer({
      state,
      persistence,
      limits,
      crashCheckpoint,
      ports,
      threadId: request.threadId,
      ...(vault === undefined ? {} : { vault }),
    });
    const lifecycle = buildLifecycleMiddleware({
      request,
      ports,
      persistence,
      resolved,
      state,
      limits,
      maxStepsLimit,
      // Only a run whose step stop is not carried on needs to finish inside it.
      wrapUp:
        request.maxSteps !== undefined ||
        request.isFinalContinuation === true ||
        readMaxContinuations(process.env['AGENT_MAX_CONTINUATIONS']) === 0,
      checkpointer,
      controller,
      logger: this.deps.logger,
      now: this.deps.now ?? (() => Date.now()),
      telemetry: this.deps.telemetry,
      costResolver: this.deps.costResolver,
    });
    let pendingCompactionCheckpoint:
      | {
          readonly compacted: readonly ModelMessage[];
          readonly coveredMessages: readonly ModelMessage[];
        }
      | undefined;
    const persistenceCommit = buildPersistenceCommitMiddleware({
      request,
      persistence,
      state,
      limits,
      checkpointer,
      close,
      signal: controller.signal,
      onComplete: async () => {
        if (
          pendingCompactionCheckpoint === undefined ||
          persistence.saveCompactionState === undefined
        ) {
          return;
        }
        const throughMessageId = resolveCoveredMessageId(
          pendingCompactionCheckpoint.coveredMessages,
          {
            threadId: request.threadId,
            runId: request.runId,
          },
        );
        if (throughMessageId === undefined) return;
        await persistence.saveCompactionState({
          throughMessageId,
          coveredMessageIds: resolveCoveredMessageIds(pendingCompactionCheckpoint.coveredMessages, {
            threadId: request.threadId,
            runId: request.runId,
          }),
          compacted: resolveForStorage(pendingCompactionCheckpoint.compacted, vault),
        });
      },
    });

    try {
      if (limits.check() !== undefined) {
        // Close an already-admitted resumed run whose cumulative budget is exhausted.
        await close('completed', () =>
          persistence.persistence.stores.runs.update(request.runId, {
            status: 'completed',
            finishedAt: Date.now(),
          }),
        );
        state.status = 'completed';
        state.terminal = {
          type: EventType.RUN_FINISHED,
          runId: request.runId,
          threadId: request.threadId,
          timestamp: Date.now(),
          outcome: { type: 'success' },
        };
      } else {
        let continuation = request.continuation;
        const runTools = resolved.capabilities.tools
          ? tanstackTools(request.tools, {
              lazy: (name) => request.lazyToolNames?.has(name) === true,
              redactForPaging: (text) => vault?.redactForPaging(text) ?? text,
            })
          : [];
        const eagerTools = runTools.filter((tool) => !tool.lazy);
        const hasLazyTools = eagerTools.length < runTools.length;
        timings.toolCount = runTools.length;
        timings.visibleToolCount = eagerTools.length + Number(hasLazyTools);
        const systemPrompts = executionSystemPrompts(
          request,
          resolved.kind,
          vault,
          resolved.upstreamModelId,
          runTools.map((tool) => tool.name),
        );
        const budget = compactionBudget(
          resolved.contextWindow,
          readContextTrimTokens(process.env['AGENT_CONTEXT_TRIM_TOKENS']),
          estimateFixedOverhead(systemPrompts, eagerTools),
        );
        const streamRehydrators = createStreamRehydratorRegistry(vault);
        const toolCallIds = new ToolCallIds(persistence.toolCallRecorded);
        let openingAckNotice: string | undefined;
        if (
          request.respondFirst === true &&
          resolved.capabilities.tools &&
          !request.closing &&
          request.resume === undefined &&
          (request.triggerContent?.trim() ?? '') !== '' &&
          !controller.signal.aborted
        ) {
          const ackText = await this.streamOpeningAck({
            request,
            resolved,
            persistence,
            ports,
            append,
            controller,
            state,
            limits,
            vault,
            timings,
            elapsedSinceStart,
          });
          if (ackText !== undefined) {
            openingAckNotice =
              `You already sent this brief opening acknowledgement to the user: "${ackText}". ` +
              'Continue directly with the work and final answer without repeating that opening.';
          }
        }
        for await (const chunk of chat({
          adapter: toolCallIds.wrap(
            withModelCallRetry(resolved.adapter, {
              classify: (error) =>
                normalizeRunError(error, state.errorContext(resolved.modelId)).code,
              onFailedAttempt: ({ error, code, attempt, retryInMs }) => {
                timings.retryCount += 1;
                this.deps.logger.warn('turn.model.error', {
                  runId: request.runId,
                  botId: request.botId,
                  errorCode: code,
                  providerCode: error.code,
                  // Most adapters carry the status as the code; OpenRouter's
                  // body is the only place some of its failures say it.
                  httpStatus:
                    httpStatusInBody(error.rawEvent) ??
                    (error.code !== undefined && /^\d{3}$/.test(error.code)
                      ? Number(error.code)
                      : undefined),
                  providerDetail: providerLogDetail(error),
                  attempt,
                  retryInMs,
                });
              },
            }),
          ),
          // Default library debug logging prints unredacted provider transport objects.
          debug: false,
          threadId: request.threadId,
          runId: request.runId,
          messages: [],
          promptCache: promptCacheOption(request.botId),
          systemPrompts,
          tools: runTools,
          ...(hasLazyTools && { lazyToolsConfig: LAZY_TOOLS_CONFIG }),
          ...reasoningChatOptions(
            resolved,
            'standard',
            request.reasoningEffort,
            request.reasoningOverrideSource === undefined
              ? undefined
              : { overrideSource: request.reasoningOverrideSource },
          ),
          interrupts: [toolApproval],
          ...(request.resume === undefined ? {} : { resume: [...request.resume] }),
          ...(request.parentRunId === undefined ? {} : { parentRunId: request.parentRunId }),
          abortController: controller,
          // Middleware enforces cumulative ceilings. The backstop leaves room for its closing call.
          agentLoopStrategy: runLoopStrategy(maxStepsLimit),
          middleware: [
            toolCallIds.middleware,
            persistenceCommit,
            // Must precede policy so closing-call tools are refused before approval or transform.
            buildStallCloseMiddleware(state, request.closing === true),
            tanstackPolicy({
              refusingTools: () => request.closing === true || state.stall !== undefined,
              botId: request.botId,
              tools: request.tools,
              policy: request.policy,
              authorizeResume: persistence.authorizeResume,
              ...(vault === undefined ? {} : { vault }),
              ...(request.secretMaskedTools === undefined
                ? {}
                : { secretMaskedTools: new Set(request.secretMaskedTools) }),
            }),
            lifecycle,
            providerContext(
              request,
              {
                kind: resolved.kind,
                vision: resolved.capabilities.vision,
                // The utility model reads image-only PDF pages when it can see;
                // otherwise this run's model does, if it can.
                pdfReader: pickPdfReader({
                  run: resolved,
                  ...(resolveUtility === undefined
                    ? {}
                    : { utility: () => resolveUtility(request.model.userId) }),
                }),
              },
              this.deps.loadAttachments,
              this.deps.loadSenders,
              vault,
              () => persistence.readCompactionState?.()?.compacted,
            ),
            // Runs after providerContext so compaction bounds only the provider copy.
            providerCompaction({
              maxTokens: budget.maxTokens,
              targetTokens: budget.targetTokens,
              // The request this run answers stays verbatim, never paraphrased.
              pinMessageId: request.triggerMessageId,
              ...(!request.closing &&
                eagerTools.some((tool) => tool.name === RECALL_TOOL_NAME) && {
                  recall: {
                    runId: request.runId,
                    tools: new Set(runTools.map((tool) => tool.name)),
                  },
                }),
              ...(resolveUtility === undefined
                ? {}
                : {
                    summarize: createSessionSummarizer({
                      threadId: request.threadId,
                      resolve: () => resolveUtility(request.model.userId),
                      logger: this.deps.logger,
                    }),
                  }),
              ...(request.closing
                ? {}
                : {
                    onCheckpoint: (checkpoint) => {
                      pendingCompactionCheckpoint = checkpoint;
                    },
                  }),
              onCompact: (info) =>
                this.deps.logger.info?.('turn.context.compacted', {
                  runId: request.runId,
                  botId: request.botId,
                  ...info,
                }),
            }),
            // Runs last: the breakpoint and the turn tail go on the provider copy
            // compaction has already finished with.
            promptCacheTail({
              target: { kind: resolved.kind, upstreamModelId: resolved.upstreamModelId },
              readTail: () => {
                if (timings.firstProviderRequestMs === null) {
                  timings.firstProviderRequestMs = elapsedSinceStart();
                }
                const carry = continuation;
                continuation = undefined;
                const ackCarry = openingAckNotice;
                openingAckNotice = undefined;
                const plan = request.readPlan?.();
                return [
                  ...(carry === undefined ? [] : [carry]),
                  ...(ackCarry === undefined ? [] : [ackCarry]),
                  ...(request.turnClock === undefined ? [] : [request.turnClock]),
                  ...(request.turnContext === undefined ? [] : [request.turnContext]),
                  ...(plan !== undefined && plan.length > 0 ? [formatPlanForTail(plan)] : []),
                  ...state.drainNotices(),
                ];
              },
              vault,
            }),
          ],
        })) {
          if (
            timings.firstVisibleTextMs === null &&
            chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
            chunk.delta.length > 0
          ) {
            timings.firstVisibleTextMs = elapsedSinceStart();
          }
          if (timings.firstToolEventMs === null && chunk.type === EventType.TOOL_CALL_START) {
            timings.firstToolEventMs = elapsedSinceStart();
          }
          await consumeStreamChunk(
            chunk,
            request,
            resolved,
            persistence,
            state,
            crashCheckpoint,
            append,
            vault,
            streamRehydrators,
            controller,
            this.deps.logger,
          );
          if (state.corruptOutput !== undefined) break;
        }
      }
      // The engine isolates terminal hook errors; rethrow any rejected boundary transaction.
      if (state.boundaryFailed) throw state.boundaryError;
    } finally {
      limits.suspend();
      state.workingMs = limits.elapsedMs();
      state.stoppedBy = limits.stopped();
      state.syncInputTokens(limits);
      state.usage = state.snapshotUsage(persistence.budget.usage.unreportedCalls);
    }

    state.reconcilePostStream(controller.signal.aborted);
    if (state.corruptOutput !== undefined && state.closedStatus === undefined) {
      const corruptId = state.corruptOutput.messageId;
      const error = state.failure ?? {
        code: 'PROVIDER_UNAVAILABLE' as const,
        message: failureCopy(state.language).garbledReply,
      };
      state.failure = error;
      await close('failed', async () => {
        await persistence.withdraw(request.threadId, corruptId).catch(() => undefined);
        await persistence.persistence.stores.runs.update(request.runId, {
          status: 'failed',
          finishedAt: Date.now(),
          error,
        });
      });
    }
    // The library ends its stream on abort without firing a terminal hook; close the run
    // explicitly so the active-run fence does not stay locked until lease recovery.
    if (state.status === 'aborted' && state.closedStatus === undefined) {
      await close('aborted', () =>
        persistence.persistence.stores.runs.update(request.runId, {
          status: 'aborted',
          finishedAt: Date.now(),
        }),
      );
    }
  }

  /**
   * Streams a fast, non-reasoning 1-sentence opening acknowledgement in the
   * bot's own voice before the heavier reasoning + tool loop starts.
   *
   * A chat bubble of its own (`openingMessageId`): its row is reserved before
   * the text streams, so it sorts ahead of the run's steps, and filled in once
   * the sentence is whole. The store keeps it out of the model's history, so
   * its text is passed once in the main loop's uncached tail instead.
   * Strictly fail-open: an opening cut off by the timeout, a provider error or
   * the output guard is withdrawn, so no half sentence stays on screen and the
   * main loop is never told it was sent.
   */
  private async streamOpeningAck(input: {
    readonly request: ExecutionRequest;
    readonly resolved: ResolvedTextModel;
    readonly persistence: TanStackExecutionPersistence;
    readonly ports: ExecutionPorts;
    readonly append: (event: StreamChunk) => Promise<void>;
    readonly controller: AbortController;
    readonly state: RunExecutionState;
    readonly limits: TurnLimitAccount;
    readonly vault: PrivacyVault | undefined;
    readonly timings: { firstVisibleTextMs: number | null };
    readonly elapsedSinceStart: () => number;
  }): Promise<string | undefined> {
    const { request, resolved, append, controller, state, limits, vault, timings } = input;
    const { elapsedSinceStart, persistence, ports } = input;
    const triggerText = request.triggerContent?.trim() ?? '';
    if (triggerText === '') return undefined;
    // A model that must think at length would only spend the whole timeout.
    const reasoningOptions = quickReplyReasoningOptions(resolved);
    if (reasoningOptions === undefined) return undefined;

    const opening = persistence.opening;
    if (opening === undefined) return undefined;
    try {
      // A run recovered after a crash has already opened; a second line would
      // run on from the first in the same bubble.
      if (!(await opening.reserve())) return undefined;
    } catch (error: unknown) {
      this.deps.logger.warn('turn.opening_ack.failed', {
        runId: request.runId,
        botId: request.botId,
        detail: error instanceof Error ? error.message : 'unknown',
      });
      return undefined;
    }

    const ackController = new AbortController();
    const onParentAbort = () => ackController.abort(controller.signal.reason);
    controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => ackController.abort('OPENING_ACK_TIMEOUT'), 3_000);

    const messageId = openingMessageId(request.runId);
    const guard = createPublicOutputGuard();
    // The ephemeral namespace leaves the main history's token numbering alone.
    const redact = (text: string): string => vault?.redactEphemeralText(text) ?? text;
    const rehydrator = vault?.createStreamRehydrator(
      process.env['AGENT_PRIVACY_MASK_SECRETS'] === 'true' ? { maskSecrets: true } : undefined,
    );
    let started = false;
    let finished = false;
    let emitted = '';

    const emitText = async (text: string, timestamp: number): Promise<void> => {
      if (text === '') return;
      if (!started) {
        started = true;
        await append({
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: 'assistant',
          timestamp,
        });
      }
      if (timings.firstVisibleTextMs === null) {
        timings.firstVisibleTextMs = elapsedSinceStart();
      }
      emitted += text;
      await append({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: text,
        timestamp,
      });
    };

    const withdrawText = async (length: number, timestamp: number): Promise<void> => {
      if (length <= 0 || !started) return;
      emitted = emitted.slice(0, Math.max(0, emitted.length - length));
      await append({
        type: EventType.CUSTOM,
        name: TEXT_WITHDRAWN_EVENT,
        value: { messageId, length },
        timestamp,
      });
    };

    /** Sends one guard step; false once the output is corrupt. */
    const deliver = async (step: PublicOutputGuardStep, timestamp: number): Promise<boolean> => {
      if (step.corrupt !== null) return false;
      await withdrawText(step.withdraw, timestamp);
      await emitText(step.emit, timestamp);
      return true;
    };

    try {
      const botName = redact(request.instructions.identity?.name ?? 'Assistant');
      const botRole = redact(request.instructions.identity?.role ?? 'AI teammate');
      const langLine =
        request.language !== undefined && request.language !== null
          ? `Reply in language code "${request.language}" (matching the user's message if different).`
          : "Reply in the same language as the user's message.";
      for await (const chunk of chat({
        adapter: resolved.adapter,
        debug: false,
        threadId: `${request.threadId}:ack:${request.runId}`,
        messages: [{ role: 'user', content: redact(triggerText) }],
        systemPrompts: [
          `You are ${botName} (${botRole}).`,
          'Write ONE brief, natural, conversational opening sentence acknowledging the user request and letting them know you are starting on it right now.',
          'Keep it concise (under 20 words). Do not answer the full request yet, do not list steps, and do not claim any work is already finished.',
          langLine,
        ],
        promptCache: 'none',
        abortController: ackController,
        ...reasoningOptions,
        middleware: [
          {
            name: 'crewaid-opening-ack-usage',
            // This call runs outside the main loop's lifecycle middleware, so
            // its tokens join the turn's usage and ceilings here.
            onUsage: (_ctx, reported) => {
              const usage = normalizeUsage(reported);
              if (usage === null) return;
              state.recordDelegatedUsage({
                ...(state.billingModelId === undefined ? {} : { modelKey: state.billingModelId }),
                ...usage,
              });
              state.syncInputTokens(limits);
            },
          },
        ],
      })) {
        if (chunk.type === EventType.RUN_ERROR) {
          throw new Error(chunk.error?.message ?? chunk.message ?? 'opening call failed');
        }
        if (chunk.type !== EventType.TEXT_MESSAGE_CONTENT || chunk.delta === '') continue;
        const text = rehydrator?.push(chunk.delta) ?? chunk.delta;
        if (!(await deliver(guard.push(text), chunk.timestamp ?? Date.now()))) {
          throw new Error('opening output was corrupt');
        }
      }
      // The library ends an aborted stream quietly instead of throwing.
      if (ackController.signal.aborted) throw new Error('opening call was cut off');
      finished =
        (await deliver(guard.push(rehydrator?.flush() ?? ''), Date.now())) &&
        (await deliver(guard.flush(), Date.now()));
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        this.deps.logger.warn('turn.opening_ack.failed', {
          runId: request.runId,
          botId: request.botId,
          detail: error instanceof Error ? error.message : 'unknown',
        });
      }
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onParentAbort);
      // After a Stop the text stays as it was when the person stopped it.
      if (!finished && !controller.signal.aborted) {
        await withdrawText(emitted.length, Date.now()).catch(() => undefined);
      }
      if (started) {
        await append({
          type: EventType.TEXT_MESSAGE_END,
          messageId,
          timestamp: Date.now(),
        }).catch(() => undefined);
      }
    }
    const clean = emitted.trim();
    if (clean === '') return undefined;
    try {
      // Also after a Stop, so a reload shows what the person last saw.
      await opening.save(clean);
      ports.openingSaved?.(messageId);
    } catch (error: unknown) {
      this.deps.logger.warn('turn.opening_ack.unsaved', {
        runId: request.runId,
        botId: request.botId,
        detail: error instanceof Error ? error.message : 'unknown',
      });
    }
    return finished ? clean : undefined;
  }

  private async handleExecutionError(
    error: unknown,
    request: ExecutionRequest,
    state: RunExecutionState,
    close: CloseRunBoundary,
    controller: AbortController,
  ): Promise<void> {
    if (state.corruptOutput !== undefined) {
      state.status = 'failed';
      state.failure ??= {
        code: 'PROVIDER_UNAVAILABLE',
        message: failureCopy(state.language).garbledReply,
      };
    } else if (controller.signal.aborted && !state.boundaryFailed) {
      state.status = 'aborted';
    } else {
      state.status = 'failed';
      const normalized = normalizeModelError(error, state.errorContext(state.usage.modelId));
      state.failure = { code: normalized.code, message: normalized.message };
      state.explanation = normalized.explanation;
      this.deps.logger.warn('turn.execution.error', {
        runId: request.runId,
        botId: request.botId,
        stage: state.boundaryFailed
          ? 'persistence'
          : state.deliveryFailed
            ? 'delivery'
            : 'execution',
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode: normalized.code,
        httpStatus: httpStatusOf(error),
        // Only a model failure's text is the provider's; a persistence or
        // delivery failure's is this server's, and stays out of the line.
        ...(state.boundaryFailed || state.deliveryFailed
          ? {}
          : { providerDetail: providerLogDetail(error) }),
      });
    }
    if (state.runtime !== undefined && state.closedStatus === undefined) {
      const persistence = state.runtime;
      const next = state.status === 'aborted' ? 'aborted' : 'failed';
      try {
        await close(next, async () => {
          if (state.corruptOutput !== undefined) {
            await persistence
              .withdraw(request.threadId, state.corruptOutput.messageId)
              .catch(() => undefined);
          }
          await persistence.persistence.stores.runs.update(request.runId, {
            status: next,
            finishedAt: Date.now(),
            ...(state.failure === undefined ? {} : { error: state.failure }),
          });
        });
      } catch (closingError) {
        this.deps.logger.warn('turn.persistence.close.failed', {
          runId: request.runId,
          botId: request.botId,
          errorName: closingError instanceof Error ? closingError.name : typeof closingError,
        });
        // Terminal events must not precede durable state; surface close failures to the caller.
        throw closingError;
      }
    }
  }
}

function sanitizeAssistantControlTags(messages: readonly ModelMessage[]): ModelMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== 'assistant' || message.content === null) return message;
    if (typeof message.content === 'string') {
      const cleaned = projectPublicSpeech(message.content);
      if (cleaned === message.content) return message;
      changed = true;
      return { ...message, content: cleaned };
    }
    let partsChanged = false;
    const nextParts = message.content.map((part) => {
      if (part.type !== 'text' || typeof part.content !== 'string') return part;
      const cleaned = projectPublicSpeech(part.content);
      if (cleaned === part.content) return part;
      partsChanged = true;
      return { ...part, content: cleaned };
    });
    if (!partsChanged) return message;
    changed = true;
    return { ...message, content: nextParts };
  });
  return changed ? next : [...messages];
}

/**
 * Messages as they are written to storage: vault tokens resolved back to what
 * they stand for, except that `AGENT_PRIVACY_MASK_SECRETS=true` keeps secrets,
 * one-time codes, card and SSN numbers masked. Every stored copy of the
 * conversation goes through here — the transcript and the saved compaction —
 * so none keeps a value the operator asked never to be stored.
 */
function resolveForStorage(
  messages: readonly ModelMessage[],
  vault: PrivacyVault | undefined,
): ModelMessage[] {
  if (vault === undefined) return [...messages];
  const maskSecrets = process.env['AGENT_PRIVACY_MASK_SECRETS'] === 'true';
  return vault.resolveMessages(messages, maskSecrets ? { maskSecrets: true } : undefined);
}

function wrapMessageStore(
  store: TanStackExecutionPersistence['persistence']['stores']['messages'],
  vault: PrivacyVault | undefined,
): TanStackExecutionPersistence['persistence']['stores']['messages'] {
  return new Proxy(store, {
    get(target, prop, receiver): unknown {
      if (prop === 'saveThread') {
        return (tid: string, messages: Parameters<typeof target.saveThread>[1]) => {
          const resolved = resolveForStorage(messages, vault);
          return target.saveThread(tid, sanitizeAssistantControlTags(resolved));
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: readonly unknown[]) => unknown;
      return (...args: readonly unknown[]): unknown => Reflect.apply(fn, target, args);
    },
  });
}

function createEventAppender(ports: ExecutionPorts, state: RunExecutionState) {
  // Delivery append failures cannot be converted into a successful execution or swallowed.
  return publicEventWriter(async (event: StreamChunk) => {
    try {
      const encoded = JSON.stringify(event, (key, value: unknown) =>
        key === 'rawEvent' ? undefined : value,
      );
      await ports.appendEvent(JsonSchema.parse(JSON.parse(encoded)));
    } catch (error) {
      state.deliveryFailed = true;
      throw error;
    }
  });
}

interface StreamRehydratorRegistry {
  readonly text: (messageId: string) => StreamTokenRehydrator | undefined;
  readonly flushText: (messageId: string) => string;
  readonly outputGuard: (messageId: string) => PublicOutputGuard;
  readonly deleteOutputGuard: (messageId: string) => void;
  readonly toolArgs: (toolCallId: string) => StreamTokenRehydrator | undefined;
  readonly flushToolArgs: (toolCallId: string) => string;
}

function createStreamRehydratorRegistry(vault: PrivacyVault | undefined): StreamRehydratorRegistry {
  const maskSecrets = process.env['AGENT_PRIVACY_MASK_SECRETS'] === 'true';
  const textStreams = new Map<string, StreamTokenRehydrator>();
  const outputGuards = new Map<string, PublicOutputGuard>();
  const toolArgStreams = new Map<string, StreamTokenRehydrator>();

  const getOrCreate = (
    map: Map<string, StreamTokenRehydrator>,
    id: string,
    jsonStringEscape = false,
  ): StreamTokenRehydrator | undefined => {
    if (vault === undefined) return undefined;
    let instance = map.get(id);
    if (instance === undefined) {
      instance = vault.createStreamRehydrator({
        ...(jsonStringEscape ? { jsonStringEscape: true } : {}),
        ...(maskSecrets && !jsonStringEscape ? { maskSecrets: true } : {}),
      });
      map.set(id, instance);
    }
    return instance;
  };

  const flushAndDelete = (map: Map<string, StreamTokenRehydrator>, id: string): string => {
    const instance = map.get(id);
    if (instance === undefined) return '';
    map.delete(id);
    return instance.flush();
  };

  return {
    text: (id) => getOrCreate(textStreams, id),
    flushText: (id) => flushAndDelete(textStreams, id),
    outputGuard: (id) => {
      let guard = outputGuards.get(id);
      if (guard === undefined) {
        guard = createPublicOutputGuard();
        outputGuards.set(id, guard);
      }
      return guard;
    },
    deleteOutputGuard: (id) => {
      outputGuards.delete(id);
    },
    toolArgs: (id) => getOrCreate(toolArgStreams, id, true),
    flushToolArgs: (id) => flushAndDelete(toolArgStreams, id),
  };
}

async function consumeStreamChunk(
  chunk: StreamChunk,
  request: ExecutionRequest,
  resolved: ResolvedTextModel,
  persistence: TanStackExecutionPersistence,
  state: RunExecutionState,
  crashCheckpoint: CrashCheckpointTracker,
  append: (event: StreamChunk) => Promise<void>,
  vault: PrivacyVault | undefined,
  rehydrators: StreamRehydratorRegistry,
  controller: AbortController,
  logger: Pick<StructuredLogger, 'warn'>,
): Promise<void> {
  // Provider reasoning remains available to the execution engine in canonical
  // persistence (`Message.parts.thinking`), but never crosses into public SSE
  // events, snapshots, or replay logs.
  if (
    chunk.type === EventType.REASONING_START ||
    chunk.type === EventType.REASONING_END ||
    chunk.type === EventType.REASONING_MESSAGE_START ||
    chunk.type === EventType.REASONING_MESSAGE_CONTENT ||
    chunk.type === EventType.REASONING_MESSAGE_END ||
    chunk.type === EventType.REASONING_MESSAGE_CHUNK ||
    chunk.type === EventType.REASONING_ENCRYPTED_VALUE
  ) {
    return;
  }
  if (chunk.type === EventType.MESSAGES_SNAPSHOT) {
    const maskSecrets = process.env['AGENT_PRIVACY_MASK_SECRETS'] === 'true';
    const resolveOpts = maskSecrets ? { maskSecrets: true } : undefined;
    const filteredMessages = chunk.messages
      .filter((message) => {
        if (message.role === 'reasoning') return false;
        if (
          message.role === 'user' &&
          typeof message.content === 'string' &&
          isHiddenOperatorMessage('USER', message.content)
        ) {
          return false;
        }
        return true;
      })
      .map((message) => {
        if (message.role === 'activity' || typeof message.content !== 'string') return message;
        const rehydrated =
          vault === undefined || vault.size === 0
            ? message.content
            : vault.resolveText(message.content, resolveOpts);
        const cleaned = message.role === 'assistant' ? projectPublicSpeech(rehydrated) : rehydrated;
        return cleaned === message.content ? message : { ...message, content: cleaned };
      });
    await append({ ...chunk, messages: filteredMessages });
    return;
  }
  const tripCorrupt = (messageId: string, reason: 'leaked-tool-markup' | 'runaway-repetition') => {
    state.corruptOutput = { messageId, reason };
    state.failure = {
      code: 'PROVIDER_UNAVAILABLE',
      message: failureCopy(state.language).garbledReply,
    };
    state.status = 'failed';
    crashCheckpoint.discard(messageId);
    rehydrators.deleteOutputGuard(messageId);
    logger.warn('turn.output.corrupt', {
      runId: request.runId,
      botId: request.botId,
      reason,
    });
    controller.abort('CORRUPT_OUTPUT');
  };
  // A guard step goes out as given: first what it takes back from text already
  // sent (a stray reasoning close turned it into reasoning), then its text.
  const deliver = async (
    messageId: string,
    step: PublicOutputGuardStep,
    timestamp: number | undefined,
    original?: StreamChunk,
  ): Promise<void> => {
    const stamp = timestamp === undefined ? {} : { timestamp };
    if (step.withdraw > 0) {
      crashCheckpoint.onTextWithdraw(messageId, step.withdraw);
      await append({
        type: EventType.CUSTOM,
        name: TEXT_WITHDRAWN_EVENT,
        value: { messageId, length: step.withdraw },
        ...stamp,
      });
    }
    if (step.emit === '') return;
    await crashCheckpoint.onTextDelta(messageId, step.emit, persistence, request.threadId);
    if (original?.type === EventType.TEXT_MESSAGE_CONTENT) {
      await append(step.emit === original.delta ? original : { ...original, delta: step.emit });
      return;
    }
    await append({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: step.emit, ...stamp });
  };
  if (chunk.type === EventType.TEXT_MESSAGE_START) {
    crashCheckpoint.onTextStart(chunk.messageId);
  }
  if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
    const stream = rehydrators.text(chunk.messageId);
    const rehydrated = stream === undefined ? chunk.delta : stream.push(chunk.delta);
    if (rehydrated === '') return;
    const step = rehydrators.outputGuard(chunk.messageId).push(rehydrated);
    if (step.corrupt !== null) {
      tripCorrupt(chunk.messageId, step.corrupt.kind);
      return;
    }
    await deliver(chunk.messageId, step, chunk.timestamp, chunk);
    return;
  }
  if (chunk.type === EventType.TEXT_MESSAGE_END) {
    const rehydratedTail = rehydrators.flushText(chunk.messageId);
    const guard = rehydrators.outputGuard(chunk.messageId);
    if (rehydratedTail !== '') {
      const pushed = guard.push(rehydratedTail);
      if (pushed.corrupt !== null) {
        tripCorrupt(chunk.messageId, pushed.corrupt.kind);
        return;
      }
      await deliver(chunk.messageId, pushed, chunk.timestamp);
    }
    const flushed = guard.flush();
    rehydrators.deleteOutputGuard(chunk.messageId);
    if (flushed.corrupt !== null) {
      tripCorrupt(chunk.messageId, flushed.corrupt.kind);
      return;
    }
    await deliver(chunk.messageId, flushed, chunk.timestamp);
  }
  if (chunk.type === EventType.TOOL_CALL_ARGS) {
    const stream = rehydrators.toolArgs(chunk.toolCallId);
    const delta = stream === undefined ? chunk.delta : stream.push(chunk.delta);
    if (delta === '') return;
    await append(delta === chunk.delta ? chunk : { ...chunk, delta });
    return;
  }
  if (chunk.type === EventType.TOOL_CALL_END) {
    const tail = rehydrators.flushToolArgs(chunk.toolCallId);
    if (tail !== '') {
      await append({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: chunk.toolCallId,
        delta: tail,
        ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp }),
      });
    }
    if (vault !== undefined && vault.size > 0 && chunk.input !== undefined) {
      await append({ ...chunk, input: vault.resolveValue(chunk.input) });
      return;
    }
  }
  if (chunk.type === EventType.RUN_STARTED) return;
  if (chunk.type === EventType.RUN_ERROR) {
    const normalized = normalizeRunError(chunk, state.errorContext(resolved.modelId));
    state.failure = { code: normalized.code, message: normalized.message };
    state.explanation = normalized.explanation;
    state.status = 'failed';
    state.terminal = {
      type: EventType.RUN_ERROR,
      runId: request.runId,
      threadId: request.threadId,
      timestamp: chunk.timestamp ?? Date.now(),
      code: normalized.code,
      message: normalized.message,
      ...explained(state.explanation),
    };
  } else if (chunk.type === EventType.RUN_FINISHED) {
    state.finishReason =
      chunk.finishReason ?? chunk.metadata?.tanstack?.finishReason ?? state.finishReason;
    state.terminal = chunk;
  } else if (chunk.type !== EventType.RAW) {
    // Transport diagnostics and raw vendor payloads never become transcript content.
    await append(chunk);
  }
}
