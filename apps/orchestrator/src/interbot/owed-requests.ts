import type { PrismaService } from '../prisma/prisma.service.js';
import { resultKey } from './chain.js';

export type OwedRequest = {
  readonly id: string;
  readonly sequence: number;
  readonly hopCount: number;
  readonly fromBotId: string;
  readonly taskId: string | null;
  readonly routineId: string | null;
  readonly goalId: string | null;
};

/**
 * Requests to this bot in this chain that it has worked on and not yet
 * answered: the ones this run started from or settled, and the ones an earlier
 * run started from and held.
 *
 * While any is open, the bot's final words go to the teammate that asked, not
 * to the person. The result relay sends them there, and the run producer
 * withholds `ask_user` for the same reason. A plain function, so a run can be
 * prepared without the interbot module.
 */
export async function owedRequests(
  prisma: PrismaService,
  scope: { readonly userId: string; readonly chainId: string; readonly botId: string },
  inThisRun: ReadonlySet<string>,
): Promise<OwedRequest[]> {
  const { userId, chainId, botId } = scope;
  const rows = await prisma.message.findMany({
    where: {
      chainId,
      author: 'BOT',
      expectReply: true,
      fromBotId: { not: null },
      NOT: { fromBotId: botId },
      OR: [{ deliveryKey: { startsWith: 'request:' } }, { deliveryKey: { startsWith: 'wrapup:' } }],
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
      : await prisma.agentTurn.findMany({
          where: { botId, bot: { userId }, triggerMessageId: { in: earlier } },
          select: { triggerMessageId: true },
        });
  const startedIds = new Set(started.map((row) => row.triggerMessageId));
  const seen = requests.filter((row) => inThisRun.has(row.id) || startedIds.has(row.id));
  if (seen.length === 0) return [];

  const sent = await prisma.message.findMany({
    where: {
      deliveryKey: { in: seen.map((row) => resultKey(row.id, row.fromBotId)) },
      conversation: { bot: { userId } },
    },
    select: { deliveryKey: true },
  });
  const sentKeys = new Set(sent.map((row) => row.deliveryKey));
  return seen.filter((row) => !sentKeys.has(resultKey(row.id, row.fromBotId)));
}
