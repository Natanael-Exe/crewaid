/**
 * D-251 against a real database:
 * - Search finds a typo, a word inside a compound, and a name that is also an
 *   English stopword, without diluting what the precise pass answers.
 * - The tools read `detail` back.
 * - A lookup is recorded as use without moving `updatedAt`.
 * - `remember` points at the facts a new one may contradict.
 * - Distillation:
 *   - shows the model a vault-redacted transcript and never keeps a credential;
 *   - respects a bot-private erasure;
 *   - follows the message sequence across same-millisecond writes;
 *   - writes each fact once when two replicas race.
 * - Transcript search falls back to ANY term.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { memoryTools } from '../src/agent/memory-tools.js';
import type { ToolDefinition as Tool } from '../src/agent/tool-contract.js';
import type { ToolContext } from '../src/agent/tool-registry.js';
import { MEMORY_DISTILL_WINDOW } from '../src/agent/agent-loop.config.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import {
  MEMORY_DISTILL_MAX_CHARS,
  MemoryDistillService,
  type DistilledCandidate,
  type Extractor,
} from '../src/memory/memory-distill.service.js';
import { MemoryService, claimHashOf } from '../src/memory/memory.service.js';
import { MessagesService } from '../src/messages/messages.service.js';
import { TRANSCRIPT_SEARCH_MAX_CHARS } from '../src/messages/transcript-search.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';

const DATABASE_URL = process.env['DATABASE_URL'];
// The letter prefix keeps the id one full-text token. A bare hex slice such as
// `262e769c` parses as the float `262e769` plus the word `c`, so ts_headline
// marks it `<<262e769>><<c>>` and excerpt assertions fail on those runs.
const RUN_ID = `run${randomUUID().slice(0, 8)}`;

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'D-251 memory v2 (real db)',
  () => {
    let prisma: PrismaService;
    let memories: MemoryService;
    let owner: SignedInUser;

    beforeAll(async () => {
      prisma = new PrismaService();
      await prisma.$connect();
      memories = new MemoryService(prisma);
      owner = await signIn(prisma, { label: 'memory-v2' });
    });
    afterAll(async () => {
      if (owner !== undefined) await signOutAndDelete(prisma, owner.userId);
      await prisma.$disconnect();
    });

    async function bot(name = `mv2-${randomUUID()}`) {
      const row = await prisma.bot.create({
        data: {
          userId: owner.userId,
          name,
          role: 'fixture',
          avatarColor: '#8B6F47',
          systemPrompt: '',
          conversation: { create: {} },
        },
        include: { conversation: true },
      });
      return { id: row.id, conversationId: row.conversation!.id };
    }

    async function fact(
      text: string,
      options: {
        botId?: string | null;
        kind?: 'FACT' | 'DECISION' | 'CONVENTION';
        detail?: string;
        status?: 'ACTIVE' | 'CANDIDATE';
      } = {},
    ) {
      return prisma.memory.create({
        data: {
          userId: owner.userId,
          botId: options.botId ?? null,
          kind: options.kind ?? 'FACT',
          source: 'TOLD',
          status: options.status ?? 'ACTIVE',
          text,
          claimHash: claimHashOf(text),
          ...(options.detail === undefined ? {} : { detail: options.detail }),
        },
      });
    }

    function contextFor(botId: string, messageId?: string): ToolContext {
      return {
        userId: owner.userId,
        botId,
        groupId: null,
        attachmentHost: () => Promise.resolve(messageId),
        session: async () => {
          throw new Error('a memory tool asked for a computer');
        },
      } as unknown as ToolContext;
    }

    async function run(name: string, ctx: ToolContext, input: unknown): Promise<string> {
      const entry = memoryTools(memories).find((candidate) => candidate.name === name);
      if (entry === undefined) throw new Error(`no tool named ${name}`);
      const built = entry.build(ctx) as Tool & {
        execute: (input: unknown, options: unknown) => Promise<string>;
      };
      return built.execute(input, { toolCallId: `call-${randomUUID()}` });
    }

    describe('hybrid search', () => {
      let me: { id: string };
      let other: { id: string };
      beforeAll(async () => {
        me = await bot();
        other = await bot();
        await fact('Staging lives at crewaid-staging.example.com.');
        await fact('Die Datenbankmigration läuft freitags um 18 Uhr.');
        await fact('Will owns the billing service.');
        await fact('The billing service bills monthly on the first.');
        await fact('Invoices go out through Stripe.');
        await fact('The other bot keeps its deploy notes in Notion.', { botId: other.id });
      });

      it('finds a typo through the fuzzy match when no term matches', async () => {
        const hits = await memories.search(owner.userId, me.id, 'stagng');
        expect(hits[0]?.text).toBe('Staging lives at crewaid-staging.example.com.');
        expect(hits[0]?.similarity).toBeGreaterThanOrEqual(0.5);
      });

      it('finds a word inside a compound, which no stemmer reaches', async () => {
        const hits = await memories.search(owner.userId, me.id, 'migration');
        expect(hits.map((hit) => hit.text)).toContain(
          'Die Datenbankmigration läuft freitags um 18 Uhr.',
        );
      });

      it('finds a name that English treats as a stopword', async () => {
        const hits = await memories.search(owner.userId, me.id, 'Will');
        expect(hits.map((hit) => hit.text)).toEqual(['Will owns the billing service.']);
      });

      it('answers only with the precise matches when every term is there', async () => {
        const hits = await memories.search(owner.userId, me.id, 'billing monthly');
        expect(hits.map((hit) => hit.text)).toEqual([
          'The billing service bills monthly on the first.',
        ]);
      });

      it("never returns another bot's private memory, however close it is", async () => {
        const hits = await memories.search(owner.userId, me.id, 'deploy notes notion');
        expect(hits.map((hit) => hit.text)).not.toContain(
          'The other bot keeps its deploy notes in Notion.',
        );
      });

      it('ranks all precise matches before applying the requested limit', async () => {
        const b = await bot();
        await prisma.memory.createMany({
          data: Array.from({ length: 55 }, (_, index) => ({
            userId: owner.userId,
            botId: b.id,
            kind: 'FACT',
            source: 'TOLD',
            text: `Archival schedule for fixture ${index}.`,
          })),
        });
        const best = await fact('Archival schedule, archival schedule, archival schedule.', {
          botId: b.id,
        });
        const hits = await memories.search(owner.userId, b.id, 'archival schedule', 50);
        expect(hits).toHaveLength(50);
        expect(hits[0]?.id).toBe(best.id);
      });
    });

    describe('the tools', () => {
      it('reads a decision’s reason back from memory_read and memory_search', async () => {
        const b = await bot();
        await fact('We ship on Tuesdays.', {
          botId: b.id,
          kind: 'DECISION',
          detail: 'Fridays left nobody around to roll back.',
        });
        const read = await run('memory_read', contextFor(b.id), {});
        expect(read).toContain(
          '- We ship on Tuesdays.\n  why: Fridays left nobody around to roll back.',
        );
        const searched = await run('memory_search', contextFor(b.id), { query: 'ship Tuesdays' });
        expect(searched).toContain('why: Fridays left nobody around to roll back.');
      });

      it('records a lookup as use, without making the fact look edited', async () => {
        const b = await bot();
        const row = await fact(`The lookup marker is ${RUN_ID}.`, { botId: b.id });
        await run('memory_search', contextFor(b.id), { query: RUN_ID });
        const after = await prisma.memory.findUniqueOrThrow({ where: { id: row.id } });
        expect(after.useCount).toBe(1);
        expect(after.lastUsedAt).not.toBeNull();
        expect(after.updatedAt).toEqual(row.updatedAt);
      });

      it('points remember at a fact the new one may contradict', async () => {
        const b = await bot();
        const message = await prisma.message.create({
          data: { conversationId: b.conversationId, author: 'BOT', fromBotId: b.id, content: '' },
        });
        await fact('Deploys run on Fridays at noon.', { botId: b.id });
        const reply = await run('remember', contextFor(b.id, message.id), {
          fact: 'Deploys run on Tuesdays at noon.',
          kind: 'convention',
          scope: 'mine',
        });
        expect(reply).toContain('Remembered: Deploys run on Tuesdays at noon.');
        expect(reply).toContain('- Deploys run on Fridays at noon.');
        expect(reply).toContain('forget it');
      });
    });

    describe('distillation', () => {
      /** Answers only for windows of this run, as other suites' bots share the sweep. */
      function extractor(
        candidates: DistilledCandidate[],
        seen: string[][] = [],
        delayMs = 0,
      ): Extractor {
        return async (window) => {
          if (!window.some((m) => m.text.includes(RUN_ID))) return [];
          seen.push(window.map((m) => m.text));
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          return candidates;
        };
      }
      const distiller = () =>
        new MemoryDistillService(prisma, {
          resolveUtility: () => {
            throw new Error('the sweep resolved a model when it should not have');
          },
        } as never);

      async function say(conversationId: string, lines: readonly string[], at?: Date) {
        for (const [i, line] of lines.entries()) {
          await prisma.message.create({
            data: {
              conversationId,
              author: i % 2 === 0 ? 'USER' : 'BOT',
              content: line,
              ...(at === undefined ? {} : { createdAt: at }),
            },
          });
        }
      }

      it('shows the model a redacted transcript, keeps an email, and drops a credential', async () => {
        const b = await bot();
        await say(b.conversationId, [
          `Reach ops at ops-${RUN_ID}@acme-example.com for outages.`,
          'Noted.',
          'The deploy key is sk-live-0123456789abcdefghijklmnopqrstuv.',
          ...Array.from({ length: 5 }, (_, n) => `line ${n} ${RUN_ID}`),
        ]);
        const seen: string[][] = [];
        await distiller().sweep(() =>
          Promise.resolve(
            extractor(
              [
                { text: 'Outages go to [[EMAIL_1]].', kind: 'RESOURCE', scope: 'workspace' },
                { text: 'The deploy key is [[SECRET_1]].', kind: 'FACT', scope: 'workspace' },
                { text: 'Use test card 4242 4242 4242 4242.', kind: 'FACT', scope: 'workspace' },
              ],
              seen,
            ),
          ),
        );
        const transcript = seen.flat().join('\n');
        expect(transcript).not.toContain('acme-example.com');
        expect(transcript).not.toContain('sk-live-0123456789');
        expect(transcript).toContain('[[EMAIL_1]]');
        const stored = await prisma.memory.findMany({
          where: { userId: owner.userId, authorBotId: b.id, source: 'DISTILLED' },
        });
        expect(stored.map((row) => row.text)).toEqual([
          `Outages go to ops-${RUN_ID}@acme-example.com.`,
        ]);
        expect(stored[0]?.status).toBe('CANDIDATE');
      });

      it('projects public speech and redacts before clipping the transcript', async () => {
        const b = await bot();
        const marker = `boundary ${RUN_ID} `;
        const oversized =
          marker.padEnd(MEMORY_DISTILL_MAX_CHARS - 12, ' ') +
          'sk-test-0123456789abcdefghijklmnopqrstuv';
        await say(b.conversationId, [
          oversized,
          `<think>private reasoning ${RUN_ID}</think>Public reply ${RUN_ID}.`,
          ...Array.from({ length: 14 }, (_, n) => `boundary line ${n} ${RUN_ID}`),
        ]);
        const seen: string[][] = [];
        const service = distiller();
        await service.sweep(() => Promise.resolve(extractor([], seen)));
        await service.sweep(() => Promise.resolve(extractor([], seen)));
        expect(seen[0]?.join('').length).toBeLessThanOrEqual(MEMORY_DISTILL_MAX_CHARS);
        const transcript = seen.flat().join('\n');
        expect(transcript).not.toContain('sk-test-');
        expect(transcript).not.toContain('private reasoning');
        expect(transcript).toContain(`Public reply ${RUN_ID}.`);
      });

      it('discards an extraction when a source is deleted and forgets a saved candidate by source', async () => {
        const b = await bot();
        await say(
          b.conversationId,
          Array.from({ length: 9 }, (_, n) => `source ${n} ${RUN_ID}`),
        );
        const messages = new MessagesService(prisma, new TurnEventBus(prisma), memories);
        const proposed = `Source reports go into ${RUN_ID}.`;
        const service = distiller();
        const propose: Extractor = async (window) => {
          const source = window.find((m) => m.text === `source 0 ${RUN_ID}`);
          if (source === undefined) return [];
          await messages.deleteMessages(owner.userId, b.id, {
            messageId: source.messageId,
            forget: true,
          });
          return [{ text: proposed, kind: 'FACT', scope: 'bot', messageId: source.messageId }];
        };
        await service.sweep(() => Promise.resolve(propose));
        expect(await prisma.memory.count({ where: { userId: owner.userId, text: proposed } })).toBe(
          0,
        );
        await service.sweep(() =>
          Promise.resolve(async (window) => {
            const source = window.find((m) => m.text === `source 1 ${RUN_ID}`);
            return source === undefined
              ? []
              : [{ text: proposed, kind: 'FACT', scope: 'bot', messageId: source.messageId }];
          }),
        );
        const saved = await prisma.memory.findFirstOrThrow({
          where: { userId: owner.userId, text: proposed },
        });
        expect(saved.messageId).not.toBeNull();
        await messages.deleteMessages(owner.userId, b.id, {
          messageId: saved.messageId!,
          forget: true,
        });
        expect(await prisma.memory.findUnique({ where: { id: saved.id } })).toMatchObject({
          status: 'FORGOTTEN',
        });
      });

      it('respects a fact the user erased from that bot alone', async () => {
        const b = await bot();
        const erased = `This bot reviews ${RUN_ID} pull requests.`;
        await prisma.memoryTombstone.create({
          data: { userId: owner.userId, botId: b.id, claimHash: claimHashOf(erased) },
        });
        await say(
          b.conversationId,
          Array.from({ length: 8 }, (_, n) => `review talk ${n} ${RUN_ID}`),
        );
        await distiller().sweep(() =>
          Promise.resolve(extractor([{ text: erased, kind: 'FACT', scope: 'bot' }])),
        );
        expect(await prisma.memory.count({ where: { userId: owner.userId, text: erased } })).toBe(
          0,
        );
      });

      it('reads every message across a window boundary, even when they share a millisecond', async () => {
        const b = await bot();
        const same = new Date();
        await say(
          b.conversationId,
          Array.from({ length: MEMORY_DISTILL_WINDOW + 8 }, (_, n) => `msg ${n} ${RUN_ID}`),
          same,
        );
        const seen: string[][] = [];
        const service = distiller();
        const extract = extractor([], seen);
        await service.sweep(() => Promise.resolve(extract));
        await service.sweep(() => Promise.resolve(extract));
        const read = seen.flat();
        expect(read).toHaveLength(MEMORY_DISTILL_WINDOW + 8);
        expect(read.at(-1)).toBe(`msg ${MEMORY_DISTILL_WINDOW + 7} ${RUN_ID}`);
      });

      it('writes a fact once when two replicas distil the same window at once', async () => {
        const b = await bot();
        await say(
          b.conversationId,
          Array.from({ length: 8 }, (_, n) => `race ${n} ${RUN_ID}`),
        );
        const proposed = `Race reports are filed under ${RUN_ID}.`;
        const extract = extractor([{ text: proposed, kind: 'FACT', scope: 'workspace' }], [], 50);
        await Promise.all([
          distiller().sweep(() => Promise.resolve(extract)),
          distiller().sweep(() => Promise.resolve(extract)),
        ]);
        expect(await prisma.memory.count({ where: { userId: owner.userId, text: proposed } })).toBe(
          1,
        );
      });
    });

    it('finds a past message by one of two terms when nothing has both', async () => {
      const b = await bot();
      await prisma.message.create({
        data: {
          conversationId: b.conversationId,
          author: 'USER',
          content: `The ${RUN_ID} staging box restarts nightly.`,
        },
      });
      const hits = await memories.searchTranscript(owner.userId, b.id, `${RUN_ID} hostname`);
      expect(hits.map((hit) => hit.excerpt).join(' ')).toContain(RUN_ID);
    });

    it('searches the beginning of an oversized latest message', async () => {
      const b = await bot();
      const marker = 'Oversized fixture heading';
      await prisma.message.create({
        data: {
          conversationId: b.conversationId,
          author: 'USER',
          content: marker.padEnd(TRANSCRIPT_SEARCH_MAX_CHARS + 1, ' '),
        },
      });
      const hits = await memories.searchTranscript(owner.userId, b.id, 'oversized fixture');
      expect(hits).toHaveLength(1);
      expect(hits[0]?.excerpt).toContain('<<Oversized>>');
    });
  },
);
