import { Inject, Injectable, Optional } from '@nestjs/common';

import { TanStackTurns } from '../agent/tanstack-turns.js';
import { MessagesService } from '../messages/messages.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { ChainBudgetService } from './chain-budget.service.js';
import { ChainNoticeService } from './chain-notice.service.js';
import { WorkflowControlService } from './workflow-control.service.js';
import {
  botGoneNotice,
  budgetPausedNotice,
  deliveryReceiptNotice,
  effectiveTokenBudget,
  hopLimitNotice,
  isWithinHopLimit,
  isWithinRepeatCap,
  isWithinTokenBudget,
  repeatCapNotice,
  tokenBudgetNotice,
} from './chain.js';
import { CHAIN_LIMITS, type ChainLimits } from './chain.config.js';
import type { BotMessageJobData } from './bot-message.queue.js';

/**
 * The message is stored, but the receiver's turn could not be admitted.
 *
 * Its own type because the sender is told something different about it: the
 * message arrived, so asking for it to be sent again would be wrong.
 */
export class TurnAdmissionError extends Error {
  readonly messageId: string;

  constructor(messageId: string, detail: string, options?: ErrorOptions) {
    super(detail, options);
    this.name = 'TurnAdmissionError';
    this.messageId = messageId;
  }
}

/** What finishing a stored delivery needs to know about its row. */
type StoredDelivery = {
  readonly id: string;
  readonly content: string;
  readonly expectReply: boolean;
  readonly conversationId: string;
  readonly sequence: number;
};

/**
 * Why a delivery did not happen, when it did not happen.
 *
 * A closed union rather than a boolean, because the three outcomes are three
 * different things to an operator — a chain that hit its ceiling is working
 * as designed, a bot that vanished is the case, and a bot with no
 * conversation row is a corrupt database — and M7-BE-02 attaches a different
 * system message to the first of them. An unhandled variant should be a
 * compile error at the point that decides what to say.
 */
export type DeliveryOutcome =
  | { readonly kind: 'delivered'; readonly messageId: string; readonly deduplicated?: boolean }
  | { readonly kind: 'hop-limit'; readonly maxHops: number }
  | { readonly kind: 'token-budget'; readonly spent: number; readonly budget: number }
  | { readonly kind: 'repeat-cap'; readonly alreadySent: number; readonly cap: number }
  | { readonly kind: 'chain-stopped' }
  | { readonly kind: 'chain-wrapping-up' }
  | { readonly kind: 'bot-gone'; readonly missing: 'sender' | 'receiver' | 'both' };

/**
 * One hop of the bot-to-bot delivery: the worker's whole job.
 *
 * Every authority question is re-asked here
 *
 * The job carries ids, not permission. Between `send_message` returning and
 * this running, a bot can be deleted, and the two bots being under one
 * `userId` is the only thing that makes this delivery legal at all. So
 * both are re-resolved against the job's principal, in one scoped query, and
 * a job naming a bot that is gone is DROPPED rather than delivered to
 * whatever still exists.
 *
 * A refused delivery is not a failed job
 *
 * Returning an outcome rather than throwing. A hop over the ceiling and a
 * deleted bot are both correct, expected endings for a chain — throwing would
 * make BullMQ record a failure, and the "no stuck jobs" is a claim
 * about exactly this path. The job machinery failing is a different thing and
 * still throws, which is what the processor's `failed` handler is for.
 */
