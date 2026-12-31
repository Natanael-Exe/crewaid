import { Prisma } from '@prisma/client';
import {
  askUserQuestions,
  handoffQuestions,
  isHiddenOperatorMessage,
  PresentVisualInputSchema,
  type Question,
} from '@crewaid/shared';
import { openStoredMessageText } from '../../prisma/message-sealing.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { TranscriptBodySchema } from './transcript.js';

/**
 * Whether a question still waits on the person.
 *
 * A run stores the id of the message that asked (`askedMessageId`), and any
 * later message from the person, or a new topic, closes it: the card in the
 * chat goes by the same rule. A routine's prompt and a Work brief are stored as
 * the person's too, but nobody typed them, so they leave the question open.
 */

/** One stored call that asked, with everything it asked. */
export interface AskedCall {
  readonly toolCallId: string;
  readonly questions: readonly Question[];
}

/** The questions in a stored message's `parts`, one entry per call that asked. */
export function questionsIn(parts: unknown): readonly AskedCall[] {
  const body = TranscriptBodySchema.safeParse(parts);
  if (!body.success || body.data.role !== 'assistant') return [];
  return (body.data.toolCalls ?? []).flatMap((call) => {
    const questions = askedBy(call.function.name, call.function.arguments);
    return questions.length === 0 ? [] : [{ toolCallId: call.id, questions }];
  });
}

function askedBy(name: string, args: string): readonly Question[] {
  if (name !== 'ask_user' && name !== 'present_visual') return [];
  let input: unknown;
  try {
    input = JSON.parse(args) as unknown;
  } catch {
    return [];
  }
  if (name === 'ask_user') return askUserQuestions(input) ?? [];
  const visual = PresentVisualInputSchema.safeParse(input);
  if (!visual.success) return [];
  return visual.data.blocks.flatMap((block) =>
    block.kind === 'handoff' ? handoffQuestions(block) : [],
  );
}

/**
 * The rows after a question that may close it, oldest first. A wake-up event is
 * stored like something the person typed and only its sealed text says it is
 * not, so the rows are returned and `closes` reads them. The limit keeps a
 * question answered long ago from reading the whole thread after it: one typed
 * message is enough, and wake-ups do not come in runs this long.
 */
const LATER_ROWS = Prisma.sql`
  SELECT m.author, m."startsTopic", m.content AS "text", m.sequence
  FROM "Message" m
  WHERE m."conversationId" = asked."conversationId" AND m.sequence > asked.sequence
    AND (m."startsTopic"
      OR (m.author = 'USER'::"MessageAuthor" AND m."taskId" IS NULL AND m."routineId" IS NULL))
  ORDER BY m.sequence ASC
  LIMIT 20`;

interface LaterRow {
  readonly author: string | null;
  readonly startsTopic: boolean | null;
  readonly text: string | null;
}

function closes(row: LaterRow): boolean {
  if (row.startsTopic === true) return true;
  return (
    row.author !== null &&
    row.text !== null &&
    !isHiddenOperatorMessage(row.author, openStoredMessageText(row.text))
  );
}

/**
 * The user's bots whose thread waits on a choice; `botId` asks about one.
 *
 * Only each bot's newest question is looked at, because whatever closes it
 * closes the older ones. A delegated run answers its coordinator, not the
 * person, and a run still working has not decided what it asked.
 */
export async function openQuestionBots(
  prisma: PrismaService,
  userId: string,
  botId?: string,
): Promise<ReadonlySet<string>> {
  const rows = await prisma.$queryRaw<Array<{ botId: string } & LaterRow>>`
    SELECT asked."botId", later.author, later."startsTopic", later."text"
    FROM (
      SELECT DISTINCT ON (r."botId") r."botId", q."conversationId", q.sequence
      FROM "AgentTurn" r
      JOIN "Bot" b ON b.id = r."botId"
      JOIN "Message" q ON q.id = r."askedMessageId" AND q."conversationId" = r."conversationId"
      WHERE b."userId" = ${userId}
        AND (${botId ?? null}::text IS NULL OR r."botId" = ${botId ?? null})
        AND r.status <> 'running'
        AND r."delegatedByRunId" IS NULL
      ORDER BY r."botId", q.sequence DESC
    ) asked
    LEFT JOIN LATERAL (${LATER_ROWS}) later ON true`;
  const open = new Set(rows.map((row) => row.botId));
  for (const row of rows) if (closes(row)) open.delete(row.botId);
  return open;
}

/** Whether the question asked by the message at `sequence` still waits, for a late tap on it. */
export async function isQuestionOpen(
  prisma: PrismaService,
  scope: { readonly userId: string; readonly conversationId: string; readonly sequence: number },
): Promise<boolean> {
  const rows = await prisma.$queryRaw<LaterRow[]>`
    SELECT later.author, later."startsTopic", later."text"
    FROM (
      SELECT q."conversationId", q.sequence
      FROM "Message" q
      JOIN "Conversation" c ON c.id = q."conversationId"
      JOIN "Bot" b ON b.id = c."botId"
      WHERE q."conversationId" = ${scope.conversationId} AND q.sequence = ${scope.sequence}
        AND b."userId" = ${scope.userId}
    ) asked
    LEFT JOIN LATERAL (${LATER_ROWS}) later ON true`;
  return rows.length > 0 && !rows.some(closes);
}
