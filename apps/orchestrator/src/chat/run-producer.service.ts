import { Inject, Injectable, Optional } from '@nestjs/common';
import { openingMessageId } from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import type { StructuredLogger } from '../logging/structured-logger.js';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { AgentAttachmentService } from '../agent/agent-attachment.service.js';
import type { ToolSet } from '../agent/tool-contract.js';
import { MemoryService } from '../memory/memory.service.js';
import { MemoryJobService } from '../memory/memory-job.service.js';
import {
  formatDecisionTailHints,
  opensWithReply,
  TurnDecisionService,
  type TurnDecision,
} from '../agent/turn-decision.service.js';
import { ToolRegistry } from '../agent/tool-registry.js';
import { TurnConnectors } from '../agent/turn-connectors.js';
import { TurnPlugins, type UnavailableServer } from '../agent/turn-plugins.js';
import { AgentBrowserService } from '../agent/agent-browser.service.js';
import { AgentSessionService } from '../agent/agent-session.service.js';
import { SandboxReadinessService } from '../sandbox/sandbox-readiness.service.js';
import { IdentityService } from '../sandbox/identity.service.js';
import { SeatService } from '../sandbox/seat.service.js';
import { SeatControlService } from '../screen/seat-control.service.js';
import { ToolApprovalHub } from '../agent/policy/approval-hub.js';
import { ToolPolicyStateService } from '../agent/policy/state.service.js';
import { assembleTurn, type AssembledTurn, type TurnBot } from '../agent/turn-assembly.js';
import { seedTurnFileTrackerFromTrigger } from '../agent/turn-file-tracker.js';
import {
  captureCandidates,
  WorkspaceFileCaptureService,
} from '../work/workspace-file-capture.service.js';
import { buildMemoryBlock, type TurnMemory } from '../agent/turn-memory.js';
import { readReasoningEffort } from '../models/reasoning-policy.js';
import {
  readDeferredToolsEnabled,
  readMemoryBudgetChars,
  readTurnClockEnabled,
} from '../agent/agent-loop.config.js';
import { formatTurnClockNotice } from '../agent/execution/prompt-cache.js';
import { REMOVED_BOT_NAME } from '../agent/trigger-content.js';
import { TanStackExecutionBackend } from '../agent/execution/tanstack-execution-backend.js';
import {
  claimedAttachmentLoader,
  type TeammateNameLoader,
} from '../agent/execution/provider-context.js';
import type {
  ExecutionOutcome,
  ExecutionPorts,
  ExecutionRequest,
  ExecutionResume,
} from '../agent/execution/execution-backend.port.js';
import { executeOwned } from '../agent/persistence/owned-tanstack-persistence.js';
import { RunLeaseService, type RunLease } from '../agent/persistence/run-lease.js';
import { fromTranscriptRow, toolResultMessageId } from '../agent/persistence/transcript.js';
import { AI_TELEMETRY, type AiTelemetrySink } from '../telemetry/ai-telemetry.js';
import { WebSearchService } from '../web-search/web-search.service.js';
import { SpokenReplyService } from '../voice/spoken-reply.service.js';
import { owedRequests } from '../interbot/owed-requests.js';
import { RunEventWakeupsService } from './run-event-wakeups.service.js';
import type { ProducedTrigger, StatusWriter, SystemMessagePoster } from './chat-run.types.js';

export type ProducerHooks = {
  readonly writeStatus: StatusWriter;
  readonly postSystemMessage: SystemMessagePoster;
  readonly runOpened?: (botId: string, messageId: string) => void;
};

export type ProducerOutcome = ExecutionOutcome & {
  /** True when `send_voice_note` was offered on this turn so voice delivery was handled in-turn. */
  readonly voiceNoteOffered?: boolean;
};

// Delivery renders already prepared results. New integrations must never become
// callable here merely because they were added to a bot's normal catalog.
const DELIVERY_TOOLS = new Set(['present_visual', 'memory_read']);

