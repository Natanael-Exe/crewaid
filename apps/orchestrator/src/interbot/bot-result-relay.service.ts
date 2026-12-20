import { trackWorkerTask } from '../common/worker-context.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { RunSettledOutcome } from '@crewaid/shared';
import { TurnEventBus, type InternalBotEvent } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BOT_MESSAGE_QUEUE, type BotMessageQueue } from './bot-message.queue.js';
import { ChainBudgetService } from './chain-budget.service.js';
import { CHAIN_LIMITS, type ChainLimits } from './chain.config.js';
import { isWithinTokenBudget, notStartedKey } from './chain.js';

type SettledEvent = Extract<InternalBotEvent, { type: 'run.settled' }>;

type OwedRequest = {
  readonly id: string;
  readonly sequence: number;
  readonly hopCount: number;
  readonly fromBotId: string;
  readonly taskId: string | null;
  readonly routineId: string | null;
  readonly goalId: string | null;
};

type OpenRequest = {
  readonly id: string;
  readonly sequence: number;
  readonly fromBotId: string;
  readonly toBotId: string;
};

/** What the requester reads when the teammate's turn produced no text and no files. */
const SILENT_OUTCOME: Record<RunSettledOutcome, string> = {
  completed: 'Finished without a written reply.',
  failed: "Couldn't finish this request because the turn failed.",
  stopped: 'Stopped before finishing this request.',
};

/** The same silence from a teammate that had already written to the requester. */
const NOTHING_TO_ADD = 'Finished, with nothing to add to the message I already sent.';

/**
 * Sends a teammate's final answer back to the bot that asked for the work.
 *
 * A bot that hands part of a request on is not finished when its turn ends:
 * its answer then is "I asked C", and relaying that would have the requester
 * write its own answer from a non-answer. So the answer is held while this
 * bot still waits on a request of its own (`isHeld` has the one exception), and
 * the turn that finally has none outstanding relays it — usually the one a
 * downstream result woke.
 *
 * Every finished request gets exactly one result, a silent finish included.
 * The result is what wakes the requester and what marks its request answered;
 * a message the teammate sent on the way can be a note or a question, so it
 * does neither.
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
      const owed = await this.owedRequests(userId, chainId, botId, inThisRun);
      if (owed.length === 0) continue;
      const open = await this.openRequests(userId, chainId);
      const ready = owed.filter((request) => !isHeld(request, botId, open));
      if (ready.length > 0) await this.send(event, userId, chainId, ready);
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
   * Every request between bots in this chain that its asker still waits on,
   * oldest first.
   *
   * A wait ends with the result, or with the notice that the teammate could not
   * be started. After that notice nothing else is due to wake the asker, so
   * what it does next has to count as its answer.
   */
  private async openRequests(userId: string, chainId: string): Promise<OpenRequest[]> {
    const rows = await this.prisma.message.findMany({
      where: {
        chainId,
        author: 'BOT',
        expectReply: true,
        fromBotId: { not: null },
        deliveryKey: { startsWith: 'request:' },
        conversation: { bot: { userId } },
      },
      orderBy: { sequence: 'asc' },
      select: {
        id: true,
        sequence: true,
        fromBotId: true,
        conversation: { select: { botId: true } },
      },
    });
    const requests = rows.flatMap((row) =>
      row.fromBotId === null
        ? []
        : [
            {
              id: row.id,
              sequence: row.sequence,
              fromBotId: row.fromBotId,
              toBotId: row.conversation.botId,
              endedBy: [resultKey(row.id, row.fromBotId), notStartedKey(row.id, row.fromBotId)],
            },
          ],
    );
    if (requests.length === 0) return [];
    const ended = await this.prisma.message.findMany({
      where: {
        deliveryKey: { in: requests.flatMap((request) => request.endedBy) },
        conversation: { bot: { userId } },
      },
      select: { deliveryKey: true },
    });
    const endedKeys = new Set(ended.map((row) => row.deliveryKey));
    return requests.filter((request) => !request.endedBy.some((key) => endedKeys.has(key)));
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
        sequence: true,
        hopCount: true,
        fromBotId: true,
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
      const toldRequester =
        reply === '' &&
        event.outcome === 'completed' &&
        (await this.messagedRequester(userId, chainId, botId, request));
      const contentFor = (recipientId: string): string => {
        // Past the budget the coordinator gets a copy, and it never saw the
        // message the requester got.
        const silence =
          toldRequester && recipientId === request.fromBotId
            ? NOTHING_TO_ADD
            : SILENT_OUTCOME[event.outcome];
        const summary = reply === '' ? silence : reply;
        return deliverables.length === 0
          ? summary
          : `Deliverables:\n${deliverables.map(({ title, id }) => `- ${title} (deliverable ID: ${id})`).join('\n')}\n\n${summary}`;
      };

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
          content: contentFor(bot.id),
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

  /**
   * Whether this bot sent the requester a message in this chain after the
   * request arrived. Results are not counted: they answer other requests.
   */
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
        expectReply: false,
        sequence: { gt: request.sequence },
        // Spelled out because a null key fails a bare NOT, and older rows have none.
        OR: [{ deliveryKey: null }, { NOT: { deliveryKey: { startsWith: 'result:' } } }],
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

/**
 * Whether this bot's answer to `request` waits for its own open requests.
 *
 * It does, because an answer given meanwhile is usually "I asked C". The
 * exception is a question raised by the work being waited on: its asker, or
 * a bot it passed the work to, cannot finish before it is answered, so holding
 * the answer would leave both waiting on each other. A request this bot sent
 * after the question is there to answer it, and holds it again.
 */
function isHeld(request: OwedRequest, botId: string, open: readonly OpenRequest[]): boolean {
  const own = open.filter((sent) => sent.fromBotId === botId);
  if (own.length === 0) return false;
  if (own.some((sent) => sent.sequence > request.sequence)) return true;
  // Oldest first, so a bot counts only from when the work reached it.
  const workingForThisBot = new Set<string>();
  for (const sent of open) {
    if (sent.sequence >= request.sequence) break;
    if (sent.fromBotId === botId || workingForThisBot.has(sent.fromBotId)) {
      workingForThisBot.add(sent.toBotId);
    }
  }
  return !workingForThisBot.has(request.fromBotId);
}
