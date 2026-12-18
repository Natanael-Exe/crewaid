import { modelMessagesToUIMessages, uiMessagesToWire, type ModelMessage } from '@tanstack/ai';
import {
  ChatStepsResponseSchema,
  ChatToolResultResponseSchema,
  messageDisplay,
  RUN_DISPLAY_RULE,
  STEP_PREVIEW_CHARS,
  type ChatStepsResponse,
  type ChatToolResultResponse,
} from '@crewaid/shared';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { reservationRole } from './prisma-message-store.js';
import { decideStaleRuns } from './run-display-decision.js';
import {
  aliasAssistantSegments,
  fromTranscriptRowForOperator,
  unaliasWireMessages,
} from './transcript.js';

/** The bot's own thread, for its owner. */
export type OwnedStepsScope = {
  readonly userId: string;
  readonly botId: string;
  readonly threadId: string;
};

/** The columns the operator projection reads, plus the run's stored answer. */
const OPERATOR_ROW = {
  id: true,
  author: true,
  fromBotId: true,
  runId: true,
  content: true,
  parts: true,
  createdAt: true,
  sequence: true,
  stopReason: true,
  taskId: true,
  routineId: true,
  initiativeId: true,
  chainId: true,
  hopCount: true,
  startsTopic: true,
  run: {
    select: {
      triggerMessageId: true,
      status: true,
      displayRule: true,
      displayStatus: true,
      replyMessageId: true,
      askMessageIds: true,
      outputMessageIds: true,
      failedSteps: true,
    },
  },
  attachments: {
    select: {
      id: true,
      filename: true,
      mimeType: true,
      sizeBytes: true,
      kind: true,
      durationMs: true,
    },
    orderBy: { id: 'asc' },
  },
} as const;

/**
 * `GET /bots/:id/chat/steps?threadId&triggerId` (D-259): one request's steps,
 * read when its receipt is opened, because the slim history leaves them out.
 *
 * Every row the bot wrote in the closed runs answering that trigger, in the
 * order they happened, each with its run's stored display. A running run's
 * rows are left out: the live stream already carries them. Tool results are
 * the bulk of a step's bytes (page text, command output), so a long one is
 * sent cut to `STEP_PREVIEW_CHARS` and listed in `cut` with its full size;
 * `loadOwnedToolResult` sends it whole.
 */
export async function loadOwnedSteps(
  prisma: PrismaService,
  scope: OwnedStepsScope,
  triggerId: string,
): Promise<ChatStepsResponse> {
  await decideStaleRuns(prisma, scope, 100, triggerId);
  const runs = await prisma.agentTurn.findMany({
    where: {
      triggerMessageId: triggerId,
      conversationId: scope.threadId,
      botId: scope.botId,
      bot: { userId: scope.userId },
      status: { not: 'running' },
    },
    select: { id: true },
  });
  if (runs.length === 0) return { messages: [], cut: [] };
  const rows = await prisma.message.findMany({
    where: {
      runId: { in: runs.map((run) => run.id) },
      conversationId: scope.threadId,
      author: { in: ['BOT', 'TOOL'] },
      fromBotId: scope.botId,
      conversation: { botId: scope.botId, bot: { userId: scope.userId } },
    },
    orderBy: { sequence: 'asc' },
    select: OPERATOR_ROW,
  });
  const messages: ModelMessage[] = [];
  const cut: { messageId: string; bytes: number }[] = [];
  for (const { attachments, ...row } of rows) {
    if (reservationRole(row, scope.botId) !== undefined) continue;
    const display =
      row.author === 'BOT' &&
      row.run?.displayRule === RUN_DISPLAY_RULE &&
      row.run.displayStatus === row.run.status
        ? messageDisplay(row.id, row.run)
        : undefined;
    const read = fromTranscriptRowForOperator(row, scope.botId, attachments, display);
    // A row this reader cannot read is left out of a view, never a failed one.
    if (!read.ok) continue;
    const message = withoutImageBytes(read.value);
    if (
      message.role === 'tool' &&
      typeof message.content === 'string' &&
      message.content.length > STEP_PREVIEW_CHARS
    ) {
      cut.push({ messageId: row.id, bytes: Buffer.byteLength(message.content, 'utf8') });
      messages.push({
        ...message,
        content: safePreviewSlice(message.content, STEP_PREVIEW_CHARS),
      });
    } else {
      messages.push(message);
    }
  }
  const wire = unaliasWireMessages(
    uiMessagesToWire(modelMessagesToUIMessages(aliasAssistantSegments(messages)), {
      includeSnapshotStructuredOutput: true,
    }),
  ).filter((message) => message.role !== 'reasoning');
  return ChatStepsResponseSchema.parse({ messages: wire, cut });
}

/**
 * A screen capture's result is stored as JSON carrying the whole image as
 * `base64`, so the model can be shown it again. A receipt shows the step, not
 * the picture: left in, every capture ran past `STEP_PREVIEW_CHARS` and got a
 * "Show all" that opened a wall of base64. What remains (path, size,
 * dimensions) still reads as the capture's result.
 */
function withoutImageBytes(message: ModelMessage): ModelMessage {
  if (message.role !== 'tool' || typeof message.content !== 'string') return message;
  if (!message.content.startsWith('{')) return message;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.content);
  } catch {
    return message;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return message;
  const fields: Record<string, unknown> = { ...parsed };
  if (typeof fields['base64'] !== 'string') return message;
  delete fields['base64'];
  return { ...message, content: JSON.stringify(fields) };
}

/** Slices without splitting a UTF-16 surrogate pair at the preview boundary. */
function safePreviewSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lastCode = text.charCodeAt(maxChars - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff
    ? text.slice(0, maxChars - 1)
    : text.slice(0, maxChars);
}

/**
 * `GET /bots/:id/chat/tool-result?threadId&messageId` (D-259): one tool
 * result whole, for "Show all" on a result the steps route cut. Anything but a
 * tool row the bot wrote in its own thread is null, which the route answers 404.
 */
export async function loadOwnedToolResult(
  prisma: PrismaService,
  scope: OwnedStepsScope,
  messageId: string,
): Promise<ChatToolResultResponse | null> {
  const row = await prisma.message.findFirst({
    where: {
      id: messageId,
      conversationId: scope.threadId,
      author: 'TOOL',
      fromBotId: scope.botId,
      conversation: { botId: scope.botId, bot: { userId: scope.userId } },
      OR: [{ runId: null }, { run: { status: { not: 'running' } } }],
    },
    select: OPERATOR_ROW,
  });
  if (row === null) return null;
  const { attachments, ...stored } = row;
  if (reservationRole(stored, scope.botId) !== undefined) return null;
  const read = fromTranscriptRowForOperator(stored, scope.botId, attachments);
  if (!read.ok || read.value.role !== 'tool') return null;
  const cleaned = withoutImageBytes(read.value);
  const { toolCallId, content, error } = cleaned;
  return ChatToolResultResponseSchema.parse({
    message: {
      id: stored.id,
      role: 'tool',
      toolCallId,
      content: typeof content === 'string' ? content : JSON.stringify(content),
      ...(error === undefined ? {} : { error }),
    },
  });
}
