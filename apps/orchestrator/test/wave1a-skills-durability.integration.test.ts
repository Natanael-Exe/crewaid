import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import {
  QueueNotReadyError,
  QueueOutcomeUnknownError,
} from '../src/common/producer-queues.service.js';
import { askModelText } from '../src/models/text-call.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecordingsService } from '../src/recordings/recordings.service.js';
import { UNCONFIGURED_QUEUE } from '../src/skills/skill-compile.queue.js';
import { SkillCompileProcessor } from '../src/skills/skill-compile.processor.js';
import { SkillCompileService } from '../src/skills/skill-compile.service.js';
import { SkillReviseProcessor } from '../src/skills/skill-revise.processor.js';
import { SkillReviseService } from '../src/skills/skill-revise.service.js';
import { SkillJobLease } from '../src/skills/skill-job-lease.js';
import { SkillJobReconciler } from '../src/skills/skill-job-reconciler.service.js';
import { signIn, signOutAndDelete } from './auth-fixture.js';

vi.mock('../src/models/text-call.js', () => ({ askModelText: vi.fn() }));

const old = new Date(0);
const answer = JSON.stringify({
  name: 'open_browser',
  description: 'Open browser.',
  params: [],
  steps: ['Open the browser.'],
  script: 'export default async function run(ctx) { ctx.log("ok"); }',
});

