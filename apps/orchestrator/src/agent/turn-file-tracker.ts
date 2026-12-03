import { NativeToolInputs } from '@crewaid/shared';
import type { PrismaService } from '../prisma/prisma.service.js';
import { TranscriptBodySchema } from './persistence/transcript.js';
import { resolveAttachmentPath } from './workspace-attachment-file.js';

export const IMPLICIT_FILE_LIMIT = 8;

export type TurnFileTracker = {
  readonly startedAtSec: number;
  readonly writtenPaths: Set<string>;
  readonly attachedPaths: Set<string>;
  readonly touchedTaskIds: Set<string>;
  readonly pendingPaths: Set<string>;
  implicitCount: number;
  usedShell: boolean;
  hadPriorComputerWork: boolean;
  recordWritten(path: string): void;
  recordAttached(path: string): void;
  recordTouchedTask(taskId: string): void;
  markShellUsed(): void;
};

export function createTurnFileTracker(nowMs = Date.now()): TurnFileTracker {
  return {
    startedAtSec: Math.floor(nowMs / 1000) - 2,
    writtenPaths: new Set(),
    attachedPaths: new Set(),
    touchedTaskIds: new Set(),
    pendingPaths: new Set(),
    implicitCount: 0,
    usedShell: false,
    hadPriorComputerWork: false,
    recordWritten(path) {
      this.writtenPaths.add(path);
      this.attachedPaths.delete(path);
    },
    recordAttached(path) {
      this.attachedPaths.add(path);
    },
    recordTouchedTask(taskId) {
      this.touchedTaskIds.add(taskId);
    },
    markShellUsed() {
      this.usedShell = true;
    },
  };
}

export function isReviewOrDone(status: string | undefined): boolean {
  const normalized = status?.trim().toUpperCase();
  return normalized === 'IN_REVIEW' || normalized === 'DONE';
}

function readArgs(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Persisted results distinguish prior writes and filings from calls paused for approval. */
export async function seedTurnFileTrackerFromTrigger(
  prisma: PrismaService,
  {
    userId,
    botId,
    groupId = null,
    threadId,
    triggerMessageId,
  }: {
    userId: string;
    botId: string;
    /** The bot's group, so group-folder files resolve as `task_update` resolved them. */
    groupId?: string | null | undefined;
    threadId: string;
    triggerMessageId: string;
  },
): Promise<TurnFileTracker> {
  const runs = await prisma.agentTurn.findMany({
    where: { botId, bot: { userId }, conversationId: threadId, triggerMessageId },
    orderBy: { startedAt: 'asc' },
    select: {
      startedAt: true,
      messages: {
        select: {
          sequence: true,
          parts: true,
          attachments: {
            where: { ownerId: userId },
            select: { deliverable: { select: { sourcePath: true } } },
          },
        },
      },
    },
  });
  const tracker = createTurnFileTracker(runs[0]?.startedAt.getTime());
  const rows = runs.flatMap((run) => run.messages).sort((a, b) => a.sequence - b.sequence);
  const calls = new Map<string, { name: string; arguments: string }>();
  for (const row of rows) {
    const body = TranscriptBodySchema.safeParse(row.parts);
    if (!body.success) continue;
    if (body.data.role === 'assistant') {
      for (const call of body.data.toolCalls ?? []) calls.set(call.id, call.function);
    }
  }
  for (const row of rows) {
    const body = TranscriptBodySchema.safeParse(row.parts);
    if (!body.success) continue;
    const message = body.data;
    const call = message.role === 'tool' ? calls.get(message.toolCallId) : undefined;
    const taskUpdate =
      call?.name === 'task_update'
        ? NativeToolInputs.task_update.safeParse(readArgs(call.arguments)).data
        : undefined;
    if (message.role === 'tool' && call !== undefined && message.error === undefined) {
      const result = message.content;
      if (call.name === 'fs_write' || call.name === 'fs_edit') {
        // Successful tools report the normalized path, including their working directory.
        const path = (
          call.name === 'fs_write'
            ? /^wrote [\d,]+ bytes to (\/home\/bot\/[^\n]+)$/
            : /^edited (\/home\/bot\/[^\n]+) \(\d+ replacements?, lines /
        ).exec(result)?.[1];
        if (path !== undefined) tracker.recordWritten(path);
        tracker.hadPriorComputerWork = true;
      } else if (call.name === 'shell') {
        tracker.hadPriorComputerWork = true;
        tracker.markShellUsed();
      } else if (call.name === 'attach_file') {
        tracker.hadPriorComputerWork = true;
      }
      if (
        taskUpdate !== undefined &&
        isReviewOrDone(taskUpdate.status) &&
        result.startsWith('Updated ')
      ) {
        tracker.recordTouchedTask(taskUpdate.taskId);
      }
    }
    const explicit = new Set(
      (taskUpdate?.files ?? []).map((file) => {
        const path = resolveAttachmentPath({ botId, groupId }, file);
        return path.ok ? path.path : file;
      }),
    );
    for (const attachment of row.attachments) {
      const sourcePath = attachment.deliverable?.sourcePath;
      if (sourcePath == null) continue;
      tracker.recordAttached(sourcePath);
      tracker.hadPriorComputerWork = true;
      if (message.role === 'assistant' || (taskUpdate !== undefined && !explicit.has(sourcePath))) {
        tracker.implicitCount += 1;
      }
    }
  }
  return tracker;
}
