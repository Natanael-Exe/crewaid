import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RunLeaseService } from '../src/agent/persistence/run-lease.js';
import { TanStackTurns } from '../src/agent/tanstack-turns.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { ARTIFACT_REAP_JOB } from '../src/attachments/artifact-reap.queue.js';
import { resolveProcessPolicy } from '../src/common/process-policy.js';
import { workerRedisConnection } from '../src/common/queue-config.js';
import { WORK_NUDGE_CHANNEL } from '../src/common/redis-bus.protocol.js';
import { RedisBusService } from '../src/common/redis-bus.service.js';
import { StructuredLogger } from '../src/logging/structured-logger.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { USER_ACTOR } from '../src/work/task-events.js';
import { TASK_SERIES_JOB, UNCONFIGURED_SERIES_SCHEDULER } from '../src/work/task-series.queue.js';
import { TaskSeriesService } from '../src/work/task-series.service.js';
import { TaskStartService } from '../src/work/task-start.service.js';
import { TasksService } from '../src/work/tasks.service.js';
import { WorkEvents } from '../src/work/work-events.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import {
  allocatePort,
  apiJson,
  cleanupRedisPrefix,
  connectWs,
  minimalHostEnv,
  spawnCompiledProcess,
  uploadPngAttachment,
  waitForHttpHealth,
  waitForNewWorkerHeartbeat,
  type ManagedProcess,
} from './worker-fixtures/wave1a-harness.js';

const { DATABASE_URL, REDIS_URL } = process.env;
const prefix = 'ops-' + randomUUID();
const policy = resolveProcessPolicy({ REDIS_URL, CREWAID_REDIS_BUS_PREFIX: prefix });
let prisma: PrismaService;
let owner: SignedInUser;
let other: SignedInUser;
let botId: string;

