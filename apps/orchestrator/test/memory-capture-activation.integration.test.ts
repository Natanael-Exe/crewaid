import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MEMORY_CAPTURE_FLUSH_MS,
  MemoryDistillService,
  type DeltaExtractor,
} from '../src/memory/memory-distill.service.js';
import { MemoryJobLease } from '../src/memory/memory-job-lease.js';
import {
  claimHashOf,
  MemoryService,
  SUPERSEDE_PROPOSAL_PREFIX,
} from '../src/memory/memory.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

describe.skipIf(!process.env['DATABASE_URL'])(
  'capture activation from conversation evidence',
  () => {
    let prisma: PrismaService;
    let userId: string;
    let botId: string;
    let userLine: string;
    let botLine: string;
    const spokenAt = new Date(Date.now() - MEMORY_CAPTURE_FLUSH_MS - 60_000);
    const original = 'Daily limit is 20 emails';
    const replacement = 'Daily limit is 100 emails';

    beforeAll(async () => {
      prisma = new PrismaService();
      await prisma.$connect();
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });

    beforeEach(async () => {
      const user = await prisma.user.create({
        data: { email: `capture-${randomUUID()}@test.local`, name: 'Capture' },
      });
      userId = user.id;
      const bot = await prisma.bot.create({
        data: {
          userId,
          name: 'Nova',
          role: 'Analyst',
          avatarColor: '#6366F1',
          systemPrompt: '',
          modelId: 'default',
          conversation: { create: {} },
        },
        include: { conversation: true },
      });
      botId = bot.id;
      const conversationId = bot.conversation!.id;
      userLine = (
        await prisma.message.create({
          data: {
            conversationId,
            author: 'USER',
            content: 'Use French. Raise the daily limit to 100 emails.',
            createdAt: spokenAt,
          },
        })
      ).id;
      botLine = (
        await prisma.message.create({
          data: {
            conversationId,
            author: 'BOT',
            fromBotId: botId,
            content: 'I will write in French.',
            createdAt: spokenAt,
          },
        })
      ).id;
    });

    afterEach(async () => {
      await prisma.user.deleteMany({ where: { id: userId } });
    });

    async function capture(deltaExtractor: DeltaExtractor) {
      const job = await prisma.memoryJob.create({
        data: { userId, botId, kind: 'CAPTURE', dedupeKey: randomUUID() },
      });
      const lease = new MemoryJobLease(prisma, job.id);
      expect(await lease.claim()).toBe(true);
      try {
        const service = new MemoryDistillService(prisma, {} as never);
        const result = await service.processCaptureJob({ userId, botId, lease, deltaExtractor });
        expect(result.deferredUntil).toBeUndefined();
      } finally {
        lease.stop();
      }
    }

    function seed(
      text: string,
      options: {
        status?: 'ACTIVE' | 'CANDIDATE';
        detail?: string;
        workspace?: boolean;
        createdAt?: Date;
        kind?: 'PREFERENCE' | 'TASK_STATE';
      } = {},
    ) {
      return prisma.memory.create({
        data: {
          userId,
          botId: options.workspace ? null : botId,
          text,
          claimHash: claimHashOf(text),
          source: 'DISTILLED',
          status: options.status ?? 'ACTIVE',
          kind: options.kind ?? 'PREFERENCE',
          detail: options.detail ?? null,
          createdAt: options.createdAt ?? new Date(spokenAt.getTime() - 60_000),
        },
      });
    }

    const read = (id: string) => prisma.memory.findUniqueOrThrow({ where: { userId, id } });

    it('uses any valid user citation, ignores invalid IDs and keeps task state tentative', async () => {
      await capture(async () => [
        {
          op: 'ADD',
          scope: 'bot',
          kind: 'PREFERENCE',
          text: 'Use French',
          sourceIds: [botLine, userLine, userLine],
        },
        {
          op: 'ADD',
          scope: 'bot',
          kind: 'TASK_STATE',
          text: 'Draft pending',
          sourceIds: [userLine],
        },
        {
          op: 'ADD',
          scope: 'bot',
          kind: 'FACT',
          text: 'Outside the window',
          sourceIds: [randomUUID()],
        },
      ]);
      const rows = await prisma.memory.findMany({ where: { userId }, include: { evidence: true } });
      expect(rows).toHaveLength(2);
      const preference = rows.find((row) => row.kind === 'PREFERENCE');
      expect(preference).toMatchObject({
        status: 'ACTIVE',
        source: 'DISTILLED',
        confirmedAt: null,
      });
      expect(preference?.evidence).toHaveLength(2);
      expect(rows.find((row) => row.kind === 'TASK_STATE')).toMatchObject({
        status: 'CANDIDATE',
        expiresAt: expect.any(Date),
      });
      const eligible = await new MemoryService(prisma).candidatesForInjection(userId, botId);
      expect(eligible.map((row) => row.text)).toEqual(['Use French']);
    });

    it('keeps bot-only confirmations and replacements tentative', async () => {
      const old = await seed(original);
      const candidate = await seed('Use French', { status: 'CANDIDATE' });
      await capture(async () => [
        { op: 'CONFIRM', memoryId: candidate.id, sourceIds: [botLine] },
        { op: 'SUPERSEDE', memoryId: old.id, text: replacement, sourceIds: [botLine] },
      ]);
      expect(await read(old.id)).toMatchObject({ status: 'ACTIVE' });
      expect(await read(candidate.id)).toMatchObject({ status: 'CANDIDATE', confirmations: 2 });
      expect(
        await prisma.memory.findFirstOrThrow({ where: { userId, text: replacement } }),
      ).toMatchObject({
        status: 'CANDIDATE',
        detail: SUPERSEDE_PROPOSAL_PREFIX + old.id,
      });
    });

    it('records a bot proposal even when the suggested claim is already a candidate', async () => {
      const old = await seed(original);
      const held = await seed(replacement, { status: 'CANDIDATE' });
      await capture(async () => [
        { op: 'SUPERSEDE', memoryId: old.id, text: replacement, sourceIds: [botLine] },
      ]);
      expect(await read(held.id)).toMatchObject({
        status: 'CANDIDATE',
        detail: SUPERSEDE_PROPOSAL_PREFIX + old.id,
      });
      expect((await read(old.id)).status).toBe('ACTIVE');
    });

    it('lets a user correction override an earlier bot confirmation in the same window', async () => {
      const old = await seed(original);
      await capture(async () => [
        { op: 'CONFIRM', memoryId: old.id, sourceIds: [botLine] },
        { op: 'SUPERSEDE', memoryId: old.id, text: replacement, sourceIds: [userLine] },
      ]);
      expect((await read(old.id)).status).toBe('SUPERSEDED');
      expect(
        await prisma.memory.count({ where: { userId, text: replacement, status: 'ACTIVE' } }),
      ).toBe(1);
    });

    it('applies a proposal confirmed later in the same capture', async () => {
      const old = await seed(original);
      const held = await seed(replacement, { status: 'CANDIDATE' });
      await capture(async () => [
        { op: 'SUPERSEDE', memoryId: old.id, text: replacement, sourceIds: [botLine] },
        { op: 'CONFIRM', memoryId: held.id, sourceIds: [userLine] },
      ]);
      expect(await read(held.id)).toMatchObject({ status: 'ACTIVE', detail: null });
      expect(await read(old.id)).toMatchObject({ status: 'SUPERSEDED', supersededById: held.id });
    });

    it('discards an extraction if the bot has left the group that supplied its context', async () => {
      const group = await prisma.botGroup.create({
        data: { userId, name: 'Team', instructions: '' },
      });
      await prisma.bot.update({ where: { id: botId }, data: { groupId: group.id } });
      await capture(async () => {
        await prisma.bot.update({ where: { id: botId }, data: { groupId: null } });
        return [
          {
            op: 'ADD',
            scope: 'group',
            kind: 'PREFERENCE',
            text: 'Use French',
            sourceIds: [userLine],
          },
        ];
      });
      expect(await prisma.memory.count({ where: { userId } })).toBe(0);
    });

    it('promotes a confirmed proposal and retires its target outside the model context', async () => {
      const old = await seed(original, { status: 'CANDIDATE' });
      const candidate = await seed(replacement, {
        status: 'CANDIDATE',
        detail: SUPERSEDE_PROPOSAL_PREFIX + old.id,
      });
      await prisma.memory.update({ where: { id: candidate.id }, data: { confirmations: 2 } });
      await prisma.memory.createMany({
        data: Array.from({ length: 39 }, (_, i) => ({
          userId,
          botId,
          kind: 'FACT' as const,
          source: 'DISTILLED' as const,
          status: 'CANDIDATE' as const,
          text: `Other memory ${i}`,
          confirmations: 2,
        })),
      });
      await capture(async ({ existingMemories }) => {
        expect(existingMemories.some((m) => m.id === old.id)).toBe(false);
        return [{ op: 'CONFIRM', memoryId: candidate.id, sourceIds: [userLine] }];
      });
      expect(await read(candidate.id)).toMatchObject({
        status: 'ACTIVE',
        detail: null,
        confirmations: 3,
        source: 'DISTILLED',
        confirmedAt: null,
      });
      expect(await read(old.id)).toMatchObject({
        status: 'SUPERSEDED',
        supersededById: candidate.id,
      });
      expect(
        await prisma.memoryTombstone.count({
          where: { userId, botId, claimHash: claimHashOf(original) },
        }),
      ).toBe(1);
    });

    it.each(['newer', 'workspace'])('never retires a %s row via a bot proposal', async (reason) => {
      const old = await seed(
        original,
        reason === 'workspace' ? { workspace: true } : { createdAt: new Date() },
      );
      const candidate = await seed(replacement, {
        status: 'CANDIDATE',
        detail: SUPERSEDE_PROPOSAL_PREFIX + old.id,
      });
      await capture(async () => [{ op: 'CONFIRM', memoryId: candidate.id, sourceIds: [userLine] }]);
      expect(await read(old.id)).toMatchObject({ status: 'ACTIVE', supersededById: null });
      if (reason === 'newer') expect((await read(candidate.id)).status).toBe('CANDIDATE');
      expect(await prisma.memoryTombstone.count({ where: { userId } })).toBe(0);
    });

    it.each(['ACTIVE', 'CANDIDATE'] as const)(
      'reuses an existing %s replacement and retires only the old claim',
      async (status) => {
        const old = await seed(original);
        const held = await seed(replacement, { status });
        await capture(async () => [
          { op: 'SUPERSEDE', memoryId: old.id, text: replacement + '.', sourceIds: [userLine] },
        ]);
        expect(await prisma.memory.count({ where: { userId } })).toBe(2);
        expect(await read(held.id)).toMatchObject({ status: 'ACTIVE', supersededById: null });
        expect(await read(old.id)).toMatchObject({ status: 'SUPERSEDED', supersededById: held.id });
      },
    );

    it('deduplicates an ADD against a candidate without losing the user evidence', async () => {
      const held = await seed('Use French', {
        status: 'CANDIDATE',
        detail: 'Language for client replies',
      });
      await capture(async () => [
        { op: 'ADD', scope: 'bot', kind: 'PREFERENCE', text: 'Use French.', sourceIds: [userLine] },
      ]);
      expect(await prisma.memory.count({ where: { userId } })).toBe(1);
      expect(await read(held.id)).toMatchObject({
        status: 'ACTIVE',
        detail: 'Language for client replies',
      });
      expect(
        await prisma.memoryEvidence.count({
          where: { userId, memoryId: held.id, messageId: userLine },
        }),
      ).toBe(1);
    });

    it('does not promote tombstoned candidates or temporary task state', async () => {
      const candidate = await seed(replacement, { status: 'CANDIDATE' });
      const task = await seed('Draft pending', { status: 'CANDIDATE', kind: 'TASK_STATE' });
      await prisma.memoryTombstone.create({
        data: { userId, claimHash: claimHashOf(replacement) },
      });
      await capture(async () =>
        [candidate, task].map((row) => ({
          op: 'CONFIRM',
          memoryId: row.id,
          sourceIds: [userLine],
        })),
      );
      expect((await read(candidate.id)).status).toBe('CANDIDATE');
      expect((await read(task.id)).status).toBe('CANDIDATE');
    });

    it.each(['bot', 'user'])(
      'counts distinct evidence with the %s confirmation first',
      async (first) => {
        const one = first === 'bot' ? botLine : userLine;
        const two = first === 'bot' ? userLine : botLine;
        const held = await seed(replacement, { status: 'CANDIDATE' });
        await capture(async () => [
          { op: 'CONFIRM', memoryId: held.id, sourceIds: [one] },
          { op: 'CONFIRM', memoryId: held.id, sourceIds: [two, one] },
        ]);
        expect(await read(held.id)).toMatchObject({ status: 'ACTIVE', confirmations: 3 });
      },
    );

    it('leaves a proposal tentative when the user edited its target during extraction', async () => {
      const old = await seed(original);
      const held = await seed(replacement, {
        status: 'CANDIDATE',
        detail: SUPERSEDE_PROPOSAL_PREFIX + old.id,
      });
      await capture(async () => {
        await new MemoryService(prisma).editOwned(userId, old.id, 'Daily limit is 50 emails');
        return [{ op: 'CONFIRM', memoryId: held.id, sourceIds: [userLine] }];
      });
      expect((await read(held.id)).status).toBe('CANDIDATE');
      expect(await prisma.memory.count({ where: { userId, status: 'ACTIVE' } })).toBe(1);
    });

    it('discards a correction when its target was forgotten during extraction', async () => {
      const old = await seed(original);
      await capture(async () => {
        await new MemoryService(prisma).forgetOwned(userId, old.id);
        return [{ op: 'SUPERSEDE', memoryId: old.id, text: replacement, sourceIds: [userLine] }];
      });
      expect(await prisma.memory.count({ where: { userId, text: replacement } })).toBe(0);
    });
  },
);
