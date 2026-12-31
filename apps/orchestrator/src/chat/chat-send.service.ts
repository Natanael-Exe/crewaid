import { WorkerDrainService } from '../common/worker-drain.service.js';
import { currentWorker, trackWorkerTask } from '../common/worker-context.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Prisma, type Attachment, type Message, type MessageAuthor } from '@prisma/client';
import {
  ChatForwardedPropsSchema,
  isHiddenOperatorMessage,
  ToolApprovalAnswerSchema,
  type BotStatus,
} from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { TURN_BOT_SELECT, type TurnBot } from '../agent/turn-assembly.js';
import { TanStackTurns, type StoredTrigger } from '../agent/tanstack-turns.js';
import {
  InvalidChatRequestError,
  parseChatRequest,
  type ChatRequestParams,
} from '../agent/execution/chat-request.js';
import type { ExecutionResume } from '../agent/execution/execution-backend.port.js';
import { admitOwnedToolResumeBatch } from '../agent/persistence/owned-resume-admission.js';
import { settleUnansweredToolResultsTx } from '../agent/persistence/owned-tanstack-persistence.js';
import { recordRunDisplay } from '../agent/persistence/run-display-decision.js';
import {
  RunLeaseService,
  RunOwnershipError,
  type RunClaim,
  type RunLease,
} from '../agent/persistence/run-lease.js';
import { toTranscriptRow } from '../agent/persistence/transcript.js';
import { InterruptStoreError } from '../agent/persistence/prisma-interrupt-store.js';
import { RunEventLogError, type RunEventWakeups } from '../agent/persistence/run-event-log.js';
import { failedRunContinuationInstruction } from '../agent/turn-retry.js';
import type { AdmittedTurn, ProducedTrigger } from './chat-run.types.js';
import { ProactiveService } from '../proactive/proactive.service.js';
import { RunEventWakeupsService } from './run-event-wakeups.service.js';
import { RunProducerService } from './run-producer.service.js';
import { RunRecoveryService, type RecoveryHooks } from './run-recovery.service.js';
import { RunSettlementService, type SettlementOutcome } from './run-settlement.service.js';
import { triggerEnabled } from '../work/work-trigger.js';
import { withdrawPendingWorkTriggers } from '../work/work-trigger-withdrawal.js';

export type { AdmittedTurn } from './chat-run.types.js';

/** Id shape a client may propose: 1-64 URL-safe characters. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

type ParsedBody = ChatRequestParams;

function isEmptyState(state: unknown): boolean {
  if (state === undefined || state === null) return true;
  return typeof state === 'object' && !Array.isArray(state) && Object.keys(state).length === 0;
}

/**
 * Admits HTTP and background chat turns, claims per-bot run leases, tracks
 * in-flight producers for immediate Stop cancellation, and delegates execution,
 * post-run settlement, and expired-lease recovery.
 */

/**
 * The result of a call whose approval the user answered by writing instead
 * (D-248). It says only what happened to the call: the user's message is the
 * next row and speaks for itself, so quoting it here would have the model read
 * it twice, once cut short and in the voice of a tool.
 */
export const REDIRECTED_APPROVAL_RESULT =
  'APPROVAL_DECLINED: this call was not run. Instead of answering the approval, the user sent a new message, which follows.';

