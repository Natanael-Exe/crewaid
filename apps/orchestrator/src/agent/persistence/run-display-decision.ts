import { Prisma, type TurnStatus } from '@prisma/client';
import { z } from 'zod';
import {
  decideRunDisplay,
  projectPublicSpeech,
  RUN_DISPLAY_RULE,
  toolResultFailed,
  type RunDisplay,
  type RunDisplayStatus,
  type RunStep,
  type RunToolCall,
} from '@crewaid/shared';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { fromTranscriptRow, toolResultMessageId } from './transcript.js';

export type RunDisplayScope = {
  readonly userId: string;
  readonly botId: string;
  readonly threadId: string;
  readonly runId: string;
};

/**
 * The part of a `crewaid.tool-approval` proposal this needs: which call the
 * person was asked about. Read loosely so a proposal shape change elsewhere
 * cannot make a run undecidable; any other interrupt kind is skipped.
 */
const ApprovalProposalSchema = z
  .object({ type: z.literal('crewaid.tool-approval'), toolCallId: z.string().min(1) })
  .passthrough();

/**
 * Applies the D-259 rule to one run and stores the answer on it.
 *
 * Runs inside the transaction that closes the run, after its last rows are
 * written, so the stored answer and the run's status change together. This is
 * the one place that reads a run's step text and tool results to decide what
 * the chat shows; every reader after it uses the stored ids. The write is
 * conditional on the run still having the status it was decided for, so a
 * stale decision can never be stored over a newer one.
 *
 * Returns null, writing nothing, when the run is not this user's.
 */
export async function recordRunDisplay(
  tx: Prisma.TransactionClient,
  scope: RunDisplayScope,
  status: TurnStatus,
): Promise<RunDisplay | null> {
  const owned = await tx.agentTurn.findFirst({
    where: {
      id: scope.runId,
      botId: scope.botId,
      conversationId: scope.threadId,
      bot: { userId: scope.userId },
    },
    select: { id: true },
  });
  if (owned === null) return null;
  const rows = await tx.message.findMany({
    where: {
      runId: scope.runId,
      conversationId: scope.threadId,
      author: { in: ['BOT', 'TOOL'] },
      conversation: { bot: { id: scope.botId, userId: scope.userId } },
    },
    orderBy: { sequence: 'asc' },
    select: STORED_ROW,
  });
  const carriedOn = await questionResultsCarriedOn(tx, scope, new Map([[scope.runId, rows]]));
  const interrupts = await tx.runInterrupt.findMany({
    where: { runId: scope.runId, userId: scope.userId },
    select: { payload: true, status: true, response: true },
  });
  const asked = new Set<string>();
  const denied = new Set<string>();
  for (const interrupt of interrupts) {
    const proposal = ApprovalProposalSchema.safeParse(interrupt.payload);
    if (!proposal.success) continue;
    asked.add(proposal.data.toolCallId);
    if (
      interrupt.status === 'resolved' &&
      typeof interrupt.response === 'object' &&
      interrupt.response !== null &&
      !Array.isArray(interrupt.response) &&
      (interrupt.response as Record<string, unknown>)['approved'] === false
    ) {
      denied.add(proposal.data.toolCallId);
    }
  }
  const display = decideRunDisplay(
    stepsOf([...rows, ...(carriedOn.get(scope.runId) ?? [])], asked, denied, scope.botId),
    ruleStatus(status),
  );
  await tx.agentTurn.updateMany({
    where: {
      id: scope.runId,
      botId: scope.botId,
      conversationId: scope.threadId,
      status,
      bot: { userId: scope.userId },
    },
    data: {
      replyMessageId: display.replyMessageId,
      askMessageIds: [...display.askMessageIds],
      askedMessageId: display.askedMessageId,
      outputMessageIds: [...display.outputMessageIds],
      failedSteps: display.failedSteps,
      displayRule: RUN_DISPLAY_RULE,
      displayStatus: status,
    },
  });
  return display;
}

/**
 * Decides this thread's closed runs whose stored answer is missing or stale:
 * closed before the rule existed, decided by an older rule, or moved to another
 * status by a path that does not decide (a recovered or reaped run). Newest
 * first, so the page a person opens is decided first; each run in its own
 * short transaction. Returns how many it decided.
 */