describe.skipIf(!DATABASE_URL || !REDIS_URL)('Wave 1B Work recovery and operations worker', () => {
  beforeAll(async () => {
    prisma = new PrismaService();
    owner = await signIn(prisma, { label: 'ops-owner' });
    other = await signIn(prisma, { label: 'ops-other' });
    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: 'Reviewer',
        role: 'Engineer',
        avatarColor: '#123456',
        systemPrompt: '',
        workTriggers: { onAssigned: true, onUnblocked: true },
      },
    });
    botId = bot.id;
  });

  afterAll(async () => {
    if (owner) await signOutAndDelete(prisma, owner.userId);
    if (other) await signOutAndDelete(prisma, other.userId);
    await prisma.$disconnect();
  });

  function api() {
    // No initialized Redis clients, so all publications are lost.
    const redis = new RedisBusService(policy);
    const bus = new TurnEventBus(prisma);
    const events = new WorkEvents(bus, policy, redis);
    const logger = new StructuredLogger();
    const turns = new TanStackTurns();
    const series = new TaskSeriesService(prisma, UNCONFIGURED_SERIES_SCHEDULER, events, logger);
    const tasks = new TasksService(prisma, events, series);
    const starts = new TaskStartService(prisma, turns, bus, events, logger, redis);
    return { redis, events, series, tasks, starts, turns };
  }

  const createSeries = (autoStart: boolean, assigneeBotId: string | null) =>
    prisma.taskSeries.create({
      data: {
        userId: owner.userId,
        title: 'Weekly report',
        cron: '0 10 * * 1',
        timezone: 'UTC',
        autoStart,
        assigneeBotId,
      },
    });

  it('persists only eligible autostarts across a crash before publication and a duplicate firing', async () => {
    const { series, events } = api();
    const recovery = api();
    const admit = vi.spyOn(recovery.turns, 'startStored').mockResolvedValue(undefined);
    for (const [autoStart, assignee, pending] of [
      [true, botId, true],
      [false, botId, false],
      [true, null, false],
    ] as const) {
      const row = await createSeries(autoStart, assignee);
      const occursAt = new Date();
      vi.spyOn(events, 'task').mockImplementationOnce(() => {
        throw Error('crash');
      });
      await expect(series.fire(row.id, occursAt)).rejects.toThrow('crash');
      expect(await series.fire(row.id, occursAt)).toBe('duplicate');
      const task = await prisma.task.findFirstOrThrow({ where: { seriesId: row.id } });
      expect(task.autoStartPending).toBe(pending);
      await recovery.starts.recoverPendingWork();
      await recovery.starts.settled();
      const starts = await prisma.taskEvent.findMany({
        where: { taskId: task.id, type: 'STARTED' },
      });
      expect(starts).toHaveLength(Number(pending));
      if (pending) expect(starts[0]?.startKey).toBe(`series:${row.id}:${occursAt.toISOString()}`);
      expect(await prisma.message.count({ where: { taskId: task.id } })).toBe(Number(pending));
      expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
        autoStartPending: false,
      });
      await prisma.task.delete({ where: { id: task.id } });
    }
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('recovers assignment, unblock and note through a missed nudge and a failed admission, reusing the committed message', async () => {
    const { tasks, redis } = api();
    const publish = vi.spyOn(redis, 'publish');
    const userId = owner.userId;
    const result = await tasks.create(userId, USER_ACTOR, {
      title: 'Deploy',
      assigneeBotId: botId,
    });
    const taskId = result.task!.id;
    expect(publish).toHaveBeenCalledWith(WORK_NUDGE_CHANNEL, {
      v: 1,
      kind: 'trigger',
      userId,
      taskId,
    });
    const before = api();
    vi.spyOn(before.turns, 'dispatchStored').mockRejectedValue(new Error('offline'));
    await before.starts.recoverPendingWork();
    const linked = await prisma.pendingWorkTrigger.findFirstOrThrow({ where: { taskId } });
    expect(linked.dispatchedAt).toBeNull();
    expect(linked.messageId).toBeTruthy();
    const after = api();
    const thread = await prisma.conversation.findUniqueOrThrow({ where: { botId } });
    const scope = { userId, botId, threadId: thread.id };
    // Neither a later unrelated run nor a no-op dispatch proves admission.
    await prisma.agentTurn.create({
      data: {
        botId,
        conversationId: thread.id,
        triggerMessageId: randomUUID(),
        status: 'completed',
      },
    });
    const admit = vi.spyOn(after.turns, 'dispatchStored').mockResolvedValue(undefined);
    await after.starts.recoverPendingWork();
    expect(admit).toHaveBeenCalledOnce();
    expect(
      await prisma.pendingWorkTrigger.findUniqueOrThrow({ where: { id: linked.id } }),
    ).toMatchObject({ dispatchedAt: null });
    const leases = new RunLeaseService(prisma);
    admit.mockClear().mockImplementation(async (_user, _bot, trigger) => {
      const claim = await leases.claim({
        ...scope,
        runId: 'work_' + trigger.workIntentId,
        triggerMessageId: trigger.id,
      });
      expect(claim.kind).toBe('claimed');
      await prisma.agentTurn.update({
        where: { id: 'work_' + trigger.workIntentId },
        data: { status: 'completed', activeKey: null },
      });
    });
    const nudge = { v: 1, kind: 'trigger', userId, taskId } as const;
    await Promise.all([after.starts.recoverPendingWork(), after.starts.recoverPendingWork(nudge)]);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledWith(
      userId,
      botId,
      expect.objectContaining({ id: linked.messageId, workIntentId: linked.id }),
    );
    // Replay the exact crash window after admission but before recording delivery.
    await prisma.pendingWorkTrigger.update({
      where: { id: linked.id },
      data: { dispatchedAt: null },
    });
    await after.starts.recoverPendingWork(nudge);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(await prisma.agentTurn.count({ where: { triggerMessageId: linked.messageId! } })).toBe(
      1,
    );
    await tasks.update(userId, USER_ACTOR, taskId, { status: 'BLOCKED' });
    await tasks.addNote(userId, USER_ACTOR, taskId, 'Credentials ready');
    await tasks.update(userId, USER_ACTOR, taskId, { status: 'TODO' });
    await after.starts.recoverPendingWork();
    await after.starts.recoverPendingWork();
    expect(
      await prisma.pendingWorkTrigger.count({ where: { taskId, dispatchedAt: { not: null } } }),
    ).toBe(3);
    const messages = await prisma.message.findMany({ where: { taskId } });
    expect(messages).toHaveLength(3);
    expect(messages.some((m) => m.content.includes('User note: Credentials ready'))).toBe(true);
    expect(admit).toHaveBeenCalledTimes(3);
    await prisma.task.delete({ where: { id: taskId } });
    expect(await prisma.pendingWorkTrigger.count({ where: { taskId } })).toBe(0);
  });

  it('keeps Redis-free WorkEvents local and drains follow-up writes before shutdown', async () => {
    const bus = new TurnEventBus(prisma);
    const events = new WorkEvents(bus, resolveProcessPolicy({}));
    const logger = new StructuredLogger();
    const turns = new TanStackTurns();
    const start = vi.spyOn(turns, 'startStored').mockResolvedValue(undefined);
    const starts = new TaskStartService(prisma, turns, bus, events, logger);
    starts.onModuleInit();
    const series = new TaskSeriesService(prisma, UNCONFIGURED_SERIES_SCHEDULER, events, logger);
    const tasks = new TasksService(prisma, events, series);
    const { task } = await tasks.create(owner.userId, USER_ACTOR, {
      title: 'Local',
      assigneeBotId: botId,
    });
    await starts.stopRecovery();
    expect(start).toHaveBeenCalledOnce();
    expect(await prisma.pendingWorkTrigger.count({ where: { taskId: task!.id } })).toBe(0);
    expect(await prisma.message.count({ where: { taskId: task!.id } })).toBe(1);
  });

  it('suppresses self and disabled triggers and clears an occurrence cancelled during downtime', async () => {
    const { tasks, starts, series } = api();
    const userId = owner.userId;
    const self = { kind: 'BOT', botId, botName: 'Reviewer', messageId: null } as const;
    const result = await tasks.create(userId, self, { title: 'Self', assigneeBotId: botId });
    const taskId = result.task!.id;
    await tasks.update(userId, USER_ACTOR, taskId, { status: 'BLOCKED' });
    await tasks.update(userId, self, taskId, { status: 'TODO' });
    await tasks.update(userId, USER_ACTOR, taskId, { assigneeBotId: null });
    await tasks.update(userId, USER_ACTOR, taskId, { assigneeBotId: botId });
    expect(await prisma.pendingWorkTrigger.count({ where: { taskId } })).toBe(1);
    await tasks.update(userId, USER_ACTOR, taskId, { assigneeBotId: null });
    await starts.recoverPendingWork();
    await prisma.bot.update({ where: { id: botId }, data: { workTriggers: {} } });
    await tasks.update(userId, USER_ACTOR, taskId, { assigneeBotId: null });
    await tasks.update(userId, USER_ACTOR, taskId, { assigneeBotId: botId });
    expect(await prisma.pendingWorkTrigger.count({ where: { taskId } })).toBe(0);
    const row = await createSeries(true, botId);
    await series.fire(row.id, new Date());
    await prisma.task.updateMany({ where: { seriesId: row.id }, data: { status: 'CANCELLED' } });
    await starts.recoverPendingWork();
    expect(await prisma.task.count({ where: { seriesId: row.id, autoStartPending: true } })).toBe(
      0,
    );
    expect(await prisma.message.count({ where: { taskId } })).toBe(0);
  });

  it('runs compiled ops without HTTP, preserves upload capacity and owner WS, and rolls work back independently of skills', async () => {
    const redis = new Redis(REDIS_URL!);
    const opts = { connection: workerRedisConnection(REDIS_URL!), prefix };
    const series = new Queue(TASK_SERIES_JOB, opts);
    const reap = new Queue(ARTIFACT_REAP_JOB, opts);
    const dir = mkdtempSync(path.join(tmpdir(), 'ops-'));
    const port = await allocatePort();
    const url = 'http://127.0.0.1:' + port;
    const env = {
      ...minimalHostEnv(),
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      CREWAID_EDITION: 'selfhosted',
      DATABASE_URL,
      REDIS_URL,
      CREWAID_BULL_PREFIX: prefix,
      CREWAID_REDIS_BUS_PREFIX: prefix,
      CREWAID_CREDENTIAL_KEYRING: JSON.stringify({ 1: '7'.repeat(64) }),
      ARTIFACT_SHARED_FS: 'true',
      ARTIFACT_DIR: dir,
      ARTIFACT_MAX_USER_MB: '1',
      ARTIFACT_MIN_FREE_MB: '0',
      ARTIFACT_REAP_ON_BOOT: 'false',
    };
    const processes: ManagedProcess[] = [];
    const heartbeats = new Set<string>();
    async function worker(groups: string) {
      const proc = spawnCompiledProcess(
        'dist/worker.js',
        { ...env, CREWAID_PROCESS_ROLE: 'worker', CREWAID_WORKER_GROUPS: groups },
        { preload: './test/worker-fixtures/boundary.mjs' },
      );
      processes.push(proc);
      heartbeats.add(await waitForNewWorkerHeartbeat(redis, prefix, heartbeats, proc));
      return proc;
    }
    async function server(disabled: string) {
      const proc = spawnCompiledProcess(
        'dist/main.js',
        {
          ...env,
          CREWAID_DISABLED_WORKER_GROUPS: disabled,
          PORT: String(port),
          BETTER_AUTH_SECRET: 'ops-split-test-only-better-auth-secret',
          BETTER_AUTH_URL: url,
          SANDBOX_SUPERVISOR_URL: 'http://127.0.0.1:1',
          SANDBOX_SUPERVISOR_SECRET: 'ops-test-only-supervisor-secret-0000',
          SANDBOX_RECONCILE_ON_BOOT: 'false',
          SANDBOX_IDLE_STOP_MS: '0',
          SANDBOX_HEALTH_INTERVAL_MS: '0',
          BOT_MESSAGE_WORKER: 'false',
          TELEGRAM_WORKER: 'false',
          PROACTIVE_SWEEP_INTERVAL_MS: '0',
          ACCOUNT_CLEANUP_INTERVAL_MS: '0',
        },
        { preload: null },
      );
      processes.push(proc);
      await waitForHttpHealth(url, proc);
      return proc;
    }
    try {
      const skills = await worker('skills');
      const ops = await worker('artifacts,work');
      expect(await reap.getGlobalConcurrency()).toBe(1);
      const row = await createSeries(false, botId);
      // The API is down. The worker must persist the occurrence without
      // admitting a run, and the next boot must recover the missed nudge.
      const auto = await createSeries(true, botId);
      const job = await series.add(TASK_SERIES_JOB, { seriesId: auto.id });
      await vi.waitFor(async () => expect(await job.getState()).toBe('completed'), {
        timeout: 5000,
      });
      const occurrence = await prisma.task.findFirstOrThrow({ where: { seriesId: auto.id } });
      expect(occurrence.autoStartPending).toBe(true);
      expect(await prisma.message.count({ where: { taskId: occurrence.id } })).toBe(0);
      const api = await server('skills,artifacts,work');
      const started = await prisma.taskEvent.findFirstOrThrow({
        where: { taskId: occurrence.id, type: 'STARTED' },
      });
      expect(started.startKey).toBe(`series:${auto.id}:${new Date(job.timestamp).toISOString()}`);
      await vi.waitFor(
        async () =>
          expect(
            await prisma.agentTurn.count({ where: { triggerMessageId: started.messageId! } }),
          ).toBe(1),
        { timeout: 5000 },
      );
      expect(await series.getJobScheduler(row.id)).toBeDefined();
      await vi.waitFor(async () =>
        expect((await reap.getActiveCount()) + (await reap.getWaitingCount())).toBe(0),
      );
      const expired = await prisma.attachment.create({
        data: {
          ownerId: owner.userId,
          sizeBytes: 1048576,
          mimeType: 'image/png',
          filename: 'old.png',
          storageKey: randomUUID(),
          createdAt: new Date(0),
        },
      });
      // Hold the row until both independent processes are blocked on it.
      // Neither the worker's delete nor a stale API quota check can win early.
      let upload: ReturnType<typeof uploadPngAttachment> | undefined;
      const sweep = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT 1 FROM "Attachment" WHERE id=${expired.id} FOR UPDATE`;
          const pass = await reap.add(ARTIFACT_REAP_JOB, {});
          upload = uploadPngAttachment(url, owner.token);
          await vi.waitFor(
            async () => {
              await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
              const rows = await tx.$queryRaw<
                { waiters: number }[]
              >`SELECT count(*)::int AS waiters FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event_type='Lock'
              AND query LIKE '%"Attachment"%FOR UPDATE%'`;
              expect(rows[0]?.waiters).toBeGreaterThanOrEqual(2);
            },
            { timeout: 4000 },
          );
          return pass;
        },
        { timeout: 8000 },
      );
      expect(await upload).toHaveProperty('id');
      await vi.waitFor(async () => expect(await sweep.getState()).toBe('completed'));
      expect((await reap.getJob(sweep.id!))?.returnvalue).toMatchObject({ failed: 0 });
      expect(await prisma.attachment.findUnique({ where: { id: expired.id } })).toBeNull();
      const live = await connectWs(url, owner.token);
      const foreign = await connectWs(url, other.token);
      try {
        await series.add(TASK_SERIES_JOB, { seriesId: row.id });
        await vi.waitFor(
          () => expect(live.frames.some((f) => f.type === 'task.changed')).toBe(true),
          { timeout: 5000 },
        );
        expect(foreign.frames).toEqual([]);
      } finally {
        await Promise.all([live.close(), foreign.close()]);
      }
      await prisma.bot.update({
        where: { id: botId },
        data: { workTriggers: { onAssigned: true } },
      });
      const assigned = await apiJson<{ task: { id: string } }>(url, '/tasks', owner.token, {
        method: 'POST',
        body: { title: 'Verify delivery', assigneeBotId: botId },
      });
      expect(assigned.status).toBe(201);
      const taskId = assigned.body.task.id;
      await vi.waitFor(
        async () =>
          expect(
            await prisma.pendingWorkTrigger.count({
              where: { taskId, dispatchedAt: { not: null } },
            }),
          ).toBe(1),
        { timeout: 5000 },
      );
      const linked = await prisma.pendingWorkTrigger.findFirstOrThrow({ where: { taskId } });
      expect(await prisma.agentTurn.count({ where: { triggerMessageId: linked.messageId! } })).toBe(
        1,
      );
      expect(await ops.stopGracefully(), ops.logs()).toEqual([0, null]);
      expect(await api.stopGracefully(), api.logs()).toEqual([0, null]);
      await prisma.pendingWorkTrigger.update({
        where: { id: linked.id },
        data: { dispatchedAt: null },
      });
      const artifacts = await worker('artifacts');
      await series.add(TASK_SERIES_JOB, { seriesId: row.id });
      const combinedWork = await server('skills,artifacts');
      await vi.waitFor(
        async () => expect(await prisma.task.count({ where: { seriesId: row.id } })).toBe(2),
        { timeout: 5000 },
      );
      expect(await prisma.task.count({ where: { seriesId: row.id, autoStartPending: true } })).toBe(
        0,
      );
      expect(await prisma.message.count({ where: { task: { seriesId: row.id } } })).toBe(0);
      expect(await prisma.agentTurn.count({ where: { triggerMessageId: linked.messageId! } })).toBe(
        1,
      );
      expect(
        await prisma.agentTurn.count({ where: { triggerMessageId: started.messageId! } }),
      ).toBe(1);
      expect(await combinedWork.stopGracefully(), combinedWork.logs()).toEqual([0, null]);
      expect(await artifacts.stopGracefully(), artifacts.logs()).toEqual([0, null]);
      await worker('work');
      const queued = await reap.add(ARTIFACT_REAP_JOB, {});
      expect(await queued.getState()).toBe('waiting');
      await server('skills,work');
      await vi.waitFor(async () => expect(await queued.getState()).toBe('completed'));
      expect(await reap.getGlobalConcurrency()).toBe(1);
      expect(skills.child.exitCode).toBeNull();
    } finally {
      await Promise.all(processes.map((proc) => proc.stopGracefully()));
      await Promise.all([series.close(), reap.close()]);
      await cleanupRedisPrefix(redis, prefix);
      redis.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
