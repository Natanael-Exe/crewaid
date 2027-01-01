import { Inject, Injectable, Optional } from '@nestjs/common';
import { projectPublicSpeech, type ModelErrorCode, type RunSettledOutcome } from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { steeringTargets } from '../agent/persistence/steering-targets.js';
import type { StructuredLogger } from '../logging/structured-logger.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { MessagesService } from '../messages/messages.service.js';
import { openQuestionBots } from '../agent/persistence/open-questions.js';
import { findRequestReply } from '../agent/persistence/request-reply.js';
import { SpokenReplyService } from '../voice/spoken-reply.service.js';
import type { TurnBot } from '../agent/turn-assembly.js';
import { readMaxContinuations, readMaxRunRetries } from '../agent/agent-loop.config.js';
import {
  continuationInstruction,
  noReplySummaryInstruction,
  turnLimitCopy,
  type ContinuationRefusal,
  type TurnLimitStop,
} from '../agent/turn-limits.js';
import { stallNoticeCopy, type StallDetail } from '../agent/execution/stall-guard.js';
import {
  retryContinuationInstruction,
  retryOperatorCopy,
  runRetryDelayMs,
  waitUnlessAborted,
} from '../agent/turn-retry.js';
import { isRetryableModelCode } from '../models/normalize-error.js';
import type { RunLease } from '../agent/persistence/run-lease.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import { MemoryJobService } from '../memory/memory-job.service.js';
import { MemoryReflectService, type ReflectCause } from '../memory/memory-reflect.service.js';
import { triggerEnabled } from '../work/work-trigger.js';
import type { ProducedTrigger, StoredTriggerStarter } from './chat-run.types.js';

/** Bounds how far back a settled run scans for stored messages it folded in. */
const FOLD_WINDOW = 25;

export type SettlementOutcome = {
  readonly status: string;
  readonly stoppedBy?: TurnLimitStop;
  readonly stall?: StallDetail;
  readonly error?: { readonly code: ModelErrorCode; readonly message: string };
  /**
   * True when `send_voice_note` was offered on this turn, so the bot handled
   * voice delivery directly (or reported a failure and asked before sending text)
   * instead of relying on detached post-settlement `replyAloud`.
   */
  readonly voiceNoteOffered?: boolean;
};

/**
 * Handles post-run settlement after a producer releases its lease and seat:
 * spoken-reply handoff, waiting-trigger folding, limit continuations, and
 * bounded retryable-failure handoffs.
 */
