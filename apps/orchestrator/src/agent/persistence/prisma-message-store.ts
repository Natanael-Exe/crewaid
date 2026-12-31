import { isDeepStrictEqual } from 'node:util';
import {
  isHiddenOperatorMessage,
  isOpeningMessageId,
  messageDisplay,
  openingMessageId,
  RUN_DISPLAY_RULE,
} from '@crewaid/shared';
import { Prisma, type Message } from '@prisma/client';
import { modelMessagesToUIMessages, type ModelMessage } from '@tanstack/ai';
import { defineMessageStore, type MessagePage, type MessageStore } from '@tanstack/ai-persistence';
import type { StructuredLogger } from '../../logging/structured-logger.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import {
  COMPACTION_STATE_VERSION,
  parsePersistedCompactionState,
  stripImagesForCheckpoint,
  type PersistedCompactionState,
} from '../execution/compaction-state.js';
import {
  aliasAssistantSegments,
  assignTranscriptIds,
  fromTranscriptRow,
  fromTranscriptRowForOperator,
  toTranscriptRow,
  unaliasSegmentId,
  type TranscriptViolation,
} from './transcript.js';

/**
 * The library's `MessageStore` over `Conversation` and `Message`,
 * through the one Prisma client.
 *
 * A store is built for one principal and, while a run is writing, for that
 * run. The library's interface takes a bare thread id, so the principal is
 * what makes "this thread is yours" a check rather than an assumption: a
 * thread the principal does not own loads as empty and refuses a save, the
 * same answer as a thread that does not exist.
 *
 * The library's contract says `saveThread` overwrites. Crewaid's says it
 * reconciles and never deletes: a save inserts the messages it
 * does not have and updates the ones that changed, and a stored message the
 * save left out is kept and reported. Rows leave a thread only through the
 * D-147 routes, so no history a caller sends, short or empty, can truncate
 * the server's.
 */

/** Why a store refused. Each one is a server fault or a fenced writer, never a user's. */
export type TranscriptStoreErrorCode = 'THREAD_NOT_OWNED' | 'STALE_WRITER' | 'CONTRACT_VIOLATION';

export class TranscriptStoreError extends Error {
  constructor(
    readonly code: TranscriptStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscriptStoreError';
  }
}