describe.skipIf(!process.env['DATABASE_URL'])('durable skill jobs', () => {
  let prisma: PrismaService;
  let userId: string;
  let botId: string;
  let skillId: string;
  let compiler: SkillCompileService;
  let revisions: SkillReviseService;
  let recovery: SkillJobReconciler;
  const events = new TurnEventBus();
  const jobs = new Set<string>();
  const enqueue = vi.fn(async (id: string) => {
    jobs.add(id);
  });
  const getJob = vi.fn(async (id: string) => (jobs.has(id) ? { id } : undefined));
  const resolveText = vi.fn(async () => ({ capabilities: { vision: false } }));
  const model = vi.mocked(askModelText);

  beforeAll(async () => {
    prisma = new PrismaService();
    ({ userId } = await signIn(prisma, { label: 'skills_' + randomUUID().slice(0, 8) }));
    const sandbox = await prisma.sandbox.create({
      data: { userId, state: 'RUNNING', widthPx: 1280, heightPx: 800 },
    });
    ({ id: botId } = await prisma.bot.create({
      data: {
        userId,
        name: 'skills',
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
        modelId: 'default',
        sandboxId: sandbox.id,
      },
    }));
    ({ id: skillId } = await prisma.skill.create({
      data: {
        botId,
        name: 'open_browser',
        description: 'Open.',
        paramsSchema: {},
        script: 'original',
      },
    }));
  });

  beforeEach(() => {
    jobs.clear();
    vi.clearAllMocks();
    getJob.mockReset();
    model.mockResolvedValue(answer);
    compiler = new SkillCompileService(prisma, events, { resolveText } as never);
    revisions = new SkillReviseService(prisma, { resolveText } as never, { enqueue });
    recovery = new SkillJobReconciler(
      prisma,
      events,
      {
        withReadyQueue: (_name: string, operation: (queue: unknown) => unknown) =>
          operation({ getJob }),
      } as never,
      { enqueue },
      { enqueue },
    );
  });
  afterEach(async () => {
    await recovery.onModuleDestroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await prisma.skillRevision.deleteMany({ where: { skillId } });
    await prisma.skill.deleteMany({ where: { botId, id: { not: skillId } } });
    await prisma.recording.deleteMany({ where: { botId } });
  });
  afterAll(async () => {
    await prisma.skill.deleteMany({ where: { botId } });
    await signOutAndDelete(prisma, userId);
    await prisma.$disconnect();
  });

  async function recording(truncated = false) {
    return prisma.recording.create({
      data: {
        botId,
        state: 'COMPILING',
        endedAt: old,
        warning: truncated ? 'TIME_LIMIT' : null,
        events: { create: { tsOffsetMs: 1, type: 'click', layer: 'X11', payload: { x: 1, y: 1 } } },
      },
    });
  }
  const revision = () =>
    prisma.skillRevision.create({
      data: { skillId, instruction: 'Change.', createdAt: old },
    });

  it('persists simultaneous same-name drafts across two full compile workers without repeating model calls', async () => {
    const rows = await Promise.all(Array.from({ length: 8 }, () => recording()));
    const gate = Promise.withResolvers<void>();
    let ready = 0;
    model.mockImplementation(async () => {
      if (++ready === rows.length) gate.resolve();
      await gate.promise;
      return answer;
    });
    const runs = rows.map(({ id }) => compiler.run(id));
    try {
      await vi.waitFor(() => expect(ready).toBe(rows.length), { timeout: 5000 });
    } finally {
      gate.resolve();
      await Promise.all(runs);
    }
    const drafts = await prisma.skill.findMany({
      where: { botId, sourceRecordingId: { in: rows.map(({ id }) => id) } },
      select: { sourceRecordingId: true, version: true },
    });
    expect(model).toHaveBeenCalledTimes(rows.length);
    expect(drafts.map((d) => d.sourceRecordingId).sort()).toEqual(rows.map((r) => r.id).sort());
    expect(new Set(drafts.map((d) => d.version)).size).toBe(rows.length);
  });

  it.each(['compile', 'revise'])(
    'protects a live %s through redelivery and fails an expired paid attempt without polling',
    async (kind) => {
      const compile = kind === 'compile';
      const { id } = await (compile ? recording() : revision());
      const where = { id };
      const processor = compile
        ? new SkillCompileProcessor(compiler)
        : new SkillReviseProcessor(revisions);
      const job = { id, data: { recordingId: id, revisionId: id }, attemptsStarted: 2 } as never;
      const reply = Promise.withResolvers<string>();
      const sent = Promise.withResolvers<void>();
      model.mockImplementationOnce(async () => {
        sent.resolve();
        return reply.promise;
      });
      const recordingNotice = vi.spyOn(events, 'emitRecordingState');
      const revisionNotice = vi.spyOn(events, 'emitError');
      const processing = processor.process(job);
      try {
        await Promise.race([sent.promise, processing]);
        await processor.process(job);
        processor.onFailed(job, new Error('stalled'));
        await recovery.sweep();
        expect(model).toHaveBeenCalledTimes(1);
        if (compile) {
          expect(await prisma.recording.findUniqueOrThrow({ where })).toMatchObject({
            state: 'COMPILING',
            compileModelStartedAt: expect.any(Date),
            compileWorkerId: expect.any(String),
            compileAttemptId: expect.any(String),
          });
          await prisma.recording.update({ where, data: { compileLeaseExpiresAt: old } });
        } else {
          await prisma.skillRevision.update({ where, data: { startedAt: old } });
          expect(await revisions.status(userId, skillId, id)).toMatchObject({ status: 'RUNNING' });
          expect(await prisma.skillRevision.findUniqueOrThrow({ where })).toMatchObject({
            modelStartedAt: expect.any(Date),
            workerId: expect.any(String),
            attemptId: expect.any(String),
          });
          await prisma.skillRevision.update({ where, data: { leaseExpiresAt: old } });
        }
        await recovery.sweep();
        expect(enqueue).not.toHaveBeenCalledWith(id);
        if (compile) {
          expect(recordingNotice).toHaveBeenCalledWith(botId, id, 'FAILED');
          expect(await prisma.recording.findUniqueOrThrow({ where })).toMatchObject({
            state: 'FAILED',
            error: expect.stringMatching(/retry/i),
          });
        } else {
          expect(revisionNotice).toHaveBeenCalledWith(
            botId,
            'SKILL_REVISION_INTERRUPTED',
            expect.stringMatching(/retry/i),
          );
          expect(await prisma.skillRevision.findUniqueOrThrow({ where })).toMatchObject({
            status: 'FAILED',
            error: expect.stringMatching(/retry/i),
          });
        }
      } finally {
        reply.resolve(answer);
        await processing;
      }
      expect(await prisma.skill.count({ where: { botId } })).toBe(1);
    },
  );

  it.each(['compile', 'revise'])(
    'renews a live %s and aborts a stale heartbeat without touching the replacement',
    async (kind) => {
      const compile = kind === 'compile';
      const { id } = await (compile ? recording() : revision());
      const where = { id };
      const sent = Promise.withResolvers<AbortSignal>();
      const reply = Promise.withResolvers<string>();
      model.mockImplementationOnce(async (_model, input) => {
        sent.resolve(input.signal!);
        return reply.promise;
      });
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const processing = compile ? compiler.run(id) : revisions.process(id);
      try {
        const signal = await sent.promise;
        const expires = async () =>
          compile
            ? (await prisma.recording.findUniqueOrThrow({ where })).compileLeaseExpiresAt
            : (await prisma.skillRevision.findUniqueOrThrow({ where })).leaseExpiresAt;
        const originalExpiry = await expires();
        expect(originalExpiry!.getTime() - Date.now()).toBeGreaterThan(25_000);
        await vi.advanceTimersByTimeAsync(10_000);
        await expect
          .poll(async () => (await expires())!.getTime())
          .toBeGreaterThan(originalExpiry!.getTime());
        expect(signal.aborted).toBe(false);

        // Same worker, different attempt. Even the heartbeat must be fenced.
        const replacementExpiry = new Date(Date.now() + 60_000);
        if (compile) {
          await prisma.recording.update({
            where,
            data: { compileAttemptId: 'replacement', compileLeaseExpiresAt: replacementExpiry },
          });
        } else {
          await prisma.skillRevision.update({
            where,
            data: { attemptId: 'replacement', leaseExpiresAt: replacementExpiry },
          });
        }
        await vi.advanceTimersByTimeAsync(10_000);
        await expect.poll(() => signal.aborted).toBe(true);
        expect(await expires()).toEqual(replacementExpiry);
      } finally {
        reply.resolve(answer);
        await processing;
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(await prisma.skill.count({ where: { botId } })).toBe(1);
    },
  );

  it.each(['compile', 'revise'])(
    'rejects a late %s before dispatch after an unstarted claim is reassigned',
    async (kind) => {
      const compile = kind === 'compile';
      const { id } = await (compile ? recording() : revision());
      const where = { id };
      const claimed = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      resolveText.mockImplementationOnce(async () => {
        claimed.resolve();
        await resume.promise;
        return { capabilities: { vision: false } };
      });
      const run = () => (compile ? compiler.run(id) : revisions.process(id));
      const first = run();
      try {
        await claimed.promise;
        await run();
        expect(model).not.toHaveBeenCalled();
        if (compile) {
          await prisma.recording.update({ where, data: { compileLeaseExpiresAt: old } });
        } else {
          await prisma.skillRevision.update({ where, data: { leaseExpiresAt: old } });
        }
        await recovery.sweep();
        expect(enqueue).toHaveBeenCalledWith(id);
        await run();
      } finally {
        resume.resolve();
        await first;
      }
      expect(model).toHaveBeenCalledTimes(1);
      expect(await prisma.skill.count({ where: { botId } })).toBe(2);
    },
  );

  it('retries an exact full batch on the very next healthy sweep', async () => {
    const data = Array.from({ length: 50 }, () => ({
      skillId,
      instruction: 'Change.',
      createdAt: old,
    }));
    const pending = await prisma.skillRevision.createManyAndReturn({ data });
    getJob.mockRejectedValue(new QueueNotReadyError('skills'));
    await recovery.sweep();
    expect(pending.every((row) => !jobs.has(row.id))).toBe(true);
    getJob.mockReset();
    await recovery.sweep();
    expect(pending.every((row) => jobs.has(row.id))).toBe(true);
  });

  it('wraps to an older expired lease even when new recordings fill every sweep', async () => {
    const prefix = 'z' + randomUUID();
    const id = prefix + '-000';
    await prisma.recording.create({
      data: {
        id,
        botId,
        state: 'COMPILING',
        endedAt: old,
        compileWorkerId: 'stalled',
        compileAttemptId: 'a',
        compileModelStartedAt: old,
        compileLeaseExpiresAt: new Date(Date.now() + 30_000),
      },
    });
    const append = async (offset: number, length: number) => {
      await prisma.recording.createMany({
        data: Array.from({ length }, (_, index) => ({
          id: prefix + '-' + String(offset + index).padStart(3, '0'),
          botId,
          state: 'COMPILING' as const,
          endedAt: old,
        })),
      });
    };
    await append(1, 51);
    await recovery.sweep();
    await prisma.recording.update({ where: { id }, data: { compileLeaseExpiresAt: old } });
    for (const offset of [52, 102]) {
      await append(offset, 50);
      await recovery.sweep();
    }
    expect(await prisma.recording.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: 'FAILED',
      error: expect.stringMatching(/retry/i),
    });
    expect(enqueue).not.toHaveBeenCalledWith(id);
  });

  it('starts a single sweep loop, advances past a full page, and stops at shutdown', async () => {
    const data = Array.from({ length: 51 }, () => ({
      skillId,
      instruction: 'Change.',
      createdAt: old,
    }));
    const revisions = await prisma.skillRevision.createManyAndReturn({ data });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    recovery.start();
    recovery.start();
    expect(vi.getTimerCount()).toBe(1);
    const running = recovery.sweep();
    expect(recovery.sweep()).toBe(running);
    await running;
    expect(revisions.filter((r) => jobs.has(r.id)).length).toBeLessThan(revisions.length);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect.poll(() => revisions.every((r) => jobs.has(r.id))).toBe(true);
    await recovery.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])(
    'settles expired compiles at Redis-free startup and after it (paid = %s)',
    async (paid) => {
      const local = new RecordingsService(
        prisma,
        { onLimitReached: vi.fn(), settle: vi.fn() } as never,
        { onUnavailable: vi.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        events,
        UNCONFIGURED_QUEUE,
      );
      const notice = vi.spyOn(events, 'emitRecordingState');
      const claimed = (expiry: Date) =>
        prisma.recording.create({
          data: {
            botId,
            state: 'COMPILING',
            endedAt: old,
            compileWorkerId: 'previous',
            compileAttemptId: randomUUID(),
            compileLeaseExpiresAt: expiry,
            compileModelStartedAt: paid ? old : null,
          },
        });
      const expired = await claimed(old);
      const live = await claimed(new Date(Date.now() + 60_000));
      const error = expect.stringMatching(paid ? /billed.*retry/i : /REDIS_URL/);
      await local.failUnqueuedCompilations();
      expect(await prisma.recording.findUniqueOrThrow({ where: { id: expired.id } })).toMatchObject(
        { state: 'FAILED', error },
      );
      expect(await local.status(userId, live.id)).toMatchObject({ state: 'COMPILING' });
      expect(notice).not.toHaveBeenCalledWith(botId, live.id, 'FAILED');
      await prisma.recording.update({
        where: { id: live.id },
        data: { compileLeaseExpiresAt: old },
      });
      await expect(local.status('stranger', live.id)).rejects.toThrow('Recording not found');
      expect((await prisma.recording.findUniqueOrThrow({ where: { id: live.id } })).state).toBe(
        'COMPILING',
      );
      expect(await local.status(userId, live.id)).toMatchObject({ state: 'FAILED', error });
      expect(notice).toHaveBeenCalledWith(botId, live.id, 'FAILED');
      expect(
        (await prisma.recording.findUniqueOrThrow({ where: { id: live.id } }))
          .compileModelStartedAt,
      ).toEqual(paid ? old : null);
    },
  );

  it('limits polling recovery to interrupted local revisions and the owning user', async () => {
    const local = new SkillReviseService(prisma, { resolveText } as never);
    const { id } = await revision();
    const where = { id };
    await expect(local.status('stranger', skillId, id)).rejects.toThrow('Revision not found');
    expect(await revisions.status(userId, skillId, id)).toMatchObject({ status: 'PENDING' });
    expect(await local.status(userId, skillId, id)).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/retry/i),
    });
    const other = await prisma.skillRevision.create({ data: { skillId, instruction: 'Change.' } });
    expect(await local.status(userId, skillId, other.id)).toMatchObject({ status: 'PENDING' });
    await prisma.skillRevision.update({
      where,
      data: {
        status: 'RUNNING',
        workerId: 'local',
        attemptId: 'current',
        startedAt: old,
        modelStartedAt: old,
        leaseExpiresAt: new Date(Date.now() + 30_000),
      },
    });
    expect(await local.status(userId, skillId, id)).toMatchObject({ status: 'RUNNING' });
    await prisma.skillRevision.update({ where, data: { leaseExpiresAt: old } });
    expect(await local.status(userId, skillId, id)).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/retry/i),
    });
  });

  it('checks database time after a lock wait so a blocked dispatch cannot revive an expired lease', async () => {
    const { id } = await revision();
    const lease = new SkillJobLease(prisma, 'revise', id);
    expect(await lease.claim()).toBe(true);
    try {
      await prisma.$executeRaw`UPDATE "SkillRevision" SET "leaseExpiresAt" = clock_timestamp() + interval '300 milliseconds' WHERE id = ${id}`;
      let result: Promise<unknown> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "SkillRevision" WHERE id = ${id} FOR UPDATE`;
        result = lease.beforeDispatch().catch((error) => error);
        await tx.$executeRaw`SELECT pg_sleep(0.4)`;
      });
      expect(await result).toBeInstanceOf(Error);
      expect(
        (await prisma.skillRevision.findUniqueOrThrow({ where: { id } })).modelStartedAt,
      ).toBeNull();
    } finally {
      lease.stop();
    }
  });

  it('marks the truncation judgement and refuses the next call after lease loss', async () => {
    const { id } = await recording(true);
    let marked = false;
    model.mockImplementationOnce(async () => {
      const row = await prisma.recording.update({
        where: { id },
        data: { compileLeaseExpiresAt: old },
      });
      marked = row.compileModelStartedAt !== null;
      return JSON.stringify({ worthCompiling: true, reason: 'ok' });
    });
    await compiler.run(id);
    expect(marked).toBe(true);
    expect(model).toHaveBeenCalledTimes(1);
    expect(await prisma.recording.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: 'COMPILING',
    });
  });

  it('releases only expired unstarted claims, repairs missing jobs after Redis recovers and skips queued jobs', async () => {
    const a = await recording();
    const b = await revision();
    await prisma.recording.update({
      where: { id: a.id },
      data: {
        compileWorkerId: 'dead',
        compileAttemptId: 'a',
        compileLeaseExpiresAt: old,
      },
    });
    await prisma.skillRevision.update({
      where: { id: b.id },
      data: {
        status: 'RUNNING',
        workerId: 'dead',
        attemptId: 'b',
        leaseExpiresAt: old,
      },
    });
    getJob.mockRejectedValue(new QueueNotReadyError('skills'));
    await recovery.sweep();
    expect(enqueue).not.toHaveBeenCalled();
    getJob.mockReset();
    expect(await prisma.recording.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({
      state: 'COMPILING',
      compileAttemptId: null,
    });
    expect(await revisions.status(userId, skillId, b.id)).toMatchObject({ status: 'PENDING' });
    await recovery.sweep();
    await recovery.sweep();
    for (const id of [a.id, b.id])
      expect(enqueue.mock.calls.filter(([job]) => job === id)).toHaveLength(1);
  });

  it('rechecks the database when a worker settles and removes the job during a sweep', async () => {
    const recordingRow = await recording();
    const revisionRow = await revision();
    getJob.mockImplementation(async (id) => {
      if (id === recordingRow.id) await compiler.run(id);
      if (id === revisionRow.id) await revisions.process(id);
      return undefined;
    });
    await recovery.sweep();
    expect(model).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalledWith(recordingRow.id);
    expect(enqueue).not.toHaveBeenCalledWith(revisionRow.id);
    expect(await prisma.skill.count({ where: { botId } })).toBe(3);
  });

  it('repairs interrupted publication and a lost enqueue reply under the original IDs', async () => {
    const a = await recording();
    enqueue.mockRejectedValueOnce(new QueueOutcomeUnknownError('revise'));
    const b = await revisions.request(userId, skillId, 'Change.');
    expect(b.status).toBe('PENDING');
    await recovery.sweep();
    expect(jobs.has(b.id)).toBe(false);
    await prisma.skillRevision.update({ where: { id: b.id }, data: { createdAt: old } });
    await recovery.sweep();
    expect(jobs.has(a.id)).toBe(true);
    expect(jobs.has(b.id)).toBe(true);
    jobs.clear();
    await Promise.all([compiler.run(a.id), revisions.process(b.id)]);
    await recovery.sweep();
    expect(jobs.has(a.id)).toBe(false);
    expect(jobs.has(b.id)).toBe(false);
    expect(model).toHaveBeenCalledTimes(2);
  });
});
