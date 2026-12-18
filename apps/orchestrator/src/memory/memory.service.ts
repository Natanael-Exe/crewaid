import { createHash } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { MemoryKind, MemoryStatus, Prisma } from '@prisma/client';
import { containsVaultPlaceholder } from './memory-select.js';
import type { MemoryQuery, MemoryRow } from '@crewaid/shared';

import { PrismaService } from '../prisma/prisma.service.js';
import { searchTranscripts } from '../messages/transcript-search.js';
import type { SelectableMemory } from './memory-select.js';

/**
 * the thin Prisma layer under the memory.
 *
 * Every decision about WHICH memories matter lives in `memory-select.ts`,
 * which is pure and has no database behind it. This file only fetches, and
 * the split is what lets the eval corpus grade the ranking without a
 * Postgres anywhere near it.
 *
 * every query here is scoped by `userId` in the WHERE clause. Never a
 * post-filter — a post-filter hides a missing scope instead of failing on it,
 * and for `$queryRaw`, where there is no `where` for the allowlist test to
 * inspect, the scope is an interpolated PARAMETER and never string
 * concatenation.
 */

export { MEMORY_FACT_MAX_CHARS } from '@crewaid/shared';

/**
 * The most the whole memory may be, carried over unchanged — the
 * storage moved, the reason did not: "a memory that fills a context window has
 * stopped paying for itself."
 */
export const MEMORY_TOTAL_MAX_CHARS = 16_000;

/**
 * how long working state stays true.
 *
 * TASK_STATE is the one kind with a hard rule rather than a tunable. Working
 * state that ages into a permanent preference is how a memory system starts
 * telling a bot that a migration it finished last month still needs
 * validating — and unlike a stale FACT, nobody ever thinks to `forget` it,
 * because it was true when it was written.
 *
 * Seven days: long enough to survive a weekend and a week of other work,
 * short enough that a stale one is embarrassing rather than damaging. It is a
 * CEILING, not a lifetime — the usual way a TASK_STATE ends is being replaced
 * by the next one.
 */
export const TASK_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What two statements of "the same fact" have in common.
 *
 * Case and surrounding whitespace never distinguish two claims, and neither
 * does a trailing full stop — a model that writes "Deploys run from the repo
 * root" today and "deploys run from the repo root." tomorrow has not learned
 * anything new. Deliberately NOT stemming or reordering words: a normaliser
 * clever enough to call two different sentences equal will eventually swallow
 * a correction, which is the expensive direction to be wrong in.
 */
export function normalizeClaim(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/, '');
}

/** The tombstone key. Hashed so an erased claim's text is not itself stored forever. */
export function claimHashOf(text: string): string {
  return createHash('sha256').update(normalizeClaim(text)).digest('hex');
}

/** Marks a captured CANDIDATE as a proposed replacement for the memory it names. */
export const SUPERSEDE_PROPOSAL_PREFIX = 'proposed_supersedes:';

/** The memory a proposed replacement would retire, or null for an ordinary candidate. */
export function supersedeTargetOf(detail: string | null): string | null {
  if (detail === null || !detail.startsWith(SUPERSEDE_PROPOSAL_PREFIX)) return null;
  const id = detail.slice(SUPERSEDE_PROPOSAL_PREFIX.length).trim();
  return id === '' ? null : id;
}

