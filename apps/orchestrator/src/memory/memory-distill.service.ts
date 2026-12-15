import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { z } from 'zod';
import { isHiddenOperatorMessage, projectPublicSpeech } from '@crewaid/shared';

import { PrismaService } from '../prisma/prisma.service.js';
import {
  ModelResolutionService,
  type ResolvedTextModel,
} from '../models/model-resolution.service.js';
import { ModelSetupError } from '../models/model-setup-error.js';
import { askModelText } from '../models/text-call.js';
import { answerInstructions, parseJsonAnswer } from '../models/structured-answer.js';
import { containsVaultPlaceholder } from './memory-select.js';
import { PrivacyVault } from '../agent/execution/privacy-vault.js';
import { AI_TELEMETRY, type AiTelemetrySink } from '../telemetry/ai-telemetry.js';
import {
  claimHashOf,
  lockMemoryDistillation,
  MEMORY_FACT_MAX_CHARS,
  normalizeClaim,
} from './memory.service.js';
import {
  MEMORY_DISTILL_WINDOW,
  readMemoryDistillIntervalMs,
  readMemoryDistillMinMessages,
} from '../agent/agent-loop.config.js';

/** The most transcript one pass sends: bounds the prompt when messages are long. */
export const MEMORY_DISTILL_MAX_CHARS = 24_000;

/** How long one extraction may take before the pass gives up on that bot. */
export const MEMORY_DISTILL_DEADLINE_MS = 60_000;

/**
 * A fact naming one of these may not be kept at all. The vault masks them
 * rather than restoring them, and a fact whose point was a credential is
 * worthless masked and dangerous whole (D-251, after decision 1A's rule for
 * `remember`).
 */
const SENSITIVE_TOKEN = /\[\[(?:SECRET|OTP|CARD|SSN)_T?\d+(?::[^\]\s]{1,80})?\]\]/;

/**
 * What gets remembered without being told.
 *
 * Explicit `remember` cannot capture "resources consulted": a model rarely
 * volunteers it, which is exactly the under-saving failure the memory exists
 * to avoid. This reads recent conversations and proposes facts.
 *
 * On by default since D-251, and why that was a decision rather than a default
 *
 * D-064 put `remember` and `forget` on the `ask` fallthrough, so the operator
 * was promised that memory writes are approved, and a background worker
 * writing memories silently revokes that promise. This shipped disabled for
 * that reason: turning it on belonged to whoever made the promise. They did,
 * in D-251, on these terms. What it writes is a CANDIDATE, which no prompt
 * states as fact until someone confirms it. It runs on the utility model,
 * not the bot's. And what it reads passes through the privacy vault first,
 * so no email, key or card number reaches the extraction model.
 * `AGENT_MEMORY_DISTILL_INTERVAL_MS=0` still turns it off.
 *
 * Three things that make it survivable when it is on
 *
 * 1. Every write is a CANDIDATE — searchable, never injected. A wrong
 * inference is a search result rather than a standing truth in a trim-proof
 * prompt.
 * 2. Off the turn path entirely. A second model call per turn, on the latency
 * path, for a benefit that turn never sees, is the wrong shape.
 * 3. Tombstone-checked. Without that this re-derives a fact the user erased
 * from the very transcript that established it, and the correction silently
 * undoes itself on the next pass — the defect the tombstones exist for.
 */
