import { trackWorkerTask } from '../common/worker-context.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { RunSettledOutcome } from '@crewaid/shared';
import { TurnEventBus, type InternalBotEvent } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BOT_MESSAGE_QUEUE, type BotMessageQueue } from './bot-message.queue.js';
import { ChainBudgetService } from './chain-budget.service.js';
import { CHAIN_LIMITS, type ChainLimits } from './chain.config.js';
import { isWithinTokenBudget } from './chain.js';

type SettledEvent = Extract<InternalBotEvent, { type: 'run.settled' }>;

type OwedRequest = {
  readonly id: string;
  readonly hopCount: number;
  readonly fromBotId: string;
  readonly createdAt: Date;
  readonly taskId: string | null;
  readonly routineId: string | null;
  readonly goalId: string | null;
};

/** What the requester reads when the teammate's turn produced no text and no files. */
const SILENT_OUTCOME: Record<RunSettledOutcome, string> = {
  completed: 'Finished without a written reply.',
  failed: "Couldn't finish this request because the turn failed.",
  stopped: 'Stopped before finishing this request.',
};

/**
 * Sends a teammate's final answer back to the bot that asked for the work.
 *
 * A bot that hands part of a request on is not finished when its turn ends:
 * its answer then is "I asked C", and relaying that would have the requester
 * write its own answer from a non-answer. So the answer is held while this
 * bot still waits on requests of its own in that chain, and the turn that
 * finally has nothing outstanding relays it — usually the one a downstream
 * result woke.
 *
 * What a bot owes is read from the rows, not from the event, so a relay lost
 * to a restart is sent the next time that bot settles in the same chain.
 */