/** Serializes extraction commits with other extracts and erasures by this owner. */
export async function lockMemoryDistillation(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(5390041::int, hashtext(${userId}))`;
}

/** Retire a live row and suppress its re-extraction under the owner's lock. */
export async function supersedeLocked(
  tx: Prisma.TransactionClient,
  userId: string,
  old: { id: string; botId: string | null; groupId: string | null; text: string },
  replacementId: string,
): Promise<void> {
  await tx.memory.update({
    where: {
      id: old.id,
      userId,
      botId: old.botId,
      groupId: old.groupId,
    },
    data: { status: 'SUPERSEDED', supersededAt: new Date(), supersededById: replacementId },
  });
  await tx.memoryTombstone.createMany({
    data: [{ userId, botId: old.botId, groupId: old.groupId, claimHash: claimHashOf(old.text) }],
    skipDuplicates: true,
  });
}

/** One excerpt from a past conversation, with the matched words marked. */
export interface TranscriptHit {
  readonly id: string;
  readonly author: 'USER' | 'BOT';
  readonly createdAt: Date;
  /** ts_headline output: the matching fragments, not the whole message. */
  readonly excerpt: string;
  readonly rank: number;
}

/** What a search returned, with the scores it was found by. */
export interface MemorySearchHit extends SelectableMemory {
  /** Full-text relevance (`ts_rank_cd`); 0 for a row only the fuzzy match found. */
  readonly rank: number;
  /** Trigram `word_similarity` to the query; 0 when the fuzzy match did not run or missed. */
  readonly similarity: number;
  /**
   * A DECISION's rationale, or where an OBSERVED claim came from (D-079).
   * Read back by the tools so the reason travels with the claim, and never
   * injected as fact.
   */
  readonly detail: string | null;
  /**
   * Where an OBSERVED claim came from. Carried out of the query because the
   * tool has to ATTRIBUTE such a claim rather than present it as established
   * — an unattributed line read off a web page is indistinguishable
   * from something the user said.
   */
  readonly sourceRef: string | null;
}

/**
 * How many rows the turn-start read will look at before the selector bounds
 * them by characters. Generous, because the selector's budget is the real
 * bound and this only stops a pathological corpus from being loaded whole.
 */
export const INJECTION_CANDIDATE_LIMIT = 200;

/**
 * How close a fuzzy match must be (`word_similarity`, 0–1) to count.
 *
 * `word_similarity` scores the query against the best-matching stretch of a
 * memory, so a typo ("stagng" for "staging") or a word inside a compound
 * ("migration" in "Datenbankmigration") scores well, while a query sharing a
 * few incidental letters with a row does not. Below one half, matches stop
 * being the same word.
 */
export const MEMORY_FUZZY_FLOOR = 0.5;

/** Each signal's list size before fusion: room for the fused order to differ. */
const FUSION_POOL = 24;

/** Reciprocal-rank-fusion constant: the usual 60, which flattens the top of each list. */
const RRF_K = 60;

/** What two memories must share (`similarity`, 0–1) before `remember` points at the older one. */
export const MEMORY_CONFLICT_FLOOR = 0.5;

interface MemoryWrite {
  userId: string;
  botId: string | null;
  /** Optional group scope (D-250); mutually exclusive with botId. */
  groupId?: string | null;
  /** The bot establishing the claim. Recorded so shared facts render with a name. */
  authorBotId?: string | null;
  kind: MemoryKind;
  text: string;
  detail?: string | undefined;
  messageId?: string | undefined;
}

type RememberResult =
  | { status: 'stale' }
  | { status: 'full'; used: number }
  | { status: 'created' | 'confirmed' | 'promoted'; text: string };

@Injectable()
export class MemoryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Builds the scope disjunction for a bot: account-wide workspace memories
   * (`botId = null, groupId = null`), the bot's private memories (`botId`),
   * and — when the bot belongs to a group — group-scoped memories (`groupId`).
   */
  private scopeClauses(
    userId: string,
    botId: string,
    groupId?: string | null,
  ): Prisma.MemoryWhereInput[] {
    return [
      { botId: null, groupId: null },
      { botId, groupId: null },
      ...(groupId !== undefined && groupId !== null && groupId !== ''
        ? [{ groupId, botId: null, group: { userId, bots: { some: { id: botId, userId } } } }]
        : []),
    ];
  }

  /**
   * The turn-start read: this user's global memory, this bot's own, and its
   * group's (D-250).
   *
   * One filter rather than separate queries, which is the reason scope is
   * nullable columns instead of an enum. Ordering is left to
   * `selectForInjection` — SQL cannot express "authority beats confirmations"
   * without encoding table in a CASE expression that would then drift
   * from the version the corpus tests.
   */
  async candidatesForInjection(
    userId: string,
    botId: string,
    groupId?: string | null,
  ): Promise<SelectableMemory[]> {
    const now = new Date();
    return this.prisma.memory.findMany({
      where: {
        userId,
        status: 'ACTIVE',
        AND: [
          { OR: this.scopeClauses(userId, botId, groupId) },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
      orderBy: [{ confirmations: 'desc' }, { updatedAt: 'desc' }],
      take: INJECTION_CANDIDATE_LIMIT,
      select: {
        id: true,
        botId: true,
        groupId: true,
        authorBotId: true,
        kind: true,
        source: true,
        status: true,
        text: true,
        confirmations: true,
        useCount: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
      },
    });
  }

  /**
   * Search over this user's memory, scoped to what the bot may see.
   *
   * Two passes, and the second runs only when the first finds nothing.
   *
   * 1. PRECISE: every query term present, under two text-search
   *    configurations at once. 'english' stems ("deploying" finds "deploys");
   *    'simple' neither stems nor drops English stopwords, so a name that is
   *    also an English word ("Will") and text in another language match as
   *    written (D-251). When every word is there the result is precise and
   *    must not be diluted: the CC-37 eval's exact cases fail if anything
   *    else comes back.
   * 2. RELAXED: ANY term (below), fused with a trigram match that finds a
   *    typo or a word inside a compound, which no stemmer reaches.
   *
   * Each pass merges its lists by reciprocal rank fusion, which needs no
   * common scale between a `ts_rank_cd` and a `word_similarity`.
   *
   * THE EXPRESSIONS MUST MATCH THE INDEXES. `Memory_text_fts_idx` and
   * `Memory_text_simple_fts_idx` are built on `to_tsvector('english', "text")`
   * and `to_tsvector('simple', "text")`, and Postgres uses an expression index
   * only when the query repeats the exact expression. Measured at 4,001 rows:
   * the matching spelling takes a bitmap index scan, and a mis-spelled one
   * falls back to a sequential scan. A mis-spelled query here is correct,
   * silent, and linear in the number of memories.
   *
   * `websearch_to_tsquery` rather than `to_tsquery`: it never throws on
   * operator-shaped input, and this text comes from a model or a user. A
   * search for "a && b" should return nothing useful, not raise.
   *
   * Unlike the injection read this includes CANDIDATE rows: an unpromoted
   * inference is searchable precisely so it can be found and confirmed, it is
   * only barred from being stated as fact.
   */
  async search(
    userId: string,
    botId: string,
    query: string,
    limit = 8,
    groupId?: string | null,
    automatic?: { exclude: readonly string[] },
  ): Promise<MemorySearchHit[]> {
    const trimmed = query.trim();
    if (trimmed === '') return [];
    // Bound as a PARAMETER, not spliced in. Postgres takes a parameter for
    // LIMIT, so there is no reason to reach for Prisma.raw here — and every
    // reason not to, in a file where the R7 audit turns on nothing reaching
    // this SQL except through a placeholder.
    const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
    const pool = Math.max(FUSION_POOL, bounded);
    const groupScope = groupId !== undefined && groupId !== null && groupId !== '' ? groupId : null;

    // Apply before every LIMIT so a page of standing facts cannot hide a new hit.
    const excluded = [...(automatic?.exclude ?? [])];
    const explicit = automatic === undefined;
    const strict = await this.prisma.$queryRaw<FusionRow[]>`
      WITH matched AS (
        SELECT id, "botId", "groupId", "authorBotId", kind, source, status, text, detail,
               confirmations, "sourceRef", "createdAt", "lastUsedAt", "expiresAt", "updatedAt",
               CASE WHEN to_tsvector('english', "text") @@ english.q
                    THEN ts_rank_cd(to_tsvector('english', "text"), english.q) END AS "englishRank",
               CASE WHEN to_tsvector('simple', "text") @@ simple.q
                    THEN ts_rank_cd(to_tsvector('simple', "text"), simple.q) END AS "simpleRank"
        FROM "Memory",
             websearch_to_tsquery('english', ${trimmed}) AS english(q),
             websearch_to_tsquery('simple', ${trimmed}) AS simple(q)
        WHERE "userId" = ${userId}
          AND (
            ("botId" IS NULL AND "groupId" IS NULL)
            OR ("botId" = ${botId} AND "groupId" IS NULL)
            OR (${groupScope}::text IS NOT NULL AND EXISTS (SELECT 1 FROM "Bot" b WHERE b.id = ${botId} AND b."userId" = ${userId} AND b."groupId" = ${groupScope}) AND "groupId" = ${groupScope} AND "botId" IS NULL)
          )
          AND status IN ('ACTIVE', 'CANDIDATE')
          AND (${explicit}::boolean OR (status = 'ACTIVE' AND source <> 'OBSERVED' AND id <> ALL(${excluded}::text[])))
          AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
          AND (to_tsvector('english', "text") @@ english.q OR to_tsvector('simple', "text") @@ simple.q)
      )
      (SELECT * FROM matched WHERE "englishRank" IS NOT NULL
       ORDER BY "englishRank" DESC, confirmations DESC, "updatedAt" DESC, id COLLATE "C"
       LIMIT ${pool})
      UNION
      (SELECT * FROM matched WHERE "simpleRank" IS NOT NULL
       ORDER BY "simpleRank" DESC, confirmations DESC, "updatedAt" DESC, id COLLATE "C"
       LIMIT ${pool})
    `;
    if (strict.length > 0) {
      return fuse(
        [rankedBy(strict, 'englishRank', pool), rankedBy(strict, 'simpleRank', pool)],
        bounded,
      );
    }

    // The ANY fallback, and why it is a fallback
    //
    // `websearch_to_tsquery` ANDs its terms. CC-37 measured what that costs:
    // "staging host" against a row reading "Staging lives at
    // crewaid-staging.example.com" returned NOTHING, because one absent word is
    // not a weaker match — it is no match. Two of five answerable queries
    // missed entirely, and both misses were at the QUERY, not the ranking.
    // Tuning the order would not have moved either of them.
    //
    // So: keep AND as the first pass, because when every word is present the
    // result is precise and should not be diluted. Only when it returns
    // nothing, try again requiring ANY term, ranked by ts_rank_cd — which
    // scores a row matching two terms above one matching one, so the ordering
    // does the discriminating that the filter just stopped doing.
    //
    // A fallback rather than a replacement: running ANY first would return
    // something for almost every query, and a memory search that always
    // answers is one a model cannot trust to mean anything.
    // RANKED BY THE SAME OR QUERY IT FILTERS BY. The first version filtered
    // with ANY and ranked with `plainto_tsquery`, which ANDs — so the ranking
    // never saw which row matched MORE terms, and a row sharing one incidental
    // word could outrank the row sharing two. Caught by
    // `precision-under-fallback`, which returned the irrelevant row first;
    // found by checking the claim in that case's own rationale rather than its
    // aggregate score, which had already improved.
    //
    // English only: under 'simple' every stopword is a term, and ANY of "a",
    // "the" or "I" matches nearly every row. The fuzzy list beside it is what
    // the relaxed pass adds for other languages.
    const [anyTerm, fuzzy] = await Promise.all([
      this.prisma.$queryRaw<FusionRow[]>`
        WITH any_terms AS (
          SELECT string_agg(quote_literal(lexeme), ' | ')::tsquery AS q
          FROM unnest(to_tsvector('english', ${trimmed})) AS t(lexeme)
        )
        SELECT m.id, m."botId", m."groupId", m."authorBotId", m.kind, m.source, m.status, m.text,
               m.detail, m.confirmations, m."sourceRef", m."createdAt", m."lastUsedAt",
               m."expiresAt", m."updatedAt",
               ts_rank_cd(to_tsvector('english', m."text"), any_terms.q) AS "englishRank"
        FROM "Memory" m, any_terms
        WHERE m."userId" = ${userId}
          AND (
            (m."botId" IS NULL AND m."groupId" IS NULL)
            OR (m."botId" = ${botId} AND m."groupId" IS NULL)
            OR (${groupScope}::text IS NOT NULL AND EXISTS (SELECT 1 FROM "Bot" b WHERE b.id = ${botId} AND b."userId" = ${userId} AND b."groupId" = ${groupScope}) AND m."groupId" = ${groupScope} AND m."botId" IS NULL)
          )
          AND m.status IN ('ACTIVE', 'CANDIDATE')
          AND (${explicit}::boolean OR (m.status = 'ACTIVE' AND m.source <> 'OBSERVED' AND m.id <> ALL(${excluded}::text[])))
          AND (m."expiresAt" IS NULL OR m."expiresAt" > NOW())
          AND to_tsvector('english', m."text") @@ any_terms.q
        ORDER BY "englishRank" DESC, m.confirmations DESC, m."updatedAt" DESC, m.id COLLATE "C"
        LIMIT ${pool}
      `,
      // Not index-assisted, deliberately: the trigram operators take their
      // threshold from a session setting, and a per-user scan is bounded by
      // what one user's memory holds. `memory_word_similarity` is pg_trgm's
      // function through a wrapper the migration made in this schema, since
      // the extension may live in one this connection's search path misses.
      this.prisma.$queryRaw<FusionRow[]>`
        SELECT id, "botId", "groupId", "authorBotId", kind, source, status, text, detail,
               confirmations, "sourceRef", "createdAt", "lastUsedAt", "expiresAt", "updatedAt",
               memory_word_similarity(${trimmed}::text, "text") AS similarity
        FROM "Memory"
        WHERE "userId" = ${userId}
          AND (
            ("botId" IS NULL AND "groupId" IS NULL)
            OR ("botId" = ${botId} AND "groupId" IS NULL)
            OR (${groupScope}::text IS NOT NULL AND EXISTS (SELECT 1 FROM "Bot" b WHERE b.id = ${botId} AND b."userId" = ${userId} AND b."groupId" = ${groupScope}) AND "groupId" = ${groupScope} AND "botId" IS NULL)
          )
          AND status IN ('ACTIVE', 'CANDIDATE')
          AND (${explicit}::boolean OR (status = 'ACTIVE' AND source <> 'OBSERVED' AND id <> ALL(${excluded}::text[])))
          AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
          AND memory_word_similarity(${trimmed}::text, "text") >= ${MEMORY_FUZZY_FLOOR}
        ORDER BY similarity DESC, confirmations DESC, "updatedAt" DESC, id COLLATE "C"
        LIMIT ${pool}
      `,
    ]);
    // The ANY list comes first, so it wins a tie at equal fused score: a
    // stemmed term match is the stronger evidence of the two.
    return fuse([anyTerm, fuzzy], bounded);
  }

  /**
   * Marks memories as used: `useCount` and `lastUsedAt`, which ranking reads
   * as a sign a fact still earns its place (D-251).
   *
   * Raw SQL so `updatedAt` stays put. Prisma's `@updatedAt` would stamp it,
   * and the operator's memory view, newest change first, would then show a
   * fact a bot merely looked up as one that just changed.
   */
  async recordUse(userId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.prisma.$executeRaw`
      UPDATE "Memory" SET "useCount" = "useCount" + 1, "lastUsedAt" = NOW()
      WHERE "userId" = ${userId} AND id = ANY(${[...ids]}::text[])
    `;
  }

  /**
   * Live memories in the same scope that say something close to `claim`
   * without saying it: the likely contradictions a new fact leaves behind
   * ("deploys run on Fridays" beside a new "deploys run on Tuesdays").
   *
   * A hint, never a decision. The bot is shown them and decides whether one
   * is now wrong; nothing is superseded here, because similar text is often
   * two true facts.
   */
  async conflictsWith(
    userId: string,
    scope: { readonly botId: string | null; readonly groupId: string | null },
    claim: string,
  ): Promise<Array<{ id: string; text: string }>> {
    const normalized = normalizeClaim(claim);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; text: string }>>`
      SELECT id, text
      FROM "Memory"
      WHERE "userId" = ${userId}
        AND "botId" IS NOT DISTINCT FROM ${scope.botId}::text
        AND "groupId" IS NOT DISTINCT FROM ${scope.groupId}::text
        AND status = 'ACTIVE'
        AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
        AND memory_similarity("text", ${claim}::text) >= ${MEMORY_CONFLICT_FLOOR}
      ORDER BY memory_similarity("text", ${claim}::text) DESC, "updatedAt" DESC
      LIMIT 4
    `;
    return rows.filter((row) => normalizeClaim(row.text) !== normalized).slice(0, 3);
  }

  /**
   * Search THIS BOT's own past conversation.
   *
   * Deliberately not cross-bot. R7 makes it legal (same user), but a bot
   * reading a sibling's private conversation is a materially larger step than
   * reading a shared memory, and it should be decided on its own evidence
   * rather than arrive as a side effect of a search tool.
   *
   * Excerpts rather than whole messages, via `ts_headline` — a transcript
   * search that returns five full messages has spent the context budget the
   * answer needed. USER and BOT only, and never empty, for the reasons:
   * a SYSTEM row is an operator-facing note and rendering one as speech would
   * have the bot quoting a wall it did not hit.
   *
   * Message text is sealed at rest, so there is no index to match:
   * `searchTranscripts` reads this bot's recent messages opened and has
   * Postgres rank them, with the same query syntax and excerpts as before.
   */
  async searchTranscript(
    userId: string,
    botId: string,
    query: string,
    limit = 5,
  ): Promise<TranscriptHit[]> {
    const trimmed = query.trim();
    if (trimmed === '') return [];
    const bounded = Math.max(1, Math.min(20, Math.trunc(limit)));

    const hits = await searchTranscripts(this.prisma, { userId, botId }, trimmed, bounded);
    return hits.map(({ id, author, createdAt, excerpt, rank }) => ({
      id,
      author,
      createdAt,
      excerpt,
      rank,
    }));
  }

  /**
   * Whether this exact claim has been erased in this scope.
   *
   * Checked before any write the model did not explicitly ask for, so the
   * extraction sweep cannot re-derive a fact the user removed from the very
   * transcript that established it. The user-global row is checked too: a
   * claim erased globally stays erased for a bot that re-encounters it.
   */
  async isTombstoned(
    userId: string,
    botId: string | null,
    claimHash: string,
    groupId: string | null = null,
  ): Promise<boolean> {
    const found = await this.prisma.memoryTombstone.findFirst({
      where: {
        userId,
        claimHash,
        OR: [
          { botId: null, groupId: null },
          { botId, groupId },
        ],
      },
      select: { id: true },
    });
    return found !== null;
  }

  /**
   * What this user's bots know, for an operator to read.
   *
   * Not `liveFor`: this one carries provenance and can include the rows the
   * bot is no longer shown. "What does it believe now" and "since when, and
   * what did it replace" are both questions an operator asks, and only the
   * first is what a turn needs.
   *
   * Ordered newest-first because an operator opening this is usually asking
   * what just changed, not what has been true longest.
   */
  async listFor(userId: string, query: MemoryQuery): Promise<MemoryRow[]> {
    let scope: Prisma.MemoryWhereInput = {};
    if (query.botId !== undefined) {
      // 404 for both absent and foreign, like every other owned lookup here
      // (bots.service.ts). Without it a typo'd or foreign botId answers 200
      // with the caller's GLOBAL memory — not a leak, but an answer that says
      // "this bot knows these things" about a bot that does not exist, which
      // is the wrong kind of wrong to hand an operator who came here to find
      // out what a bot believes.
      const owned = await this.prisma.bot.findFirst({
        where: { id: query.botId, userId },
        select: { id: true, groupId: true },
      });
      if (owned === null) throw new NotFoundException('bot not found');
      scope = { OR: this.scopeClauses(userId, owned.id, owned.groupId) };
    }

    const rows = await this.prisma.memory.findMany({
      include: { group: { select: { name: true } } },
      where: {
        userId,
        AND: [scope],
        ...(query.includeInactive
          ? {}
          : {
              status: { in: ['ACTIVE', 'CANDIDATE'] },
              OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: 500,
    });

    return rows.map((row) => ({
      id: row.id,
      botId: row.botId,
      groupId: row.groupId,
      groupName: row.group?.name ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      kind: row.kind,
      source: row.source,
      status: row.status,
      text: row.text,
      detail: row.detail,
      sourceRef: row.sourceRef,
      messageId: row.messageId,
      supersededById: row.supersededById,
      confirmations: row.confirmations,
      useCount: row.useCount,
      lastUsedAt: row.lastUsedAt === null ? null : row.lastUsedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  /**
   * Everything live in scope, newest-authority first. Backs `memory_read`.
   *
   * ACTIVE by default, because `memory_read` shows a bot what it KNOWS and an
   * unconfirmed guess is not that. `forget` passes CANDIDATE as well: its
   * emptiness check runs before the match, so an ACTIVE-only read there made
   * it answer "nothing has been remembered yet" about a candidate the bot
   * could plainly find with memory_search.
   */
  async liveFor(
    userId: string,
    botId: string,
    statuses: readonly MemoryStatus[] = ['ACTIVE'],
    groupId?: string | null,
  ): Promise<Array<SelectableMemory & { readonly detail: string | null }>> {
    const now = new Date();
    return this.prisma.memory.findMany({
      where: {
        userId,
        status: { in: [...statuses] },
        AND: [
          { OR: this.scopeClauses(userId, botId, groupId) },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
      orderBy: [{ confirmations: 'desc' }, { updatedAt: 'desc' }],
      select: {
        id: true,
        botId: true,
        groupId: true,
        authorBotId: true,
        kind: true,
        source: true,
        status: true,
        text: true,
        detail: true,
        confirmations: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
      },
    });
  }

  /**
   * Teammate names, for the `[from NAME]` prefix rendered beside shared facts.
   *
   * R7: scoped by `userId` in the WHERE, so a foreign bot id resolves to
   * nothing rather than to its name — and the renderer's "a teammate" fallback
   * is what an id outside this user's team renders as, never the real name of
   * a bot that does not belong to them.
   */
  async namesFor(userId: string, botIds: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(botIds)].filter((id) => id !== '');
    if (unique.length === 0) return new Map();
    const rows = await this.prisma.bot.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * A correction names the fact the bot actually saw. Resolve it under the
   * same owner lock as edits and erasures, so a stale retry cannot overwrite
   * a newer correction. A failed save leaves neither a gap nor a tombstone.
   */
  async remember(
    input: MemoryWrite & {
      authorBotId: string;
      currentGroupId: string | null;
      replaces?: string | undefined;
    },
  ): Promise<RememberResult> {
    const { userId, botId, authorBotId, currentGroupId, replaces, text } = input;
    const groupId = input.groupId ?? null;
    return this.prisma.$transaction(async (tx) => {
      await lockMemoryDistillation(tx, userId);
      const now = new Date();
      const hashes = [claimHashOf(text)];
      if (replaces !== undefined) hashes.push(claimHashOf(replaces));
      const rows = await tx.memory.findMany({
        where: {
          userId,
          botId,
          groupId,
          status: { in: ['ACTIVE', 'CANDIDATE'] },
          AND: [
            { OR: this.scopeClauses(userId, authorBotId, currentGroupId) },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            { OR: [{ claimHash: { in: hashes } }, { claimHash: null }] },
          ],
        },
        select: { id: true, text: true, status: true, botId: true, groupId: true, detail: true },
      });
      const matching = (claim: string) => {
        const key = normalizeClaim(claim);
        return rows.filter((row) => normalizeClaim(row.text) === key);
      };
      const targets = replaces === undefined ? [] : matching(replaces);
      if (replaces !== undefined && targets.length !== 1) return { status: 'stale' };
      const old = targets[0];
      const matches = matching(text);
      const active = matches.find((row) => row.status === 'ACTIVE');
      if (active) {
        await tx.memory.update({
          where: { userId, id: active.id, status: 'ACTIVE' },
          data: { confirmations: { increment: 1 }, lastUsedAt: now },
        });
        if (old && old.id !== active.id) await supersedeLocked(tx, userId, old, active.id);
        return { status: 'confirmed', text: active.text };
      }

      // Promotion preserves the candidate's evidence and may already retire
      // the named fact. Never let a correction retire a second, unrelated one.
      const candidate = matches.find((row) => row.status === 'CANDIDATE');
      const proposed = candidate ? supersedeTargetOf(candidate.detail) : null;
      if (old && proposed && proposed !== old.id) return { status: 'stale' };

      const live = await tx.memory.findMany({
        where: {
          userId,
          status: 'ACTIVE',
          // Captured facts have their own allowance (`MEMORY_DISTILL_ACTIVE_MAX_CHARS`).
          // Counted here, a background pass could leave no room for what the
          // user explicitly asks this bot, or any teammate, to remember.
          source: { not: 'DISTILLED' },
          AND: [
            { OR: this.scopeClauses(userId, authorBotId, currentGroupId) },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ],
        },
        select: { id: true, text: true, kind: true, botId: true, groupId: true },
      });
      // Only charge for net growth. A shorter correction can still free
      // space when shared facts have pushed this bot over its budget.
      let used = 0;
      let growth = (candidate?.text ?? text).length + 3;
      for (const row of live) {
        const cost = row.text.length + 3;
        used += cost;
        if (row.botId !== botId || row.groupId !== groupId) continue;
        const priorState = !candidate && input.kind === 'TASK_STATE' && row.kind === 'TASK_STATE';
        if (row.id === old?.id || row.id === proposed || priorState) growth -= cost;
      }
      if (growth > 0 && used + growth > MEMORY_TOTAL_MAX_CHARS) return { status: 'full', used };

      if (candidate) await this.promoteLocked(tx, userId, candidate.id);
      const saved = candidate ?? (await this.writeLocked(tx, input));
      if (old && old.id !== saved.id && old.id !== proposed) {
        await supersedeLocked(tx, userId, old, saved.id);
      }
      return { status: candidate ? 'promoted' : 'created', text: saved.text };
    });
  }

  /**
   * Live memories in scope whose claim is the one given.
   *
   * Normalised equality, not substring. The file-based version matched raw
   * text and had to append a newline so that erasing "Deploys run from the
   * repo root" did not also match "...root and nowhere else" — a substring
   * match makes one fact capable of erasing a longer one that merely starts
   * the same way. Equality has no such edge, and the one genuine ambiguity it
   * leaves is real: the same claim held in two scopes, which the model should
   * be asked to disambiguate rather than have guessed for it.
   */
  async matching(
    userId: string,
    botId: string,
    text: string,
    groupId?: string | null,
  ): Promise<{ id: string; botId: string | null; groupId: string | null; text: string }[]> {
    const target = normalizeClaim(text);
    const hash = claimHashOf(text);
    const rows = await this.prisma.memory.findMany({
      // CANDIDATE too. A wrong guess the sweep proposed is exactly the
      // thing an operator most wants gone, and `forget` was the only tool for
      // it — with ACTIVE-only matching it answered "that is not in the
      // memory" about a row the bot could plainly find with memory_search.
      where: {
        userId,
        status: { in: ['ACTIVE', 'CANDIDATE'] },
        AND: [
          { OR: this.scopeClauses(userId, botId, groupId) },
          { OR: [{ claimHash: hash }, { claimHash: null }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        ],
      },
      select: { id: true, botId: true, groupId: true, text: true },
    });
    return rows.filter((r) => normalizeClaim(r.text) === target);
  }

  /** Confirmation, correction and forgetting share the extraction commit lock. */
  async promote(userId: string, id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockMemoryDistillation(tx, userId);
      await this.promoteLocked(tx, userId, id);
    });
  }

  private async promoteLocked(
    tx: Prisma.TransactionClient,
    userId: string,
    id: string,
  ): Promise<void> {
    const row = await tx.memory.findFirst({
      where: { id, userId },
      select: {
        status: true,
        confirmedAt: true,
        expiresAt: true,
        detail: true,
        botId: true,
        groupId: true,
      },
    });
    if (!row) throw new NotFoundException('Memory not found.');
    const now = new Date();
    if (row.expiresAt !== null && row.expiresAt <= now)
      throw new ConflictException('Memory expired.');
    if (row.status === 'ACTIVE' && row.confirmedAt !== null) return;
    const replaces = supersedeTargetOf(row.detail);
    const result = await tx.memory.updateMany({
      where: {
        id,
        userId,
        status: 'CANDIDATE',
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      data: {
        status: 'ACTIVE',
        source: 'TOLD',
        confirmedAt: now,
        confirmations: { increment: 1 },
        // The marker has done its job once the replacement is confirmed.
        ...(replaces === null ? {} : { detail: null }),
      },
    });
    if (result.count !== 1) throw new ConflictException('Memory is no longer a candidate.');
    if (replaces === null) return;
    // Confirming a proposed replacement is the correction it proposes. Leaving
    // the old claim ACTIVE would inject both "20 a day" and "100 a day" as
    // standing truth. Same exact scope only: a proposal can never reach out
    // of its audience to retire someone else's row.
    const old = await tx.memory.findFirst({
      where: {
        id: replaces,
        userId,
        botId: row.botId,
        groupId: row.groupId,
        status: { in: ['ACTIVE', 'CANDIDATE'] },
      },
      select: { id: true, botId: true, groupId: true, text: true },
    });
    if (old === null) return;
    await supersedeLocked(tx, userId, old, id);
  }

  async write(input: MemoryWrite): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockMemoryDistillation(tx, input.userId);
      await this.writeLocked(tx, input);
    });
  }

  private async writeLocked(tx: Prisma.TransactionClient, input: MemoryWrite) {
    const groupId = input.groupId ?? null;
    if (groupId !== null && input.botId !== null)
      throw new BadRequestException('Ambiguous memory scope.');
    // TASK_STATE REPLACES; every other kind accumulates.
    //
    // Two live "where the work stands" rows for one scope is not a richer
    // memory, it is a contradiction the bot has no way to resolve: both were
    // true when written and neither says which is now. So the previous one is
    // superseded here rather than left to expire on its own clock.
    if (input.kind === 'TASK_STATE') {
      await tx.memory.updateMany({
        where: {
          userId: input.userId,
          botId: input.botId,
          groupId,
          kind: 'TASK_STATE',
          status: 'ACTIVE',
        },
        data: { status: 'SUPERSEDED', supersededAt: new Date() },
      });
    }

    return tx.memory.create({
      select: { id: true, text: true },
      data: {
        userId: input.userId,
        botId: input.botId,
        groupId,
        authorBotId: input.authorBotId ?? null,
        kind: input.kind,
        source: 'TOLD',
        text: input.text,
        claimHash: claimHashOf(input.text),
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
        // A ceiling, not a lifetime. The usual end of a TASK_STATE is the next
        // one replacing it; this is what happens when there is no next one.
        ...(input.kind === 'TASK_STATE'
          ? { expiresAt: new Date(Date.now() + TASK_STATE_TTL_MS) }
          : {}),
      },
    });
  }

  /**
   * Erase a claim: mark it FORGOTTEN and tombstone it, in ONE transaction.
   *
   * The two halves cannot come apart. A status change without a tombstone
   * leaves the extraction sweep free to re-derive the claim from the very
   * transcript that established it, so the user's correction would silently
   * undo itself on the next pass; a tombstone without the status change
   * suppresses a future write while the current row keeps being injected.
   *
   * The tombstone is written with the memory's OWN scope, so erasing a bot's
   * private note does not also suppress the user-global fact it resembled.
   */
  async forget(
    userId: string,
    memory: { id: string; botId: string | null; text: string },
  ): Promise<void> {
    await this.forgetOwned(userId, memory.id);
  }

  /** Direct user corrections preserve scope and suppress re-extraction of the old claim. */
  async editOwned(userId: string, id: string, text: string): Promise<void> {
    if (containsVaultPlaceholder(text)) {
      throw new BadRequestException('Memory cannot contain redacted privacy placeholders.');
    }
    await this.prisma.$transaction(async (tx) => {
      await lockMemoryDistillation(tx, userId);
      const old = await tx.memory.findFirst({
        where: { userId, id },
      });
      if (!old) throw new NotFoundException('Memory not found.');
      if (
        (old.status !== 'ACTIVE' && old.status !== 'CANDIDATE') ||
        (old.expiresAt !== null && old.expiresAt <= new Date())
      )
        throw new ConflictException('Memory is no longer current.');
      if (old.text === text) {
        if (old.status === 'CANDIDATE') await this.promoteLocked(tx, userId, id);
        return;
      }
      const replacement = await tx.memory.create({
        data: {
          userId,
          botId: old.botId,
          groupId: old.groupId,
          authorBotId: old.authorBotId,
          kind: old.kind,
          source: 'TOLD',
          text,
          claimHash: claimHashOf(text),
          detail: 'Corrected directly by the user.',
          messageId: old.messageId,
          sourceRef: old.sourceRef,
          expiresAt: old.expiresAt,
        },
      });
      await supersedeLocked(tx, userId, old, replacement.id);
    });
  }

  async forgetOwned(userId: string, id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockMemoryDistillation(tx, userId);
      const memory = await tx.memory.findFirst({ where: { id, userId } });
      if (!memory) throw new NotFoundException('Memory not found.');
      if (memory.status === 'FORGOTTEN') return;
      await tx.memory.update({
        where: { id, userId },
        data: { status: 'FORGOTTEN', supersededAt: new Date() },
      });
      await tx.memoryTombstone.createMany({
        data: [
          {
            userId,
            botId: memory.botId,
            groupId: memory.groupId,
            claimHash: claimHashOf(memory.text),
          },
        ],
        skipDuplicates: true,
      });
    });
  }

  /**
   * Erase what a set of messages established, when a deletion asks
   * to forget it. The messages are named by a filter rather than by id, so
   * clearing a long conversation does not build a bind list its size.
   *
   * Runs on the caller's transaction, so the memories and the messages go
   * together or not at all: forgetting without the delete would leave the
   * transcript saying what the bot no longer knows, and the reverse is the
   * "keep memory" answer the operator did not choose.
   *
   * Batch statements rather than a loop over `forget`. That one catches a
   * duplicate tombstone after the INSERT fails, which is fine as the last
   * statement of its own transaction but would abort this shared one, and
   * with it the deletion. `skipDuplicates` is `ON CONFLICT DO NOTHING` with no
   * target, which is what honours the COALESCE expression index.
   */
  async forgetLearnedFrom(
    tx: Prisma.TransactionClient,
    userId: string,
    messages: Prisma.MessageWhereInput,
  ): Promise<number> {
    const rows = await tx.memory.findMany({
      where: {
        userId,
        status: { in: ['ACTIVE', 'CANDIDATE'] },
        OR: [
          { message: messages },
          // A captured fact can cite several messages and links only the first,
          // which may be the bot's. It is learned from these messages when they
          // hold every place the user stated it.
          {
            source: 'DISTILLED',
            AND: [
              { evidence: { some: { author: 'USER', message: messages } } },
              { evidence: { none: { author: 'USER', message: { NOT: messages } } } },
            ],
          },
        ],
      },
      select: { id: true, botId: true, groupId: true, text: true },
    });
    if (rows.length === 0) return 0;
    await tx.memory.updateMany({
      where: { userId, id: { in: rows.map((row) => row.id) } },
      data: { status: 'FORGOTTEN', supersededAt: new Date() },
    });
    await tx.memoryTombstone.createMany({
      data: rows.map((row) => ({
        userId,
        botId: row.botId,
        groupId: row.groupId,
        claimHash: claimHashOf(row.text),
      })),
      skipDuplicates: true,
    });
    return rows.length;
  }
}

/** A row as a search query returns it, before fusion. */
type FusionRow = Omit<MemorySearchHit, 'rank' | 'similarity'> & {
  readonly updatedAt: Date;
  readonly englishRank?: number | null;
  readonly simpleRank?: number | null;
  readonly similarity?: number | null;
};

/** The rows `column` matched, best first; ties go to confirmations, then recency. */
function rankedBy(
  rows: readonly FusionRow[],
  column: 'englishRank' | 'simpleRank',
  limit: number,
): FusionRow[] {
  return rows
    .filter((row) => row[column] !== null && row[column] !== undefined)
    .sort(
      (a, b) =>
        (b[column] ?? 0) - (a[column] ?? 0) ||
        b.confirmations - a.confirmations ||
        b.updatedAt.getTime() - a.updatedAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, limit);
}

/**
 * Reciprocal rank fusion: each list adds `1 / (RRF_K + position)` to a row's
 * score. A row two signals agree on outranks one only a single signal found,
 * and the first list breaks ties, since it is the stronger evidence.
 */
function fuse(lists: ReadonlyArray<readonly FusionRow[]>, limit: number): MemorySearchHit[] {
  const merged = new Map<string, { row: FusionRow; score: number; first: number }>();
  lists.forEach((list, listIndex) => {
    list.forEach((row, position) => {
      const entry = merged.get(row.id);
      const score = 1 / (RRF_K + position + 1);
      if (entry === undefined) {
        merged.set(row.id, { row: { ...row }, score, first: listIndex * 1_000 + position });
        return;
      }
      entry.score += score;
      // The same row from another list carries the scores that list measured.
      entry.row = {
        ...entry.row,
        englishRank: entry.row.englishRank ?? row.englishRank ?? null,
        simpleRank: entry.row.simpleRank ?? row.simpleRank ?? null,
        similarity: entry.row.similarity ?? row.similarity ?? null,
      };
    });
  });
  return [...merged.values()]
    .sort((a, b) => b.score - a.score || a.first - b.first)
    .slice(0, limit)
    .map(({ row }) => {
      const { englishRank, simpleRank, similarity, updatedAt: _updatedAt, ...hit } = row;
      return {
        ...hit,
        rank: Number(englishRank ?? simpleRank ?? 0),
        similarity: Number(similarity ?? 0),
      };
    });
}