@Injectable()
export class MemoryDistillService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MemoryDistillService.name);

  private readonly intervalMs: number;
  private readonly minMessages: number;
  private timer: NodeJS.Timeout | null = null;
  /** A pass in flight. A slow model call must not stack ticks on top of it. */
  private sweeping = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    // Resolved directly rather than through EXECUTION_BACKEND. That
    // interface runs a TURN — streamed events, cancellation, a transcript to
    // persist — and distillation is one structured-output call that emits
    // nothing and is watched by nobody. Putting it behind the turn interface
    // would mean inventing a turn with no conversation to belong to.
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    @Optional() @Inject(AI_TELEMETRY) private readonly telemetry?: AiTelemetrySink,
  ) {
    this.intervalMs = readMemoryDistillIntervalMs(process.env['AGENT_MEMORY_DISTILL_INTERVAL_MS']);
    this.minMessages = readMemoryDistillMinMessages(
      process.env['AGENT_MEMORY_DISTILL_MIN_MESSAGES'],
    );
  }

  onApplicationBootstrap(): void {
    if (this.intervalMs <= 0) {
      this.logger.log('memory distillation disabled (AGENT_MEMORY_DISTILL_INTERVAL_MS <= 0)');
      return;
    }
    // `unref` for the same reason every other background policy does it: this
    // must never be the thing keeping a shutdown or a test runner open.
    // Resolved inside the tick, not at construction. A disabled sweep must
    // not resolve a provider, and a provider resolved at boot would be one
    // more thing that can fail a boot for a feature nobody turned on.
    // One extractor PER OWNER. Resolution reads the caller's
    // connections now, so a single extractor built once would send every
    // user's transcript to whichever user's key it happened to resolve — and
    // bill them for it. There is no default model that is nobody's.
    // The UTILITY model (D-251): one structured call that no user is waiting
    // on, which a bot's strongest model would make at the highest price.
    this.timer = setInterval(() => {
      void this.sweep(async (userId) =>
        modelExtractor(await this.models.resolveUtility(userId), this.telemetry),
      ).catch(() => this.logger.warn('could not run memory distillation sweep'));
    }, this.intervalMs).unref();
    this.logger.log(`memory distillation every ${this.intervalMs}ms`);
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One pass. Public because the tests drive it directly — asserting an
   * interval policy by waiting for the interval measures the clock.
   *
   * `extractorFor` is a parameter rather than a field so a test can supply a
   * model without one being constructed at boot: a sweep that is disabled must
   * not resolve a provider, and a sweep under test must not call one.
   *
   * It takes an OWNER because resolution is owner-scoped. Called
   * inside the per-bot try, so a user whose default model is unset or whose
   * key was removed costs that user's bots this pass and nobody else's — the
   * same containment the extraction call already had.
   */
  async sweep(extractorFor: ExtractorFor): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const due = await this.botsDue();
      // One extractor per owner per pass: resolving it reads that user's
      // connections, which every one of their bots would otherwise repeat.
      const extractors = new Map<string, Promise<Extractor>>();
      for (const bot of due) {
        try {
          let extractor = extractors.get(bot.userId);
          if (extractor === undefined) {
            extractor = extractorFor(bot.userId);
            extractors.set(bot.userId, extractor);
          }
          await this.distillOne(bot, await extractor);
        } catch (error) {
          // A user with no model set up has nothing to distil with, and is
          // told so where they set one up, not in a warning every pass.
          if (error instanceof ModelSetupError) {
            this.logger.debug(`distillation skipped for ${bot.botId}: ${error.message}`);
            continue;
          }
          // One bot's failure is not the sweep's. A provider hiccup on bot A
          // must not stop bot B from ever being read.
          this.logger.warn(
            `distillation failed for ${bot.botId}: ${
              error instanceof Error ? error.message : 'unknown'
            }`,
          );
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Bots with at least `minMessages` new messages since their watermark, in
   * one statement. It was a count per bot, which grows with every bot on the
   * server and ran every pass; the inner LIMIT stops each count at the
   * threshold, since "at least eight" is all the question asks.
   */
  private async botsDue(): Promise<Array<{ botId: string; userId: string }>> {
    return this.prisma.$queryRaw<Array<{ botId: string; userId: string }>>`
      SELECT b.id AS "botId", b."userId"
      FROM "Bot" b
      JOIN "Conversation" c ON c."botId" = b.id
      LEFT JOIN "MemoryDistillation" d ON d."botId" = b.id
      WHERE (
        SELECT count(*) FROM (
          SELECT 1 FROM "Message" m
          WHERE m."conversationId" = c.id
            AND m.author::text IN ('USER', 'BOT')
            AND m.content <> ''
            AND (
              (d."throughSequence" IS NOT NULL AND m.sequence > d."throughSequence")
              OR (d."throughSequence" IS NULL
                  AND (d."throughCreatedAt" IS NULL OR m."createdAt" > d."throughCreatedAt"))
            )
          LIMIT ${this.minMessages}
        ) AS recent
      ) >= ${this.minMessages}
    `;
  }

  private async distillOne(
    bot: { botId: string; userId: string },
    extract: Extractor,
  ): Promise<void> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { botId: bot.botId },
      select: { id: true },
    });
    if (conversation === null) return;

    const watermark = await this.prisma.memoryDistillation.findUnique({
      where: { botId: bot.botId },
      select: { throughSequence: true, throughCreatedAt: true },
    });

    // By SEQUENCE (D-251). The window used to follow `createdAt`, and two
    // messages written in the same millisecond on either side of a window's
    // end left the later one behind a `createdAt > watermark` read for good.
    // A watermark from before the column falls back to its timestamp once.
    const fetched = await this.prisma.message.findMany({
      where: {
        conversationId: conversation.id,
        author: { in: ['USER', 'BOT'] },
        content: { not: '' },
        ...(watermark?.throughSequence != null
          ? { sequence: { gt: watermark.throughSequence } }
          : watermark?.throughCreatedAt != null
            ? { createdAt: { gt: watermark.throughCreatedAt } }
            : {}),
      },
      orderBy: { sequence: 'asc' },
      take: MEMORY_DISTILL_WINDOW,
      select: { id: true, author: true, content: true, createdAt: true, sequence: true },
    });
    // Project what was actually said and redact before clipping. A credential
    // straddling the character limit may be undetectable once cut in half.
    const vault = new PrivacyVault();
    const window: DistillMessage[] = [];
    let last: (typeof fetched)[number] | undefined;
    let chars = 0;
    for (const message of fetched) {
      if (isHiddenOperatorMessage(message.author, message.content)) {
        last = message;
        continue;
      }
      const spoken = (
        message.author === 'BOT' ? projectPublicSpeech(message.content) : message.content
      ).trim();
      if (spoken !== '') {
        const redacted = vault.redactText(spoken);
        if (window.length > 0 && chars + redacted.length > MEMORY_DISTILL_MAX_CHARS) break;
        const text =
          redacted.length <= MEMORY_DISTILL_MAX_CHARS
            ? redacted
            : redacted
                .slice(0, MEMORY_DISTILL_MAX_CHARS)
                .replace(/\[\[(?:EMAIL|PHONE|CARD|SSN|OTP|SECRET)_[^\]\n]*\]?$/, '');
        window.push({
          messageId: message.id,
          author: message.author === 'USER' ? 'user' : 'assistant',
          text,
        });
        chars += text.length;
      }
      last = message;
    }
    if (last === undefined) return;
    const candidates = window.length === 0 ? [] : await extract(window);
    const sources = new Set(window.map((m) => m.messageId));
    const through = last;

    // Everything from here runs under the owner's lock, and re-reads the
    // watermark inside it.
    //
    // THE LOCK IS AROUND THE WRITES, NOT THE PASS. Two orchestrator processes
    // may both read the window and both call the model — wasteful, and
    // harmless. What they must not do is both deduplicate and then both
    // insert: each would find the other's fact missing. Holding the lock
    // across the model call would close that waste too, and hold a database
    // transaction open for the length of a provider round trip, which is the
    // worse trade. So the loser of the race finds the watermark already past
    // this window and writes nothing.
    //
    // A crash before the commit re-reads the window: one model call, and the
    // dedupe below. A watermark advanced FIRST would skip the window entirely
    // and lose the only chance to notice what was in it.
    await this.prisma.$transaction(async (tx) => {
      await lockMemoryDistillation(tx, bot.userId);
      const current = await tx.memoryDistillation.findUnique({
        where: { botId: bot.botId },
        select: { throughSequence: true },
      });
      if (current?.throughSequence != null && current.throughSequence >= through.sequence) return;
      if (sources.size > 0) {
        const remaining = await tx.message.count({
          where: { conversationId: conversation.id, id: { in: [...sources] } },
        });
        // Discard an extraction if a delete changed its input while the model ran.
        if (remaining !== sources.size) return;
      }

      let written = 0;
      for (const candidate of candidates) {
        // Restored from the vault, except what may never be kept: a fact
        // that names a credential is dropped rather than stored masked.
        const proposed = candidate.text.trim();
        if (proposed === '' || SENSITIVE_TOKEN.test(proposed)) continue;
        const text = vault.resolveText(proposed).trim();
        if (
          text === '' ||
          text.length > MEMORY_FACT_MAX_CHARS ||
          containsVaultPlaceholder(text) ||
          SENSITIVE_TOKEN.test(new PrivacyVault().redactText(text))
        )
          continue;
        const messageId = candidate.messageId ?? window[window.length - 1]?.messageId;
        if (messageId === undefined || !sources.has(messageId)) continue;
        const scopeBotId = candidate.scope === 'bot' ? bot.botId : null;
        const hash = claimHashOf(text);

        // The defect this exists to prevent: re-deriving a claim the user erased
        // from the very transcript that established it. In the candidate's OWN
        // scope: a private fact erased privately stays erased, which checking
        // only the user-global tombstones missed.
        const tombstone = await tx.memoryTombstone.findFirst({
          where: {
            userId: bot.userId,
            claimHash: hash,
            groupId: null,
            OR: [{ botId: null }, { botId: scopeBotId }],
          },
          select: { id: true },
        });
        if (tombstone !== null) continue;

        // Deduplicated by NORMALISED claim, not by string equality: a sweep that
        // re-reads a window after a crash must not insert the same fact twice
        // with different punctuation.
        //
        // CANDIDATE is in the list explicitly, and has to be: this writes
        // candidates, so deduplicating against ACTIVE alone would mean it could
        // not see its own prior output and every re-read would duplicate.
        const target = normalizeClaim(text);
        const held = await tx.memory.findMany({
          where: {
            userId: bot.userId,
            groupId: null,
            OR: [{ botId: null }, { botId: bot.botId }],
            status: { in: ['ACTIVE', 'CANDIDATE'] },
            AND: [
              { OR: [{ claimHash: hash }, { claimHash: null }] },
              { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
            ],
          },
          select: { text: true },
        });
        if (held.some((row) => normalizeClaim(row.text) === target)) continue;

        await tx.memory.create({
          data: {
            userId: bot.userId,
            botId: scopeBotId,
            // The distilled bot is the establishing author on BOTH scopes: a
            // private row's author is already its scope, and a workspace row
            // distilled from this bot's conversation is exactly the one a
            // teammate would otherwise read as their own work.
            authorBotId: bot.botId,
            kind: candidate.kind,
            source: 'DISTILLED',
            // NEVER ACTIVE. The whole reason this is safe to switch on.
            status: 'CANDIDATE',
            text,
            claimHash: hash,
            messageId,
          },
        });
        written += 1;
      }

      await tx.memoryDistillation.upsert({
        where: { botId: bot.botId },
        create: {
          botId: bot.botId,
          throughMessageId: through.id,
          throughCreatedAt: through.createdAt,
          throughSequence: through.sequence,
          candidatesWritten: written,
        },
        update: {
          throughMessageId: through.id,
          throughCreatedAt: through.createdAt,
          throughSequence: through.sequence,
          lastRunAt: new Date(),
          candidatesWritten: { increment: written },
        },
      });
    });
  }
}

