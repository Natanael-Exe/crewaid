import { Prisma } from '@prisma/client';
import {
  askUserQuestions,
  handoffQuestions,
  PresentVisualInputSchema,
  type Question,
} from '@crewaid/shared';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { TranscriptBodySchema } from './transcript.js';

/**
 * Whether a question still waits on the person.
 *
 * A run stores the id of the message that asked (`askedMessageId`), and any
 * later message from the person, or a new topic, closes it: the card in the
 * chat goes by the same rule. A row the app wrote as the person (a routine's
 * prompt, a follow-up, a wake-up) was typed by nobody, so it leaves the
 * question open. Rows stored before `automated` existed are told by their task
 * or routine.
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

/** No later row closed the question `asked` (its thread and its place in it). */
const STILL_OPEN = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "Message" m
  WHERE m."conversationId" = asked."conversationId" AND m.sequence > asked.sequence
    AND (m."startsTopic"
      OR (m.author = 'USER'::"MessageAuthor" AND NOT m.automated
        AND m."taskId" IS NULL AND m."routineId" IS NULL)))`;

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
  const rows = await prisma.$queryRaw<Array<{ botId: string }>>`
    SELECT asked."botId"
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
    WHERE ${STILL_OPEN}`;
  return new Set(rows.map((row) => row.botId));
}

/** Whether the question asked by the message at `sequence` still waits, for a late tap on it. */
export async function isQuestionOpen(
  prisma: PrismaService,
  scope: { readonly userId: string; readonly conversationId: string; readonly sequence: number },
): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ sequence: number }>>`
    SELECT asked.sequence
    FROM "Message" asked
    JOIN "Conversation" c ON c.id = asked."conversationId"
    JOIN "Bot" b ON b.id = c."botId"
    WHERE asked."conversationId" = ${scope.conversationId} AND asked.sequence = ${scope.sequence}
      AND b."userId" = ${scope.userId}
      AND ${STILL_OPEN}`;
  return rows.length > 0;
}
