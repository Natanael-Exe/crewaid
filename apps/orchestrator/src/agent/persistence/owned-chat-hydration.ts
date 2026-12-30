import { uiMessagesToWire, type UIMessage } from '@tanstack/ai';
import {
  ChatHydrationSchema,
  CrewaidMessageMetadataSchema,
  mergeWebSources,
  WebSourceSchema,
  type ChatHydration,
  type RequestReceipt,
  type WebSource,
} from '@crewaid/shared';
import { Prisma, type TurnStatus } from '@prisma/client';
import { defineAIPersistence, reconstructChat, type MessageStore } from '@tanstack/ai-persistence';
import { openStoredWebSources } from '../../prisma/message-sealing.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { createPrismaInterruptStore, InterruptStoreError } from './prisma-interrupt-store.js';
import { createPrismaMessageStore } from './prisma-message-store.js';
import { createPrismaRunStore, projectRunError, RunStoreError } from './prisma-run-store.js';
import { decideStaleRuns } from './run-display-decision.js';
import { aliasAssistantSegments, unaliasSegmentId, unaliasWireMessages } from './transcript.js';

/** The bot's own thread, for its owner. */
export type OwnedChatScope = {
  readonly userId: string;
  readonly botId: string;
  readonly threadId: string;
};

/**
 * `GET /bots/:id/chat?threadId=`: the library's hydration over
 * read-only views of the owned stores. Every write authority refuses, so a read
 * can never admit, attach or consume anything, and only the bot's own thread is
 * authorized — any other id is the library's 403 before a row is read.
 *
 * D-259: `view` picks the page (`slim` is what the chat shows), and every page
 * carries one receipt per request on it. Runs closed before their decision was
 * stored are decided first, a bounded batch per read, so a page of old history
 * rarely has to fall back to sending all of a run's rows.
 */
export async function hydrateOwnedChat(
  prisma: PrismaService,
  scope: OwnedChatScope,
  request: Request,
  view: 'slim' | 'full' = 'full',
): Promise<Response> {
  const { userId, threadId } = scope;
  await decideStaleRuns(prisma, scope);
  const notRun = () => Promise.reject(new RunStoreError('RUN_NOT_ADMITTED'));
  const notInterrupt = () => Promise.reject(new InterruptStoreError('INTERRUPT_NOT_ADMITTED'));
  const transaction = <T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    prisma.$transaction(operation);
  // A hydrate reads the thread for the operator, not for the model.
  const baseMessages = createPrismaMessageStore(prisma, {
    userId,
    runId: null,
    view: 'operator',
    page: view,
  });
  // Keep distinct stored `<id>-segment-<n>` rows from folding into their base
  // row inside `reconstructChat`'s `modelMessagesToUIMessages` call (D-259).
  const messages: MessageStore = {
    ...baseMessages,
    loadThread: (async (
      id: string,
      options?: { limit?: number; before?: string },
    ): ReturnType<MessageStore['loadThread']> => {
      const loaded =
        options === undefined
          ? await baseMessages.loadThread(id)
          : await baseMessages.loadThread(id, options);
      if (Array.isArray(loaded)) return aliasAssistantSegments(loaded);
      return {
        ...loaded,
        messages: aliasAssistantSegments(loaded.messages),
      };
    }) as MessageStore['loadThread'],
  };
  const runs = createPrismaRunStore(
    prisma,
    { userId },
    { transaction, admitNew: notRun, assertWrite: notRun, projectError: projectRunError },
  );
  const interrupts = createPrismaInterruptStore(
    prisma,
    { userId },
    {
      transaction,
      locateProposal: notInterrupt,
      assertAttach: notInterrupt,
      assertCommit: notInterrupt,
    },
  );
  const response = await reconstructChat(
    defineAIPersistence({ stores: { messages, runs, interrupts } }),
    request,
    {
      authorize: (requested) => requested === threadId,
    },
  );
  if (!response.ok) return response;
  // This trusted library result is translated by its own codec, once, on the server.
  const body = (await response.json()) as {
    messages: UIMessage[];
    activeRun: unknown;
    interrupts: unknown;
    page?: unknown;
  };
  const wire = unaliasWireMessages(
    uiMessagesToWire(body.messages, { includeSnapshotStructuredOutput: true }),
  );
  // Provider reasoning stays internal to the execution engine and is excluded
  // from operator hydration payloads.
  const attributed = wire.filter((message) => message.role !== 'reasoning');
  const envelope = ChatHydrationSchema.parse({ ...body, messages: attributed });
  if (envelope.page?.truncated === true) {
    envelope.page = { truncated: true, cursor: unaliasSegmentId(envelope.page.cursor) };
  }
  if (envelope.activeRun !== null) {
    const active = await runs.get(envelope.activeRun.runId);
    if (active?.threadId === threadId) envelope.activeRun.startedAt = active.startedAt;
  }
  envelope.receipts = await requestReceipts(prisma, scope, envelope, request);
  return Response.json(envelope, { headers: response.headers });
}