/** One proposed fact. `scope: 'bot'` is private to the bot that produced it. */
export interface DistilledCandidate {
  readonly text: string;
  readonly kind: 'PREFERENCE' | 'CONVENTION' | 'FACT' | 'DECISION' | 'RESOURCE';
  readonly scope: 'workspace' | 'bot';
  readonly messageId?: string | null;
}

interface DistillMessage {
  readonly messageId: string;
  readonly author: 'user' | 'assistant';
  readonly text: string;
}

export type Extractor = (window: readonly DistillMessage[]) => Promise<DistilledCandidate[]>;

/**
 * An extractor for one owner's bots.
 *
 * The indirection is the owner scoping: a sweep spans every user's bots, and
 * which model serves one of them is a property of THAT user's connections, so
 * the model cannot be chosen once for the pass.
 */
export type ExtractorFor = (userId: string) => Promise<Extractor>;

/**
 * The extraction schema. `TASK_STATE` is deliberately absent: working state is
 * what a bot writes about its OWN progress, and a sweep reading a finished
 * conversation cannot tell "the migration is prepared" from "the migration was
 * prepared last month", which is exactly the row that must expire.
 */
const CandidateSchema = z.object({
  facts: z
    .array(
      z.object({
        text: z.string().max(MEMORY_FACT_MAX_CHARS),
        kind: z.enum(['PREFERENCE', 'CONVENTION', 'FACT', 'DECISION', 'RESOURCE']),
        scope: z.enum(['workspace', 'bot']),
        sourceMessage: z.number().int().positive(),
      }),
    )
    .max(5),
});