export async function decideStaleRuns(
  prisma: PrismaService,
  scope: Omit<RunDisplayScope, 'runId'>,
  limit = 100,
  triggerMessageId?: string,
): Promise<number> {
  const stale = await prisma.$queryRaw<Array<{ id: string; status: TurnStatus }>>`
    SELECT r.id, r.status FROM "AgentTurn" r JOIN "Bot" b ON b.id = r."botId"
    WHERE r."conversationId" = ${scope.threadId} AND r."botId" = ${scope.botId}
      AND b."userId" = ${scope.userId} AND r.status <> 'running'
      ${triggerMessageId === undefined ? Prisma.empty : Prisma.sql`AND r."triggerMessageId" = ${triggerMessageId}`}
      AND (r."displayRule" IS DISTINCT FROM ${RUN_DISPLAY_RULE}
        OR r."displayStatus" IS DISTINCT FROM r.status)
    ORDER BY r.sequence DESC
    LIMIT ${limit}`;
  if (stale.length === 0) return 0;

  const staleIds = stale.map((run) => run.id);
  const [allRows, allInterrupts] = await Promise.all([
    prisma.message.findMany({
      where: {
        runId: { in: staleIds },
        conversationId: scope.threadId,
        author: { in: ['BOT', 'TOOL'] },
        conversation: { bot: { id: scope.botId, userId: scope.userId } },
      },
      orderBy: { sequence: 'asc' },
      select: STORED_ROW,
    }),
    prisma.runInterrupt.findMany({
      where: { runId: { in: staleIds }, userId: scope.userId },
      select: { runId: true, payload: true, status: true, response: true },
    }),
  ]);

  const rowsByRun = new Map<string, StoredRow[]>();
  for (const row of allRows) {
    if (row.runId === null) continue;
    let bucket = rowsByRun.get(row.runId);
    if (bucket === undefined) {
      bucket = [];
      rowsByRun.set(row.runId, bucket);
    }
    bucket.push(row);
  }
  const carriedOn = await questionResultsCarriedOn(prisma, scope, rowsByRun);
  const interruptsByRun = new Map<
    string,
    Array<{ payload: unknown; status: string; response: unknown }>
  >();
  for (const interrupt of allInterrupts) {
    let bucket = interruptsByRun.get(interrupt.runId);
    if (bucket === undefined) {
      bucket = [];
      interruptsByRun.set(interrupt.runId, bucket);
    }
    bucket.push(interrupt);
  }

  const decisions = stale.map((run) => {
    const asked = new Set<string>();
    const denied = new Set<string>();
    for (const interrupt of interruptsByRun.get(run.id) ?? []) {
      const proposal = ApprovalProposalSchema.safeParse(interrupt.payload);
      if (!proposal.success) continue;
      asked.add(proposal.data.toolCallId);
      if (
        interrupt.status === 'resolved' &&
        typeof interrupt.response === 'object' &&
        interrupt.response !== null &&
        !Array.isArray(interrupt.response) &&
        (interrupt.response as Record<string, unknown>)['approved'] === false
      ) {
        denied.add(proposal.data.toolCallId);
      }
    }
    const display = decideRunDisplay(
      stepsOf(
        [...(rowsByRun.get(run.id) ?? []), ...(carriedOn.get(run.id) ?? [])],
        asked,
        denied,
        scope.botId,
      ),
      ruleStatus(run.status),
    );
    return { run, display };
  });

  const BATCH_SIZE = 20;
  let decided = 0;
  for (let start = 0; start < decisions.length; start += BATCH_SIZE) {
    const chunk = decisions.slice(start, start + BATCH_SIZE);
    decided += await prisma.$transaction(async (tx) => {
      let updatedCount = 0;
      for (const { run, display } of chunk) {
        const res = await tx.agentTurn.updateMany({
          where: {
            id: run.id,
            botId: scope.botId,
            conversationId: scope.threadId,
            status: run.status,
            bot: { userId: scope.userId },
          },
          data: {
            replyMessageId: display.replyMessageId,
            askMessageIds: [...display.askMessageIds],
            askedMessageId: display.askedMessageId,
            outputMessageIds: [...display.outputMessageIds],
            failedSteps: display.failedSteps,
            displayRule: RUN_DISPLAY_RULE,
            displayStatus: run.status,
          },
        });
        if (res.count > 0) updatedCount += 1;
      }
      return updatedCount;
    });
  }
  return decided;
}

const STORED_ROW = {
  id: true,
  author: true,
  fromBotId: true,
  runId: true,
  parts: true,
  content: true,
  createdAt: true,
  _count: { select: { attachments: true } },
} satisfies Prisma.MessageSelect;

type StoredRow = Parameters<typeof fromTranscriptRow>[0] & {
  readonly content: string;
  readonly _count: { readonly attachments: number };
};

