import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { MemoryDistillService, type DeltaOperation } from '../src/memory/memory-distill.service.js';
import { MemoryJobLease } from '../src/memory/memory-job-lease.js';
import { MemoryJobReconciler } from '../src/memory/memory-job-reconciler.service.js';
import {
  MEMORY_JOB_MAX_ATTEMPTS,
  MEMORY_JOB_RETRY_BASE_MS,
  MemoryJobService,
} from '../src/memory/memory-job.service.js';
import { MEMORY_CAPTURE_FLUSH_MS } from '../src/memory/memory-distill.service.js';
import { claimHashOf, MemoryService } from '../src/memory/memory.service.js';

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
        // Older than the window below: a window may only replace what predates it.
        createdAt: new Date('2026-12-14T09:00:00Z'),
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
        content:
          'Remember to keep replies concise bullets, and raise daily limit to 100 emails/day.',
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

    // Evidence from the user promotes the candidate without changing its provenance.
    const refreshedCandidate = await prisma.memory.findUniqueOrThrow({
      where: { id: existingCandidate.id },
      include: { evidence: true },
    });
    expect(refreshedCandidate).toMatchObject({
      status: 'ACTIVE',
      source: 'DISTILLED',
      confirmedAt: null,
    });
    expect(refreshedCandidate.confirmations).toBe(2);
    expect(refreshedCandidate.evidence).toHaveLength(1);
    expect(refreshedCandidate.evidence[0]?.utcDay).toBe('2026-12-14');

    const retired = await prisma.memory.findUniqueOrThrow({ where: { id: existingActive.id } });
    const replacement = await prisma.memory.findFirstOrThrow({
      where: { userId, text: 'Daily limit is 100 emails per day.' },
    });
    expect(replacement).toMatchObject({
      status: 'ACTIVE',
      source: 'DISTILLED',
      confirmedAt: null,
      detail: null,
    });
    expect(retired).toMatchObject({ status: 'SUPERSEDED', supersededById: replacement.id });
    expect(
      await prisma.memoryTombstone.count({
        where: { userId, botId: null, groupId: null, claimHash: claimHashOf(retired.text) },
      }),
    ).toBe(1);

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

  it('drops a lesson whose trigger or labels would store a secret', async () => {
    const { botId: localBotId, conversationId: localConvId } = await freshBot('LessonVaultBot');
    const distill = new MemoryDistillService(prisma, {} as never);
    const key = `sk-${'proj'}-${'abcdefghijklmnopqrstuvwxyz1234'}`;

    const msg = await prisma.message.create({
      data: {
        conversationId: localConvId,
        author: 'USER',
        content: `Calling the API with ${key} and OTP 743821 failed with 401.`,
        createdAt: new Date('2026-12-14T11:00:00Z'),
      },
    });
    const job = await prisma.memoryJob.create({
      data: {
        userId,
        kind: 'CAPTURE',
        dedupeKey: `lesson-secret:${randomUUID()}`,
        botId: localBotId,
      },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);

    try {
      const res = await distill.processCaptureJob({
        userId,
        botId: localBotId,
        lease,
        deltaExtractor: async ({ messages }) => {
          const joined = messages.map((m) => m.text).join('\n');
          const token = joined.match(/\[\[SECRET_\d+\]\]/)?.[0];
          expect(token).toBeTruthy();
          const otp = joined.match(/\[\[OTP_\d+\]\]/)?.[0];
          expect(otp).toBeTruthy();
          return [
            {
              op: 'ADD_LESSON',
              domain: 'api',
              triggerPattern: `Rejected ${otp}`,
              failureClass: 'AUTH_ERROR',
              suggestedAlternative: 'Request another code.',
              sourceIds: [msg.id],
            },
            {
              op: 'ADD_LESSON',
              domain: 'api',
              triggerPattern: 'Authentication failed',
              failureClass: 'AUTH_ERROR',
              suggestedAlternative: `Retry with ${otp}`,
              sourceIds: [msg.id],
            },
            {
              op: 'ADD_LESSON',
              toolName: 'http_fetch',
              domain: 'api',
              triggerPattern: `Calling the API with ${token!} failed`,
              failureClass: 'AUTH_ERROR',
              suggestedAlternative: 'Check the configured credential in settings.',
              sourceIds: [msg.id],
            },
            {
              op: 'ADD_LESSON',
              toolName: 'http_fetch',
              domain: token!,
              triggerPattern: 'calling external api',
              failureClass: 'AUTH_ERROR',
              suggestedAlternative: 'Check the configured credential in settings.',
              sourceIds: [msg.id],
            },
            {
              op: 'ADD_LESSON',
              toolName: 'http_fetch',
              domain: 'api',
              triggerPattern: 'calling external api',
              failureClass: token!,
              suggestedAlternative: 'Check the configured credential in settings.',
              sourceIds: [msg.id],
            },
            {
              op: 'ADD_LESSON',
              toolName: token!,
              domain: 'api',
              triggerPattern: 'calling external api',
              failureClass: 'AUTH_ERROR',
              suggestedAlternative: 'Check the configured credential in settings.',
              sourceIds: [msg.id],
            },
          ];
        },
      });
      expect(res.lessons).toBe(0);
    } finally {
      lease.stop();
    }

    const lessons = await prisma.memoryLesson.findMany({ where: { userId, botId: localBotId } });
    expect(lessons).toEqual([]);
    expect(JSON.stringify(lessons)).not.toContain('sk-proj-');
  });

  async function freshBot(name: string): Promise<{ botId: string; conversationId: string }> {
    const created = await prisma.bot.create({
      data: {
        userId,
        groupId,
        name,
        role: 'Analyst',
        avatarColor: '#6366F1',
        systemPrompt: 'Help.',
        modelId: 'pm_test',
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    return { botId: created.id, conversationId: created.conversation!.id };
  }

  it('C4: a failed or no-op capture key re-opens, with backoff, until it is quarantined', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const enqueued: string[] = [];
    const jobs = new MemoryJobService(prisma, distill, {
      enqueue: async (id) => {
        enqueued.push(id);
      },
    });
    const key = `capture:rearm:${randomUUID()}`;
    const id = await jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId });

    // A completed run that did not advance the watermark must not block the key.
    await prisma.memoryJob.update({
      where: { id },
      data: { status: 'COMPLETED', attempts: 1, endedAt: new Date() },
    });
    enqueued.length = 0;
    // By default finished work stays finished: a nightly or per-run key must not repeat.
    expect(await jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId })).toBe(id);
    let row = await prisma.memoryJob.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('COMPLETED');
    expect(enqueued).toEqual([]);
    expect(
      await jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId, reopen: 'settled' }),
    ).toBe(id);
    row = await prisma.memoryJob.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('PENDING');
    expect(row.attempts).toBe(0);
    expect(enqueued).toEqual([id]);

    // A fresh failure waits out its backoff first.
    await prisma.memoryJob.update({
      where: { id },
      data: { status: 'FAILED', attempts: 2, endedAt: new Date(), modelStartedAt: new Date() },
    });
    enqueued.length = 0;
    await jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId });
    row = await prisma.memoryJob.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('FAILED');
    expect(enqueued).toEqual([]);

    // Past the backoff it re-opens, keeps the failure count and clears the paid marker.
    await prisma.memoryJob.update({
      where: { id },
      data: { endedAt: new Date(Date.now() - MEMORY_JOB_RETRY_BASE_MS * 2 - 1_000) },
    });
    await jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId });
    row = await prisma.memoryJob.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('PENDING');
    expect(row.attempts).toBe(2);
    expect(row.modelStartedAt).toBeNull();
    expect(enqueued).toEqual([id]);

    // At the attempt ceiling it stays FAILED, however old the failure is.
    await prisma.memoryJob.update({
      where: { id },
      data: {
        status: 'FAILED',
        attempts: MEMORY_JOB_MAX_ATTEMPTS,
        endedAt: new Date(Date.now() - 24 * 60 * 60 * 1_000),
      },
    });
    enqueued.length = 0;
    await jobs.scheduleJob({ userId, kind: 'CAPTURE', dedupeKey: key, botId });
    row = await prisma.memoryJob.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('FAILED');
    expect(enqueued).toEqual([]);
  });

  it('C5: a short open window is deferred without a model call; a quiet one is flushed', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const fresh = await freshBot('Quill');
    const recent = await prisma.message.create({
      data: { conversationId: fresh.conversationId, author: 'USER', content: 'I like tea.' },
    });
    const job = await prisma.memoryJob.create({
      data: { userId, kind: 'CAPTURE', dedupeKey: `defer:${randomUUID()}`, botId: fresh.botId },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);
    const extractor = vi.fn(async (): Promise<DeltaOperation[]> => [{ op: 'SKIP' }]);
    try {
      const res = await distill.processCaptureJob({
        userId,
        botId: fresh.botId,
        lease,
        deltaExtractor: extractor,
      });
      expect(res.deferredUntil?.getTime()).toBe(
        recent.createdAt.getTime() + MEMORY_CAPTURE_FLUSH_MS,
      );
    } finally {
      lease.stop();
    }
    expect(extractor).not.toHaveBeenCalled();
    const deferred = await prisma.memoryJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(deferred.status).toBe('PENDING');
    expect(deferred.attempts).toBe(0);
    expect(deferred.workerId).toBeNull();
    expect(deferred.modelStartedAt).toBeNull();
    expect(
      await prisma.memoryDistillation.findUnique({ where: { botId: fresh.botId } }),
    ).toBeNull();

    // Once the conversation has been quiet for the flush window it is read.
    await prisma.message.update({
      where: { id: recent.id },
      data: { createdAt: new Date(Date.now() - MEMORY_CAPTURE_FLUSH_MS - 1_000) },
    });
    const again = new MemoryJobLease(prisma, job.id);
    expect(await again.claim()).toBe(true);
    try {
      await distill.processCaptureJob({
        userId,
        botId: fresh.botId,
        lease: again,
        deltaExtractor: extractor,
      });
    } finally {
      again.stop();
    }
    expect(extractor).toHaveBeenCalledTimes(1);
    const mark = await prisma.memoryDistillation.findUniqueOrThrow({
      where: { botId: fresh.botId },
    });
    expect(mark.throughSequence).toBe(recent.sequence);
  });

  it('C5: an immediate capture runs beside a waiting one and reads a short window at once', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const fresh = await freshBot('Juno');
    const enqueued: string[] = [];
    const jobs = new MemoryJobService(prisma, distill, {
      enqueue: async (id) => {
        enqueued.push(id);
      },
    });
    const said = await prisma.message.create({
      data: { conversationId: fresh.conversationId, author: 'USER', content: 'I like tea.' },
    });
    await jobs.scheduleDebouncedCapture(userId, fresh.botId);
    const id = await jobs.scheduleDebouncedCapture(userId, fresh.botId, 0, { immediate: true });
    expect(new Set(enqueued).size).toBe(2);
    expect(enqueued[1]).toBe(id);

    const process = vi.spyOn(distill, 'processCaptureJob').mockImplementationOnce((input) =>
      MemoryDistillService.prototype.processCaptureJob.call(distill, {
        ...input,
        deltaExtractor: async (): Promise<DeltaOperation[]> => [{ op: 'SKIP' }],
      }),
    );
    expect(await jobs.processJob(id ?? '')).toBe('completed');
    expect(process).toHaveBeenCalledTimes(1);
    const mark = await prisma.memoryDistillation.findUniqueOrThrow({
      where: { botId: fresh.botId },
    });
    expect(mark.throughSequence).toBe(said.sequence);
  });

  it('C5: sharing beyond the bot needs a user-authored source', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const fresh = await freshBot('Iris');
    const old = new Date(Date.now() - MEMORY_CAPTURE_FLUSH_MS - 60_000);
    const said = await prisma.message.create({
      data: {
        conversationId: fresh.conversationId,
        author: 'USER',
        content: 'Our whole team ships on Thursdays.',
        createdAt: old,
      },
    });
    const guessed = await prisma.message.create({
      data: {
        conversationId: fresh.conversationId,
        author: 'BOT',
        fromBotId: fresh.botId,
        content: 'I think everyone here prefers dark mode.',
        createdAt: old,
      },
    });
    const job = await prisma.memoryJob.create({
      data: { userId, kind: 'CAPTURE', dedupeKey: `scope:${randomUUID()}`, botId: fresh.botId },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);
    try {
      await distill.processCaptureJob({
        userId,
        botId: fresh.botId,
        lease,
        deltaExtractor: async () => [
          {
            op: 'ADD',
            kind: 'CONVENTION',
            text: 'The team ships on Thursdays.',
            scope: 'workspace',
            sourceIds: [said.id],
          },
          {
            op: 'ADD',
            kind: 'PREFERENCE',
            text: 'Everyone prefers dark mode.',
            scope: 'workspace',
            sourceIds: [guessed.id],
          },
        ],
      });
    } finally {
      lease.stop();
    }
    const shared = await prisma.memory.findFirstOrThrow({
      where: { userId, text: 'The team ships on Thursdays.' },
    });
    expect(shared).toMatchObject({ botId: null, groupId: null, status: 'ACTIVE' });
    const kept = await prisma.memory.findFirstOrThrow({
      where: { userId, text: 'Everyone prefers dark mode.' },
    });
    expect(kept).toMatchObject({ botId: fresh.botId, groupId: null, status: 'CANDIDATE' });
  });

  it('C5: a window cannot propose replacing a memory saved after it', async () => {
    const distill = new MemoryDistillService(prisma, {} as never);
    const fresh = await freshBot('Lune');
    const old = new Date(Date.now() - MEMORY_CAPTURE_FLUSH_MS - 120_000);
    const said = await prisma.message.create({
      data: {
        conversationId: fresh.conversationId,
        author: 'USER',
        content: 'Write the weekly report in French.',
        createdAt: old,
      },
    });
    // The bot saved the user's later switch before this capture ran; the
    // message that carried the switch is past the window's end.
    const before = await prisma.memory.create({
      data: {
        userId,
        botId: fresh.botId,
        kind: 'PREFERENCE',
        source: 'TOLD',
        status: 'ACTIVE',
        text: 'The weekly report is written in Spanish.',
        claimHash: claimHashOf('The weekly report is written in Spanish.'),
        createdAt: new Date(old.getTime() - 60_000),
      },
    });
    const after = await prisma.memory.create({
      data: {
        userId,
        botId: fresh.botId,
        kind: 'PREFERENCE',
        source: 'TOLD',
        status: 'ACTIVE',
        text: 'The weekly report is written in English.',
        claimHash: claimHashOf('The weekly report is written in English.'),
        createdAt: new Date(old.getTime() + 60_000),
      },
    });
    const job = await prisma.memoryJob.create({
      data: { userId, kind: 'CAPTURE', dedupeKey: `after:${randomUUID()}`, botId: fresh.botId },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);
    let marked: Record<string, boolean> = {};
    try {
      await distill.processCaptureJob({
        userId,
        botId: fresh.botId,
        lease,
        deltaExtractor: async ({ existingMemories }) => {
          marked = Object.fromEntries(existingMemories.map((m) => [m.id, m.writtenAfterWindow]));
          return [
            {
              op: 'SUPERSEDE',
              memoryId: after.id,
              text: 'The weekly report is written in French.',
              sourceIds: [said.id],
            },
            {
              op: 'SUPERSEDE',
              memoryId: before.id,
              text: 'The weekly report is written in French, not Spanish.',
              sourceIds: [said.id],
            },
          ];
        },
      });
    } finally {
      lease.stop();
    }
    expect(marked).toMatchObject({ [before.id]: false, [after.id]: true });
    const captured = await prisma.memory.findMany({
      where: { userId, botId: fresh.botId, source: 'DISTILLED' },
      select: { text: true, detail: true, status: true },
    });
    expect(await prisma.memory.findUniqueOrThrow({ where: { id: after.id } })).toMatchObject({
      status: 'ACTIVE',
    });
    expect(captured).toEqual([
      {
        text: 'The weekly report is written in French, not Spanish.',
        detail: null,
        status: 'ACTIVE',
      },
    ]);
  });

  it('C3/C5: confirming a proposed replacement retires the claim it replaces', async () => {
    const memories = new MemoryService(prisma);
    const fresh = await freshBot('Vale');
    const oldRow = await prisma.memory.create({
      data: {
        userId,
        botId: fresh.botId,
        authorBotId: fresh.botId,
        kind: 'CONVENTION',
        source: 'TOLD',
        status: 'ACTIVE',
        text: 'Send at most 20 emails a day.',
        claimHash: claimHashOf('Send at most 20 emails a day.'),
      },
    });
    const proposal = await prisma.memory.create({
      data: {
        userId,
        botId: fresh.botId,
        authorBotId: fresh.botId,
        kind: 'CONVENTION',
        source: 'DISTILLED',
        status: 'CANDIDATE',
        text: 'Send at most 100 emails a day.',
        claimHash: claimHashOf('Send at most 100 emails a day.'),
        detail: `proposed_supersedes:${oldRow.id}`,
      },
    });
    await memories.promote(userId, proposal.id);
    const once = await prisma.memory.findUniqueOrThrow({ where: { id: proposal.id } });
    // A repeated click is a replay of the same confirmation, not a second one.
    await memories.promote(userId, proposal.id);

    const promoted = await prisma.memory.findUniqueOrThrow({ where: { id: proposal.id } });
    expect(promoted.status).toBe('ACTIVE');
    expect(promoted.detail).toBeNull();
    expect(promoted.confirmations).toBe(once.confirmations);
    const retired = await prisma.memory.findUniqueOrThrow({ where: { id: oldRow.id } });
    expect(retired.status).toBe('SUPERSEDED');
    expect(retired.supersededById).toBe(proposal.id);
    expect(
      await prisma.memoryTombstone.findFirst({
        where: { userId, botId: fresh.botId, claimHash: claimHashOf(oldRow.text) },
      }),
    ).not.toBeNull();
  });
});