@Injectable()
export class RunSettlementService {
  /** `null` means a ceiling stop carries on until the work is done. */
  private readonly maxContinuations = readMaxContinuations(process.env['AGENT_MAX_CONTINUATIONS']);
  /** Failed runs in a row, after transient provider errors, before the work stops. */
  private readonly maxRunRetries = readMaxRunRetries(process.env['AGENT_MAX_RUN_RETRIES']);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(MessagesService) private readonly messages: MessagesService,
    // Optional so test suites that assemble chat services without voice still wire cleanly.
    @Optional() @Inject(SpokenReplyService) private readonly spokenReplies?: SpokenReplyService,
    @Optional() @Inject(PROCESS_POLICY) private readonly policy?: ProcessPolicy,
    @Optional() @Inject(MemoryJobService) private readonly memoryJobs?: MemoryJobService,
    @Optional() @Inject(MemoryReflectService) private readonly reflection?: MemoryReflectService,
  ) {}

  /**
   * Queues a reflection on a run that stopped without finishing. Detached and
   * best effort: learning from a failure must never delay or break settling it.
   */
  private reflectLater(lease: RunLease, cause: ReflectCause): void {
    void this.reflection
      ?.scheduleForRun({ userId: lease.userId, botId: lease.botId, runId: lease.runId, cause })
      .catch(() => undefined);
  }

  /**
   * True whenever durable `PendingWorkTrigger` intents govern Work wake-ups
   * (or when no process policy is injected, failing closed). False only in
   * explicit Redis-free mode where `TaskStartService.wakeForTrigger` posts
   * local Work trigger messages without a `PendingWorkTrigger` row.
   */
  private get durableWorkTriggers(): boolean {
    return this.policy === undefined || this.policy.redisUrl !== null;
  }

  /**
   * Decides what follows a settled run: fold any queued trigger into one new
   * run, carry on past a ceiling (until the work is done, unless the operator
   * bounded it) or a transient provider failure (a few times in a row), or
   * announce the terminal outcome.
   */
  async settle(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    outcome: SettlementOutcome,
    logger: StructuredLogger,
    runStored: StoredTriggerStarter,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const effectivePriorityTriggerId = await this.priorityTriggerForRun(lease);
      if (outcome.status === 'completed') {
        if (outcome.stall !== undefined)
          this.reflectLater(lease, { kind: 'stall', ...outcome.stall });
        // Voice synthesis is started detached, so a waiting trigger starts
        // without waiting on TTS.
        const triggerSpoken = (settledMessageIds: readonly string[]) => {
          this.spokenReplies?.replyAloud({
            userId: lease.userId,
            botId: lease.botId,
            threadId: lease.threadId,
            runId: lease.runId,
            triggerMessageId: trigger.triggerMessageId,
            triggerMessageIds: settledMessageIds,
          });
        };
        // Only a ceiling stop may be carried on; anything else (including stall
        // closing replies) is the final answer and should also speak aloud (D-250).
        const carriesOn = outcome.stoppedBy !== undefined && outcome.stall === undefined;
        if (!carriesOn) {
          const settledIds = await this.announceSettled(lease, trigger, 'completed', logger);
          if (outcome.voiceNoteOffered !== true) triggerSpoken(settledIds);
          if (trigger.chainId === null && trigger.proactiveDelivery !== true) {
            void this.memoryJobs
              ?.scheduleDebouncedCapture(lease.userId, lease.botId)
              .catch(() => undefined);
          }
        }
        if (
          await this.answerWaitingTrigger(
            lease,
            bot,
            trigger.triggerMessageId,
            logger,
            runStored,
            effectivePriorityTriggerId,
          )
        ) {
          // The waiting message took over, so this run's work stops here.
          if (carriesOn) {
            const settledIds = await this.announceSettled(lease, trigger, 'completed', logger);
            triggerSpoken(settledIds);
          }
          return;
        }
        if (outcome.stall !== undefined) {
          // A stall stop already gave the model its closing call; continuing
          // automatically would restart the loop it just broke.
          await this.postSystemMessage(bot.id, stallNoticeCopy(outcome.stall));
          return;
        }
        if (outcome.stoppedBy === undefined) return;
        if (
          !(await this.continueAfterLimit(
            lease,
            bot,
            trigger,
            outcome.stoppedBy,
            logger,
            runStored,
            signal,
          ))
        ) {
          const status = signal?.aborted ? 'stopped' : 'completed';
          const settledIds = await this.announceSettled(lease, trigger, status, logger);
          if (status === 'completed') triggerSpoken(settledIds);
        }
        return;
      }
      // Step-level checkpointing lets a fresh run resume after a transient provider fault.
      if (
        outcome.status === 'failed' &&
        outcome.error !== undefined &&
        isRetryableModelCode(outcome.error.code)
      ) {
        const retried =
          !(await this.answerWaitingTrigger(
            lease,
            bot,
            trigger.triggerMessageId,
            logger,
            runStored,
            effectivePriorityTriggerId,
          )) &&
          (await this.continueAfterRetryableFailure(
            lease,
            bot,
            trigger,
            outcome.error,
            logger,
            runStored,
            signal,
          ));
        if (!retried) {
          await this.announceSettled(
            lease,
            trigger,
            signal?.aborted ? 'stopped' : 'failed',
            logger,
          );
        }
        return;
      }
      // A paused run is answered by its resume, which settles through here.
      if (outcome.status === 'interrupted') return;
      await this.announceSettled(
        lease,
        trigger,
        outcome.status === 'aborted' ? 'stopped' : 'failed',
        logger,
      );
      // Answer queued messages after non-retryable failures and after "Stop and send" aborts
      // so a deferred message is never stranded once the previous run releases its lease.
      if (outcome.status === 'failed' || effectivePriorityTriggerId !== undefined) {
        await this.answerWaitingTrigger(
          lease,
          bot,
          trigger.triggerMessageId,
          logger,
          runStored,
          effectivePriorityTriggerId,
        );
      }
    } catch (error) {
      // A failed handoff must not look like a failed run; the reply is already stored.
      logger.warn('turn.settle.failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  /** Wakes any queued/priority trigger after recovery settles an abandoned or cancelled run. */
  async answerWaitingAfterRecovery(
    lease: RunLease,
    bot: TurnBot,
    triggerMessageId: string,
    logger: StructuredLogger,
    runStored: StoredTriggerStarter,
    priorityTriggerId?: string,
  ): Promise<boolean> {
    try {
      return await this.answerWaitingTrigger(
        lease,
        bot,
        triggerMessageId,
        logger,
        runStored,
        priorityTriggerId,
      );
    } catch (error) {
      logger.warn('turn.recovery.handoff.failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
      return false;
    }
  }

  private async priorityTriggerForRun(lease: RunLease): Promise<string | undefined> {
    if (typeof this.prisma.agentTurn?.findFirst !== 'function') return undefined;
    const row = await this.prisma.agentTurn.findFirst({
      where: {
        id: lease.runId,
        botId: lease.botId,
        conversationId: lease.threadId,
        bot: { userId: lease.userId },
      },
      select: { priorityTriggerId: true },
    });
    return row?.priorityTriggerId ?? undefined;
  }

  async postSystemMessage(botId: string, content: string): Promise<void> {
    const row = await this.messages.createSystemMessage({ botId, content });
    this.events.emitCreated(botId, { ...row, attachments: [] });
  }

  /**
   * Starts one run for the newest unanswered trigger (folding older waiting
   * messages into its history rather than draining one by one).
   */
  private async answerWaitingTrigger(
    lease: RunLease,
    bot: TurnBot,
    triggerMessageId: string,
    logger: StructuredLogger,
    runStored: StoredTriggerStarter,
    priorityTriggerId?: string,
  ): Promise<boolean> {
    // Priority order: explicit "Stop and send" user message -> newest unanswered
    // USER message -> newest unanswered peer BOT message.
    //
    // Only rows stored AFTER this run's trigger are waiting on it. Every
    // user-bodied row keeps `runId: null` forever, so without this bound an
    // older, already-answered message (or one an earlier run folded in)
    // would outrank — and so starve — a peer message that arrived mid-run.
    const anchor = await this.prisma.message.findFirst({
      where: {
        id: triggerMessageId,
        conversationId: lease.threadId,
        conversation: { bot: { id: bot.id, userId: lease.userId } },
      },
      select: { sequence: true },
    });
    const found = await this.prisma.message.findMany({
      where: {
        conversationId: lease.threadId,
        conversation: { bot: { id: bot.id, userId: lease.userId } },
        runId: null,
        ...(anchor === null ? {} : { sequence: { gt: anchor.sequence } }),
        OR: [
          ...(priorityTriggerId === undefined
            ? []
            : [{ id: priorityTriggerId, author: 'USER' as const }]),
          // Steered rows already consumed (`steeredAt != null`) during this run do not spawn a
          // duplicate follow-up turn; late-arriving rows (`steeredAt: null`) are still answered (D-248).
          { author: 'USER', steeredAt: null },
          // Explicit null + negation avoids SQL three-valued NULL pitfalls on this bot's own replies.
          // Durable FYI messages (`expectReply: false`) never wake a deferred turn.
          {
            AND: [
              { author: 'BOT' },
              { expectReply: true },
              { fromBotId: { not: null } },
              { NOT: { fromBotId: bot.id } },
            ],
          },
        ],
      },
      orderBy: { sequence: 'desc' },
      select: {
        id: true,
        author: true,
        content: true,
        chainId: true,
        hopCount: true,
        taskId: true,
      },
    });
    // A trigger deleted mid-run leaves no bound to compare against; fall back
    // to the newest row alone, which is all the old single-row lookup saw.
    const candidates = anchor === null ? found.slice(0, 1) : found;
    const candidateChainIds = [
      ...new Set(
        candidates
          .filter((row) => row.author === 'BOT' && row.chainId !== null)
          .map((row) => row.chainId as string),
      ),
    ];
    let haltedChains = new Set<string>();
    if (candidateChainIds.length > 0) {
      const stopped = await this.prisma.workflowChainState.findMany({
        where: {
          userId: lease.userId,
          chainId: { in: candidateChainIds },
          OR: [
            { status: { in: ['STOPPED', 'CLOSED'] } },
            { status: 'WRAPPING_UP', budgetWrapUp: true },
          ],
        },
        select: { chainId: true },
      });
      haltedChains = new Set(stopped.map((row) => row.chainId));
    }
    const unhalted = candidates.filter(
      (row) =>
        row.id !== triggerMessageId &&
        (row.author !== 'BOT' || row.chainId === null || !haltedChains.has(row.chainId)),
    );
    if (unhalted.length === 0) return false;
    // A row another run already started is not waiting; skip it rather than
    // letting it hide the unclaimed rows behind it.
    const claims = await this.prisma.agentTurn.findMany({
      where: {
        triggerMessageId: { in: unhalted.map((row) => row.id) },
        botId: bot.id,
        bot: { userId: lease.userId },
      },
      select: { triggerMessageId: true },
    });
    const taken = new Set(claims.map((row) => row.triggerMessageId));
    const unclaimed = unhalted.filter((row) => !taken.has(row.id));
    const workRows = unclaimed.filter(
      (row): row is typeof row & { taskId: string } =>
        row.author === 'USER' && typeof row.taskId === 'string',
    );
    const { invalidMessageIds, intents } = await this.resolveEligibleWorkTriggers(
      lease,
      bot.id,
      workRows,
    );
    const eligible = unclaimed.filter((row) => !invalidMessageIds.has(row.id));
    const newest =
      (priorityTriggerId === undefined
        ? undefined
        : eligible.find((row) => row.id === priorityTriggerId)) ??
      eligible.find((row) => row.author === 'USER') ??
      eligible[0] ??
      null;
    if (newest === null) return false;
    const workMeta = intents.get(newest.id);
    logger.info('turn.deferred.answering', {
      triggerMessageId: newest.id,
      ...(priorityTriggerId === newest.id ? { priority: true } : {}),
    });
    // Not awaited because the settling run is the one calling this.
    const started = await runStored(lease.userId, bot, lease.threadId, {
      id: newest.id,
      content: newest.content,
      chainId: newest.chainId,
      hopCount: newest.hopCount,
      ...(workMeta === undefined ? {} : workMeta),
    });
    return started !== null;
  }

  /**
   * Filters stale or revoked Work messages before waiting-trigger selection and
   * attaches the intent key so deferred handoffs share the same run identity as
   * Work recovery.
   */
  private async resolveEligibleWorkTriggers(
    lease: RunLease,
    botId: string,
    workRows: ReadonlyArray<{ readonly id: string; readonly taskId: string }>,
  ): Promise<{
    readonly invalidMessageIds: Set<string>;
    readonly intents: Map<string, { readonly workIntentId: string; readonly workTrigger?: true }>;
  }> {
    const invalidMessageIds = new Set<string>();
    const intents = new Map<
      string,
      { readonly workIntentId: string; readonly workTrigger?: true }
    >();
    if (workRows.length === 0) return { invalidMessageIds, intents };
    const workMessageIds = workRows.map((row) => row.id);
    const workTaskIds = [...new Set(workRows.map((row) => row.taskId))];
    const pendingIntents =
      typeof this.prisma.pendingWorkTrigger?.findMany === 'function'
        ? await this.prisma.pendingWorkTrigger.findMany({
            where: {
              userId: lease.userId,
              assigneeBotId: botId,
              messageId: { in: workMessageIds },
            },
            select: {
              id: true,
              messageId: true,
              actorBotId: true,
              trigger: true,
              dispatchedAt: true,
              task: { select: { userId: true, assigneeBotId: true } },
            },
          })
        : [];
    const hasTaskModel = typeof this.prisma.task?.findMany === 'function';
    const tasks = hasTaskModel
      ? await this.prisma.task.findMany({
          where: { userId: lease.userId, id: { in: workTaskIds } },
          select: { id: true, assigneeBotId: true },
        })
      : [];
    const freshBot =
      pendingIntents.length > 0 && typeof this.prisma.bot?.findFirst === 'function'
        ? await this.prisma.bot.findFirst({
            where: { id: botId, userId: lease.userId },
            select: { workTriggers: true },
          })
        : null;
    const intentByMessageId = new Map<string, (typeof pendingIntents)[number]>();
    for (const intent of pendingIntents) {
      if (intent.messageId !== null) intentByMessageId.set(intent.messageId, intent);
    }
    const noIntentMessageIds = workRows
      .filter((row) => !intentByMessageId.has(row.id))
      .map((row) => row.id);
    const hasTaskEventModel = typeof this.prisma.taskEvent?.findMany === 'function';
    const startedEvents =
      this.durableWorkTriggers && noIntentMessageIds.length > 0 && hasTaskEventModel
        ? await this.prisma.taskEvent.findMany({
            where: {
              userId: lease.userId,
              type: 'STARTED',
              messageId: { in: noIntentMessageIds },
            },
            select: { taskId: true, messageId: true },
          })
        : [];
    const startedTaskByMessageId = new Map<string, string>();
    for (const event of startedEvents) {
      if (event.messageId !== null) startedTaskByMessageId.set(event.messageId, event.taskId);
    }
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    for (const row of workRows) {
      const intent = intentByMessageId.get(row.id);
      if (intent !== undefined) {
        if (
          intent.dispatchedAt !== null ||
          intent.actorBotId === botId ||
          intent.task.userId !== lease.userId ||
          intent.task.assigneeBotId !== botId ||
          freshBot === null ||
          !triggerEnabled(freshBot.workTriggers, intent.trigger)
        ) {
          invalidMessageIds.add(row.id);
        } else {
          intents.set(row.id, { workIntentId: intent.id, workTrigger: true });
        }
        continue;
      }
      if (hasTaskModel) {
        const task = taskById.get(row.taskId);
        if (task === undefined || task.assigneeBotId !== botId) {
          invalidMessageIds.add(row.id);
          continue;
        }
      }
      // In durable mode, an author=USER task message without a PendingWorkTrigger
      // is eligible only when backed by a matching STARTED event.
      if (
        this.durableWorkTriggers &&
        hasTaskEventModel &&
        startedTaskByMessageId.get(row.id) !== row.taskId
      ) {
        invalidMessageIds.add(row.id);
        continue;
      }
      intents.set(row.id, { workIntentId: row.id });
    }
    return { invalidMessageIds, intents };
  }

  /**
   * Announces the run's trigger and any older unanswered messages it folded in.
   * Never throws so a missed notification cannot block a queued handoff.
   */
  private async announceSettled(
    lease: RunLease,
    trigger: ProducedTrigger,
    outcome: RunSettledOutcome,
    logger: StructuredLogger,
  ): Promise<readonly string[]> {
    try {
      const { userId, botId, threadId } = lease;
      const waiting = await this.prisma.message.findMany({
        where: {
          conversationId: threadId,
          conversation: { bot: { id: botId, userId } },
          runId: null,
          OR: [
            { author: 'USER' },
            {
              AND: [{ author: 'BOT' }, { fromBotId: { not: null } }, { NOT: { fromBotId: botId } }],
            },
          ],
        },
        orderBy: { sequence: 'desc' },
        take: FOLD_WINDOW,
        select: { id: true },
      });
      const ids = waiting.map((row) => row.id);
      const start = ids.indexOf(trigger.triggerMessageId);
      const older = start === -1 ? [] : ids.slice(start + 1);
      const claimed = await this.prisma.agentTurn.findMany({
        where: { botId, bot: { userId }, triggerMessageId: { in: older } },
        select: { triggerMessageId: true },
      });
      const taken = new Set(claimed.map((row) => row.triggerMessageId));
      const boundary = older.findIndex((id) => taken.has(id));
      const folded = boundary === -1 ? older : older.slice(0, boundary);
      // A continuation takes the messages steered at the run it resumes (D-248).
      const targets = await this.prisma.$transaction((tx) =>
        steeringTargets(tx, { userId, botId, runId: lease.runId }),
      );
      const steered = await this.prisma.message.findMany({
        where: {
          conversationId: threadId,
          conversation: { bot: { id: botId, userId } },
          steeredByRunId: { in: [...targets] },
          steeredAt: { not: null },
        },
        orderBy: { sequence: 'asc' },
        select: { id: true },
      });
      const settledMessageIds = [
        ...new Set([trigger.triggerMessageId, ...folded, ...steered.map((row) => row.id)]),
      ];
      // Folded messages have no AgentTurn of their own. Save this exact
      // membership so Work recovery never infers it from unrelated timestamps.
      if (folded.length > 0 && typeof this.prisma.pendingWorkTrigger?.updateMany === 'function') {
        await this.prisma.pendingWorkTrigger.updateMany({
          where: { userId, assigneeBotId: botId, dispatchedAt: null, messageId: { in: folded } },
          data: { dispatchedAt: new Date() },
        });
      }
      // D-259: the request's stored reply across all its runs, never its last
      // step — a run cut by its ceiling ends on step text and has no reply.
      const reply = await findRequestReply(
        this.prisma,
        { userId, botId, threadId },
        trigger.triggerMessageId,
      );
      const projectedReply =
        reply?.content === undefined ? null : projectPublicSpeech(reply.content) || null;
      const asking = await openQuestionBots(this.prisma, userId, botId);
      // Not awaited: listeners (the result relay) must never hold a settlement open.
      this.events.emitRunSettled({
        botId,
        threadId,
        runId: lease.runId,
        messageIds: settledMessageIds,
        outcome,
        reply: projectedReply,
        openQuestion: asking.has(botId),
        userId,
      });
      return settledMessageIds;
    } catch (error) {
      logger.warn('turn.settled.announce.failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
      return [trigger.triggerMessageId];
    }
  }

  /**
   * Continues work stopped by a turn ceiling. Unbounded unless the operator
   * set `AGENT_MAX_CONTINUATIONS`; then counted over completed runs for this
   * trigger so provider failures and approval pauses don't use up the cap.
   */
  private async continueAfterLimit(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    stop: TurnLimitStop,
    logger: StructuredLogger,
    runStored: StoredTriggerStarter,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    // The closing summary is the request's last run whatever stopped it.
    if (trigger.closing === true) return false;
    if (await this.isChainHalted(lease.userId, trigger.chainId)) {
      logger.info('turn.continuation.skipped_chain_halted', { chainId: trigger.chainId });
      return false;
    }
    if ((await this.supersededSince(lease)) || signal?.aborted) return false;
    if (this.maxContinuations === 0) {
      logger.info('turn.continuation.disabled', {
        limit: stop.kind,
        setting: 'AGENT_MAX_CONTINUATIONS=0',
      });
      await this.announceLimit(bot.id, stop, { kind: 'disabled' }, logger);
      return this.summarizeStoppedWork(lease, bot, trigger, logger, runStored, signal);
    }
    const completed = await this.completedRunsForTrigger(lease, bot, trigger.triggerMessageId);
    const used = Math.max(0, completed - 1);
    if ((await this.supersededSince(lease)) || signal?.aborted) return false;
    if (this.maxContinuations !== null && used >= this.maxContinuations) {
      logger.info('turn.continuation.exhausted', { limit: stop.kind, continuations: used });
      this.reflectLater(lease, { kind: 'exhausted', limit: stop.kind, continuations: used });
      await this.announceLimit(bot.id, stop, { kind: 'exhausted', continuations: used }, logger);
      return this.summarizeStoppedWork(lease, bot, trigger, logger, runStored, signal);
    }
    logger.info('turn.continuation.started', {
      limit: stop.kind,
      continuation: used + 1,
      ...(this.maxContinuations === null ? {} : { of: this.maxContinuations }),
    });
    const started =
      (await runStored(lease.userId, bot, lease.threadId, {
        id: trigger.triggerMessageId,
        content: trigger.triggerContent,
        chainId: trigger.chainId,
        hopCount: trigger.hopCount,
        continuation: continuationInstruction(stop),
        ...(used + 1 === this.maxContinuations ? { isFinalContinuation: true } : {}),
      })) !== null;
    // It could not start because another run holds the conversation; say so.
    if (!started) {
      logger.info('turn.continuation.deferred', { limit: stop.kind });
      await this.announceLimit(bot.id, stop, { kind: 'busy' }, logger);
    }
    return started;
  }

  /**
   * D-259: a request that stops for good without a reply — carrying on is
   * turned off or used up — ends with one run asking the bot, with no tools,
   * for 1–3 lines on what got done and what is left. It runs under the same
   * trigger, so it is the request's reply and its settlement announces the
   * request. False when it could not start; this settlement then announces.
   * Not on Stop, a stall or a failure: those never reach here.
   */
  private async summarizeStoppedWork(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    logger: StructuredLogger,
    runStored: StoredTriggerStarter,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    const started =
      (await runStored(lease.userId, bot, lease.threadId, {
        id: trigger.triggerMessageId,
        content: trigger.triggerContent,
        chainId: trigger.chainId,
        hopCount: trigger.hopCount,
        continuation: noReplySummaryInstruction(),
        closing: true,
      })) !== null;
    logger.info(started ? 'turn.summary.started' : 'turn.summary.deferred', {});
    return started;
  }

  /** Whether another run of this bot in this thread started after the lease's run. */
  private async supersededSince(lease: RunLease): Promise<boolean> {
    const latest = await this.prisma.agentTurn.findFirst({
      where: {
        botId: lease.botId,
        conversationId: lease.threadId,
        bot: { userId: lease.userId },
      },
      orderBy: { sequence: 'desc' },
      select: { id: true },
    });
    return latest !== null && latest.id !== lease.runId;
  }

  /** A resumed approval or a reclaimed lease has lost the in-memory segment flags. */
  async restoreContinuation(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
  ): Promise<ProducedTrigger> {
    if (this.maxContinuations === null || trigger.closing) return trigger;
    const completed = await this.completedRunsForTrigger(lease, bot, trigger.triggerMessageId);
    if (completed > this.maxContinuations && trigger.resume === undefined) {
      return { ...trigger, closing: true, continuation: noReplySummaryInstruction() };
    }
    return completed >= this.maxContinuations ? { ...trigger, isFinalContinuation: true } : trigger;
  }

  /** Count each segment once, even if several approvals split it into multiple runs. */
  private async completedRunsForTrigger(
    lease: RunLease,
    bot: TurnBot,
    triggerMessageId: string,
  ): Promise<number> {
    return this.prisma.agentTurn.count({
      where: {
        triggerMessageId,
        botId: bot.id,
        conversationId: lease.threadId,
        status: 'completed',
        continuations: { none: {} },
        bot: { userId: lease.userId },
      },
    });
  }

  /**
   * This trigger's failed runs in a row, newest first, the one settling now
   * included. A run that completed — a continuation past a ceiling included —
   * ends the streak, so a long job's retry budget is about the current
   * outage, not every dropped connection since the person last wrote.
   */
  private async consecutiveFailedRuns(
    lease: RunLease,
    bot: TurnBot,
    triggerMessageId: string,
  ): Promise<number> {
    const recent = await this.prisma.agentTurn.findMany({
      where: {
        triggerMessageId,
        botId: bot.id,
        conversationId: lease.threadId,
        bot: { userId: lease.userId },
      },
      orderBy: { sequence: 'desc' },
      take: this.maxRunRetries + 1,
      select: { id: true, status: true },
    });
    if (recent[0]?.id !== lease.runId) return 0;
    const streak = recent.findIndex((run) => run.status !== 'failed');
    return streak === -1 ? recent.length : streak;
  }

  /**
   * Retries a transient provider failure, up to `AGENT_MAX_RUN_RETRIES` failed runs
   * in a row so a provider that stays down cannot loop indefinitely.
   */
  private async continueAfterRetryableFailure(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    error: { readonly code: ModelErrorCode; readonly message: string },
    logger: StructuredLogger,
    runStored: StoredTriggerStarter,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    // A failed closing summary never restarts full-tools work after continuations stopped.
    if (trigger.closing === true) return false;
    if (await this.isChainHalted(lease.userId, trigger.chainId)) {
      logger.info('turn.retry.skipped_chain_halted', { chainId: trigger.chainId });
      return false;
    }
    // The failure settling now is the first of the streak, so it earns retry 1.
    const attempt = await this.consecutiveFailedRuns(lease, bot, trigger.triggerMessageId);
    if (attempt === 0 || (await this.supersededSince(lease)) || signal?.aborted) return false;
    if (attempt > this.maxRunRetries) {
      logger.info('turn.retry.exhausted', { code: error.code, retries: attempt - 1 });
      return false;
    }
    // The run already retried this call inside itself, so the provider has been
    // failing for a while; starting again at once would only fail again. The
    // wait grows with the failures in a row: a run that carried on past a step
    // ceiling is not one of them.
    const delayMs = runRetryDelayMs(attempt);
    await this.postSystemMessage(bot.id, retryOperatorCopy());
    logger.info('turn.retry.scheduled', {
      code: error.code,
      attempt,
      of: this.maxRunRetries,
      delayMs,
    });
    if (!(await waitUnlessAborted(delayMs, signal))) return false;
    // The failed run released the bot, so a message sent while this waited has
    // started a run of its own: that run answers now, not this retry.
    if (await this.supersededSince(lease)) {
      logger.info('turn.retry.superseded', { code: error.code });
      return false;
    }
    if (await this.isChainHalted(lease.userId, trigger.chainId)) {
      logger.info('turn.retry.skipped_chain_halted', { chainId: trigger.chainId });
      return false;
    }
    if (signal?.aborted) return false;
    const started = await runStored(lease.userId, bot, lease.threadId, {
      id: trigger.triggerMessageId,
      content: trigger.triggerContent,
      chainId: trigger.chainId,
      hopCount: trigger.hopCount,
      continuation: retryContinuationInstruction(error.code),
      ...(trigger.isFinalContinuation ? { isFinalContinuation: true } : {}),
    });
    if (started === null) return false;
    logger.info('turn.retry.started', {
      code: error.code,
      attempt,
      of: this.maxRunRetries,
    });
    return true;
  }

  private async isChainHalted(userId: string, chainId: string | null): Promise<boolean> {
    if (chainId === null) return false;
    const state = await this.prisma.workflowChainState.findFirst({
      where: {
        chainId,
        userId,
        OR: [
          { status: { in: ['STOPPED', 'CLOSED'] } },
          { status: 'WRAPPING_UP', budgetWrapUp: true },
        ],
      },
      select: { chainId: true },
    });
    return state !== null;
  }

  private async announceLimit(
    botId: string,
    stop: TurnLimitStop,
    why: ContinuationRefusal,
    logger: StructuredLogger,
  ): Promise<void> {
    try {
      await this.postSystemMessage(botId, turnLimitCopy(stop, why));
    } catch (error) {
      // Failing to store the explanation must not turn a completed run into a failure.
      logger.warn('turn.limit.announce.failed', {
        limit: stop.kind,
        detail: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}