/**
 * The results of `ask_user` calls whose run paused before running them, by the
 * run that made the call. An approval in the same step pauses the run, and the
 * run that carries it on then shows the question and stores the result as its
 * own row. Without that row the question would look like it was never shown.
 */
async function questionResultsCarriedOn(
  prisma: Pick<Prisma.TransactionClient, 'message'>,
  scope: Omit<RunDisplayScope, 'runId'>,
  rowsByRun: ReadonlyMap<string, readonly StoredRow[]>,
): Promise<ReadonlyMap<string, readonly StoredRow[]>> {
  const askedIn = new Map<string, string>();
  for (const [runId, rows] of rowsByRun) {
    const stored = new Set(rows.map((row) => row.id));
    for (const row of rows) {
      const read = row.author === 'BOT' ? fromTranscriptRow(row, scope.botId) : null;
      if (read?.ok !== true || read.value === null) continue;
      for (const call of read.value.toolCalls ?? []) {
        const id = toolResultMessageId(scope.threadId, runId, call.id);
        if (call.function.name === 'ask_user' && !stored.has(id)) askedIn.set(id, runId);
      }
    }
  }
  const byRun = new Map<string, StoredRow[]>();
  if (askedIn.size === 0) return byRun;
  const results = await prisma.message.findMany({
    where: {
      id: { in: [...askedIn.keys()] },
      author: 'TOOL',
      conversationId: scope.threadId,
      conversation: { bot: { id: scope.botId, userId: scope.userId } },
    },
    select: STORED_ROW,
  });
  for (const row of results) {
    const runId = askedIn.get(row.id);
    if (runId !== undefined) byRun.set(runId, [...(byRun.get(runId) ?? []), row]);
  }
  return byRun;
}

/** One own-bot assistant row is one step; TOOL rows answer its calls. */
function stepsOf(
  rows: readonly StoredRow[],
  asked: ReadonlySet<string>,
  denied: ReadonlySet<string>,
  botId: string,
): RunStep[] {
  const read = rows.flatMap((row) => {
    const result = fromTranscriptRow(row, botId);
    return result.ok && result.value !== null ? [{ row, message: result.value }] : [];
  });
  const assistants = read.filter(
    ({ row, message }) => message.role === 'assistant' && row.fromBotId === botId,
  );
  const callsById = new Map<string, { readonly name: string; readonly input: unknown }>();
  for (const { message } of assistants)
    for (const toolCall of message.toolCalls ?? [])
      callsById.set(toolCall.id, {
        name: toolCall.function.name,
        input: parseArguments(toolCall.function.arguments),
      });
  const results = new Map<
    string,
    { readonly id: string; readonly failed: boolean; readonly hasAttachment: boolean }
  >();
  for (const { row, message } of read) {
    if (message.role !== 'tool' || message.toolCallId === undefined) continue;
    const call = callsById.get(message.toolCallId);
    const tanstack: unknown = message.metadata?.['tanstack'];
    const toolResultOutcome =
      typeof tanstack === 'object' && tanstack !== null && !Array.isArray(tanstack)
        ? (tanstack as Record<string, unknown>)['toolResultOutcome']
        : undefined;
    results.set(message.toolCallId, {
      id: row.id,
      failed:
        message.error !== undefined ||
        toolResultOutcome !== undefined ||
        denied.has(message.toolCallId) ||
        toolResultFailed(call?.name ?? '', row.content, call?.input),
      hasAttachment: row._count.attachments > 0,
    });
  }
  return assistants.map(({ row, message }) => ({
    id: row.id,
    hasText: projectPublicSpeech(row.content).trim() !== '',
    hasAttachment: row._count.attachments > 0,
    toolCalls: (message.toolCalls ?? []).map((toolCall): RunToolCall => ({
      id: toolCall.id,
      name: toolCall.function.name,
      input: callsById.get(toolCall.id)?.input,
      resultMessageId: results.get(toolCall.id)?.id ?? null,
      failed: (results.get(toolCall.id)?.failed ?? false) || denied.has(toolCall.id),
      approvalRequested: asked.has(toolCall.id),
      hasAttachment: results.get(toolCall.id)?.hasAttachment ?? false,
    })),
  }));
}

/** Arguments are model output; unparseable ones are simply not a visual that asks. */
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function ruleStatus(status: TurnStatus): RunDisplayStatus {
  switch (status) {
    case 'running':
    case 'interrupted':
    case 'completed':
    case 'failed':
    case 'aborted':
      return status;
  }
}