/**
 * The real extractor. Asks for AT MOST five facts and allows zero: a pass that
 * finds nothing worth remembering is the common case, and a prompt that
 * implies a quota is one that invents.
 *
 * Plain text with the schema in the prompt (`answerInstructions`), for the
 * same reason the skill compiler asks that way: a custom OpenAI-compatible
 * endpoint never receives `generateObject`'s json_schema constraint, so a
 * model serving chat fine would have its extraction die as an unparseable
 * answer. A malformed reply throws — the sweep's per-bot catch logs it and
 * moves on, which is the right size for a background pass.
 */
export function modelExtractor(
  model: Pick<ResolvedTextModel, 'adapter' | 'kind' | 'upstreamModelId'>,
  telemetry?: AiTelemetrySink,
): Extractor {
  return async (window) => {
    const transcript = window.map((m, index) => `${index + 1}. ${m.author}: ${m.text}`).join('\n');
    const started = Date.now();
    // Recorded with usage unknown: this plain-text call does not report it,
    // and an unknown must never read as a measured zero.
    const record = (outcome: 'success' | 'error' | 'interrupted', errorCode?: string) => {
      try {
        void Promise.resolve(
          telemetry?.record({
            schemaVersion: 1,
            event: 'ai.model-call',
            outcome,
            provider: model.kind,
            model: model.upstreamModelId,
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            cachedInputTokens: null,
            cacheCreationTokens: null,
            usageUnknown: true,
            latencyMs: Date.now() - started,
            estimatedCostUsd: null,
            ...(errorCode === undefined ? {} : { errorCode }),
          }),
        ).catch(() => undefined);
      } catch {
        // Telemetry is observational; it never fails an extraction.
      }
    };
    const deadline = AbortSignal.timeout(MEMORY_DISTILL_DEADLINE_MS);
    let text: string;
    try {
      text = await askModelText(model, {
        signal: deadline,
        system: answerInstructions(CandidateSchema),
        prompt:
          'Below is part of a conversation between a user and an assistant. List any DURABLE ' +
          'facts worth remembering beyond this conversation — a convention, a preference, where ' +
          'something lives, a decision and why, a useful resource.\n\n' +
          'Do NOT list what merely happened; the transcript already has that. Do not list ' +
          'anything about the current state of a task. It is normal and correct to return an ' +
          'empty list.\n\n' +
          'Mark a fact `workspace` when it is true no matter which assistant is asked, and `bot` ' +
          'when it is about this assistant’s own role. Set `sourceMessage` to the number of ' +
          'the message that establishes each fact.\n\n' +
          `---\n${transcript}\n---`,
      });
      record('success');
    } catch (error) {
      record(deadline.aborted ? 'interrupted' : 'error', deadline.aborted ? 'TIMEOUT' : undefined);
      throw error;
    }
    const parsed = parseJsonAnswer(text);
    if (!parsed.ok) throw new Error(`memory distillation was unreadable: ${parsed.problem}`);
    const shape = CandidateSchema.safeParse(parsed.value);
    if (!shape.success) throw new Error('memory distillation did not match the requested shape');
    return shape.data.facts.flatMap(({ sourceMessage, ...fact }) => {
      const source = window[sourceMessage - 1];
      return source === undefined ? [] : [{ ...fact, messageId: source.messageId }];
    });
  };
}