export type MessageStoreScope = {
  /** The principal every thread is authorized against. */
  readonly userId: string;
  /**
   * The run writing through this store, or null for a reader. A save from a
   * run that is no longer its thread's newest run is a stale writer: a worker
   * that lost the run, still flushing what it had.
   */
  readonly runId: string | null;
  /**
   * The inter-bot chain the writing run answers. A row the run
   * creates carries it — the reply is in the chain at the same hop, because
   * nothing was delivered by it — and a row that already exists keeps the
   * chain its writer gave it.
   */
  readonly chain?: { readonly chainId: string | null; readonly hopCount: number };
  readonly initiativeId?: string | null;
  /** Required for a leased run; checked under the same transaction as its write. */
  readonly fence?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Server-owned composition joins the terminal transaction; never supplied by a client. */
  readonly transaction?: <T>(operation: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  /**
   * Who `loadThread` reads the thread for. `model` is the default and
   * is a turn's input: product rows are dropped and no column travels with a
   * message. `operator` is a hydrate: the notices and dividers are kept and
   * every message carries `metadata.crewaid`. A writer is always `model` —
   * the operator view exists on a store whose writes are refused.
   */
  readonly view?: 'model' | 'operator';
  /**
   * D-259: which rows an operator page carries. `full` (the default) is every
   * row. `slim` is what the chat shows — the person's messages, notices,
   * teammates' messages, and of the bot's own rows only a decided run's reply,
   * asks and outputs — chosen from stored ids so a step's sealed text is never
   * read to build the page. A run with no decision yet sends all its rows and
   * the client classifies them; a running run sends none, because the client
   * replays the live run from its event log.
   */
  readonly page?: 'full' | 'slim';
};

type Store = MessageStore & {
  /**
   * Take a message's place in the thread's order before its content exists.
   * A reply's row is inserted when its stream starts and a tool
   * result's when its call does, so a user message admitted mid-run sorts
   * after them, and the next run reads the conversation in the order it
   * happened. The later save fills the row in. False when the row was already
   * there, from an earlier attempt at this run.
   */
  readonly reserve: (
    threadId: string,
    message:
      | { readonly role: 'assistant'; readonly id: string }
      | { readonly role: 'tool'; readonly toolCallId: string },
  ) => Promise<boolean>;
  /**
   * Fill in this run's reserved opening line. Not a `saveThread`: the opening
   * is said to the person but is no part of the model's history, where a
   * trailing assistant message would read as a reply to continue.
   */
  readonly saveOpening: (threadId: string, content: string) => Promise<void>;
  /**
   * Put one of this run's replies back to the reservation shape, which
   * no reader shows or sends to a model. For a reply that must not stand as
   * the bot's words after its text was already snapshotted.
   */
  readonly withdraw: (threadId: string, messageId: string) => Promise<void>;
  /** Cross-turn compaction checkpoint validated during the last `loadThread` call. */
  readonly readCompactionState: () => PersistedCompactionState | null;
  /** Persist a new sealed compaction checkpoint on `Conversation.compactionState`. */
  readonly saveCompactionState: (
    threadId: string,
    input: {
      readonly throughMessageId: string;
      /**
       * Every message the checkpoint covers. The boundary is whichever of them
       * sits latest in the thread, not the last one in memory: see
       * `saveCompactionState`.
       */
      readonly coveredMessageIds?: readonly string[];
      readonly compacted: readonly ModelMessage[];
    },
  ) => Promise<void>;
};

export function createPrismaMessageStore(
  prisma: PrismaService,
  scope: MessageStoreScope,
  logger?: StructuredLogger,
): Store {
  const transaction =
    scope.transaction ??
    (<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>) =>
      prisma.$transaction(operation));
  // The chain columns a row this run creates carries. Written at
  // creation and never updated later: author, sender, run and every product
  // column are the row's, written once by whoever created it.
  const chainColumns: { chainId?: string; hopCount?: number } =
    scope.chain?.chainId == null
      ? {}
      : { chainId: scope.chain.chainId, hopCount: scope.chain.hopCount };
  const initiativeColumns: { initiativeId?: string } =
    scope.initiativeId == null ? {} : { initiativeId: scope.initiativeId };
  // Incremental save tracking: maps messageId -> canonical parts JSON + owner
  // runId already known to match Postgres for `syncedThreadId`. Only new or
  // changed messages are queried and decrypted in `saveThread`; `lockOwnedThread`
  // still fences every save.
  let syncedThreadId: string | undefined;
  const syncedParts = new Map<string, { readonly parts: unknown; readonly runId: string | null }>();
  let loadedCompactionState: PersistedCompactionState | null = null;
  let loadedCheckpointSequence = 0;

  const ownedThread = async (threadId: string) => {
    const thread = await prisma.conversation.findFirst({
      where: { id: threadId, bot: { userId: scope.userId } },
      select: { id: true, botId: true, compactionState: true },
    });
    return thread;
  };

  /**
   * A turn's input: the conversation as the model reads it. Product rows are
   * dropped and no column travels with a message.
   *
   * When a valid `Conversation.compactionState` exists for the current topic,
   * loads only rows with `sequence > throughSequence` and exposes the compacted
   * head via `readCompactionState()`.
   */
  const loadForModel = async (threadId: string): Promise<ModelMessage[]> => {
    const thread = await ownedThread(threadId);
    if (thread === null) {
      loadedCompactionState = null;
      loadedCheckpointSequence = 0;
      return [];
    }
    const after = await topicStart(prisma, thread.id);
    let effectiveAfter = after;
    loadedCompactionState = null;
    loadedCheckpointSequence = 0;
    const candidate = parsePersistedCompactionState(thread.compactionState);
    if (
      candidate !== null &&
      candidate.topicStartSequence === after &&
      candidate.throughSequence > after
    ) {
      const boundary = await prisma.message.findFirst({
        where: {
          conversationId: thread.id,
          id: candidate.throughMessageId,
          sequence: candidate.throughSequence,
        },
        select: { id: true },
      });
      if (boundary !== null) {
        loadedCompactionState = candidate;
        loadedCheckpointSequence = candidate.throughSequence;
        effectiveAfter = candidate.throughSequence;
      }
    }
    const rows = await prisma.message.findMany({
      // A `/new` boundary (or valid compaction checkpoint) is where the model's
      // loaded tail starts. Earlier rows stay in the transcript, and a save keeps them.
      where: { conversationId: thread.id, sequence: { gt: effectiveAfter } },
      orderBy: { sequence: 'asc' },
      select: {
        id: true,
        author: true,
        fromBotId: true,
        runId: true,
        content: true,
        parts: true,
        createdAt: true,
      },
    });
    syncedThreadId = thread.id;
    syncedParts.clear();
    const messages: ModelMessage[] = [];
    for (const row of rows) {
      // An ordering reservation is not output. In particular, it must not
      // satisfy a pending assistant tool call when an approval resumes.
      if (reservationRole(row, thread.botId) !== undefined) continue;
      // Said to the person, never part of the model's history (`saveOpening`).
      if (row.author === 'BOT' && isOpeningMessageId(row.id)) continue;
      const read = fromTranscriptRow(row, thread.botId);
      // A row that cannot be read is not skipped: a save of the shorter list
      // would then look like the thread losing a message.
      if (!read.ok) throw contract(read.violation, `message ${row.id}`);
      if (read.value !== null) {
        messages.push(read.value);
        syncedParts.set(row.id, { parts: row.parts, runId: row.runId });
      }
    }
    return messages;
  };

  /**
   * D-259: the ids of a slim page, newest first when paged. The selection reads
   * only columns that are never sealed — author, run, the run's stored reply,
   * ask and output ids — so building it decrypts nothing, and `limit` counts
   * rows the chat shows rather than raw rows, which a long run would otherwise
   * fill a page with.
   */
  const shownIds = async (
    thread: { readonly id: string; readonly botId: string },
    before: number | undefined,
    limit: number | undefined,
  ): Promise<string[]> => {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT m.id FROM "Message" m
      LEFT JOIN "AgentTurn" r ON r.id = m."runId"
      WHERE m."conversationId" = ${thread.id}
        ${before === undefined ? Prisma.empty : Prisma.sql`AND m.sequence < ${before}`}
        AND (
          m.author IN ('USER', 'SYSTEM')
          OR m."runId" IS NULL
          OR m."fromBotId" IS DISTINCT FROM ${thread.botId}
          OR (
            (r."displayRule" IS DISTINCT FROM ${RUN_DISPLAY_RULE}
              OR r."displayStatus" IS DISTINCT FROM r.status)
            AND r.status <> 'running'
          )
          OR m.id = r."replyMessageId"
          OR m.id = ANY(r."askMessageIds")
          OR m.id = ANY(r."outputMessageIds")
          OR (
            r.status IS DISTINCT FROM 'running'
            AND (
              EXISTS (SELECT 1 FROM "Attachment" a WHERE a."messageId" = m.id)
              OR (m."stopReason" IS NOT NULL AND m."stopReason" NOT IN ('', 'stop', 'tool-calls'))
            )
          )
        )
      ORDER BY m.sequence ${limit === undefined ? Prisma.sql`ASC` : Prisma.sql`DESC`}
      ${limit === undefined ? Prisma.empty : Prisma.sql`LIMIT ${limit}`}`;
    return rows.map((row) => row.id);
  };

  /**
   * A hydrate: the conversation as the operator reads it. The notices
   * and `/new` dividers the model never sees are kept, and every message
   * carries the §3.4 product projection, attachments included. A second select
   * rather than a conditional one, so Prisma types each row as what it is.
   */
  const loadForOperator = async (
    threadId: string,
    options?: { limit?: number; before?: string },
  ): Promise<ModelMessage[] | MessagePage> => {
    const thread = await ownedThread(threadId);
    if (thread === null) return [];
    const limit =
      options?.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
        ? Math.min(options.limit, 501)
        : undefined;
    let before: number | undefined;
    if (limit !== undefined && options?.before !== undefined) {
      const boundary = await prisma.message.findFirst({
        where: { id: options.before, conversationId: thread.id },
        select: { sequence: true },
      });
      if (boundary === null) return { messages: [], truncated: false };
      before = boundary.sequence;
    }
    const messages: ModelMessage[] = [];
    // One extra UI row lets the library discard a partial oldest tool group.
    // Reservations and folded tool results may require another bounded batch.
    while (true) {
      const where: Prisma.MessageWhereInput =
        scope.page === 'slim'
          ? { id: { in: await shownIds(thread, before, limit) }, conversationId: thread.id }
          : {
              conversationId: thread.id,
              ...(before === undefined ? {} : { sequence: { lt: before } }),
            };
      const rows = await prisma.message.findMany({
        where,
        orderBy: { sequence: limit === undefined ? 'asc' : 'desc' },
        ...(limit === undefined ? {} : { take: limit }),
        select: {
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
          automated: true,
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
        },
      });
      const batch: ModelMessage[] = [];
      for (const { attachments, ...row } of limit === undefined ? rows : [...rows].reverse()) {
        if (reservationRole(row, thread.botId) !== undefined) continue;
        if (isHiddenOperatorMessage(row.author, row.content)) continue;
        // Only the bot's own rows of a decided run say how the chat shows them;
        // an undecided run's rows carry no answer and the client decides.
        const display =
          row.author === 'BOT' &&
          row.fromBotId === thread.botId &&
          row.run?.displayRule === RUN_DISPLAY_RULE &&
          row.run.displayStatus === row.run.status
            ? messageDisplay(row.id, row.run)
            : undefined;
        const read = fromTranscriptRowForOperator(row, thread.botId, attachments, display);
        if (!read.ok) throw contract(read.violation, `message ${row.id}`);
        batch.push(read.value);
      }
      messages.unshift(...batch);
      if (limit === undefined) return messages;
      if (rows.length < limit) return { messages, truncated: false };
      const ui = modelMessagesToUIMessages(aliasAssistantSegments(messages));
      if (ui.length >= limit)
        return { messages, truncated: true, cursor: unaliasSegmentId(ui[0]!.id) };
      before = rows.at(-1)!.sequence;
    }
  };

  function loadThread(threadId: string): Promise<ModelMessage[]>;
  function loadThread(
    threadId: string,
    options: { limit?: number; before?: string },
  ): Promise<ModelMessage[] | MessagePage>;
  async function loadThread(
    threadId: string,
    options?: { limit?: number; before?: string },
  ): Promise<ModelMessage[] | MessagePage> {
    return scope.view === 'operator' ? loadForOperator(threadId, options) : loadForModel(threadId);
  }

  const saveThread = async (threadId: string, messages: ModelMessage[]): Promise<void> => {
    const newlySynced = new Map<
      string,
      { readonly parts: unknown; readonly runId: string | null }
    >();
    await transaction(async (tx) => {
      const thread = await lockOwnedThread(tx, threadId, scope);
      const named = assignTranscriptIds(messages, { threadId, runId: scope.runId });
      if (!named.ok) throw contract(named.violation, 'a message in the save');

      const sameThread = syncedThreadId === threadId;
      const ids = named.value.map((message) => message.id ?? '');
      // Skip querying/decrypting rows already synced in this store with identical
      // canonical parts and provenance; validate any new or changed rows against DB.
      const dirty: { readonly message: ModelMessage; readonly id: string }[] = [];
      for (const message of named.value) {
        const messageId = message.id ?? '';
        const priorSynced = sameThread ? syncedParts.get(messageId) : undefined;
        if (priorSynced !== undefined) {
          const candidate = toTranscriptRow(message, {
            threadBotId: thread.botId,
            runId: priorSynced.runId,
          });
          if (candidate.ok && isDeepStrictEqual(priorSynced.parts, candidate.value.parts)) {
            continue;
          }
        }
        dirty.push({ message, id: messageId });
      }

      if (dirty.length > 0) {
        const dirtyIds = dirty.map((entry) => entry.id);
        const prior = new Map(
          (
            await tx.message.findMany({
              where: { id: { in: dirtyIds } },
              select: {
                id: true,
                conversationId: true,
                runId: true,
                parts: true,
                content: true,
                author: true,
                fromBotId: true,
                createdAt: true,
              },
            })
          ).map((row) => [row.id, row]),
        );

        for (const { message, id: messageId } of dirty) {
          const existing = prior.get(messageId);
          if (existing !== undefined && existing.conversationId !== threadId) {
            // Ids are global; one that names another thread's row is never
            // moved, overwritten or duplicated here.
            throw new TranscriptStoreError(
              'CONTRACT_VIOLATION',
              `message ${existing.id} belongs to another thread`,
            );
          }
          if (existing !== undefined) {
            const reserved = reservationRole(existing, thread.botId);
            const previous =
              reserved === undefined ? fromTranscriptRow(existing, thread.botId) : undefined;
            if (
              reserved !== undefined
                ? reserved !== message.role
                : !previous?.ok || previous.value === null || previous.value.role !== message.role
            ) {
              throw new TranscriptStoreError(
                'CONTRACT_VIOLATION',
                'A save cannot change a stored message role.',
              );
            }
          }
          const ownerRunId = existing === undefined ? scope.runId : existing.runId;
          const row = toTranscriptRow(message, {
            threadBotId: thread.botId,
            // A stored message keeps the run that wrote it; only a new one is
            // this run's.
            runId: ownerRunId,
          });
          if (!row.ok) throw contract(row.violation, `message ${message.id ?? '(unnamed)'}`);

          if (existing === undefined) {
            await tx.message.create({
              data: {
                conversationId: threadId,
                ...row.value,
                ...chainColumns,
                ...initiativeColumns,
              },
            });
          } else if (!isDeepStrictEqual(existing.parts, row.value.parts)) {
            // The body only. Author, sender, run and every product column are
            // the row's, written once by whoever created it.
            await tx.message.update({
              where: { id: existing.id },
              data: { parts: row.value.parts, content: row.value.content },
            });
          }
          newlySynced.set(messageId, {
            parts: row.value.parts,
            runId: row.value.runId,
          });
        }
      }

      // Only rows the model was shown can be missing from its save: the ones
      // before the newest `/new` boundary or persisted compaction checkpoint were
      // never loaded.
      const loadedFloor = Math.max(
        await topicStart(tx, threadId),
        sameThread ? loadedCheckpointSequence : 0,
      );
      const left = await tx.message.count({
        where: {
          conversationId: threadId,
          author: { not: 'SYSTEM' },
          id: { notIn: ids },
          // Openings are never loaded for the model, so no save holds them.
          NOT: { author: 'BOT', id: { startsWith: openingMessageId('') } },
          sequence: { gt: loadedFloor },
        },
      });
      if (left > 0) {
        // Kept, and said. A full-replace save that dropped them
        // would let any history a caller sent truncate the server's.
        logger?.warn('transcript.save.omitted', {
          threadId,
          runId: scope.runId,
          omitted: left,
        });
      }
    });
    if (syncedThreadId !== threadId) {
      syncedThreadId = threadId;
      syncedParts.clear();
    }
    for (const [id, fp] of newlySynced) syncedParts.set(id, fp);
  };

  const reserve: Store['reserve'] = (threadId, message) =>
    transaction(async (tx) => {
      const thread = await lockOwnedThread(tx, threadId, scope);
      const named = assignTranscriptIds(
        [
          message.role === 'assistant'
            ? { id: message.id, role: 'assistant', content: '' }
            : { role: 'tool', toolCallId: message.toolCallId, content: '' },
        ],
        { threadId, runId: scope.runId },
      );
      const placeholder = named.ok ? named.value[0] : undefined;
      if (placeholder === undefined) {
        throw contract(named.ok ? { kind: 'missing-id' } : named.violation, 'a reservation');
      }
      const row = toTranscriptRow(placeholder, { threadBotId: thread.botId, runId: scope.runId });
      if (!row.ok) throw contract(row.violation, 'a reservation');
      const existing = await tx.message.findUnique({
        where: { id: row.value.id },
        select: {
          conversationId: true,
          parts: true,
          author: true,
          fromBotId: true,
          runId: true,
          content: true,
          id: true,
          createdAt: true,
        },
      });
      if (existing !== null) {
        const reserved = reservationRole(existing, thread.botId);
        const previous = fromTranscriptRow(existing, thread.botId);
        if (
          existing.conversationId !== threadId ||
          (reserved !== undefined
            ? reserved !== placeholder.role
            : !previous.ok || previous.value?.role !== placeholder.role)
        ) {
          throw new TranscriptStoreError(
            'CONTRACT_VIOLATION',
            'The reserved id already names another message.',
          );
        }
      }
      // Insert-if-absent: a reservation never clobbers content a save wrote.
      const inserted = await tx.message.createMany({
        data: [
          {
            conversationId: threadId,
            ...row.value,
            ...chainColumns,
            ...initiativeColumns,
            parts: Prisma.DbNull,
          },
        ],
        skipDuplicates: true,
      });
      return inserted.count > 0;
    });

  const saveOpening: Store['saveOpening'] = (threadId, content) =>
    transaction(async (tx) => {
      const thread = await lockOwnedThread(tx, threadId, scope);
      const row = toTranscriptRow(
        { id: openingMessageId(scope.runId ?? ''), role: 'assistant', content },
        { threadBotId: thread.botId, runId: scope.runId },
      );
      if (!row.ok) throw contract(row.violation, 'an opening line');
      const filled = await tx.message.updateMany({
        where: {
          id: row.value.id,
          conversationId: threadId,
          runId: scope.runId,
          author: 'BOT',
          fromBotId: thread.botId,
        },
        data: { content: row.value.content, parts: row.value.parts },
      });
      if (filled.count !== 1)
        throw new TranscriptStoreError(
          'CONTRACT_VIOLATION',
          'Only this run’s reserved opening can be filled in.',
        );
    });

  const withdraw: Store['withdraw'] = async (threadId, messageId) => {
    await transaction(async (tx) => {
      const thread = await lockOwnedThread(tx, threadId, scope);
      const withdrawn = await tx.message.updateMany({
        where: {
          id: messageId,
          conversationId: threadId,
          runId: scope.runId,
          author: 'BOT',
          fromBotId: thread.botId,
        },
        data: { content: '', parts: Prisma.DbNull },
      });
      if (withdrawn.count !== 1)
        throw new TranscriptStoreError(
          'CONTRACT_VIOLATION',
          'Only this run’s reply can be withdrawn.',
        );
    });
    if (syncedThreadId === threadId) syncedParts.delete(messageId);
  };

  const saveCompactionState: Store['saveCompactionState'] = async (threadId, input) => {
    if (input.compacted.length === 0) return;
    await transaction(async (tx) => {
      await lockOwnedThread(tx, threadId, scope);
      // The in-memory order of a run is not the thread's sequence order. A
      // tool result's row takes its place when the call starts, so a result
      // an approval resume appends last can sit before its sibling's row in
      // the thread. A boundary taken from the last message in memory would
      // then leave the sibling both in the compacted head and in the tail
      // loaded after it, and the provider would see its output twice.
      const covered =
        input.coveredMessageIds === undefined || input.coveredMessageIds.length === 0
          ? input.throughMessageId
          : { in: [...new Set([input.throughMessageId, ...input.coveredMessageIds])] };
      const boundary = await tx.message.findFirst({
        where: { conversationId: threadId, id: covered },
        orderBy: { sequence: 'desc' },
        select: { id: true, sequence: true },
      });
      if (boundary === null) return;
      const topic = await topicStart(tx, threadId);
      if (boundary.sequence <= topic) return;
      const payload: PersistedCompactionState = {
        version: COMPACTION_STATE_VERSION,
        topicStartSequence: topic,
        throughSequence: boundary.sequence,
        throughMessageId: boundary.id,
        compacted: stripImagesForCheckpoint(input.compacted),
      };
      await tx.conversation.update({
        where: { id: threadId },
        data: { compactionState: payload as unknown as Prisma.InputJsonValue },
      });
    });
  };

  return {
    ...defineMessageStore({ loadThread, saveThread }),
    reserve,
    saveOpening,
    withdraw,
    readCompactionState: () => loadedCompactionState,
    saveCompactionState,
  };
}

/** Only server-authored, run-owned empty rows can represent a reservation. */
export function reservationRole(
  row: Pick<Message, 'parts' | 'content' | 'author' | 'fromBotId' | 'runId'>,
  botId: string,
): 'assistant' | 'tool' | undefined {
  if (row.parts !== null || row.content !== '' || row.runId === null || row.fromBotId !== botId)
    return undefined;
  return row.author === 'BOT' ? 'assistant' : row.author === 'TOOL' ? 'tool' : undefined;
}

/**
 * Lock the thread for the length of a write and prove the principal owns it.
 *
 * `FOR UPDATE` on the conversation row serializes two saves of one thread, so
 * the second reads what the first wrote instead of racing it to an insert.
 * The ownership join is inside the same statement, so the row that is locked
 * is the row that was authorized.
 */
async function lockOwnedThread(
  tx: Prisma.TransactionClient,
  threadId: string,
  scope: MessageStoreScope,
): Promise<{ readonly botId: string }> {
  const rows = await tx.$queryRaw<{ botId: string }[]>`
    SELECT c."botId"
    FROM "Conversation" c
    JOIN "Bot" b ON b.id = c."botId"
    WHERE c.id = ${threadId} AND b."userId" = ${scope.userId}
    FOR UPDATE OF c
  `;
  const thread = rows[0];
  if (thread === undefined) {
    throw new TranscriptStoreError('THREAD_NOT_OWNED', 'no such thread');
  }

  if (scope.runId === null)
    throw new TranscriptStoreError('STALE_WRITER', 'A hydration store cannot write a transcript.');
  {
    const newest = await tx.agentTurn.findFirst({
      where: { conversationId: threadId },
      orderBy: { sequence: 'desc' },
      select: { id: true, workerId: true, driverEpoch: true },
    });
    if (newest?.id !== scope.runId) {
      throw new TranscriptStoreError(
        'STALE_WRITER',
        `run ${scope.runId} is not the newest run of its thread`,
      );
    }
    if ((newest.workerId !== null || newest.driverEpoch !== null) && scope.fence === undefined)
      throw new TranscriptStoreError(
        'STALE_WRITER',
        'A leased run requires its transactional writer fence.',
      );
    await scope.fence?.(tx);
  }
  return thread;
}

function contract(violation: TranscriptViolation, where: string): TranscriptStoreError {
  return new TranscriptStoreError('CONTRACT_VIOLATION', `${where}: ${violation.kind}`);
}

/**
 * The sequence a model's thread starts after: the newest `/new` boundary's,
 * or 0 for a thread with none.
 */
async function topicStart(
  client: Pick<Prisma.TransactionClient, 'message'>,
  conversationId: string,
): Promise<number> {
  const boundary = await client.message.findFirst({
    where: { conversationId, startsTopic: true },
    orderBy: { sequence: 'desc' },
    select: { sequence: true },
  });
  return boundary?.sequence ?? 0;
}
