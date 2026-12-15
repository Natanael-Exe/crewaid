import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { MemoryDistillService, type DeltaOperation } from '../src/memory/memory-distill.service.js';
import { MemoryJobLease } from '../src/memory/memory-job-lease.js';
import { MemoryJobReconciler } from '../src/memory/memory-job-reconciler.service.js';
import { MemoryJobService } from '../src/memory/memory-job.service.js';
import { claimHashOf } from '../src/memory/memory.service.js';

const hasDb = Boolean(process.env['DATABASE_URL']);

describe.skipIf(!hasDb)('Wave C4/C5 memory worker, leases, and context-aware delta capture', () => {
  let prisma: PrismaService;
  let userId: string;
  let botId: string;
  let groupId: string;
  let conversationId: string;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.onModuleInit();

    const suffix = randomUUID().slice(0, 8);
    const user = await prisma.user.create({
      data: { email: `memworker-${suffix}@test.local`, name: 'MemWorker' },
    });
    userId = user.id;

    const group = await prisma.botGroup.create({
      data: { userId, name: 'Growth', instructions: 'Focus on conversions.' },
    });
    groupId = group.id;

    const bot = await prisma.bot.create({
      data: {
        userId,
        groupId,
        name: 'Nova',
        role: 'Growth Analyst',
        avatarColor: '#6366F1',
        systemPrompt: 'Analyze growth.',
        modelId: 'pm_test',
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    botId = bot.id;
    conversationId = bot.conversation!.id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.onModuleDestroy();
  });

  it('C4: deduplicates concurrent job scheduling, enforces single-winner lease claim, and fences expired leases', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const enqueued: string[] = [];
    const jobs = new MemoryJobService(prisma, distill, {
      enqueue: async (id) => {
        enqueued.push(id);
      },
    });

    const key = `capture:race:${randomUUID()}`;
    const [id1, id2] = await Promise.all([
      jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId }),
      jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId }),
    ]);
    expect(id1).toBe(id2);

    // Two concurrent workers racing to claim the same job: exactly one succeeds
    const leaseA = new MemoryJobLease(prisma, id1);
    const leaseB = new MemoryJobLease(prisma, id1);
    const [claimedA, claimedB] = await Promise.all([leaseA.claim(), leaseB.claim()]);
    expect([claimedA, claimedB].filter(Boolean)).toHaveLength(1);
    const winner = claimedA ? leaseA : leaseB;
    try {
      // Simulate lease expiration while worker is paused: fence must reject commit!
      await prisma.memoryJob.update({
        where: { id: id1 },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });
      await expect(
        prisma.$transaction(async (tx) => {
          await winner.fence(tx);
        }),
      ).rejects.toThrow(/Lost memory job lease/);
    } finally {
      leaseA.stop();
      leaseB.stop();
    }
  });

  it('C4: reconciler re-queues unpaid expired leases and fails expired leases after modelStartedAt', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const reEnqueued: string[] = [];
    const queue = {
      enqueue: vi.fn(async (id: string) => {
        reEnqueued.push(id);
      }),
    };
    const jobs = new MemoryJobService(prisma, distill, queue);
    const reconciler = new MemoryJobReconciler(prisma, distill, jobs, queue);

    const unpaid = await prisma.memoryJob.create({
      data: {
        userId,
        kind: 'CAPTURE',
        dedupeKey: `unpaid:${randomUUID()}`,
        botId,
        status: 'RUNNING',
        workerId: 'dead-worker',
        attemptId: 'att-1',
        leaseEpoch: 1,
        leaseExpiresAt: new Date(Date.now() - 10_000),
        modelStartedAt: null,
      },
    });
    const paid = await prisma.memoryJob.create({
      data: {
        userId,
        kind: 'CAPTURE',
        dedupeKey: `paid:${randomUUID()}`,
        botId,
        status: 'RUNNING',
        workerId: 'dead-worker',
        attemptId: 'att-2',
        leaseEpoch: 1,
        leaseExpiresAt: new Date(Date.now() - 10_000),
        modelStartedAt: new Date(Date.now() - 15_000),
      },
    });

    await reconciler.sweep();

    const unpaidAfter = await prisma.memoryJob.findUniqueOrThrow({ where: { id: unpaid.id } });
    const paidAfter = await prisma.memoryJob.findUniqueOrThrow({ where: { id: paid.id } });
    expect(unpaidAfter.status).toBe('PENDING');
    expect(unpaidAfter.workerId).toBeNull();
    expect(reEnqueued).toContain(unpaid.id);

    expect(paidAfter.status).toBe('FAILED');
    expect(paidAfter.error).toContain('model call');
    expect(reEnqueued).not.toContain(paid.id);
  });

  it('C5: processes ADD, CONFIRM, SUPERSEDE, ADD_LESSON, and SKIP with UTC-day evidence and tombstones', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);

    // Seed an existing ACTIVE memory and a CANDIDATE memory plus a tombstone
    const existingActive = await prisma.memory.create({
      data: {
        userId,
        botId: null,
        groupId: null,
        authorBotId: botId,
        kind: 'CONVENTION',
        source: 'TOLD',
        status: 'ACTIVE',
        text: 'Daily limit is 20 emails per day.',
        claimHash: claimHashOf('Daily limit is 20 emails per day.'),
      },
    });
    const existingCandidate = await prisma.memory.create({
      data: {
        userId,
        botId,
        groupId: null,
        authorBotId: botId,
        kind: 'PREFERENCE',
        source: 'DISTILLED',
        status: 'CANDIDATE',
        text: 'User prefers concise bullet summaries.',
        claimHash: claimHashOf('User prefers concise bullet summaries.'),
      },
    });
    const erasedText = 'Never store erased fact.';
    await prisma.memoryTombstone.create({
      data: {
        userId,
        botId,
        groupId: null,
        claimHash: claimHashOf(erasedText),
      },
    });

    const msg1 = await prisma.message.create({
      data: {
        conversationId,
        author: 'USER',
        content: 'Remember to keep replies concise bullets, and raise daily limit to 100 emails/day.',
        createdAt: new Date('2026-12-14T10:00:00Z'),
      },
    });
    const msg2 = await prisma.message.create({
      data: {
        conversationId,
        author: 'TOOL',
        content: 'INVALID_ARGUMENTS: status "review" rejected; expected IN_REVIEW.',
        createdAt: new Date('2026-12-14T10:01:00Z'),
      },
    });
    const msg3 = await prisma.message.create({
      data: {
        conversationId,
        author: 'BOT',
        fromBotId: botId,
        content: 'Updated to IN_REVIEW and noted the 100/day limit.',
        createdAt: new Date('2026-12-14T10:02:00Z'),
      },
    });

    const job = await prisma.memoryJob.create({
      data: {
        userId,
        kind: 'CAPTURE',
        dedupeKey: `delta:${randomUUID()}`,
        botId,
      },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);

    let capturedToolNotes: readonly string[] = [];
    let capturedExistingIds: readonly string[] = [];

    const ops: DeltaOperation[] = [
      { op: 'CONFIRM', memoryId: existingCandidate.id, sourceIds: [msg1.id] },
      {
        op: 'SUPERSEDE',
        memoryId: existingActive.id,
        text: 'Daily limit is 100 emails per day.',
        sourceIds: [msg1.id],
      },
      {
        op: 'ADD',
        kind: 'TASK_STATE',
        text: 'Waiting on Q4 legal review.',
        scope: 'bot',
        sourceIds: [msg3.id],
      },
      {
        op: 'ADD',
        kind: 'FACT',
        text: erasedText, // Tombstoned -> must be skipped
        scope: 'bot',
        sourceIds: [msg1.id],
      },
      {
        op: 'ADD_LESSON',
        toolName: 'task_update',
        domain: 'work',
        triggerPattern: 'moving task to review',
        failureClass: 'INVALID_ARGUMENTS',
        suggestedAlternative: 'Pass status IN_REVIEW instead of review.',
        sourceIds: [msg3.id],
      },
    ];

    try {
      const res = await distill.processCaptureJob({
        userId,
        botId,
        lease,
        deltaExtractor: async ({ existingMemories, toolNotes }) => {
          capturedExistingIds = existingMemories.map((m) => m.id);
          capturedToolNotes = toolNotes;
          return ops;
        },
      });
      expect(res).toEqual({ written: 2, confirmed: 1, lessons: 1 });
    } finally {
      lease.stop();
    }

    // Existing memories and condensed tool failure were provided to the delta extractor
    expect(capturedExistingIds).toContain(existingActive.id);
    expect(capturedExistingIds).toContain(existingCandidate.id);
    expect(capturedToolNotes.some((n) => n.includes('INVALID_ARGUMENTS'))).toBe(true);

    // CONFIRM incremented confirmations + attached UTC-day evidence, but NEVER auto-promoted!
    const refreshedCandidate = await prisma.memory.findUniqueOrThrow({
      where: { id: existingCandidate.id },
      include: { evidence: true },
    });
    expect(refreshedCandidate.status).toBe('CANDIDATE');
    expect(refreshedCandidate.confirmations).toBe(2);
    expect(refreshedCandidate.evidence).toHaveLength(1);
    expect(refreshedCandidate.evidence[0]?.utcDay).toBe('2026-12-14');

    // SUPERSEDE preserved ACTIVE record and created a CANDIDATE replacement linked by detail
    const stillActive = await prisma.memory.findUniqueOrThrow({ where: { id: existingActive.id } });
    expect(stillActive.status).toBe('ACTIVE');
    const replacement = await prisma.memory.findFirst({
      where: { userId, detail: `proposed_supersedes:${existingActive.id}` },
    });
    expect(replacement).not.toBeNull();
    expect(replacement?.status).toBe('CANDIDATE');
    expect(replacement?.text).toContain('100 emails per day');

    // ADD TASK_STATE capped expiry <= 7 days, tombstoned claim suppressed
    const taskState = await prisma.memory.findFirst({
      where: { userId, kind: 'TASK_STATE', botId },
    });
    expect(taskState?.expiresAt).not.toBeNull();
    expect(
      await prisma.memory.findFirst({ where: { userId, claimHash: claimHashOf(erasedText) } }),
    ).toBeNull();

    // ADD_LESSON created SHADOW lesson outside standing memory
    const lesson = await prisma.memoryLesson.findFirst({
      where: { userId, botId, toolName: 'task_update' },
    });
    expect(lesson?.status).toBe('SHADOW');
    expect(lesson?.suggestedAlternative).toContain('IN_REVIEW');

    // Job marked COMPLETED and watermark advanced past msg3
    const doneJob = await prisma.memoryJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(doneJob.status).toBe('COMPLETED');
    const watermark = await prisma.memoryDistillation.findUniqueOrThrow({ where: { botId } });
    expect(watermark.throughSequence).toBe(msg3.sequence);
    expect(msg2.id).toBeTruthy();
  });
});