/**
 * Assembles memory, plugins, tools, and sandbox seats for a leased run, then
 * drives `executeOwned` and disposes run-scoped resources in a `finally` block.
 */
@Injectable()
export class RunProducerService {
  /**
   * Withholds sandbox/browser/delegation tools during Main Bot proactive delivery
   * turns so delivery finishes in 1–2 fast steps without waking containers while
   * retaining `present_visual` for rich handoff previews.
   */
  static filterProactiveDeliveryTools(toolSet: ToolSet): ToolSet {
    const filtered: ToolSet = {};
    for (const [name, definition] of Object.entries(toolSet)) {
      if (!DELIVERY_TOOLS.has(name)) continue;
      filtered[name] = definition;
    }
    return filtered;
  }

  static withoutAskUser(toolSet: ToolSet): ToolSet {
    return Object.fromEntries(Object.entries(toolSet).filter(([name]) => name !== 'ask_user'));
  }

  static withoutHumanOnlyTools(toolSet: ToolSet): ToolSet {
    return Object.fromEntries(
      Object.entries(toolSet).filter(([name]) => name !== 'ask_user' && name !== 'send_voice_note'),
    );
  }

  private readonly memoryBudgetChars = readMemoryBudgetChars(
    process.env['AGENT_MEMORY_BUDGET_CHARS'],
  );
  private readonly leases: RunLeaseService;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(MemoryService) private readonly memories: MemoryService,
    @Inject(RunEventWakeupsService) private readonly wakeups: RunEventWakeupsService,
    @Inject(ToolRegistry) private readonly tools: ToolRegistry,
    @Inject(TurnPlugins) private readonly plugins: TurnPlugins,
    @Inject(SandboxReadinessService) private readonly computers: SandboxReadinessService,
    @Inject(AgentBrowserService) private readonly browsers: AgentBrowserService,
    @Inject(AgentSessionService) private readonly sessions: AgentSessionService,
    @Inject(IdentityService) private readonly identities: IdentityService,
    @Inject(SeatService) private readonly seats: SeatService,
    @Inject(ToolPolicyStateService) private readonly policyState: ToolPolicyStateService,
    @Inject(ToolApprovalHub) private readonly approvalHub: ToolApprovalHub,
    @Inject(AI_TELEMETRY) private readonly telemetry: AiTelemetrySink,
    @Optional() @Inject(SeatControlService) private readonly seatControl?: SeatControlService,
    @Optional() @Inject(TurnConnectors) private readonly connectors?: TurnConnectors,
    @Optional()
    @Inject(WorkspaceFileCaptureService)
    private readonly fileCapture?: WorkspaceFileCaptureService,
    @Optional()
    @Inject(AgentAttachmentService)
    private readonly agentAttachments?: AgentAttachmentService,
    @Optional() @Inject(WebSearchService) private readonly webSearch?: WebSearchService,
    @Optional() @Inject(TurnDecisionService) private readonly turnDecision?: TurnDecisionService,
    @Optional() @Inject(MemoryJobService) private readonly memoryJobs?: MemoryJobService,
    @Optional() @Inject(SpokenReplyService) private readonly spokenReplies?: SpokenReplyService,
  ) {
    this.leases = new RunLeaseService(prisma);
  }

  async execute(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    controller: AbortController,
    logger: StructuredLogger,
    hooks: ProducerHooks,
  ): Promise<ProducerOutcome> {
    const assemblyStart = performance.now();
    const deferTools =
      readDeferredToolsEnabled(process.env['AGENT_DEFERRED_TOOLS']) &&
      trigger.chainId === null &&
      trigger.closing !== true &&
      trigger.proactiveDelivery !== true;
    const canDecide =
      this.turnDecision !== undefined &&
      trigger.chainId === null &&
      trigger.closing !== true &&
      trigger.proactiveDelivery !== true &&
      trigger.resume === undefined &&
      trigger.initiativeId === undefined &&
      trigger.triggerContent.trim() !== '';
    // Run memory selection, turn assembly, and optional decision pass concurrently (D-247).
    const [memory, assembled, decision] = await Promise.all([
      buildMemoryBlock(this.memories, this.memoryBudgetChars, {
        userId: lease.userId,
        botId: bot.id,
        groupId: bot.group?.id ?? null,
        triggerContent:
          trigger.chainId === null &&
          !trigger.proactiveDelivery &&
          !trigger.initiativeId &&
          !trigger.closing
            ? trigger.triggerContent
            : '',
      }).catch((error: unknown): TurnMemory | undefined => {
        logger.warn('turn.memory.unavailable', {
          detail: error instanceof Error ? error.message : 'unknown',
        });
        return undefined;
      }),
      // Assembly binds resumed tool definitions and carries forward earlier file work.
      Promise.all([
        this.readResumedDefinitionNames(lease, bot.id, trigger.parentRunId, trigger.resume),
        this.seedFileTracker(lease, bot, trigger, logger),
      ]).then(([resumeToolNames, fileTracker]) =>
        assembleTurn(
          {
            prisma: this.prisma,
            tools: this.tools,
            plugins: this.plugins,
            connectors: this.connectors,
            webSearch: this.webSearch,
            voiceNotes: this.spokenReplies,
            computers: this.computers,
            browsers: this.browsers,
            sessions: this.sessions,
            identities: this.identities,
            seats: this.seats,
            policyState: this.policyState,
            approvalHub: this.approvalHub,
            seatControl: this.seatControl,
          },
          {
            userId: lease.userId,
            bot,
            threadId: lease.threadId,
            runId: lease.runId,
            trigger: {
              id: trigger.triggerMessageId,
              chainId: trigger.chainId,
              hopCount: trigger.hopCount,
            },
            // Tool attachments claim the tool-result row reserved when the call started.
            attachmentHost: (toolCallId) =>
              this.attachmentHostFor(lease, trigger.parentRunId, toolCallId),
            logger,
            signal: controller.signal,
            lease,
            fileTracker,
            deferTools,
            ...(resumeToolNames.size === 0 ? {} : { resumeToolNames }),
          },
        ),
      ),
      canDecide && this.turnDecision !== undefined
        ? this.turnDecision
            .evaluate({
              userId: lease.userId,
              bot: {
                id: bot.id,
                name: bot.name,
                role: bot.role,
                sandboxId: bot.sandboxId,
              },
              threadId: lease.threadId,
              triggerMessageId: trigger.triggerMessageId,
              triggerContent: trigger.triggerContent,
              signal: controller.signal,
              logger,
            })
            .catch((): TurnDecision | null => null)
        : Promise.resolve(null),
    ]);
    if (decision?.prewarmComputer === true && bot.sandboxId !== null) {
      // High-confidence computer/browser task: wake the sandbox in the background while the model starts.
      void assembled.computer.prewarm().catch(() => undefined);
    }
    const assemblyMs = Math.max(0, Math.round(performance.now() - assemblyStart));
    await this.notePluginsUnavailable(
      bot.id,
      assembled.pluginTools.unavailable,
      logger,
      hooks.postSystemMessage,
    );
    const toolSet =
      trigger.proactiveDelivery === true
        ? RunProducerService.filterProactiveDeliveryTools(assembled.resolvedTools.toolSet)
        : (await this.answersTeammate(lease, trigger))
          ? RunProducerService.withoutHumanOnlyTools(assembled.resolvedTools.toolSet)
          : assembled.resolvedTools.toolSet;
    const instructions =
      memory?.standing == null
        ? assembled.instructions
        : { ...assembled.instructions, memory: memory.standing };
    const request: ExecutionRequest = {
      model: { userId: lease.userId, modelRef: bot.modelId },
      botId: bot.id,
      threadId: lease.threadId,
      runId: lease.runId,
      triggerMessageId: trigger.triggerMessageId,
      chain: { chainId: trigger.chainId, hopCount: trigger.hopCount },
      ...(trigger.initiativeId === undefined ? {} : { initiativeId: trigger.initiativeId }),
      instructions:
        trigger.proactiveDelivery || trigger.closing
          ? { ...instructions, plugins: [], hasWebSearch: false, hasLocalConnectors: false, hasVoiceNote: false }
          : instructions,
      tools: toolSet,
      observationTools: Object.keys(toolSet).filter(
        (name) => assembled.resolvedTools.behaviorOf(name)?.effect === 'read',
      ),
      secretMaskedTools: Object.keys(toolSet).filter(
        (name) => assembled.resolvedTools.behaviorOf(name)?.forbidSecretResolution === true,
      ),
      policy: assembled.policy,
      ...(() => {
        const triggeredMemory =
          decision?.needsMemorySearch === false ? undefined : (memory?.triggered ?? undefined);
        const routingNotes = formatDecisionTailHints(decision?.tailHints ?? []);
        const combinedContext = [triggeredMemory, routingNotes]
          .filter((part): part is string => part !== undefined && part !== '')
          .join('\n\n');
        return combinedContext === '' ? {} : { turnContext: combinedContext };
      })(),
      reasoningEffort: decision?.reasoningEffort ?? readReasoningEffort(bot.reasoningEffort),
      ...(decision?.reasoningEffort != null
        ? { reasoningOverrideSource: 'internal' as const }
        : {}),
      ...(opensWithReply(decision, trigger)
        ? { respondFirst: true, triggerContent: trigger.triggerContent }
        : {}),
      ...(trigger.resume === undefined ? {} : { resume: trigger.resume }),
      ...(trigger.parentRunId === undefined ? {} : { parentRunId: trigger.parentRunId }),
      ...(trigger.continuation === undefined ? {} : { continuation: trigger.continuation }),
      ...(trigger.isFinalContinuation ? { isFinalContinuation: true } : {}),
      // D-259: the closing summary answers in one step and can call nothing.
      ...(trigger.closing === true
        ? { closing: true, maxSteps: 1 }
        : trigger.proactiveDelivery === true
          ? { maxSteps: 4 }
          : {}),
      language: assembled.language,
      bindDelegatedUsage: assembled.bindDelegatedUsage,
      readPlan: assembled.readPlan,
      ...(assembled.readWebSources === undefined
        ? {}
        : { readWebSources: assembled.readWebSources }),
      lazyToolNames: assembled.lazyToolNames,
      ...(readTurnClockEnabled(process.env['AGENT_TURN_CLOCK'])
        ? { turnClock: formatTurnClockNotice(assembled.instructions.person?.timezone) }
        : {}),
      timings: { assemblyMs },
    };
    const ports: ExecutionPorts = {
      signal: controller.signal,
      // `executeOwned` wraps this with the fenced durable event log.
      appendEvent: () => Promise.resolve(),
      checkpoint: () => Promise.resolve(),
      releaseForApproval: async () => {
        // Release browser before computer because the browser runs on top of it.
        await assembled.browser.reset();
        await assembled.computer.release();
      },
      persistUsage: () => Promise.resolve(),
      status: (status) => hooks.writeStatus(bot.id, status),
      openingSaved: (messageId) => hooks.runOpened?.(bot.id, messageId),
    };
    const withheld = assembled.withheld;
    if (withheld.length > 0) {
      logger.warn('turn.plugins.withheld', {
        count: withheld.length,
        tools: withheld.map((refusal) => refusal.name),
        reason: withheld[0]?.reason ?? '',
      });
    }
    let outcome: ExecutionOutcome | undefined;
    let stagedCommitted = false;
    try {
      outcome = await executeOwned({
        prisma: this.prisma,
        leases: this.leases,
        wakeups: this.wakeups,
        lease,
        backend: (persistence) =>
          new TanStackExecutionBackend({
            logger,
            resolveModel: (model) => this.models.resolveText(model.userId, model.modelRef),
            resolveUtility: (userId) => this.models.resolveUtility(userId),
            openPersistence: () => Promise.resolve(persistence),
            loadAttachments: claimedAttachmentLoader(this.attachments),
            loadSenders: this.senderNameLoader(lease.threadId),
            telemetry: this.telemetry,
          }),
        request,
        ports,
      });
      if (trigger.proactiveDelivery === true && outcome.status === 'completed') {
        stagedCommitted = await this.commitProactiveDelivery(lease, trigger);
      }
      const capture = this.fileCapture;
      if (
        outcome.status === 'completed' &&
        capture !== undefined &&
        (assembled.computer.wasRequested() || assembled.fileTracker.hadPriorComputerWork)
      ) {
        try {
          await this.captureCompletedReply(
            capture,
            assembled,
            lease,
            bot,
            trigger,
            controller.signal,
          );
        } catch (error) {
          logger.warn('turn.deliverable_capture.failed', {
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (outcome.status === 'completed' && decision?.triggerImmediateCapture === true) {
        void this.memoryJobs
          ?.scheduleDebouncedCapture(lease.userId, bot.id, 0, { immediate: true })
          .catch(() => undefined);
      }
      const voiceNoteOffered =
        trigger.proactiveDelivery !== true &&
        trigger.closing !== true &&
        Object.prototype.hasOwnProperty.call(toolSet, 'send_voice_note');
      logger.info('turn.complete', { stopReason: outcome.finishReason ?? outcome.status });
      return voiceNoteOffered ? { ...outcome, voiceNoteOffered: true } : outcome;
    } finally {
      if (
        !stagedCommitted &&
        trigger.stagedPrep !== undefined &&
        trigger.stagedPrep.attachments.length > 0
      ) {
        await this.agentAttachments
          ?.discardStaged(lease.userId, trigger.stagedPrep.attachments)
          .catch(() => undefined);
      }
      try {
        // Leave pending interrupts open when parked for approval; Stop settles them on cancel.
        if (outcome?.status === 'interrupted')
          this.approvalHub.forgetRun(lease.userId, lease.runId);
        else await this.approvalHub.finishRun(lease.userId, lease.runId);
      } finally {
        // Intentionally preserve `process_start` background services across explicit cancel / Stop
        // so dev servers and watchers survive user course corrections (D-248); they remain managed
        // via `process_stop` or sandbox teardown.
        await assembled.dispose();
      }
    }
  }

  /**
   * Attaches staged Stage 2 prep deliverables directly onto the Main Bot's
   * visible reply row and updates the `Initiative` ledger before `run.settled`
   * notifies Desktop and Telegram.
   */
  private async commitProactiveDelivery(
    lease: RunLease,
    trigger: ProducedTrigger,
  ): Promise<boolean> {
    const reply = await this.prisma.message.findFirst({
      where: {
        conversationId: lease.threadId,
        conversation: { bot: { userId: lease.userId } },
        runId: lease.runId,
        author: 'BOT',
        content: { not: '' },
      },
      orderBy: { sequence: 'desc' },
      select: { id: true },
    });
    if (reply === null) return false;

    let deliverableIds: readonly string[] = [];
    if (
      trigger.stagedPrep !== undefined &&
      trigger.stagedPrep.attachments.length > 0 &&
      this.agentAttachments !== undefined
    ) {
      const committed = await this.agentAttachments.commitStagedToReply({
        userId: lease.userId,
        replyId: reply.id,
        triggerMessageId: trigger.triggerMessageId,
        publisherBotId: trigger.stagedPrep.publisherBotId,
        goalId: trigger.stagedPrep.goalId,
        staged: trigger.stagedPrep.attachments,
      });
      deliverableIds = committed.deliverableIds;
    }

    if (trigger.initiativeId !== undefined) {
      await this.prisma.initiative.updateMany({
        where: { id: trigger.initiativeId, userId: lease.userId },
        data: {
          mainMessageId: reply.id,
          ...(deliverableIds.length > 0 && { deliverableIds: [...deliverableIds] }),
        },
      });
    }
    return true;
  }

  private async seedFileTracker(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    logger: StructuredLogger,
  ) {
    if (
      this.fileCapture === undefined ||
      (trigger.parentRunId === undefined && trigger.continuation === undefined)
    )
      return undefined;
    try {
      return await seedTurnFileTrackerFromTrigger(this.prisma, {
        userId: lease.userId,
        botId: bot.id,
        groupId: bot.group?.id ?? null,
        threadId: lease.threadId,
        triggerMessageId: trigger.triggerMessageId,
      });
    } catch (error) {
      logger.warn('turn.deliverable_capture.seed_failed', {
        detail: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async captureCompletedReply(
    capture: WorkspaceFileCaptureService,
    assembled: AssembledTurn,
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    signal: AbortSignal,
  ): Promise<void> {
    const { userId, runId, threadId } = lease;
    const tracker = assembled.fileTracker;
    if (signal.aborted) return;
    const reply = await this.prisma.message.findFirst({
      where: {
        conversationId: threadId,
        conversation: { bot: { userId } },
        runId,
        author: 'BOT',
        content: { not: '' },
        NOT: { id: openingMessageId(runId) },
      },
      orderBy: { sequence: 'desc' },
      select: { id: true, content: true },
    });
    if (reply === null || reply.content.trim() === '') return;

    const workspace = { botId: bot.id, groupId: bot.group?.id ?? null };
    const session = async () => {
      await assembled.computer.ensure();
      return this.sessions.restrictedFor(bot.id);
    };
    const candidates = captureCandidates(reply.content, tracker);
    if (candidates.length === 0) return;

    let taskId: string | undefined;
    if (tracker.touchedTaskIds.size === 1) {
      const source = await this.prisma.message.findFirst({
        where: {
          id: trigger.triggerMessageId,
          conversationId: threadId,
          conversation: { bot: { userId } },
        },
        select: { taskId: true },
      });
      if (source?.taskId === null) taskId = tracker.touchedTaskIds.values().next().value;
    }
    await capture.captureImplicit({
      ...workspace,
      userId,
      session,
      candidates,
      tracker,
      signal,
      computerWasRequested: () => assembled.computer.wasRequested() || tracker.hadPriorComputerWork,
      messageId: () => Promise.resolve(reply.id),
      filing: { triggerMessageId: trigger.triggerMessageId, taskId },
    });
  }

  /**
   * Whether this turn's final words go to a teammate. A question to the person
   * would then leave the teammate without an answer, so the bot has to put it
   * in its reply instead.
   */
  private async answersTeammate(lease: RunLease, trigger: ProducedTrigger): Promise<boolean> {
    if (trigger.chainId === null) return false;
    const owed = await owedRequests(
      this.prisma,
      { userId: lease.userId, chainId: trigger.chainId, botId: lease.botId },
      new Set([trigger.triggerMessageId]),
    );
    return owed.length > 0;
  }

  /** Reports unreachable plugins once in the transcript without failing the run. */
  private async notePluginsUnavailable(
    botId: string,
    unavailable: readonly UnavailableServer[],
    logger: StructuredLogger,
    postSystemMessage: SystemMessagePoster,
  ): Promise<void> {
    if (unavailable.length === 0) return;
    const named = unavailable.map((server) => `${server.name} ${server.reason}`);
    const list =
      named.length === 1
        ? named[0]
        : `${named.slice(0, -1).join(', ')} and ${String(named.at(-1))}`;
    const content =
      `${String(list)}, so this reply was written without ${
        unavailable.length === 1 ? 'it' : 'them'
      }. ` + 'Reconnect from the plugin list to bring the tools back.';
    try {
      await postSystemMessage(botId, content);
    } catch (error) {
      logger.warn('turn.plugins.note.failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  /** Resolves current display names of teammate senders scoped to this thread and owner. */
  private senderNameLoader(threadId: string): TeammateNameLoader {
    return async (request, messageIds) => {
      if (messageIds.length === 0) return new Map();
      const rows = await this.prisma.message.findMany({
        where: {
          id: { in: [...messageIds] },
          conversationId: threadId,
          author: 'BOT',
          fromBotId: { not: null },
          NOT: { fromBotId: request.botId },
          conversation: { bot: { id: request.botId, userId: request.model.userId } },
        },
        select: { id: true, fromBotId: true },
      });
      if (rows.length === 0) return new Map();
      const senderIds = [...new Set(rows.flatMap((row) => (row.fromBotId ? [row.fromBotId] : [])))];
      const senders = await this.prisma.bot.findMany({
        where: { id: { in: senderIds }, userId: request.model.userId },
        select: { id: true, name: true },
      });
      const names = new Map(senders.map((sender) => [sender.id, sender.name]));
      return new Map(
        rows.map((row) => [row.id, names.get(row.fromBotId ?? '') ?? REMOVED_BOT_NAME]),
      );
    };
  }

  /**
   * Resolves which tool-result message row a tool attachment claims: the
   * resumed parent call's reserved row if it exists, otherwise this run's row.
   */
  private async attachmentHostFor(
    lease: RunLease,
    parentRunId: string | undefined,
    toolCallId: string,
  ): Promise<string> {
    const own = toolResultMessageId(lease.threadId, lease.runId, toolCallId);
    if (parentRunId === undefined) return own;
    const parent = toolResultMessageId(lease.threadId, parentRunId, toolCallId);
    const stored = await this.prisma.message.findFirst({
      where: { conversationId: lease.threadId, id: { in: [parent, own] } },
      select: { id: true },
    });
    return stored?.id ?? own;
  }

  /**
   * Names any pending tool calls that will run before the next model step —
   * resumed approvals, their sibling calls in a parallel batch, and recovered
   * in-flight calls after a crash — so lazy tools stay eager even if an earlier
   * discovery message was compacted out of history.
   */
  private async readResumedDefinitionNames(
    lease: RunLease,
    botId: string,
    parentRunId: string | undefined,
    resume: readonly ExecutionResume[] | undefined,
  ): Promise<ReadonlySet<string>> {
    const names = new Set<string>();
    if (parentRunId && resume !== undefined && resume.length > 0) {
      const ids = resume.map((entry) => entry.interruptId);
      const rows = await this.prisma.runInterrupt.findMany({
        where: {
          nativeInterruptId: { in: ids },
          userId: lease.userId,
          conversationId: lease.threadId,
          runId: parentRunId,
        },
        select: { payload: true },
      });
      for (const row of rows) {
        if (typeof row.payload !== 'object' || row.payload === null) continue;
        const definitionName = (row.payload as { readonly definitionName?: unknown })
          .definitionName;
        if (typeof definitionName === 'string' && definitionName !== '') {
          names.add(definitionName);
        }
      }
    }

    // Check whether the thread currently ends on an assistant turn with
    // unanswered tool calls (parallel approval sibling or lease crash recovery).
    const recent = await this.prisma.message.findMany({
      where: {
        conversationId: lease.threadId,
        conversation: { botId, bot: { userId: lease.userId } },
      },
      orderBy: { sequence: 'desc' },
      take: 20,
      select: {
        id: true,
        author: true,
        fromBotId: true,
        runId: true,
        parts: true,
        createdAt: true,
        startsTopic: true,
      },
    });
    const answered = new Set<string>();
    for (const row of recent) {
      if (row.startsTopic || row.author === 'USER') break;
      if (row.author === 'SYSTEM') continue;
      if (row.author === 'TOOL') {
        const parsed = fromTranscriptRow(row, botId);
        if (parsed.ok && parsed.value?.role === 'tool' && parsed.value.toolCallId !== undefined) {
          answered.add(parsed.value.toolCallId);
        }
        continue;
      }
      if (row.author === 'BOT' && row.fromBotId === botId) {
        const parsed = fromTranscriptRow(row, botId);
        if (!parsed.ok || parsed.value?.role !== 'assistant') continue;
        for (const call of parsed.value.toolCalls ?? []) {
          if (!answered.has(call.id)) names.add(call.function.name);
        }
        break;
      }
      break;
    }
    return names;
  }
}