@Injectable()
export class ChatSendService implements OnModuleInit, OnModuleDestroy {
  private readonly leases: RunLeaseService;
  /**
   * Active runs produced by this worker, keyed by botId (at most one active
   * run per bot). Aborting here reaches the model immediately without a DB
   * round trip; durable `cancelRequested` fences other workers at heartbeat.
   */
  private readonly producing = new Map<
    string,
    {
      readonly userId: string;
      readonly runId: string;
      readonly controller: AbortController;
      /** Resolves once this producer has settled its run. */
      settled: Promise<void>;
    }
  >();
  private unsubscribeCancel: (() => void) | undefined;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(RunProducerService) private readonly producer: RunProducerService,
    @Inject(RunSettlementService) private readonly settlement: RunSettlementService,
    @Inject(RunRecoveryService) private readonly recovery: RunRecoveryService,
    @Optional() @Inject(RunEventWakeupsService) private readonly wakeups?: RunEventWakeups,
    @Optional() @Inject(ProactiveService) private readonly proactive?: ProactiveService,
    @Optional() @Inject(WorkerDrainService) private readonly drain?: WorkerDrainService,
    @Optional() @Inject(PROCESS_POLICY) private readonly policy?: ProcessPolicy,
  ) {
    this.leases = new RunLeaseService(prisma);
  }

  /**
   * True when durable `PendingWorkTrigger` intents govern Work wake-ups (or
   * when no process policy is injected, failing closed). False only in explicit
   * Redis-free mode where `TaskStartService.wakeForTrigger` posts local Work
   * trigger messages without a `PendingWorkTrigger` row.
   */
  private get durableWorkTriggers(): boolean {
    return this.policy === undefined || this.policy.redisUrl !== null;
  }

  /** Register after imports initialize so background callers can reach this producer. */
  onModuleInit(): void {
    this.turns.use(this);
    this.unsubscribeCancel = this.wakeups?.onCancel((signal) => {
      const live = this.producing.get(signal.botId);
      if (live === undefined || live.userId !== signal.userId) return;
      if (signal.targetRunId !== undefined && live.runId !== signal.targetRunId) return;
      live.controller.abort();
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.unsubscribeCancel?.();
    this.unsubscribeCancel = undefined;
    await this.recovery.stop();
  }

  /** Parsed through the execution seam so the wire contract stays single-sourced. */
  async parse(body: unknown): Promise<ParsedBody> {
    try {
      return await parseChatRequest(body);
    } catch (error) {
      if (error instanceof InvalidChatRequestError)
        throw new BadRequestException({ code: 'INVALID_RUN_AGENT_INPUT' });
      throw error;
    }
  }

  /**
   * Checks whether `admit` would refuse a new message with `THREAD_AWAITING_APPROVAL`
   * before callers pay to download or transcribe media.
   */
  async awaitingApproval(userId: string, botId: string, threadId: string): Promise<boolean> {
    return (await this.liveState(userId, botId, threadId)).pendingInterrupts > 0;
  }

  async admit(userId: string, botId: string, params: ParsedBody): Promise<AdmittedTurn> {
    const admitStart = performance.now();
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: TURN_BOT_SELECT,
    });
    if (bot?.conversation == null) throw new NotFoundException();
    const threadId = bot.conversation.id;
    if (params.threadId !== threadId) throw new NotFoundException();
    if (!CLIENT_ID.test(params.runId)) throw new BadRequestException({ code: 'INVALID_RUN_ID' });

    const forwarded = ChatForwardedPropsSchema.safeParse(params.forwardedProps);
    if (!forwarded.success) throw new BadRequestException({ code: 'FORWARDED_PROPS_NOT_ALLOWED' });
    // Refuse client-declared tools and context explicitly rather than silently ignoring them.
    if (params.tools.length > 0 || params.aguiContext.length > 0)
      throw new BadRequestException({ code: 'CLIENT_TOOLS_NOT_ACCEPTED' });
    // Stock clients always send `state: {}`; reject only non-empty client state.
    if (!isEmptyState(params.state))
      throw new BadRequestException({ code: 'CLIENT_STATE_NOT_ACCEPTED' });

    const resume = this.resumeBatch(params);
    const continueRunId = forwarded.data.continueRunId;
    if (continueRunId !== undefined) {
      // A continue names the failed run and nothing else rides with it.
      if (
        params.messages.length > 0 ||
        resume !== undefined ||
        (forwarded.data.attachmentIds?.length ?? 0) > 0 ||
        forwarded.data.interruptRunId !== undefined
      )
        throw new BadRequestException({ code: 'CONTINUE_TAKES_NOTHING_ELSE' });
      return this.continueFailedRun(userId, bot, threadId, params.runId, continueRunId);
    }
    const incoming = params.messages.filter((message) => 'role' in message && 'id' in message);
    const storedIds = await this.storedIds(
      threadId,
      incoming.flatMap((message) => (typeof message.id === 'string' ? [message.id] : [])),
    );
    // Drop already-stored ids so client history cannot rewrite or truncate the server thread.
    const fresh = incoming.filter(
      (message) => typeof message.id === 'string' && !storedIds.has(message.id),
    );
    if (fresh.some((message) => message.role !== 'user'))
      throw new BadRequestException({ code: 'ONLY_USER_MESSAGES_ACCEPTED' });
    if (fresh.length > 1) throw new BadRequestException({ code: 'ONE_TRIGGER_PER_RUN' });
    let trigger = fresh[0];
    let alreadyStored = false;
    // Idempotent retry: if the client re-sent the exact same user message id
    // (after a reconnect or a TARGET_RUN_CHANGED retry), reuse that row rather
    // than rejecting with NOTHING_TO_RUN or duplicating the message.
    if (trigger === undefined && resume === undefined) {
      const candidate = [...incoming]
        .reverse()
        .find((message) => typeof message.id === 'string' && storedIds.has(message.id));
      if (
        candidate !== undefined &&
        candidate.role === 'user' &&
        typeof candidate.id === 'string'
      ) {
        const storedRow = await this.prisma.message.findFirst({
          where: {
            id: candidate.id,
            conversationId: threadId,
            author: 'USER',
            conversation: { bot: { id: botId, userId } },
          },
          select: { id: true, content: true, steeredByRunId: true, steeredAt: true },
        });
        if (storedRow !== null) {
          const existingRun = await this.prisma.agentTurn.findFirst({
            where: {
              conversationId: threadId,
              triggerMessageId: storedRow.id,
              botId,
              bot: { userId },
            },
            orderBy: { sequence: 'desc' },
            select: { id: true },
          });
          if (existingRun !== null) {
            return { kind: 'joined', runId: existingRun.id };
          }
          if (storedRow.steeredByRunId !== null && storedRow.steeredAt !== null) {
            return {
              kind: 'steered',
              messageId: storedRow.id,
              targetRunId: storedRow.steeredByRunId,
            };
          }
          trigger = candidate;
          alreadyStored = true;
        }
      }
    }
    if (trigger === undefined && resume === undefined)
      throw new BadRequestException({ code: 'NOTHING_TO_RUN' });
    if (trigger !== undefined && resume !== undefined)
      throw new BadRequestException({ code: 'ANSWER_OR_ASK_NOT_BOTH' });

    if (resume !== undefined) return this.resumeRun(userId, bot, threadId, params, resume);

    const id = String(trigger?.id ?? '');
    if (!CLIENT_ID.test(id)) throw new BadRequestException({ code: 'INVALID_MESSAGE_ID' });
    // This route admits text content only; attachments travel via `attachmentIds`.
    const body: unknown = trigger === undefined ? '' : Reflect.get(trigger, 'content');
    if (typeof body !== 'string') throw new BadRequestException({ code: 'TEXT_CONTENT_ONLY' });
    const content = body;
    const attachmentIds = forwarded.data.attachmentIds ?? [];
    if (content.trim() === '' && attachmentIds.length === 0)
      throw new BadRequestException({ code: 'EMPTY_MESSAGE' });

    const interruptRunId = forwarded.data.interruptRunId;
    const row = alreadyStored
      ? null
      : toTranscriptRow({ id, role: 'user', content }, { threadBotId: botId, runId: null });
    if (row !== null && !row.ok) throw new BadRequestException({ code: 'INVALID_MESSAGE' });

    // Lock Bot -> Conversation once so live-state check, approval-text steering,
    // message persistence, soft-steering / priority tagging, and run claim execute
    // atomically without a TOCTOU window.
    type ResolvedInterruptNotice = {
      readonly runId: string;
      readonly interruptId: string;
      readonly reason: string;
    };
    let admitted:
      | {
          readonly kind: 'deferred';
          readonly stored: (Message & { attachments: Attachment[] }) | null;
          readonly cancelTargetRunId?: string;
        }
      | {
          readonly kind: 'steered';
          readonly messageId: string;
          readonly targetRunId: string;
          readonly stored: (Message & { attachments: Attachment[] }) | null;
        }
      | {
          readonly kind: 'joined';
          readonly runId: string;
          readonly stored: (Message & { attachments: Attachment[] }) | null;
        }
      | {
          readonly kind: 'claimed';
          readonly lease: RunLease;
          readonly stored: (Message & { attachments: Attachment[] }) | null;
          readonly resolvedInterrupts?: readonly ResolvedInterruptNotice[];
        };
    try {
      admitted = await this.prisma.$transaction(async (tx) => {
        const bots = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "Bot" WHERE id = ${botId} AND "userId" = ${userId} FOR UPDATE`;
        if (bots.length !== 1) throw new NotFoundException();
        const threads = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT c.id FROM "Conversation" c JOIN "Bot" b ON b.id = c."botId"
          WHERE c.id = ${threadId} AND b.id = ${botId} AND b."userId" = ${userId} FOR UPDATE OF c`;
        if (threads.length !== 1) throw new NotFoundException();

        const running = await tx.agentTurn.findFirst({
          where: { botId, conversationId: threadId, status: 'running', bot: { userId } },
          select: { id: true },
        });
        const pendingInterrupts = await tx.runInterrupt.findMany({
          where: {
            conversationId: threadId,
            userId,
            status: 'pending',
            run: { botId, bot: { userId } },
          },
          select: { id: true, runId: true },
        });
        if (pendingInterrupts.length > 0 && running !== null)
          throw new ConflictException({ code: 'THREAD_AWAITING_APPROVAL' });
        if (interruptRunId !== undefined && running !== null && running.id !== interruptRunId) {
          throw new ConflictException({
            code: 'TARGET_RUN_CHANGED',
            activeRunId: running.id,
          });
        }

        let resolvedInterrupts: readonly ResolvedInterruptNotice[] | undefined;
        if (pendingInterrupts.length > 0) {
          // Approval-text steering (D-248): sending a chat message while parked on approval
          // declines pending interrupts with the user's guidance, settles unanswered tool calls
          // BEFORE inserting the new USER row (preserving strict provider sequence order),
          // closes the parked run(s), and immediately starts a new turn.
          const rawGuidance = content.trim();
          const guidance =
            rawGuidance === ''
              ? 'User sent new instructions.'
              : rawGuidance.length > 500
                ? `${rawGuidance.slice(0, 497)}...`
                : rawGuidance;
          const now = new Date();
          const parkedRunIds = [...new Set(pendingInterrupts.map((entry) => entry.runId))];
          const primaryParkedRunId = parkedRunIds[0]!;
          await tx.runInterrupt.updateMany({
            where: {
              runId: { in: parkedRunIds },
              conversationId: threadId,
              userId,
              status: 'pending',
              run: { botId, bot: { userId } },
            },
            data: { status: 'cancelled', resolvedAt: now },
          });
          await tx.runInterrupt.updateMany({
            where: {
              runId: { in: parkedRunIds },
              conversationId: threadId,
              userId,
              nativeInterruptId: { not: null },
              nativeStatus: 'pending',
              run: { botId, bot: { userId } },
            },
            data: { nativeStatus: 'cancelled', nativeResolvedAt: now },
          });
          await settleUnansweredToolResultsTx(
            tx,
            { userId, botId, threadId },
            parkedRunIds,
            primaryParkedRunId,
            'aborted',
            REDIRECTED_APPROVAL_RESULT,
          );
          await tx.agentTurn.updateMany({
            where: { id: { in: parkedRunIds }, botId, status: 'interrupted', bot: { userId } },
            data: {
              status: 'aborted',
              endedAt: now,
              activeKey: null,
              workerId: null,
              leaseExpiresAt: null,
            },
          });
          for (const parkedRunId of parkedRunIds) {
            await recordRunDisplay(tx, { userId, botId, threadId, runId: parkedRunId }, 'aborted');
          }
          resolvedInterrupts = pendingInterrupts.map((entry) => ({
            runId: entry.runId,
            interruptId: entry.id,
            reason: guidance,
          }));
        }

        const isStopAndSend =
          running !== null && interruptRunId !== undefined && running.id === interruptRunId;
        const steeredTargetRunId = running !== null && !isStopAndSend ? running.id : null;

        let stored: (Message & { attachments: Attachment[] }) | null = null;
        if (row !== null && row.ok) {
          let claimedAttachments: Attachment[] = [];
          if (attachmentIds.length > 0) {
            claimedAttachments = await tx.attachment.findMany({
              where: {
                id: { in: [...attachmentIds] },
                messageId: null,
                deliverable: null,
                ownerId: userId,
              },
            });
            if (claimedAttachments.length !== attachmentIds.length) throw new NotFoundException();
          }
          const message = await tx.message.create({
            data: {
              conversationId: threadId,
              ...row.value,
              ...(steeredTargetRunId === null ? {} : { steeredByRunId: steeredTargetRunId }),
            },
          });
          if (attachmentIds.length > 0) {
            await tx.attachment.updateMany({
              where: {
                id: { in: [...attachmentIds] },
                ownerId: userId,
                messageId: null,
                deliverable: null,
              },
              data: { messageId: id },
            });
          }
          stored = {
            ...message,
            attachments: claimedAttachments.map((attachment) => ({
              ...attachment,
              messageId: message.id,
            })),
          };
        } else if (alreadyStored && steeredTargetRunId !== null) {
          await tx.message.updateMany({
            where: {
              id,
              conversationId: threadId,
              author: 'USER',
              steeredAt: null,
              conversation: { bot: { id: botId, userId } },
            },
            data: { steeredByRunId: steeredTargetRunId },
          });
        }

        if (running !== null) {
          if (isStopAndSend) {
            await tx.agentTurn.updateMany({
              where: { id: running.id, botId, status: 'running', bot: { userId } },
              data: { priorityTriggerId: id, cancelRequested: true },
            });
            return {
              kind: 'deferred' as const,
              stored,
              cancelTargetRunId: running.id,
            };
          }
          return {
            kind: 'steered' as const,
            messageId: id,
            targetRunId: running.id,
            stored,
          };
        }

        const claimed = await this.leases.claimInTx(tx, {
          userId,
          botId,
          threadId,
          runId: params.runId,
          triggerMessageId: id,
        });
        if (claimed.kind === 'joined') {
          return { kind: 'joined' as const, runId: params.runId, stored };
        }
        return {
          kind: 'claimed' as const,
          lease: claimed.lease,
          stored,
          ...(resolvedInterrupts === undefined ? {} : { resolvedInterrupts }),
        };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException({ code: 'MESSAGE_ID_TAKEN' });
      }
      throw this.ownershipFailure(error);
    }

    if (admitted.kind === 'claimed' && admitted.resolvedInterrupts !== undefined) {
      for (const resolved of admitted.resolvedInterrupts) {
        this.events.emitApprovalResolved(botId, {
          turnId: resolved.runId,
          toolCallId: resolved.interruptId,
          approved: false,
          reason: resolved.reason,
        });
      }
    }
    if (admitted.stored !== null) {
      this.events.emitCreated(botId, admitted.stored);
      if (bot.kind === 'MAIN' && !isHiddenOperatorMessage('USER', content)) {
        trackWorkerTask(
          botId,
          this.proactive?.noteUserReplyToMain(userId).catch(() => undefined),
        );
      }
    }
    if (admitted.kind === 'steered') {
      return { kind: 'steered', messageId: admitted.messageId, targetRunId: admitted.targetRunId };
    }
    if (admitted.kind === 'deferred') {
      if (admitted.cancelTargetRunId !== undefined) {
        this.cancelTargetRun(userId, botId, admitted.cancelTargetRunId);
      }
      return { kind: 'deferred' };
    }
    if (admitted.kind === 'joined') return { kind: 'joined', runId: admitted.runId };
    this.logger.info('turn.admitted', {
      runId: admitted.lease.runId,
      botId,
      admissionMs: Math.max(0, Math.round(performance.now() - admitStart)),
    });
    void this.start(admitted.lease, bot, {
      triggerMessageId: id,
      triggerContent: content,
      chainId: null,
      hopCount: 0,
    });
    return { kind: 'started', runId: admitted.lease.runId };
  }

  /**
   * Starts a run for an already-stored background trigger and resolves once it
   * settles, or immediately if a live run/approval leaves the trigger deferred.
   */
  async startStored(userId: string, botId: string, trigger: StoredTrigger): Promise<void> {
    const started = await this.launchStored(userId, botId, trigger);
    await started?.settled;
  }

  /**
   * Admits and launches a stored trigger without awaiting run settlement (D-250)
   * so background delivery workers never block on multi-minute LLM runs.
   */
  async dispatchStored(userId: string, botId: string, trigger: StoredTrigger): Promise<void> {
    const started = await this.launchStored(userId, botId, trigger);
    if (started !== null) {
      void started.settled.catch((error: unknown) => {
        this.logger.warn('turn.dispatched.settled_failed', {
          botId,
          triggerMessageId: trigger.id,
          detail: error instanceof Error ? error.message : 'unknown',
        });
      });
    }
  }

  private async launchStored(
    userId: string,
    botId: string,
    trigger: StoredTrigger,
  ): Promise<{ readonly settled: Promise<void> } | null> {
    if (trigger.chainId !== null) {
      const chain = await this.prisma.workflowChainState.findFirst({
        where: { chainId: trigger.chainId, userId },
        select: { status: true, budgetWrapUp: true },
      });
      const cannotStart =
        chain?.status === 'CLOSED' || (chain?.status === 'WRAPPING_UP' && chain.budgetWrapUp);
      if (chain?.status === 'STOPPED' || (cannotStart && trigger.workflowCloseout !== true)) {
        this.logger.info('turn.chain.stopped', {
          botId,
          chainId: trigger.chainId,
          status: chain.status,
        });
        return null;
      }
    }
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: TURN_BOT_SELECT,
    });
    if (bot?.conversation == null) return null;
    return this.runStored(userId, bot, bot.conversation.id, trigger);
  }

  /**
   * Immediately aborts an in-process run for this bot and asynchronously marks
   * durable cancel intent and clears parked interrupts.
   */
  cancel(userId: string, botId: string): boolean {
    const live = this.producing.get(botId);
    const stopped = live !== undefined && live.userId === userId;
    if (stopped) live.controller.abort();
    this.wakeups?.publishCancel({ userId, botId });
    trackWorkerTask(
      botId,
      this.recordCancel(userId, botId, stopped ? live : undefined).catch((error: unknown) => {
        this.logger.warn('chat.cancel.failed', {
          botId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }),
    );
    return stopped;
  }

  /**
   * Cancels ONLY the specifically targeted run (used by "Stop and send" and
   * chain-scoped "Stop workflow"). Never aborts or marks cancelRequested on
   * any unrelated run.
   */
  cancelRun(userId: string, botId: string, targetRunId: string): boolean {
    const live = this.producing.get(botId);
    const matched = live !== undefined && live.userId === userId && live.runId === targetRunId;
    if (matched) live.controller.abort();
    this.wakeups?.publishCancel({ userId, botId, targetRunId });
    trackWorkerTask(
      targetRunId,
      this.recordCancel(userId, botId, matched ? live : undefined, targetRunId).catch(
        (error: unknown) => {
          this.logger.warn('chat.cancel.target.failed', {
            botId,
            runId: targetRunId,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        },
      ),
    );
    return matched;
  }

  private cancelTargetRun(userId: string, botId: string, targetRunId: string): void {
    this.cancelRun(userId, botId, targetRunId);
  }

  /**
   * Synchronously aborts all in-process runs owned by `userId` and broadcasts
   * cross-worker cancel signals without issuing DB writes (used after account
   * reset/deletion has already removed the bot rows).
   */
  abortUserRuns(userId: string, botIds: readonly string[] = []): number {
    const cancelled = new Set<string>();
    for (const [botId, live] of this.producing.entries()) {
      if (live.userId !== userId) continue;
      live.controller.abort();
      cancelled.add(botId);
    }
    for (const botId of new Set([...cancelled, ...botIds])) {
      this.wakeups?.publishCancel({ userId, botId });
    }
    return cancelled.size;
  }

  async startRecovery(): Promise<void> {
    await this.recovery.startRecovery(this.recoveryHooks());
  }

  recoverAbandonedRuns(): Promise<void> {
    return this.recovery.recoverAbandonedRuns(this.recoveryHooks());
  }

  /** Claims and starts a stored trigger, returning null if deferred to another run. */
  private async runStored(
    userId: string,
    bot: TurnBot,
    threadId: string,
    trigger: StoredTrigger & {
      readonly continuation?: string;
      readonly isFinalContinuation?: true;
      readonly closing?: true;
    },
  ): Promise<{ readonly settled: Promise<void> } | null> {
    const logger = this.logger.child({
      botId: bot.id,
      conversationId: threadId,
      chainId: trigger.chainId,
    });
    const live = await this.liveState(userId, bot.id, threadId);
    if (live.runningRunId !== null || live.pendingInterrupts > 0) {
      logger.info('turn.deferred', { activeTurnId: live.runningRunId });
      return null;
    }
    let claimed;
    try {
      claimed = await this.claimStored(userId, bot.id, threadId, trigger);
    } catch (error) {
      // Lost race between check and claim: leave stored for the winning run to answer.
      if (error instanceof RunOwnershipError || error instanceof ConflictException) {
        logger.info('turn.deferred.contended', {
          detail: error instanceof RunOwnershipError ? error.code : 'conflict',
        });
        return null;
      }
      throw error;
    }
    if (claimed === null || claimed.kind === 'joined') return null;
    const settled = this.start(claimed.lease, bot, {
      triggerMessageId: trigger.id,
      triggerContent: trigger.content,
      chainId: trigger.chainId,
      hopCount: trigger.hopCount,
      ...(trigger.continuation === undefined ? {} : { continuation: trigger.continuation }),
      ...(trigger.isFinalContinuation ? { isFinalContinuation: true } : {}),
      ...(trigger.closing === true ? { closing: true } : {}),
      ...(trigger.initiativeId === undefined ? {} : { initiativeId: trigger.initiativeId }),
      ...(trigger.proactiveDelivery === true ? { proactiveDelivery: true } : {}),
      ...(trigger.stagedPrep === undefined ? {} : { stagedPrep: trigger.stagedPrep }),
    });
    return { settled };
  }

  private async recordCancel(
    userId: string,
    botId: string,
    aborted: { readonly runId: string; readonly settled: Promise<void> } | undefined,
    targetRunId?: string,
  ): Promise<void> {
    await this.prisma.agentTurn.updateMany({
      where: {
        ...(targetRunId === undefined ? {} : { id: targetRunId }),
        botId,
        status: 'running',
        bot: { userId },
      },
      data: { cancelRequested: true },
    });
    let abortedPreModelRunId: string | undefined;
    if (aborted !== undefined) {
      await aborted.settled.catch(() => undefined);
      // An abort before the first model call can leave this run `running` with no
      // producer left to close it; scope strictly to the aborted run id.
      const closed = await this.prisma.agentTurn.updateMany({
        where: { id: aborted.runId, botId, status: 'running', bot: { userId } },
        data: {
          status: 'aborted',
          endedAt: new Date(),
          activeKey: null,
          workerId: null,
          leaseExpiresAt: null,
        },
      });
      if (closed.count === 1) abortedPreModelRunId = aborted.runId;
    }
    // Cancel pending interrupts on aborted or parked runs that no longer have a producer.
    // An aborted run counts only while something of it is still open: a bot keeps
    // every run it was ever stopped in, and all but the last few are long settled.
    const settled = await this.prisma.agentTurn.findMany({
      where: {
        botId,
        bot: { userId },
        continuations: { none: { status: 'running' } },
        AND: [
          {
            OR: [
              { status: 'interrupted' },
              {
                status: 'aborted',
                interrupts: { some: { OR: [{ status: 'pending' }, { nativeStatus: 'pending' }] } },
              },
              ...(abortedPreModelRunId === undefined ? [] : [{ id: abortedPreModelRunId }]),
            ],
          },
          // A targeted cancel closes that run and the parked one it was
          // resuming. Whatever else the bot is waiting on was not asked about.
          targetRunId === undefined
            ? {}
            : { OR: [{ id: targetRunId }, { continuations: { some: { id: targetRunId } } }] },
        ],
      },
      select: { id: true, conversationId: true, status: true },
    });
    if (settled.length === 0) return;
    const ids = settled.map((run) => run.id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.runInterrupt.updateMany({
        where: { runId: { in: ids }, userId, status: 'pending' },
        data: { status: 'cancelled', resolvedAt: now },
      });
      await tx.runInterrupt.updateMany({
        where: {
          runId: { in: ids },
          userId,
          nativeInterruptId: { not: null },
          nativeStatus: 'pending',
        },
        data: { nativeStatus: 'cancelled', nativeResolvedAt: now },
      });
      for (const run of settled) {
        if (run.status !== 'interrupted') continue;
        await settleUnansweredToolResultsTx(
          tx,
          { userId, botId, threadId: run.conversationId },
          [run.id],
          run.id,
          'aborted',
        );
      }
      await tx.agentTurn.updateMany({
        where: { id: { in: ids }, botId, status: 'interrupted', bot: { userId } },
        data: {
          status: 'aborted',
          endedAt: now,
          activeKey: null,
          workerId: null,
          leaseExpiresAt: null,
        },
      });
      for (const run of settled) {
        if (run.status === 'interrupted' || run.id === abortedPreModelRunId) {
          await recordRunDisplay(
            tx,
            { userId, botId, threadId: run.conversationId, runId: run.id },
            'aborted',
          );
        }
      }
    });
    // After a Stop and send, the next run is already working by now.
    const working = await this.prisma.agentTurn.count({
      where: { botId, status: 'running', bot: { userId } },
    });
    if (working === 0) await this.writeStatus(botId, 'IDLE');
  }

  /** Returns which candidate message ids are already stored on this thread. */
  private async storedIds(threadId: string, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.message.findMany({
      where: { conversationId: threadId, id: { in: [...ids] } },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  }

  private async liveState(
    userId: string,
    botId: string,
    threadId: string,
  ): Promise<{ readonly runningRunId: string | null; readonly pendingInterrupts: number }> {
    const running = await this.prisma.agentTurn.findFirst({
      where: { botId, conversationId: threadId, status: 'running', bot: { userId } },
      select: { id: true },
    });
    const pendingInterrupts = await this.prisma.runInterrupt.count({
      where: {
        conversationId: threadId,
        userId,
        status: 'pending',
        run: { botId, bot: { userId } },
      },
    });
    return { runningRunId: running?.id ?? null, pendingInterrupts };
  }

  private async claim(
    userId: string,
    botId: string,
    threadId: string,
    runId: string,
    triggerMessageId: string,
  ) {
    try {
      return await this.leases.claim({ userId, botId, threadId, runId, triggerMessageId });
    } catch (error) {
      throw this.ownershipFailure(error);
    }
  }

  /**
   * Claims a stored trigger atomically. Work triggers and Start briefs are
   * fenced inside the same transaction as the lease claim so concurrent
   * reassignment, revocation, or recovery passes cannot start a stale or
   * duplicate turn.
   */
  private async claimStored(
    userId: string,
    botId: string,
    threadId: string,
    trigger: StoredTrigger & {
      readonly continuation?: string;
      readonly isFinalContinuation?: true;
      readonly closing?: true;
    },
  ): Promise<RunClaim | null> {
    if (trigger.continuation !== undefined || trigger.closing === true) {
      return this.claim(userId, botId, threadId, ChatSendService.nextRunId(), trigger.id);
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const workMessage = await tx.message.findFirst({
          where: {
            id: trigger.id,
            conversationId: threadId,
            conversation: { bot: { id: botId, userId } },
          },
          select: { author: true, taskId: true },
        });
        const isWork =
          trigger.workIntentId !== undefined ||
          trigger.workTrigger === true ||
          (workMessage?.author === 'USER' && workMessage.taskId !== null);
        if (!isWork) {
          return this.leases.claimInTx(tx, {
            userId,
            botId,
            threadId,
            runId: ChatSendService.nextRunId(),
            triggerMessageId: trigger.id,
          });
        }
        return this.claimWorkInTx(tx, userId, botId, threadId, trigger, workMessage);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException({ code: 'RUN_BUSY' });
      }
      throw this.ownershipFailure(error);
    }
  }

  private async claimWorkInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    botId: string,
    threadId: string,
    trigger: StoredTrigger,
    workMessage: { readonly author: MessageAuthor; readonly taskId: string | null } | null,
  ): Promise<RunClaim | null> {
    // Follow the global lock order: Task -> PendingWorkTrigger -> Bot -> Conversation -> AgentTurn.
    // This serializes with TasksService and deliverWorkTrigger without deadlock.
    const messageTaskId = workMessage?.taskId ?? null;
    const intentId = trigger.workIntentId ?? null;
    await tx.$executeRaw`SELECT 1 FROM "Task"
      WHERE "userId" = ${userId} AND id = COALESCE(
        ${messageTaskId}::text,
        (SELECT "taskId" FROM "PendingWorkTrigger" WHERE id = ${intentId}::text AND "userId" = ${userId})
      )
      FOR UPDATE`;
    await tx.$executeRaw`SELECT 1 FROM "PendingWorkTrigger"
      WHERE "userId" = ${userId} AND ("messageId" = ${trigger.id} OR (${intentId}::text IS NOT NULL AND id = ${intentId}::text))
      FOR UPDATE`;
    const botRows = await tx.$queryRaw<Array<{ id: string; workTriggers: unknown }>>`
      SELECT id, "workTriggers" FROM "Bot" WHERE id = ${botId} AND "userId" = ${userId} FOR UPDATE`;
    const botRow = botRows[0];
    if (botRow === undefined) throw new RunOwnershipError('RUN_NOT_OWNED');

    const intent = await tx.pendingWorkTrigger.findFirst({
      where: {
        userId,
        OR: [
          { messageId: trigger.id },
          ...(trigger.workIntentId === undefined ? [] : [{ id: trigger.workIntentId }]),
        ],
      },
      include: { task: { select: { userId: true, assigneeBotId: true } } },
    });
    const existingTurn = await tx.agentTurn.findFirst({
      where: {
        botId,
        bot: { userId },
        OR: [{ triggerMessageId: trigger.id }, { priorityTriggerId: trigger.id }],
      },
      select: { id: true },
    });

    if (intent !== null) {
      if (intent.dispatchedAt !== null) return null;
      if (existingTurn !== null) {
        await tx.pendingWorkTrigger.updateMany({
          where: { id: intent.id, userId, dispatchedAt: null },
          data: { dispatchedAt: new Date() },
        });
        return null;
      }
      if (
        intent.assigneeBotId !== botId ||
        intent.actorBotId === botId ||
        intent.task.userId !== userId ||
        intent.task.assigneeBotId !== botId ||
        !triggerEnabled(botRow.workTriggers, intent.trigger)
      ) {
        await withdrawPendingWorkTriggers(tx, userId, { id: intent.id });
        return null;
      }
      const claimed = await this.leases.claimInTx(tx, {
        userId,
        botId,
        threadId,
        runId: `work_${intent.id}`,
        triggerMessageId: trigger.id,
      });
      if (claimed.kind === 'claimed') {
        await tx.pendingWorkTrigger.updateMany({
          where: { id: intent.id, userId, dispatchedAt: null },
          data: { dispatchedAt: new Date() },
        });
      }
      return claimed;
    }

    // A PendingWorkTrigger caller whose row disappeared was withdrawn before claim.
    if (trigger.workTrigger === true) return null;
    if (workMessage?.taskId == null || existingTurn !== null) return null;

    const task = await tx.task.findFirst({
      where: { id: workMessage.taskId, userId },
      select: { assigneeBotId: true },
    });
    if (task === null || task.assigneeBotId !== botId) return null;

    // In durable mode, an author=USER task message without a PendingWorkTrigger
    // must be backed by a matching STARTED event so withdrawn triggers can never
    // be misclassified as Start briefs.
    if (this.durableWorkTriggers) {
      const started = await tx.taskEvent.findFirst({
        where: {
          userId,
          taskId: workMessage.taskId,
          type: 'STARTED',
          messageId: trigger.id,
        },
        select: { id: true },
      });
      if (started === null) return null;
    }

    const runId = `work_${trigger.workIntentId ?? trigger.id}`;
    return this.leases.claimInTx(tx, {
      userId,
      botId,
      threadId,
      runId,
      triggerMessageId: trigger.id,
    });
  }

  private ownershipFailure(error: unknown): unknown {
    if (!(error instanceof RunOwnershipError)) return error;
    switch (error.code) {
      case 'RUN_BUSY':
        return new ConflictException({ code: 'RUN_BUSY' });
      case 'RUN_CONFLICT':
        return new ConflictException({ code: 'RUN_CONFLICT' });
      case 'RUN_NOT_OWNED':
        return new NotFoundException();
      default:
        return new ConflictException({ code: 'STALE_WORKER' });
    }
  }

  /** Validates client approval answers into the shape expected by resume admission. */
  private resumeBatch(params: ParsedBody): readonly ExecutionResume[] | undefined {
    if (params.resume === undefined || params.resume.length === 0) return undefined;
    return params.resume.map((entry): ExecutionResume => {
      if (entry.status === 'cancelled')
        return { interruptId: entry.interruptId, status: 'cancelled' };
      const payload = ToolApprovalAnswerSchema.safeParse(entry.payload);
      if (!payload.success) throw new BadRequestException({ code: 'INVALID_RESUME_PAYLOAD' });
      return { interruptId: entry.interruptId, status: 'resolved', payload: payload.data };
    });
  }

  private async resumeRun(
    userId: string,
    bot: TurnBot,
    threadId: string,
    params: ParsedBody,
    resume: readonly ExecutionResume[],
  ): Promise<AdmittedTurn> {
    const parentRunId = params.parentRunId;
    if (parentRunId === undefined) throw new BadRequestException({ code: 'RESUME_NEEDS_PARENT' });
    let admitted;
    try {
      admitted = await admitOwnedToolResumeBatch(
        this.prisma,
        { userId, botId: bot.id, threadId, parentRunId },
        resume,
        { runId: params.runId },
      );
    } catch (error) {
      if (error instanceof InterruptStoreError)
        throw new ConflictException({ code: 'INTERRUPT_NOT_PENDING' });
      throw this.ownershipFailure(error);
    }
    // Preserve chain hop position from the trigger row so approvals do not reset hop budgets.
    const chain = await this.chainOf(threadId, admitted.batch.run.triggerMessageId);
    void this.start(admitted.lease, bot, {
      triggerMessageId: admitted.batch.run.triggerMessageId,
      triggerContent: '',
      ...chain,
      parentRunId,
      resume: admitted.batch.resume,
    });
    return { kind: 'started', runId: admitted.lease.runId };
  }

  /**
   * Carries on after a failed run when the person asks: a new run for the same
   * trigger, told to continue, as the automatic retry does. Asking with a
   * message instead would put words in the transcript the person never wrote,
   * and "try again" can read to the model as "start over", repeating work the
   * failed run already finished.
   *
   * Only the thread's latest run can be carried on, and only when it failed
   * answering the same trigger as the run the person saw fail: an automatic
   * retry of that run may have failed since, and it is the one to carry on.
   */
  private async continueFailedRun(
    userId: string,
    bot: TurnBot,
    threadId: string,
    runId: string,
    failedRunId: string,
  ): Promise<AdmittedTurn> {
    const named = await this.prisma.agentTurn.findFirst({
      where: { id: failedRunId, botId: bot.id, conversationId: threadId, bot: { userId } },
      select: { triggerMessageId: true },
    });
    if (named === null) throw new NotFoundException();
    const latest = await this.prisma.agentTurn.findFirst({
      where: { botId: bot.id, conversationId: threadId, bot: { userId } },
      orderBy: { sequence: 'desc' },
      select: { id: true, status: true, errorCode: true, triggerMessageId: true },
    });
    if (latest === null) throw new NotFoundException();
    // The same request again, after a dropped response: it already started this run.
    if (latest.id === runId) return { kind: 'joined', runId };
    if (latest.status === 'running' || latest.status === 'interrupted')
      throw new ConflictException({ code: 'RUN_BUSY' });
    if (latest.status !== 'failed' || latest.triggerMessageId !== named.triggerMessageId)
      throw new ConflictException({ code: 'RUN_SUPERSEDED' });
    const trigger = await this.prisma.message.findFirst({
      where: {
        id: latest.triggerMessageId,
        conversationId: threadId,
        conversation: { bot: { id: bot.id, userId } },
      },
      select: { content: true, chainId: true, hopCount: true },
    });
    if (trigger === null) throw new NotFoundException();
    // A run that started in between holds the bot, and the claim refuses with RUN_BUSY.
    const claimed = await this.claim(userId, bot.id, threadId, runId, latest.triggerMessageId);
    if (claimed.kind === 'joined') return { kind: 'joined', runId };
    this.logger.info('turn.continue.requested', {
      botId: bot.id,
      conversationId: threadId,
      runId: claimed.lease.runId,
      failedRunId: latest.id,
      errorCode: latest.errorCode,
    });
    void this.start(claimed.lease, bot, {
      triggerMessageId: latest.triggerMessageId,
      triggerContent: trigger.content,
      chainId: trigger.chainId,
      hopCount: trigger.hopCount,
      continuation: failedRunContinuationInstruction(latest.errorCode),
    });
    return { kind: 'started', runId: claimed.lease.runId };
  }

  /** Starts a detached producer registered for immediate in-process cancellation. */
  private start(lease: RunLease, bot: TurnBot, trigger: ProducedTrigger): Promise<void> {
    // A producer can outlive its Bull job or HTTP request. Include direct
    // admissions and recovery runs that have no enclosing processor context.
    const produce = () => this.startProducer(lease, bot, trigger);
    return this.drain ? this.drain.followOn(lease.runId, produce) : produce();
  }

  private startProducer(lease: RunLease, bot: TurnBot, trigger: ProducedTrigger): Promise<void> {
    this.events.emitRunStarted(bot.id, lease.threadId, lease.runId);
    const logger = this.logger.child({
      botId: bot.id,
      conversationId: lease.threadId,
      runId: lease.runId,
    });
    // Register before assembly starts so a Stop arriving mid-setup reaches this signal.
    const controller = new AbortController();
    const entry = {
      userId: lease.userId,
      runId: lease.runId,
      controller,
      settled: Promise.resolve(),
    };
    const shutdown = currentWorker()?.signal;
    const abort = () => controller.abort();
    if (shutdown?.aborted) abort();
    else shutdown?.addEventListener('abort', abort, { once: true });
    this.producing.set(bot.id, entry);
    entry.settled = this.produce(lease, bot, trigger, controller, logger)
      .catch((error: unknown) => {
        logger.error('chat.producer.failed', {
          errorName: error instanceof Error ? error.name : typeof error,
          ...(error instanceof RunEventLogError ||
          error instanceof RunOwnershipError ||
          error instanceof Prisma.PrismaClientKnownRequestError
            ? { errorCode: error.code }
            : {}),
        });
      })
      .finally(() => {
        shutdown?.removeEventListener('abort', abort);
        const held = this.producing.get(bot.id);
        if (held?.runId === lease.runId) this.producing.delete(bot.id);
      });
    return entry.settled;
  }

  private async produce(
    lease: RunLease,
    bot: TurnBot,
    trigger: ProducedTrigger,
    controller: AbortController,
    logger: StructuredLogger,
  ): Promise<void> {
    let outcome: SettlementOutcome | undefined;
    let failure: { readonly error: unknown } | undefined;
    try {
      if (trigger.resume !== undefined || lease.epoch > 1) {
        trigger = await this.settlement.restoreContinuation(lease, bot, trigger);
      }
      outcome = await this.producer.execute(lease, bot, trigger, controller, logger, {
        writeStatus: (botId, status) => this.writeStatus(botId, status),
        postSystemMessage: (botId, content) => this.settlement.postSystemMessage(botId, content),
        runOpened: (botId, messageId) => this.events.noteRunOpened(botId, messageId),
      });
    } catch (error) {
      // A run can end and still throw. Whatever was sent while it worked is
      // waiting on it either way, and only settling it starts the next one.
      failure = { error };
      outcome = await this.endOfThrownRun(lease, controller.signal.aborted);
    }
    if (outcome !== undefined) {
      // Keep the Stop signal reachable during settlement and retry backoff.
      // A new run replaces this entry, and the old producer only clears its own entry.
      await this.settlement.settle(
        lease,
        bot,
        trigger,
        outcome,
        logger,
        (userId, nextBot, threadId, nextTrigger) =>
          this.runStored(userId, nextBot, threadId, nextTrigger),
        controller.signal,
      );
    }
    if (failure !== undefined) throw failure.error;
  }

  /**
   * How a run that threw ended, or undefined while it is still recovery's to
   * finish. A stopped run is closed here first: it may have lost the right to
   * save its own ending, and recovery would leave the next message waiting.
   */
  private async endOfThrownRun(
    lease: RunLease,
    stopped: boolean,
  ): Promise<SettlementOutcome | undefined> {
    if (stopped) {
      await this.prisma.$transaction(async (tx) => {
        const closed = await tx.agentTurn.updateMany({
          where: {
            id: lease.runId,
            botId: lease.botId,
            conversationId: lease.threadId,
            bot: { userId: lease.userId },
            status: 'running',
            workerId: lease.workerId,
            driverEpoch: lease.epoch,
          },
          data: {
            status: 'aborted',
            endedAt: new Date(),
            activeKey: null,
            workerId: null,
            leaseExpiresAt: null,
          },
        });
        if (closed.count === 1) {
          await recordRunDisplay(tx, lease, 'aborted');
        }
      });
    }
    const row = await this.prisma.agentTurn.findFirst({
      where: {
        id: lease.runId,
        botId: lease.botId,
        conversationId: lease.threadId,
        bot: { userId: lease.userId },
      },
      select: { status: true },
    });
    return row?.status === 'aborted' || row?.status === 'failed'
      ? { status: row.status }
      : undefined;
  }

  /** Reads the trigger row's chain position for resumed runs. */
  private async chainOf(
    threadId: string,
    messageId: string,
  ): Promise<{ readonly chainId: string | null; readonly hopCount: number }> {
    const row = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId: threadId },
      select: { chainId: true, hopCount: true },
    });
    return { chainId: row?.chainId ?? null, hopCount: row?.hopCount ?? 0 };
  }

  private async writeStatus(botId: string, status: BotStatus): Promise<void> {
    try {
      await this.prisma.bot.update({ where: { id: botId }, data: { status } });
      this.events.emitBotStatus(botId, status);
    } catch (error) {
      // Status updates are notifications and must not fail the run.
      this.logger.warn('bot.status.write.failed', {
        botId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  private recoveryHooks(): RecoveryHooks {
    return {
      start: (lease, bot, trigger) => this.start(lease, bot, trigger),
      writeStatus: (botId, status) => this.writeStatus(botId, status),
      onAbandonedSettled: async (lease, triggerMessageId, priorityTriggerId) => {
        const bot = await this.prisma.bot.findFirst({
          where: { id: lease.botId, userId: lease.userId },
          select: TURN_BOT_SELECT,
        });
        if (bot === null) return;
        const logger = this.logger.child({
          botId: bot.id,
          conversationId: lease.threadId,
          runId: lease.runId,
        });
        await this.settlement.answerWaitingAfterRecovery(
          lease,
          bot,
          triggerMessageId,
          logger,
          (userId, nextBot, threadId, nextTrigger) =>
            this.runStored(userId, nextBot, threadId, nextTrigger),
          priorityTriggerId ?? undefined,
        );
      },
    };
  }

  /** Generates a run id for callers starting deferred or background turns. */
  static nextRunId(): string {
    return randomUUID();
  }
}
