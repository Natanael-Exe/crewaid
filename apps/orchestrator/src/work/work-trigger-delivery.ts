import { triggerRowColumns } from '../agent/persistence/transcript.js';
import type { TanStackTurns } from '../agent/tanstack-turns.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { triggerBrief, triggerEnabled } from './work-trigger.js';
import { withdrawPendingWorkTriggers } from './work-trigger-withdrawal.js';

/**
 * An intent has two commits. First a row lock serializes message creation and
 * links the sealed message. Then the ordinary turn path admits it, outside
 * the transaction so it can use even a single-connection pool. A retry uses
 * the same message and run key, including after a crash between those commits.
 */
export async function deliverWorkTrigger(
  prisma: PrismaService,
  turns: TanStackTurns,
  userId: string,
  id: string,
): Promise<void> {
  const claim = await prisma.$transaction(async (tx) => {
    // Take the task first, as both reassignment and cascading deletion do.
    await tx.$executeRaw`SELECT 1 FROM "Task" WHERE "userId" = ${userId}
      AND id = (SELECT "taskId" FROM "PendingWorkTrigger" WHERE id = ${id} AND "userId" = ${userId})
      FOR UPDATE`;
    await tx.$executeRaw`SELECT 1 FROM "PendingWorkTrigger" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
    const intent = await tx.pendingWorkTrigger.findFirst({
      where: { id, userId, dispatchedAt: null },
      include: { task: { select: { userId: true, assigneeBotId: true } } },
    });
    if (!intent) return null;
    const { assigneeBotId: botId, taskId, actorBotId, trigger, title, note } = intent;
    const bot = await tx.bot.findFirst({
      where: { id: botId, userId },
      select: { workTriggers: true, conversation: { select: { id: true } } },
    });
    if (
      !bot ||
      actorBotId === botId ||
      intent.task.userId !== userId ||
      intent.task.assigneeBotId !== botId ||
      !triggerEnabled(bot.workTriggers, trigger)
    ) {
      // Withdraw stale or revoked work and any un-admitted trigger message
      // without claiming that it was admitted.
      await withdrawPendingWorkTriggers(tx, userId, { id });
      return null;
    }
    if (intent.messageId) return { messageId: intent.messageId, taskId, botId };
    const conversation =
      bot.conversation ?? (await tx.conversation.create({ data: { botId }, select: { id: true } }));
    const message = await tx.message.create({
      data: {
        conversationId: conversation.id,
        taskId,
        ...triggerRowColumns(botId, triggerBrief(trigger, taskId, title, note)),
      },
      select: { id: true },
    });
    await tx.pendingWorkTrigger.update({ where: { id, userId }, data: { messageId: message.id } });
    return { messageId: message.id, taskId, botId };
  });
  if (!claim) return;
  const { messageId, taskId, botId } = claim;
  const message = await prisma.message.findFirst({
    where: {
      id: messageId,
      taskId,
      task: { userId, assigneeBotId: botId },
      conversation: { botId, bot: { userId } },
    },
    select: { id: true, content: true, chainId: true, steeredAt: true, steeredByRunId: true },
  });
  if (!message) {
    // A cleared conversation or a reassignment isn't permission to recreate the message.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "Task" WHERE "userId" = ${userId} AND id = ${taskId} FOR UPDATE`;
      await tx.$executeRaw`SELECT 1 FROM "PendingWorkTrigger" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
      await withdrawPendingWorkTriggers(tx, userId, { id });
    });
    return;
  }
  // dispatchStored can also return without claiming a run, for example
  // behind an approval. Keep that intent until the message is actually
  // claimed, steered, or folded into a run by settlement.
  const workAdmission = () =>
    prisma.agentTurn.findFirst({
      where: {
        botId,
        bot: { userId },
        OR: [{ triggerMessageId: messageId }, { priorityTriggerId: messageId }],
      },
      select: { id: true },
    });
  const steered = message.steeredByRunId !== null && message.steeredAt !== null;
  if (!steered && !(await workAdmission())) {
    await turns.dispatchStored(userId, botId, {
      id: messageId,
      content: message.content,
      chainId: message.chainId,
      hopCount: 0,
      workIntentId: id,
      workTrigger: true,
    });
    if (!(await workAdmission())) return;
  }
  await prisma.pendingWorkTrigger.updateMany({
    where: { id, userId, messageId, dispatchedAt: null },
    data: { dispatchedAt: new Date() },
  });
}
