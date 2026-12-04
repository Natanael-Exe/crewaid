import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { resolveFiling } from './deliverable-filing.js';
import { writeTaskEvent } from './task-events.js';

/** What a bot's attachment says about itself when it becomes a deliverable. */
export type DeliverableFiling = {
  /** The message that started the turn: filing rules 2 and 3 read it. */
  readonly triggerMessageId: string;
  readonly publisherBotId?: string | undefined;
  /** Filing rule 1: ids the bot named on `attach_file`. */
  readonly taskId?: string | undefined;
  readonly goalId?: string | undefined;
  /** Where in the workspace the file was attached from, for `fs_read` later. */
  readonly sourcePath?: string | undefined;
  /** The bot's one-line note about the file. */
  readonly summary?: string | undefined;
};

type FilingIds = {
  readonly taskId?: string | undefined;
  readonly goalId?: string | undefined;
};

/**
 * Where a publish files: the task or goal the call named, else the one it
 * inherited (a delegation's). Named ids replace the inherited pair whole —
 * a named task beside an inherited goal can disagree, and `resolveFiling`
 * refuses a pair that does.
 */
export function filingIds(
  named: FilingIds,
  inherited: FilingIds | undefined,
): { taskId: string | undefined; goalId: string | undefined } {
  return named.taskId !== undefined || named.goalId !== undefined
    ? { taskId: named.taskId, goalId: named.goalId }
    : { taskId: inherited?.taskId, goalId: inherited?.goalId };
}

/**
 * The FILE deliverable for an attachment a bot's reply just claimed, inside
 * the claim's own transaction. Credit the publishing bot and link the task
 * activity to the reply that hosts the attachment, including delegated files.
 */
export async function recordFileDeliverable(
  tx: Prisma.TransactionClient,
  input: {
    readonly userId: string;
    readonly attachmentId: string;
    readonly replyId: string;
    readonly title: string;
    readonly filing: DeliverableFiling;
    /** A text-like file's head, for search (`extractSearchText`). */
    readonly searchText?: string | null;
    readonly fingerprint?: string;
  },
): Promise<{
  deliverableId: string;
  attachmentId: string;
  taskId: string | null;
  version: number;
  supersededDeliverableId: string | null;
}> {
  const { userId, filing } = input;
  const reply = await tx.message.findFirst({
    where: { id: input.replyId, conversation: { bot: { userId } } },
    select: { conversation: { select: { bot: { select: { id: true, name: true } } } } },
  });
  if (!reply) throw new NotFoundException('Attachment message not found');
  const bot =
    filing.publisherBotId === undefined
      ? reply.conversation.bot
      : await tx.bot.findFirst({
          where: { id: filing.publisherBotId, userId },
          select: { id: true, name: true },
        });
  if (bot === null) throw new NotFoundException('Publisher bot not found');
  const place = await resolveFiling(tx, userId, {
    taskId: filing.taskId,
    goalId: filing.goalId,
    triggerMessageId: filing.triggerMessageId,
  });

  // Preserve immutable prior snapshots of the SAME file and chain the newest
  // active snapshot to supersede them. A filename alone is not an identity —
  // every project has a `report.md` — so only snapshots filed in the same
  // place (task, else goal, else the same bot's unfiled work) and workspace
  // path count as earlier revisions. Older rows can lack the path.
  const sameFile: Prisma.DeliverableWhereInput =
    place.taskId !== null
      ? { taskId: place.taskId }
      : place.goalId !== null
        ? { taskId: null, goalId: place.goalId }
        : { taskId: null, goalId: null, botId: bot.id };
  const sourcePath = filing.sourcePath || undefined;
  // Serialize publishes of the same workspace path by the same producer.
  // The lock and lookup run in the claim transaction.
  if (sourcePath !== undefined && input.fingerprint !== undefined) {
    const identity = JSON.stringify([userId, bot.id, sourcePath]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(5390042, hashtext(${identity}))`;
  }

  const priorSnapshots = await tx.deliverable.findMany({
    where: {
      userId,
      kind: 'FILE',
      title: input.title,
      ...sameFile,
      ...(sourcePath === undefined ? {} : { sourcePath }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, supersededById: true },
  });

  if (sourcePath !== undefined && input.fingerprint !== undefined) {
    const duplicate = await tx.deliverable.findFirst({
      where: {
        userId,
        kind: 'FILE',
        title: input.title,
        botId: bot.id,
        sourcePath,
        fileFingerprint: input.fingerprint ?? null,
        supersededById: null,
        reviewState: { not: 'ARCHIVED' },
        attachment: { ownerId: userId, messageId: { not: null } },
        OR: [
          sameFile,
          ...(place.goalId === null
            ? []
            : place.taskId === null
              ? [{ goalId: place.goalId }]
              : [{ goalId: place.goalId, taskId: null }]),
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, attachmentId: true, taskId: true },
    });
    if (duplicate?.attachmentId) {
      if (place.taskId !== null && duplicate.taskId === null) {
        await tx.deliverable.update({
          where: { id: duplicate.id, userId },
          data: place,
        });
        await writeTaskEvent(
          tx,
          userId,
          place.taskId,
          { kind: 'BOT', botId: bot.id, botName: bot.name, messageId: input.replyId },
          'DELIVERABLE_LINKED',
          { deliverableId: duplicate.id, title: input.title },
        );
      }
      return {
        deliverableId: duplicate.id,
        attachmentId: duplicate.attachmentId,
        taskId: place.taskId ?? duplicate.taskId,
        version: Math.max(1, priorSnapshots.length),
        supersededDeliverableId: null,
      };
    }
  }

  const activePriorIds = priorSnapshots
    .filter((row) => row.supersededById === null)
    .map((row) => row.id);
  const version = priorSnapshots.length + 1;

  const deliverable = await tx.deliverable.create({
    data: {
      userId,
      kind: 'FILE',
      title: input.title,
      summary: filing.summary ?? null,
      botId: bot.id,
      attachmentId: input.attachmentId,
      sourcePath: filing.sourcePath ?? null,
      fileFingerprint: input.fingerprint ?? null,
      searchText: input.searchText ?? null,
      reviewState: 'READY',
      ...place,
    },
  });

  if (activePriorIds.length > 0) {
    await tx.deliverable.updateMany({
      where: { userId, id: { in: activePriorIds }, supersededById: null },
      data: { supersededById: deliverable.id },
    });
  }

  if (place.taskId !== null) {
    await writeTaskEvent(
      tx,
      userId,
      place.taskId,
      { kind: 'BOT', botId: bot.id, botName: bot.name, messageId: input.replyId },
      'DELIVERABLE_LINKED',
      { deliverableId: deliverable.id, title: deliverable.title },
    );
  }
  return {
    deliverableId: deliverable.id,
    attachmentId: input.attachmentId,
    taskId: place.taskId,
    version,
    supersededDeliverableId: activePriorIds[0] ?? null,
  };
}