@Injectable()
export class BotResultRelayService implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | undefined;
  /**
   * Delivery keys of the requests a bot's current turn sent, by chain. A
   * request is only a row once delivered, and the turn can settle while it is
   * still queued; the run, its tools and its settlement share one process.
   */
  private readonly sentThisTurn = new Map<string, Set<string>>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(BOT_MESSAGE_QUEUE) private readonly queue: BotMessageQueue,
    @Inject(ChainBudgetService) private readonly budget: ChainBudgetService,
    @Inject(CHAIN_LIMITS) private readonly limits: ChainLimits,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.events.onBotEvent((event) => {
      if (event.type !== 'run.settled') return;
      trackWorkerTask(
        event.runId,
        this.relay(event).catch((error: unknown) => {
          this.logger.warn('interbot.result.relay_failed', {
            runId: event.runId,
            detail: error instanceof Error ? error.message : String(error),
          });
        }),
      );
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Called by `send_message` when a turn asks a teammate for a reply. */
  noteRequestSent(botId: string, chainId: string, deliveryKey: string): void {
    const key = `${botId} ${chainId}`;
    const keys = this.sentThisTurn.get(key) ?? new Set<string>();
    keys.add(deliveryKey);
    this.sentThisTurn.set(key, keys);
  }

  async relay(event: SettledEvent): Promise<void> {
    const { botId, messageIds, userId } = event;
    const sentNow = this.takeSentThisTurn(botId);
    if (userId === undefined || messageIds === undefined || messageIds.length === 0) return;

    const answered = await this.prisma.message.findMany({
      where: {
        id: { in: [...messageIds] },
        conversationId: event.threadId,
        conversation: { botId, bot: { userId } },
      },
      select: { id: true, chainId: true },
    });
    const inThisRun = new Set(answered.map((row) => row.id));
    const chainIds = new Set(answered.map((row) => row.chainId ?? row.id));

    for (const chainId of chainIds) {
      const queued = sentNow.get(chainId);
      if (queued !== undefined && (await this.stillQueued(userId, chainId, queued))) continue;
      if (await this.awaitingOwnRequests(userId, chainId, botId)) continue;
      const owed = await this.owedRequests(userId, chainId, botId, inThisRun);
      if (owed.length > 0) await this.send(event, userId, chainId, owed);
    }
  }

  private takeSentThisTurn(botId: string): Map<string, ReadonlySet<string>> {
    const byChain = new Map<string, ReadonlySet<string>>();
    for (const [key, keys] of this.sentThisTurn) {
      const [owner, chainId] = key.split(' ');
      if (owner !== botId || chainId === undefined) continue;
      byChain.set(chainId, keys);
      this.sentThisTurn.delete(key);
    }
    return byChain;
  }

  /** Whether a request this turn sent has not reached its teammate yet. */
  private async stillQueued(
    userId: string,
    chainId: string,
    deliveryKeys: ReadonlySet<string>,
  ): Promise<boolean> {
    const landed = await this.prisma.message.count({
      where: { chainId, deliveryKey: { in: [...deliveryKeys] }, conversation: { bot: { userId } } },
    });
    return landed < deliveryKeys.size;
  }

  /**
   * Whether this bot still waits on a teammate it asked in this chain.
   *
   * A request to teammate T is answered when either the result relay wrote
   * `result:<requestId>:<botId>` into this bot's conversation, or T wrote a
   * BOT message in this chain into this bot's conversation after the request
   * landed (the same direct-reply test `messagedRequester` uses when
   * suppressing a redundant result relay).
   */
  private async awaitingOwnRequests(
    userId: string,
    chainId: string,
    botId: string,
  ): Promise<boolean> {
    const asked = await this.prisma.message.findMany({
      where: {
        chainId,
        author: 'BOT',
        fromBotId: botId,
        expectReply: true,
        deliveryKey: { startsWith: 'request:' },
        conversation: { bot: { userId }, NOT: { botId } },
      },
      select: { id: true, createdAt: true, conversation: { select: { botId: true } } },
    });
    if (asked.length === 0) return false;
    const relayed = await this.prisma.message.findMany({
      where: {
        deliveryKey: { in: asked.map((row) => resultKey(row.id, botId)) },
        conversation: { botId, bot: { userId } },
      },
      select: { deliveryKey: true },
    });
    const relayedKeys = new Set(relayed.map((row) => row.deliveryKey));
    const unanswered = asked.filter((row) => !relayedKeys.has(resultKey(row.id, botId)));
    const first = unanswered[0];
    if (first === undefined) return false;

    const teammates = [...new Set(unanswered.map((row) => row.conversation.botId))];
    let earliestAsked = first.createdAt;
    for (const row of unanswered) {
      if (row.createdAt < earliestAsked) earliestAsked = row.createdAt;
    }
    const directReplies = await this.prisma.message.findMany({
      where: {
        chainId,
        author: 'BOT',
        fromBotId: { in: teammates },
        createdAt: { gt: earliestAsked },
        conversation: { botId, bot: { userId } },
      },
      select: { fromBotId: true, createdAt: true },
    });
    const latestReplyByBot = new Map<string, Date>();
    for (const reply of directReplies) {
      if (reply.fromBotId === null) continue;
      const prev = latestReplyByBot.get(reply.fromBotId);
      if (prev === undefined || reply.createdAt > prev) {
        latestReplyByBot.set(reply.fromBotId, reply.createdAt);
      }
    }
    return unanswered.some((row) => {
      const latest = latestReplyByBot.get(row.conversation.botId);
      return latest === undefined || latest <= row.createdAt;
    });
  }

  /**
   * Requests to this bot in this chain that it has worked on and not yet
   * answered: the ones this run settled, and the ones an earlier run started
   * from and held.
   */
  private async owedRequests(
    userId: string,
    chainId: string,
    botId: string,
    inThisRun: ReadonlySet<string>,
  ): Promise<OwedRequest[]> {
    const rows = await this.prisma.message.findMany({
      where: {
        chainId,
        author: 'BOT',
        expectReply: true,
        fromBotId: { not: null },
        NOT: { fromBotId: botId },
        OR: [
          { deliveryKey: { startsWith: 'request:' } },
          { deliveryKey: { startsWith: 'wrapup:' } },
        ],
        conversation: { botId, bot: { userId } },
      },
      select: {
        id: true,
        hopCount: true,
        fromBotId: true,
        createdAt: true,
        taskId: true,
        routineId: true,
        goalId: true,
      },
    });
    const requests = rows.flatMap((row) =>
      row.fromBotId === null ? [] : [{ ...row, fromBotId: row.fromBotId }],
    );
    if (requests.length === 0) return [];

    const earlier = requests.filter((row) => !inThisRun.has(row.id)).map((row) => row.id);
    const started =
      earlier.length === 0
        ? []
        : await this.prisma.agentTurn.findMany({
            where: { botId, bot: { userId }, triggerMessageId: { in: earlier } },
            select: { triggerMessageId: true },
          });
    const startedIds = new Set(started.map((row) => row.triggerMessageId));
    const seen = requests.filter((row) => inThisRun.has(row.id) || startedIds.has(row.id));
    if (seen.length === 0) return [];

    const sent = await this.prisma.message.findMany({
      where: {
        deliveryKey: { in: seen.map((row) => resultKey(row.id, row.fromBotId)) },
        conversation: { bot: { userId } },
      },
      select: { deliveryKey: true },
    });
    const sentKeys = new Set(sent.map((row) => row.deliveryKey));
    return seen.filter((row) => !sentKeys.has(resultKey(row.id, row.fromBotId)));
  }

  private async send(
    event: SettledEvent,
    userId: string,
    chainId: string,
    owed: readonly OwedRequest[],
  ): Promise<void> {
    const { botId } = event;
    const state = await this.prisma.workflowChainState.findFirst({
      where: { chainId, userId },
      select: { status: true, rootBotId: true, budgetWrapUp: true },
    });
    if (state?.status === 'STOPPED' || (state?.status === 'CLOSED' && !state.budgetWrapUp)) return;

    // Past the budget, the coordinator collects every result for its closeout,
    // including ones addressed to a teammate in between. Delivery starts the
    // wrap-up itself once the result has landed.
    const limit = this.limits.maxTokens;
    const overBudget =
      state?.budgetWrapUp === true ||
      (limit > 0 && !isWithinTokenBudget(await this.budget.spentTokens(userId, chainId), limit));
    const rootBotId = overBudget
      ? (state?.rootBotId ?? (await this.chainRootBot(userId, chainId)))
      : null;

    const deliverables = await this.prisma.deliverable.findMany({
      where: {
        userId,
        message: {
          conversation: { botId, bot: { userId } },
          run: {
            OR: [
              { id: event.runId },
              { triggerMessageId: { in: owed.map((request) => request.id) } },
            ],
          },
        },
      },
      select: { id: true, title: true },
      take: 25,
    });
    const reply = event.reply?.trim().slice(0, 12_000) ?? '';

    for (const request of owed) {
      if (
        reply === '' &&
        deliverables.length === 0 &&
        event.outcome === 'completed' &&
        (await this.messagedRequester(userId, chainId, botId, request))
      ) {
        // The teammate already answered in a message of its own.
        continue;
      }
      const summary = reply === '' ? SILENT_OUTCOME[event.outcome] : reply;
      const content =
        deliverables.length === 0
          ? summary
          : `Deliverables:\n${deliverables.map(({ title, id }) => `- ${title} (deliverable ID: ${id})`).join('\n')}\n\n${summary}`;

      const recipients = new Set([request.fromBotId]);
      if (rootBotId !== null && rootBotId !== botId) recipients.add(rootBotId);
      const bots = await this.prisma.bot.findMany({
        where: { id: { in: [...recipients] }, userId },
        select: { id: true, name: true },
      });
      for (const bot of bots) {
        await this.queue.enqueue({
          userId,
          fromBotId: botId,
          toBotId: bot.id,
          toBotName: bot.name,
          content,
          chainId,
          hopCount: request.hopCount + 1,
          taskId: request.taskId,
          ...(request.routineId !== null && { routineId: request.routineId }),
          ...(request.goalId !== null && { goalId: request.goalId }),
          deliveryKey: resultKey(request.id, bot.id),
          wrapUpKind: 'result',
          // One wake for the requester to use the result; a closeout collects instead.
          expectReply: !overBudget,
        });
      }
    }
  }

  /** Whether this bot wrote to the requester in this chain after the request arrived. */
  private async messagedRequester(
    userId: string,
    chainId: string,
    botId: string,
    request: OwedRequest,
  ): Promise<boolean> {
    const row = await this.prisma.message.findFirst({
      where: {
        chainId,
        author: 'BOT',
        fromBotId: botId,
        createdAt: { gt: request.createdAt },
        conversation: { botId: request.fromBotId, bot: { userId } },
      },
      select: { id: true },
    });
    return row !== null;
  }

  private async chainRootBot(userId: string, chainId: string): Promise<string | null> {
    const root = await this.prisma.message.findFirst({
      where: { id: chainId, conversation: { bot: { userId } } },
      select: { conversation: { select: { botId: true } } },
    });
    return root?.conversation.botId ?? null;
  }
}

function resultKey(requestId: string, recipientBotId: string): string {
  return `result:${requestId}:${recipientBotId}`;
}