type ReceiptRun = {
  readonly id: string;
  readonly triggerMessageId: string;
  readonly status: TurnStatus;
  readonly stepIndex: number;
  readonly failedSteps: number;
  readonly workingMs: number;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly webSources: unknown;
};

/**
 * Safely opens and validates one `AgentTurn.webSources` raw SQL column value.
 * Tolerates `null`, sealed envelopes, legacy plaintext JSON arrays, and
 * corrupt or non-array payloads without failing chat hydration.
 */
function parseRunWebSources(raw: unknown): WebSource[] {
  if (raw === null || raw === undefined) return [];
  let opened: unknown;
  try {
    opened = openStoredWebSources(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(opened)) return [];
  const parsed: WebSource[] = [];
  for (const entry of opened) {
    const result = WebSourceSchema.safeParse(entry);
    if (result.success) parsed.push(result.data);
  }
  return parsed;
}

/**
 * One receipt per request on the page, built from run columns only.
 *
 * A request is on the page when one of its rows is (the reply, an ask, a card),
 * or when its trigger falls inside the page's span — which keeps a request
 * whose reply was deleted, or whose trigger the person never sees, and that
 * left no row on the page. A receipt counts closed runs: a running run's work
 * is shown live, and a request whose only run is running has no receipt yet.
 */
async function requestReceipts(
  prisma: PrismaService,
  scope: OwnedChatScope,
  envelope: ChatHydration,
  request: Request,
): Promise<RequestReceipt[]> {
  const shown = new Set<string>();
  let oldest: number | undefined;
  for (const message of envelope.messages) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) continue;
    const metadata = message['metadata'];
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) continue;
    const crewaid = CrewaidMessageMetadataSchema.safeParse(metadata['crewaid']);
    if (!crewaid.success) continue;
    const { author, triggerId, sequence } = crewaid.data;
    if (typeof triggerId === 'string') shown.add(triggerId);
    if (author === 'USER' && typeof message['id'] === 'string') shown.add(message['id']);
    oldest = Math.min(oldest ?? sequence, sequence);
  }
  if (oldest === undefined) return [];
  // A complete page reaches back to the thread's start, so every older trigger
  // is on it too.
  const from = envelope.page?.truncated === true ? oldest : undefined;
  const cursor =
    envelope.page === undefined ? null : new URL(request.url).searchParams.get('before');
  const boundary =
    cursor === null || cursor === ''
      ? null
      : await prisma.message.findFirst({
          where: {
            id: cursor,
            conversationId: scope.threadId,
            conversation: { bot: { userId: scope.userId } },
          },
          select: { sequence: true },
        });
  const runs = await prisma.$queryRaw<ReceiptRun[]>`
    SELECT r.id, r."triggerMessageId", r.status, r."stepIndex", r."failedSteps",
      r."workingMs", r."startedAt", r."endedAt", r."webSources"
    FROM "AgentTurn" r
    JOIN "Bot" b ON b.id = r."botId"
    LEFT JOIN "Message" t ON t.id = r."triggerMessageId" AND t."conversationId" = r."conversationId"
    WHERE r."conversationId" = ${scope.threadId}
      AND r."botId" = ${scope.botId}
      AND b."userId" = ${scope.userId}
      AND (
        ${shown.size === 0 ? Prisma.sql`FALSE` : Prisma.sql`r."triggerMessageId" = ANY(${[...shown]}::text[])`}
        OR (
          t.id IS NOT NULL
          ${from === undefined ? Prisma.empty : Prisma.sql`AND t.sequence >= ${from}`}
          ${boundary === null ? Prisma.empty : Prisma.sql`AND t.sequence < ${boundary.sequence}`}
        )
      )
    ORDER BY r.sequence ASC`;
  const requests = new Map<string, ReceiptRun[]>();
  for (const run of runs)
    requests.set(run.triggerMessageId, [...(requests.get(run.triggerMessageId) ?? []), run]);
  const receipts: RequestReceipt[] = [];
  for (const [triggerId, all] of requests) {
    const closed = all.filter((run) => run.status !== 'running');
    if (closed.length === 0) continue;
    const working = closed.length !== all.length;
    let webSources: WebSource[] = [];
    for (const run of closed) {
      const runSources = parseRunWebSources(run.webSources);
      if (runSources.length > 0) {
        webSources = mergeWebSources(webSources, runSources);
      }
    }
    receipts.push({
      triggerId,
      runIds: closed.map((run) => run.id),
      startedAt: new Date(Math.min(...all.map((run) => run.startedAt.getTime()))),
      endedAt: working
        ? null
        : new Date(Math.max(...closed.map((run) => (run.endedAt ?? run.startedAt).getTime()))),
      workingMs: closed.reduce((sum, run) => sum + run.workingMs, 0),
      steps: closed.reduce((sum, run) => sum + run.stepIndex, 0),
      failed: closed.reduce((sum, run) => sum + run.failedSteps, 0),
      webSources,
    });
  }
  return receipts;
}
