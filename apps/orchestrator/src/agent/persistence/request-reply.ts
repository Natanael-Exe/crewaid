import type { PrismaService } from '../../prisma/prisma.service.js';
import { decideStaleRuns } from './run-display-decision.js';

/** The bot's own thread, for its owner. */
export type RequestReplyScope = {
  readonly userId: string;
  readonly botId: string;
  readonly threadId: string;
};

/**
 * D-259: what the bot answered a request with, for every reader that is not
 * the chat — Telegram, the settled announcement, the spoken reply.
 *
 * A request spans every run answering one trigger (continuations, approval
 * resumes, the closing summary), and each run stores its own reply id when it
 * closes. The answer is the newest of those whose row still exists: a reply the
 * person deleted is not resurrected, and the request's earlier reply stands in
 * for it. Null when no run of the request ended with a reply.
 *
 * Runs closed by a path that does not decide (a delegated task, a skill's
 * policy stop, recovery) are decided here first, so their reply is not lost.
 */
export async function findRequestReply(
  // Named `prisma` so the call-site ownership audit reads these queries.
  prisma: PrismaService,
  scope: RequestReplyScope,
  triggerMessageId: string,
): Promise<{ id: string; content: string } | null> {
  await decideStaleRuns(prisma, scope, 100, triggerMessageId);
  const runs = await prisma.agentTurn.findMany({
    where: {
      triggerMessageId,
      conversationId: scope.threadId,
      botId: scope.botId,
      bot: { userId: scope.userId },
      replyMessageId: { not: null },
    },
    orderBy: { sequence: 'desc' },
    select: { replyMessageId: true },
  });
  const ids = runs.flatMap((run) => (run.replyMessageId === null ? [] : [run.replyMessageId]));
  if (ids.length === 0) return null;
  const rows = await prisma.message.findMany({
    where: {
      id: { in: ids },
      conversationId: scope.threadId,
      conversation: { botId: scope.botId, bot: { userId: scope.userId } },
    },
    select: { id: true, content: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (row !== undefined) return { id: row.id, content: row.content };
  }
  return null;
}