@Injectable()
export class BotMessageDeliveryService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(ChainNoticeService) private readonly notice: ChainNoticeService,
    @Inject(ChainBudgetService) private readonly budget: ChainBudgetService,
    @Inject(CHAIN_LIMITS) private readonly limits: ChainLimits,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(WorkflowControlService) private readonly workflow?: WorkflowControlService,
  ) {}

  async deliver(
    job: BotMessageJobData,
    options?: { readonly awaitTurn?: boolean },
  ): Promise<DeliveryOutcome> {
    const context = this.logger.child({
      botId: job.toBotId,
      chainId: job.chainId,
    });

    // Durable chain-lifecycle gate: enforce STOPPED / CLOSED / WRAPPING_UP
    // before writing any row or starting any turn, including across BullMQ
    // retries and worker restarts.
    const isResult = job.wrapUpKind === 'result';
    let wrapUpHop = false;
    let budgetCloseout = false;
    if (this.workflow !== undefined) {
      const gate = await this.workflow.canDeliver(
        job.userId,
        job.chainId,
        job.fromBotId,
        job.toBotId,
        job.wrapUpKind,
      );
      if (!gate.allowed) {
        context.info('interbot.delivery.dropped', {
          reason: gate.reason,
          status: gate.status,
        });
        return gate.status === 'WRAPPING_UP'
          ? { kind: 'chain-wrapping-up' }
          : { kind: 'chain-stopped' };
      }
      // The closeout prompt and the owners' replies are bounded by the
      // wrap-up itself. The hop, repeat, and token ceilings below exist to
      // stop runaway delegation; applying them here would drop the very
      // replies a wrap-up waits for, since a chain is often wrapped up
      // because it ran into one of them.
      wrapUpHop = gate.wrapUp === true;
      budgetCloseout = gate.budgetWrapUp === true;
    }

    // One query for both bots, scoped to the principal the job names.
    // Two `findFirst`s would be two allowlist entries and one more round trip
    // for the same fact.
    const bots = await this.prisma.bot.findMany({
      where: { userId: job.userId, id: { in: [job.fromBotId, job.toBotId] } },
      select: { id: true, name: true },
    });
    const sender = bots.find((bot) => bot.id === job.fromBotId);
    const receiver = bots.find((bot) => bot.id === job.toBotId);
    if (sender === undefined || receiver === undefined) {
      const missing =
        sender === undefined && receiver === undefined
          ? 'both'
          : sender === undefined
            ? 'sender'
            : 'receiver';
      context.info('interbot.delivery.dropped', { reason: 'bot-gone', missing });
      // The chain ends here, and CLEAN is not the same as SILENT.
      // When the receiver is the one deleted, the sender is still here and
      // still believes it delegated work: it is holding a plan whose next
      // step is a reply that can never arrive. Telling it is the difference
      // between a chain that terminated and a bot that is quietly waiting
      // forever — the "dead-lettering" §6/M7 asks us to avoid, seen from the
      // side that can still act.
      // When the SENDER is the one deleted there is nobody to tell: the
      // intended recipient never knew a message existed, and a note in its
      // transcript would be the first it heard of a conversation that never
      // happened.
      if (sender !== undefined) {
        const noticeText = botGoneNotice(job.toBotName);
        await this.notice.post(sender.id, job.chainId, noticeText);
        await this.notice.notifyModel?.({
          userId: job.userId,
          botId: sender.id,
          chainId: job.chainId,
          hopCount: job.hopCount,
          content: noticeText,
          wake: job.expectReply !== false,
        });
      }
      return { kind: 'bot-gone', missing };
    }

    // A retry whose row already landed goes straight to the admission it
    // missed. The ceilings below were passed when the row was written, and
    // asking again would count the message against itself: the one that filled
    // the pair's cap would be refused as one too many, and both bots told so.
    const landed =
      job.deliveryKey === undefined
        ? null
        : await this.messages.findInboundBotMessage(receiver.id, job.deliveryKey);
    if (landed !== null) return this.resumeDelivery(job, sender.id, receiver.id, landed, options);

    const { maxHops } = this.limits;
    if (
      !wrapUpHop &&
      !isResult &&
      !isWithinHopLimit({ chainId: job.chainId, hopCount: job.hopCount }, maxHops)
    ) {
      // Checked again here, not only at send: the two are separated by a
      // queue, and a job enqueued while the chain was under the bound must
      // not be delivered after something else pushed it over.
      context.info('interbot.delivery.dropped', {
        reason: 'hop-limit',
        hopCount: job.hopCount,
        maxHops,
      });
      // "delivery is dropped and a system message posted to BOTH
      // bots". Both, here and not at the send path, because a message really
      // was in flight: the sender believes it delegated work, and the
      // receiver's operator would otherwise never learn that a teammate
      // tried to reach it. Sequential rather than concurrent so the two
      // transcripts cannot interleave with a third chain's notice.
      const notice = hopLimitNotice(maxHops);
      await this.notice.post(sender.id, job.chainId, notice);
      await this.notice.post(receiver.id, job.chainId, notice);
      await this.notice.notifyModel?.({
        userId: job.userId,
        botId: sender.id,
        chainId: job.chainId,
        hopCount: job.hopCount,
        content: notice,
        wake: job.expectReply !== false,
      });
      return { kind: 'hop-limit', maxHops };
    }

    // The per-pair cap. Checked here as well as at send for the reason
    // every ceiling is: a queue separates the two, and two messages enqueued
    // while the pair was one under the cap must not both land.
    const { maxRepeatSends } = this.limits;
    if (!wrapUpHop && !isResult && maxRepeatSends > 0) {
      const alreadySent = await this.budget.sendsBetween(
        job.userId,
        job.chainId,
        sender.id,
        receiver.id,
      );
      if (!isWithinRepeatCap(alreadySent, maxRepeatSends)) {
        context.info('interbot.delivery.dropped', {
          reason: 'repeat-cap',
          alreadySent,
          cap: maxRepeatSends,
        });
        const notice = repeatCapNotice(receiver.name, maxRepeatSends);
        await this.notice.post(sender.id, job.chainId, notice);
        await this.notice.post(receiver.id, job.chainId, notice);
        await this.notice.notifyModel?.({
          userId: job.userId,
          botId: sender.id,
          chainId: job.chainId,
          hopCount: job.hopCount,
          content: notice,
          wake: job.expectReply !== false,
        });
        return { kind: 'repeat-cap', alreadySent, cap: maxRepeatSends };
      }
    }

    // "Exhaustion terminates the chain with a system message." After
    // the hop check, because a chain over BOTH ceilings should report the
    // cheaper fact first, and before anything is written, because the point
    // is to not start the turn that would spend the next tokens.
    const budget = effectiveTokenBudget(this.limits.maxTokens, undefined);
    let deliveryKey = job.deliveryKey ?? null;
    let expectReply = !budgetCloseout && !(wrapUpHop && isResult) && (job.expectReply ?? true);
    let reachedBudget: { spent: number; budget: number } | undefined;
    // A result is the work a closeout collects, so it lands before the wrap-up
    // starts: the coordinator's final answer can then read it.
    let wrapUpAfterDelivery: { spent: number; budget: number } | undefined;
    if (!wrapUpHop && budget > 0) {
      const spent = await this.budget.spentTokens(job.userId, job.chainId);
      if (!isWithinTokenBudget(spent, budget)) {
        const workflow = this.workflow;
        const wrapping =
          isResult || workflow?.startBudgetWrapUp === undefined
            ? false
            : await workflow.startBudgetWrapUp(job.userId, job.chainId, spent, budget);
        if (isResult && workflow?.startBudgetWrapUp !== undefined) {
          expectReply = false;
          wrapUpAfterDelivery = { spent, budget };
        } else if (wrapping && workflow !== undefined) {
          // The wrap-up just started, so ask its gate again: a reply from a bot
          // still working to the coordinator is part of the closeout.
          const gate = await workflow.canDeliver(
            job.userId,
            job.chainId,
            sender.id,
            receiver.id,
            job.wrapUpKind,
          );
          if (!gate.allowed) {
            context.info('interbot.delivery.dropped', { reason: 'token-budget-wrap-up', spent });
            await this.notice.notifyModel?.({
              userId: job.userId,
              botId: sender.id,
              chainId: job.chainId,
              hopCount: job.hopCount,
              content: budgetPausedNotice(receiver.name),
              wake: false,
            });
            return { kind: 'chain-wrapping-up' };
          }
          expectReply = false;
          wrapUpHop = gate.wrapUp === true;
          budgetCloseout = gate.budgetWrapUp === true;
        } else if (
          job.returnTriggerId !== undefined &&
          (await this.budget.isDirectReturn(
            job.userId,
            job.chainId,
            job.returnTriggerId,
            sender.id,
            receiver.id,
          ))
        ) {
          // One durable closeout per incoming request, even if separate calls
          // or retries attempt to return different text.
          expectReply = false;
          deliveryKey = `closeout:${job.returnTriggerId}`;
          reachedBudget = { spent, budget };
        } else {
          context.info('interbot.delivery.dropped', {
            reason: 'token-budget',
            spent,
            budget,
          });
          const notice = tokenBudgetNotice(spent, budget);
          await this.notice.post(sender.id, job.chainId, notice);
          await this.notice.post(receiver.id, job.chainId, notice);
          await this.notice.notifyModel?.({
            userId: job.userId,
            botId: sender.id,
            chainId: job.chainId,
            hopCount: job.hopCount,
            content: notice,
            wake: false,
          });
          return { kind: 'token-budget', spent, budget };
        }
      }
    }

    // The row this creates IS the delivery, and it is written once: a retry
    // finds it by `deliveryKey`, above or through the unique key here. After it
    // only the turn's admission may throw, because that is the one step a retry
    // repeats. Everything else is sync, catches its own failures, or is caught
    // below.
    const [taskId, routineId, goalId] = await Promise.all([
      this.taskStillOwned(job),
      this.routineStillOwned(job),
      this.goalStillOwned(job),
    ]);
    let row: Awaited<ReturnType<MessagesService['createInboundBotMessage']>>;
    try {
      row = await this.messages.createInboundBotMessage({
        toBotId: receiver.id,
        fromBotId: sender.id,
        content: job.content,
        chainId: job.chainId,
        hopCount: job.hopCount,
        expectReply,
        deliveryKey,
        taskId,
        routineId,
        goalId,
      });
    } catch (error) {
      context.warn('interbot.delivery.create-failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
      throw error;
    }

    // Two jobs carrying the same key raced, and the other one wrote the row.
    if (row.deduplicated === true) {
      return this.resumeDelivery(job, sender.id, receiver.id, row, options);
    }

    // The transcript first, the turn second. A client watching the receiving
    // bot sees the message arrive whether or not a turn can start for it —
    // and if the turn is deferred because the bot is mid-turn, the
    // message is on screen in the meantime rather than appearing only once
    // something answers it.
    this.events.emitCreated(receiver.id, { ...row, attachments: [] });

    // The sender's receipt, posted before the receiver's turn is awaited
    // because a turn is minutes of model work and "it arrived" is true the
    // moment the row and the frame are. A delivery that later fails inside
    // startTurn is still a delivery: the message is in the transcript either
    // way, which is what the receipt promises.
    if (!isResult)
      await this.notice.post(sender.id, job.chainId, deliveryReceiptNotice(receiver.name));

    if (reachedBudget !== undefined) {
      const total = reachedBudget.spent.toLocaleString('en-US');
      const limit = reachedBudget.budget.toLocaleString('en-US');
      await this.notice.post(
        receiver.id,
        job.chainId,
        `${sender.name}'s closeout was delivered above. The chain reached its token budget (${total} of ${limit}, CHAIN_MAX_TOKENS), so no follow-up turn started.`,
      );
    }
    context.info(expectReply ? 'interbot.delivery.delivered' : 'interbot.delivery.fyi', {
      fromBotId: sender.id,
      hopCount: job.hopCount,
      messageId: row.id,
      expectReply,
    });

    // If a wrap-up owner just reported back to the coordinator, record it so
    // closeout publishes as soon as every expected owner has replied. In a
    // budget closeout only a result counts: a progress note from a bot still
    // working would close the wrap-up before its answer arrives.
    if (
      this.workflow !== undefined &&
      wrapUpHop &&
      job.wrapUpKind !== 'request' &&
      (isResult || !budgetCloseout)
    ) {
      await this.workflow
        .recordOwnerResponse(job.userId, job.chainId, sender.id, receiver.id)
        .catch((error: unknown) => {
          context.warn('workflow.wrapup.record_response_failed', {
            detail: error instanceof Error ? error.message : String(error),
          });
        });
    }
    if (this.workflow !== undefined && isResult) {
      const workflow = this.workflow;
      await (async () => {
        if (wrapUpAfterDelivery !== undefined) {
          await workflow.startBudgetWrapUp?.(
            job.userId,
            job.chainId,
            wrapUpAfterDelivery.spent,
            wrapUpAfterDelivery.budget,
          );
        }
        await workflow.ensureCloseoutAnswer?.(job.userId, job.chainId, receiver.id);
      })().catch((error: unknown) => {
        context.warn('workflow.budget.closeout_failed', {
          detail: error instanceof Error ? error.message : String(error),
        });
      });
    }

    // Durable FYI notices (`expectReply: false`) belong in context without
    // starting a turn or triggering deferred-message wakeup later.
    if (!expectReply) {
      return { kind: 'delivered', messageId: row.id };
    }

    await this.admit(job, receiver.id, row, options);

    return { kind: 'delivered', messageId: row.id };
  }

  /** The message this job already stored in the receiver's conversation, if any. */
  async landedMessageId(job: BotMessageJobData): Promise<string | null> {
    if (job.deliveryKey === undefined) return null;
    const row = await this.prisma.message.findFirst({
      where: {
        deliveryKey: job.deliveryKey,
        conversation: { botId: job.toBotId, bot: { userId: job.userId } },
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /**
   * Finish a delivery whose row is already stored.
   *
   * Frames, receipts and workflow side effects belong to the attempt that wrote
   * the row. What may still be missing is the receiver's turn.
   */
  private async resumeDelivery(
    job: BotMessageJobData,
    senderId: string,
    receiverId: string,
    row: StoredDelivery,
    options?: { readonly awaitTurn?: boolean },
  ): Promise<DeliveryOutcome> {
    this.logger
      .child({ botId: receiverId, chainId: job.chainId })
      .info('interbot.delivery.deduplicated', {
        fromBotId: senderId,
        messageId: row.id,
        deliveryKey: job.deliveryKey,
      });
    if (row.expectReply && !(await this.reachedATurn(job.userId, receiverId, row))) {
      await this.admit(job, receiverId, row, options);
    }
    return { kind: 'delivered', messageId: row.id, deduplicated: true };
  }

  /**
   * Whether a turn has already taken this message, as its trigger or folded in.
   *
   * Asked here because admission does not: each claim is a new run, so it would
   * answer a finished message a second time. A turn started by a later message
   * counts, since it read this one in its history and its settlement answers
   * for both (`RunSettlementService.announceSettled`).
   */
  private async reachedATurn(
    userId: string,
    receiverId: string,
    row: StoredDelivery,
  ): Promise<boolean> {
    const sinceLanded = await this.prisma.message.findMany({
      where: {
        conversationId: row.conversationId,
        conversation: { botId: receiverId, bot: { userId } },
        sequence: { gte: row.sequence },
        runId: null,
      },
      select: { id: true },
    });
    const turn = await this.prisma.agentTurn.findFirst({
      where: {
        botId: receiverId,
        bot: { userId },
        triggerMessageId: { in: sinceLanded.map((message) => message.id) },
      },
      select: { id: true },
    });
    return turn !== null;
  }

  /**
   * Admit the receiving bot's turn for a stored message.
   *
   * "The receiving bot's turn triggers as if a user had messaged it." The
   * admission is awaited, because a job that resolves before the run is
   * admitted would report a delivery that has not happened yet. The run is not
   * (D-250): a delivery worker never waits out a multi-minute turn, and a
   * fan-out starts every recipient at once. Callers that need settlement
   * (isolated tests) pass `{ awaitTurn: true }`.
   *
   * A failed admission rejects, so the job's own retries repeat it: in a
   * bot-to-bot chain no other turn may ever come, and the sender would wait on
   * a receiver that never runs. Two failures are logged instead. Without a
   * `deliveryKey` a retry could not find the row and would write it again. And
   * `startStored` waits on the whole run, whose own failure closes the run and
   * must not repeat the delivery.
   */
  private async admit(
    job: BotMessageJobData,
    receiverId: string,
    row: { readonly id: string; readonly content: string },
    options?: { readonly awaitTurn?: boolean },
  ): Promise<void> {
    const context = this.logger.child({
      botId: receiverId,
      chainId: job.chainId,
    });
    const triggerPayload = {
      id: row.id,
      content: row.content,
      chainId: job.chainId,
      hopCount: job.hopCount,
    };
    const waitsForRun =
      options?.awaitTurn === true || typeof this.turns.dispatchStored !== 'function';
    try {
      if (waitsForRun) await this.turns.startStored(job.userId, receiverId, triggerPayload);
      else await this.turns.dispatchStored(job.userId, receiverId, triggerPayload);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown';
      context.error('interbot.delivery.turn-failed', { detail });
      if (waitsForRun || job.deliveryKey === undefined) return;
      throw new TurnAdmissionError(row.id, detail, { cause: error });
    }
  }

  /**
   * The task the sender named, if it is still the user's. Checked here
   * as well as at send time because a job outlives the turn that queued it:
   * a task deleted in between makes this a message about no task, not a
   * delivery that fails.
   */
  private async taskStillOwned(job: BotMessageJobData): Promise<string | null> {
    if (job.taskId === undefined || job.taskId === null) return null;
    const task = await this.prisma.task.findFirst({
      where: { id: job.taskId, userId: job.userId },
      select: { id: true },
    });
    return task?.id ?? null;
  }

  private async routineStillOwned(job: BotMessageJobData): Promise<string | null> {
    if (job.routineId === undefined || job.routineId === null) return null;
    const routine = await this.prisma.routine.findFirst({
      where: { id: job.routineId, bot: { userId: job.userId } },
      select: { id: true },
    });
    return routine?.id ?? null;
  }

  private async goalStillOwned(job: BotMessageJobData): Promise<string | null> {
    if (job.goalId === undefined || job.goalId === null) return null;
    const goal = await this.prisma.goal.findFirst({
      where: { id: job.goalId, userId: job.userId },
      select: { id: true },
    });
    return goal?.id ?? null;
  }
}
