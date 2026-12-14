import type { Prisma } from '@prisma/client';

export type PendingWorkTriggerTarget = { readonly id: string } | { readonly taskId: string };

/**
 * Withdraws undispatched `PendingWorkTrigger` rows and deletes any linked
 * trigger messages that have not yet been admitted to a turn, steered into an
 * active run, or recorded as a `STARTED` brief. Callers must already hold row
 * locks on the owning `Task` and target `PendingWorkTrigger` rows.
 */
export async function withdrawPendingWorkTriggers(
  tx: Prisma.TransactionClient,
  userId: string,
  target: PendingWorkTriggerTarget,
): Promise<void> {
  const intents = await tx.pendingWorkTrigger.findMany({
    where: {
      userId,
      dispatchedAt: null,
      ...('id' in target ? { id: target.id } : { taskId: target.taskId }),
    },
    select: { id: true, taskId: true, assigneeBotId: true, messageId: true },
  });
  if (intents.length === 0) return;

  const messageIds = intents
    .map((intent) => intent.messageId)
    .filter((messageId): messageId is string => messageId !== null);

  const admittedMessageIds = new Set<string>();
  const startedMessageIds = new Set<string>();
  if (messageIds.length > 0) {
    const turns = await tx.agentTurn.findMany({
      where: {
        bot: { userId },
        OR: [{ triggerMessageId: { in: messageIds } }, { priorityTriggerId: { in: messageIds } }],
      },
      select: { triggerMessageId: true, priorityTriggerId: true },
    });
    for (const turn of turns) {
      admittedMessageIds.add(turn.triggerMessageId);
      if (turn.priorityTriggerId !== null) admittedMessageIds.add(turn.priorityTriggerId);
    }
    const startedEvents = await tx.taskEvent.findMany({
      where: { userId, type: 'STARTED', messageId: { in: messageIds } },
      select: { messageId: true },
    });
    for (const event of startedEvents) {
      if (event.messageId !== null) startedMessageIds.add(event.messageId);
    }
  }

  const admittedIntentIds: string[] = [];
  const withdrawnIntentIds: string[] = [];
  const deletableIntents: Array<{
    readonly messageId: string;
    readonly taskId: string;
    readonly assigneeBotId: string;
  }> = [];

  for (const intent of intents) {
    if (intent.messageId !== null && admittedMessageIds.has(intent.messageId)) {
      admittedIntentIds.push(intent.id);
      continue;
    }
    withdrawnIntentIds.push(intent.id);
    if (intent.messageId !== null && !startedMessageIds.has(intent.messageId)) {
      deletableIntents.push({
        messageId: intent.messageId,
        taskId: intent.taskId,
        assigneeBotId: intent.assigneeBotId,
      });
    }
  }

  if (admittedIntentIds.length > 0) {
    await tx.pendingWorkTrigger.updateMany({
      where: { userId, id: { in: admittedIntentIds }, dispatchedAt: null },
      data: { dispatchedAt: new Date() },
    });
  }

  if (withdrawnIntentIds.length > 0) {
    await tx.pendingWorkTrigger.deleteMany({
      where: { userId, id: { in: withdrawnIntentIds }, dispatchedAt: null },
    });
  }

  for (const entry of deletableIntents) {
    await tx.message.deleteMany({
      where: {
        id: entry.messageId,
        taskId: entry.taskId,
        author: 'USER',
        runId: null,
        steeredAt: null,
        conversation: { botId: entry.assigneeBotId, bot: { userId } },
      },
    });
  }
}
