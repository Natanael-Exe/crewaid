import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { BullRegistrar, getQueueToken, getSharedConfigToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue, Worker } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactReapProcessor } from '../src/attachments/artifact-reap.processor.js';
import {
  ARTIFACT_REAP_JOB,
  ARTIFACT_REAP_SCHEDULER_ID,
  ArtifactReapScheduler,
} from '../src/attachments/artifact-reap.queue.js';
import { BotMessageProcessor } from '../src/interbot/bot-message.processor.js';
import { BOT_MESSAGE_JOB, BullBotMessageQueue } from '../src/interbot/bot-message.queue.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  PROACTIVE_SWEEP_JOB,
  PROACTIVE_SWEEP_SCHEDULER_ID,
  ProactiveSweepProcessor,
  ProactiveSweepScheduler,
} from '../src/proactive/proactive.queue.js';
import { RecordingsService } from '../src/recordings/recordings.service.js';
import { RoutineProcessor } from '../src/routines/routine.processor.js';
import { ROUTINE_JOB } from '../src/routines/routine.queue.js';
import { SkillJobReconciler } from '../src/skills/skill-job-reconciler.service.js';
import { SkillCompileProcessor } from '../src/skills/skill-compile.processor.js';
import {
  BullSkillCompileQueue,
  SKILL_COMPILE_JOB,
  SKILL_COMPILE_QUEUE,
  UNCONFIGURED_QUEUE,
  type SkillCompileQueue,
} from '../src/skills/skill-compile.queue.js';
import { SkillReviseProcessor } from '../src/skills/skill-revise.processor.js';
import {
  BullSkillReviseQueue,
  SKILL_REVISE_JOB,
  SKILL_REVISE_QUEUE,
  type SkillReviseQueue,
} from '../src/skills/skill-revise.queue.js';
import { SkillReviseService } from '../src/skills/skill-revise.service.js';
import { SkillsCoreModule } from '../src/skills/skills-core.module.js';
import { SkillsModule } from '../src/skills/skills.module.js';
import { TaskSeriesProcessor } from '../src/work/task-series.processor.js';
import { TASK_SERIES_JOB } from '../src/work/task-series.queue.js';
import { resolveProcessPolicy, type ProcessPolicy } from '../src/common/process-policy.js';
import {
  ProducerQueuesService,
  QueueNotReadyError,
  QueueOutcomeUnknownError,
} from '../src/common/producer-queues.service.js';
import { PROCESS_POLICY, QueueCoreModule } from '../src/common/queue-core.module.js';
import { QueueConsumersModule } from '../src/common/queue-consumers.module.js';

const REDIS_URL = process.env['REDIS_URL'];
const queues = [
  [SKILL_COMPILE_JOB, SkillCompileProcessor],
  [SKILL_REVISE_JOB, SkillReviseProcessor],
  [ARTIFACT_REAP_JOB, ArtifactReapProcessor],
  [PROACTIVE_SWEEP_JOB, ProactiveSweepProcessor],
  [BOT_MESSAGE_JOB, BotMessageProcessor],
  [ROUTINE_JOB, RoutineProcessor],
  [TASK_SERIES_JOB, TaskSeriesProcessor],
] as const;

function providerCount(root: TestingModule, token: string | symbol) {
  return [...root.get(ModulesContainer).values()].filter((m) => m.providers.has(token)).length;
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function features(policy: ProcessPolicy) {
  const root = await Test.createTestingModule({
    imports: [
      QueueCoreModule.forPolicy(policy),
      QueueConsumersModule.forPolicy(policy),
      // Also imported transitively from RoutinesModule.
      SkillsModule,
    ],
  })
    .overrideProvider(PrismaService)
    .useValue({ workflowChainState: { findMany: () => Promise.resolve([]) } })
    .compile();
  cleanups.push(() => root.close());
  expect(root.get(PROCESS_POLICY)).toBe(policy);
  if (policy.ownsMaintenance && policy.redisUrl !== null) {
    expect(root.get(SkillJobReconciler)).toBeInstanceOf(SkillJobReconciler);
  } else {
    expect(() => root.get(SkillJobReconciler)).toThrow();
  }
  expect(providerCount(root, SKILL_COMPILE_QUEUE)).toBe(1);
  return root;
}

function noConsumers(root: TestingModule) {
  expect(providerCount(root, getSharedConfigToken())).toBe(0);
  expect(() => root.get(BullRegistrar)).toThrow();
  for (const [name, processor] of queues) {
    expect(() => root.get(getQueueToken(name))).toThrow();
    expect(() => root.get(processor)).toThrow();
  }
}

it('keeps Redis-free refusal and local revision without installing consumers or sweep schedulers', async () => {
  const root = await features(resolveProcessPolicy({}));
  noConsumers(root);
  expect(root.get(SKILL_COMPILE_QUEUE)).toBe(UNCONFIGURED_QUEUE);
  expect(root.get(SKILL_REVISE_QUEUE)).toBeNull();
  expect(() => root.get(ArtifactReapScheduler)).toThrow();
  expect(() => root.get(ProactiveSweepScheduler)).toThrow();
});

describe.skipIf(!REDIS_URL)('Nest worker registration', () => {
  it('shares one root across the six features and pairs every processor with one worker queue', async () => {
    const policy = resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: randomUUID() });
    const root = await features(policy);
    expect(providerCount(root, getSharedConfigToken())).toBe(1);
    expect(root.get(BullRegistrar)).toBeInstanceOf(BullRegistrar);
    for (const [name, processor] of queues) {
      expect(providerCount(root, getQueueToken(name))).toBe(1);
      const queue = root.get<Queue>(getQueueToken(name));
      expect(queue.opts).toMatchObject({
        prefix: policy.bullPrefix,
        connection: { url: REDIS_URL, maxRetriesPerRequest: null },
      });
      expect(root.get(processor)).toBeInstanceOf(processor);
      await queue.waitUntilReady();
      cleanups.push(() => queue.obliterate({ force: true }));
    }
    expect(root.get(ArtifactReapScheduler)).toBeInstanceOf(ArtifactReapScheduler);
    expect(root.get(ProactiveSweepScheduler)).toBeInstanceOf(ProactiveSweepScheduler);
    // RoutineProcessor.getActive() reads its registered worker queue rather than a producer queue.
    const routineProcessor = root.get(RoutineProcessor) as unknown as { queue: Queue };
    expect(routineProcessor.queue).toBe(root.get<Queue>(getQueueToken(ROUTINE_JOB)));
  });

  it('selects both skills consumers and leaves registration manual with no sweep side effects', async () => {
    const policy = resolveProcessPolicy({
      REDIS_URL,
      CREWAID_BULL_PREFIX: randomUUID(),
      CREWAID_PROCESS_ROLE: 'worker',
      CREWAID_WORKER_GROUPS: 'skills',
    });
    const root = await Test.createTestingModule({
      imports: [QueueCoreModule.forPolicy(policy), SkillsCoreModule.forPolicy(policy)],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    cleanups.push(() => root.close());
    expect(
      [...root.get(ModulesContainer).values()].flatMap((m) => [...m.controllers.keys()]),
    ).toEqual([]);
    expect(() => root.get(SkillJobReconciler)).toThrow();
    expect(providerCount(root, SKILL_COMPILE_QUEUE)).toBe(1);
    expect(providerCount(root, SKILL_REVISE_QUEUE)).toBe(1);
    expect(providerCount(root, getSharedConfigToken())).toBe(1);
    const registrar = root.get(BullRegistrar);
    const register = vi.spyOn(registrar, 'register');
    registrar.onModuleInit();
    expect(register).not.toHaveBeenCalled();
    for (const [name, processor] of queues) {
      if (name === SKILL_COMPILE_JOB || name === SKILL_REVISE_JOB) {
        const queue = root.get<Queue>(getQueueToken(name));
        expect(root.get(processor)).toBeInstanceOf(processor);
        expect(queue.opts.prefix).toBe(policy.bullPrefix);
        await queue.waitUntilReady();
        cleanups.push(() => queue.obliterate({ force: true }));
      } else {
        expect(() => root.get(getQueueToken(name))).toThrow();
        expect(() => root.get(processor)).toThrow();
      }
    }
    expect(() => root.get(ArtifactReapScheduler)).toThrow();
    expect(() => root.get(ProactiveSweepScheduler)).toThrow();
  });

  it('hands off skills from a combined server while keeping all other consumers and skills producers active', async () => {
    const policy = resolveProcessPolicy({
      REDIS_URL,
      CREWAID_BULL_PREFIX: randomUUID(),
      CREWAID_DISABLED_WORKER_GROUPS: 'skills',
    });
    const root = await features(policy);
    expect(providerCount(root, getSharedConfigToken())).toBe(1);
    expect(root.get(BullRegistrar)).toBeInstanceOf(BullRegistrar);
    for (const [name, processor] of queues) {
      if (name === SKILL_COMPILE_JOB || name === SKILL_REVISE_JOB) {
        expect(() => root.get(getQueueToken(name))).toThrow();
        expect(() => root.get(processor)).toThrow();
      } else {
        const queue = root.get<Queue>(getQueueToken(name));
        expect(root.get(processor)).toBeInstanceOf(processor);
        await queue.waitUntilReady();
        cleanups.push(() => queue.obliterate({ force: true }));
      }
    }
    const compilePort = root.get<SkillCompileQueue>(SKILL_COMPILE_QUEUE);
    const service = root.get(ProducerQueuesService);
    const producerQueue = await service.withReadyQueue(SKILL_COMPILE_JOB, (q) =>
      Promise.resolve(q),
    );
    cleanups.push(() => producerQueue.obliterate({ force: true }));
    await compilePort.enqueue('handed-off-recording');
    expect(await producerQueue.getWaitingCount()).toBe(1);
  });

  it('publishes both skills from a producer-only root without a registrar or worker and preserves job IDs and retention', async () => {
    const base = resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: randomUUID() });
    const policy: ProcessPolicy = {
      ...base,
      consumerGroups: new Set(),
      ownsSchedules: false,
    };
    const root = await features(policy);
    await root.init();
    noConsumers(root);
    const service = root.get(ProducerQueuesService);
    for (const [token, name, id] of [
      [SKILL_COMPILE_QUEUE, SKILL_COMPILE_JOB, 'recordingId'],
      [SKILL_REVISE_QUEUE, SKILL_REVISE_JOB, 'revisionId'],
    ] as const) {
      const port = root.get<SkillCompileQueue | SkillReviseQueue>(token);
      const queue = await service.withReadyQueue(name, (q) => Promise.resolve(q));
      expect(queue.opts).toMatchObject({
        prefix: policy.bullPrefix,
        connection: {
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          autoResendUnfulfilledCommands: false,
        },
      });
      cleanups.push(() => queue.obliterate({ force: true }));
      await port.enqueue('stable-id');
      await port.enqueue('stable-id');
      expect(await queue.getWaitingCount()).toBe(1);
      expect(await queue.getJob('stable-id')).toMatchObject({
        data: { [id]: 'stable-id' },
        opts: { removeOnComplete: true, removeOnFail: true },
      });
    }
  });

  it('forbids ArtifactReapScheduler and ProactiveSweepScheduler from draining when ownsSchedules is false', async () => {
    const bullPrefix = randomUUID();
    const setupService = new ProducerQueuesService(
      resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: bullPrefix }),
    );
    cleanups.push(() => setupService.onApplicationShutdown());
    const reapQueue = await setupService.withReadyQueue(ARTIFACT_REAP_JOB, (q) =>
      Promise.resolve(q),
    );
    const sweepQueue = await setupService.withReadyQueue(PROACTIVE_SWEEP_JOB, (q) =>
      Promise.resolve(q),
    );
    cleanups.push(() => reapQueue.obliterate({ force: true }));
    cleanups.push(() => sweepQueue.obliterate({ force: true }));
    await new ArtifactReapScheduler(setupService, 60_000).apply();
    await new ProactiveSweepScheduler(setupService, 60_000).apply();
    expect(await reapQueue.getJobScheduler(ARTIFACT_REAP_SCHEDULER_ID)).toBeDefined();
    expect(await sweepQueue.getJobScheduler(PROACTIVE_SWEEP_SCHEDULER_ID)).toBeDefined();

    // Even if the worker process sees 0-interval env vars, ownsSchedules=false
    // must never register either scheduler or drain the server's schedules.
    vi.stubEnv('ARTIFACT_REAP_INTERVAL_MS', '0');
    vi.stubEnv('PROACTIVE_SWEEP_INTERVAL_MS', '0');
    const workerPolicy = resolveProcessPolicy({
      REDIS_URL,
      CREWAID_BULL_PREFIX: bullPrefix,
      CREWAID_PROCESS_ROLE: 'worker',
      CREWAID_WORKER_GROUPS: 'skills',
    });
    expect(workerPolicy.ownsSchedules).toBe(false);
    const root = await features(workerPolicy);
    await root.init();
    expect(() => root.get(ArtifactReapScheduler)).toThrow();
    expect(() => root.get(ProactiveSweepScheduler)).toThrow();
    expect(await reapQueue.getJobScheduler(ARTIFACT_REAP_SCHEDULER_ID)).toBeDefined();
    expect(await sweepQueue.getJobScheduler(PROACTIVE_SWEEP_SCHEDULER_ID)).toBeDefined();
    expect(await reapQueue.getWaitingCount()).toBeGreaterThanOrEqual(1);
    expect(await sweepQueue.getWaitingCount()).toBeGreaterThanOrEqual(1);
  });

  it.each([
    [ARTIFACT_REAP_JOB, ArtifactReapScheduler],
    [PROACTIVE_SWEEP_JOB, ProactiveSweepScheduler],
  ] as const)(
    'sets global concurrency before installing the %s schedule',
    async (name, Scheduler) => {
      const service = new ProducerQueuesService(
        resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: randomUUID() }),
      );
      cleanups.push(() => service.onApplicationShutdown());
      const queue = await service.withReadyQueue(name, (q) => Promise.resolve(q));
      cleanups.push(() => queue.obliterate({ force: true }));
      const setLimit = vi.spyOn(queue, 'setGlobalConcurrency');
      const upsert = vi.spyOn(queue, 'upsertJobScheduler');
      await new Scheduler(service, 60_000).apply();
      expect(setLimit).toHaveBeenCalledBefore(upsert);
      expect(await queue.getGlobalConcurrency()).toBe(1);
      expect(await queue.getJobSchedulers()).toHaveLength(1);
    },
  );
});

/** Stop accepting connections, or cut only Redis replies after a write. */
async function redisProxy() {
  const target = new URL(REDIS_URL!);
  const sockets = new Set<Socket>();
  let dropReplies = false;
  const server = createServer((incoming) => {
    const upstream = connect(Number(target.port || '6379'), target.hostname);
    for (const socket of [incoming, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        upstream.destroy();
        incoming.destroy();
      });
    }
    incoming.pipe(upstream);
    upstream.on('data', (chunk: Buffer) => {
      if (!dropReplies) incoming.write(chunk);
    });
  });
  const start = async (port: number) => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  const disconnect = () => {
    for (const socket of sockets) socket.destroy();
  };
  const stop = async () => {
    disconnect();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
  };
  await start(0);
  cleanups.push(stop);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String(address.port);
  const policy = resolveProcessPolicy({ REDIS_URL: url.href, CREWAID_BULL_PREFIX: randomUUID() });
  const service = new ProducerQueuesService(policy);
  const observe = (queueName: string) => {
    const queue = new Queue(queueName, {
      connection: { url: REDIS_URL! },
      prefix: policy.bullPrefix,
    });
    cleanups.push(() => queue.close());
    cleanups.push(() => queue.obliterate({ force: true }));
    return queue;
  };
  const observer = observe(BOT_MESSAGE_JOB);
  cleanups.push(() => service.onApplicationShutdown());
  const readyQueue = (queueName: string = BOT_MESSAGE_JOB) =>
    vi.waitFor(() => service.withReadyQueue(queueName, (q) => Promise.resolve(q)), {
      timeout: 6_000,
    });
  return {
    policy,
    service,
    observer,
    observe,
    readyQueue,
    stop,
    start: () => start(address.port),
    dropReplies: () => {
      dropReplies = true;
    },
    restoreReplies: () => {
      dropReplies = false;
    },
    reconnect: () => {
      dropReplies = false;
      disconnect();
    },
  };
}

describe.skipIf(!REDIS_URL)('producer outages', () => {
  it.each(['cold', 'warm'])(
    'fails before sending on a %s outage and never publishes late',
    async (phase) => {
      const proxy = await redisProxy();
      const warm = phase === 'warm' ? await proxy.readyQueue() : undefined;
      const closed = warm && new Promise<void>((resolve) => warm.once('ioredis:close', resolve));
      await proxy.stop();
      await closed;
      const add = vi.fn((queue: Queue) => queue.add('late', {}));
      const start = performance.now();
      await expect(proxy.service.withReadyQueue(BOT_MESSAGE_JOB, add)).rejects.toBeInstanceOf(
        QueueNotReadyError,
      );
      expect(performance.now() - start).toBeLessThan(2_000);
      await proxy.start();
      const ready = await proxy.readyQueue();
      expect(add).not.toHaveBeenCalled();
      expect(await proxy.observer.getWaitingCount()).toBe(0);
      await proxy.service.withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('fresh', {}));
      expect(await proxy.observer.getWaitingCount()).toBe(1);
      await proxy.service.onApplicationShutdown();
      expect(ready.closing).toBeDefined();
    },
    12_000,
  );

  it('closes a disconnected producer without waiting for Redis to accept QUIT', async () => {
    const proxy = await redisProxy();
    const warm = await proxy.readyQueue();
    const closed = new Promise<void>((resolve) => warm.once('ioredis:close', resolve));
    await proxy.stop();
    await closed;
    await proxy.service.onApplicationShutdown();
    expect((await warm.getBackend().client).status).toBe('end');
  });

  it('recovers after a lost reply even when the socket stays open', async () => {
    const proxy = await redisProxy();
    const warm = await proxy.readyQueue();
    await warm.getWaitingCount();
    proxy.dropReplies();
    const start = performance.now();
    await expect(
      proxy.service.withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('first', {})),
    ).rejects.toBeInstanceOf(QueueOutcomeUnknownError);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(await proxy.observer.getWaitingCount()).toBe(1);
    proxy.restoreReplies();
    await proxy.service.withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('second', {}));
    expect(await proxy.observer.getWaitingCount()).toBe(2);
  });

  it('evicts a cached producer whose client reached terminal end status and recovers on the next call', async () => {
    const proxy = await redisProxy();
    const warm = await proxy.readyQueue();
    await warm.getBackend().close(true);
    expect((await warm.getBackend().client).status).toBe('end');
    await expect(
      proxy.service.withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('never', {})),
    ).rejects.toBeInstanceOf(QueueNotReadyError);
    expect(await proxy.observer.getWaitingCount()).toBe(0);
    await proxy.service.withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('recovered', {}));
    expect(await proxy.observer.getWaitingCount()).toBe(1);
  });

  it('handles uncertain post-send writes idempotently without falsely marking queued recordings/revisions FAILED', async () => {
    const proxy = await redisProxy();
    const compileObserver = proxy.observe(SKILL_COMPILE_JOB);
    const reviseObserver = proxy.observe(SKILL_REVISE_JOB);
    await proxy.readyQueue(SKILL_COMPILE_JOB);
    await proxy.readyQueue(SKILL_REVISE_JOB);

    // 1. Recording compile: lose reply after add, keep COMPILING, retry retained job,
    // then complete & remove the job and verify recheck skips retry.
    const recordingRow: {
      id: string;
      botId: string;
      state: 'RECORDING' | 'COMPILING' | 'READY' | 'FAILED';
      intent: string | null;
      cdpAvailable: boolean;
      warning: null;
      error: string | null;
      startedAt: Date;
      endedAt: Date | null;
    } = {
      id: 'rec-uncertain-1',
      botId: 'bot-1',
      state: 'RECORDING',
      intent: 'test',
      cdpAvailable: true,
      warning: null,
      error: null,
      startedAt: new Date(),
      endedAt: null,
    };
    const recordingPrisma = {
      $queryRaw: (sql: TemplateStringsArray) =>
        Promise.resolve(
          sql.join('').includes('FROM "Recording"') && recordingRow.state === 'COMPILING'
            ? [{ id: recordingRow.id, expires: null }]
            : [],
        ),
      recording: {
        findFirst: () => Promise.resolve(recordingRow),
        update: ({ data }: { data: Partial<typeof recordingRow> }) => {
          Object.assign(recordingRow, data);
          return Promise.resolve({ ...recordingRow });
        },
        updateMany: ({
          where,
          data,
        }: {
          where: { id: string; state: string };
          data: Partial<typeof recordingRow>;
        }) => {
          if (recordingRow.id === where.id && recordingRow.state === where.state) {
            Object.assign(recordingRow, data);
            return Promise.resolve({ count: 1 });
          }
          return Promise.resolve({ count: 0 });
        },
      },
      recordingEvent: { groupBy: () => Promise.resolve([]) },
      skill: { findFirst: () => Promise.resolve(null) },
    } as unknown as PrismaService;
    const recordings = new RecordingsService(
      recordingPrisma,
      {
        onLimitReached: () => undefined,
        end: () => Promise.resolve({ flushedEvents: 1, lostEvents: 0 }),
      } as never,
      { onUnavailable: () => undefined, detach: () => Promise.resolve() } as never,
      { disarm: () => Promise.resolve() } as never,
      { correlate: () => Promise.resolve(0) } as never,
      {} as never,
      { emitRecordingState: vi.fn() } as never,
      new BullSkillCompileQueue(proxy.service),
    );

    proxy.dropReplies();
    const stopped = await recordings.stop('user-1', recordingRow.id);
    expect(stopped.state).toBe('COMPILING');
    expect(recordingRow.state).toBe('COMPILING');
    expect(await compileObserver.getWaitingCount()).toBe(1);
    expect(await compileObserver.getJob(recordingRow.id)).toBeDefined();

    // Retained job: restore replies and retry by recordingId -> deduped to 1 job.
    proxy.restoreReplies();
    const recovery = new SkillJobReconciler(
      recordingPrisma,
      {} as never,
      proxy.service,
      new BullSkillCompileQueue(proxy.service),
      new BullSkillReviseQueue(proxy.service),
    );
    await recovery.sweep();
    expect(await compileObserver.getWaitingCount()).toBe(1);

    // Completed & removed job: worker settles DB row READY and removeOnComplete clears Redis.
    const compileWorker = new Worker<{ recordingId: string }>(
      SKILL_COMPILE_JOB,
      async (job) => {
        expect(job.data.recordingId).toBe(recordingRow.id);
        recordingRow.state = 'READY';
      },
      { connection: { url: REDIS_URL! }, prefix: proxy.policy.bullPrefix },
    );
    cleanups.push(() => compileWorker.close());
    await vi.waitFor(async () => {
      expect(recordingRow.state).toBe('READY');
      expect(await compileObserver.getJob(recordingRow.id)).toBeUndefined();
      expect(await compileObserver.getWaitingCount()).toBe(0);
    });
    // Rechecking durable state skips retry so the removed job is not re-enqueued.
    await recovery.sweep();
    expect(await compileObserver.getWaitingCount()).toBe(0);

    // 2. Skill revision: lose reply after add, keep PENDING, retry retained job,
    // then complete & remove the job and verify recheck skips retry.
    const revisionRow: { id: string; status: 'PENDING' | 'SUCCEEDED' | 'FAILED' } = {
      id: 'rev-uncertain-1',
      status: 'PENDING',
    };
    const revisionUpdateMany = vi.fn();
    const revisePrisma = {
      $queryRaw: (sql: TemplateStringsArray) =>
        Promise.resolve(
          sql.join('').includes('FROM "SkillRevision"') && revisionRow.status === 'PENDING'
            ? [{ id: revisionRow.id, expires: null }]
            : [],
        ),
      skill: { findFirst: () => Promise.resolve({ id: 'skill-1', botId: 'bot-1' }) },
      skillRevision: {
        create: () => Promise.resolve({ ...revisionRow }),
        findUnique: () => Promise.resolve({ ...revisionRow }),
        updateMany: revisionUpdateMany,
      },
    } as unknown as PrismaService;
    const revisePort = new BullSkillReviseQueue(proxy.service);
    const revisions = new SkillReviseService(revisePrisma, {} as never, revisePort);

    proxy.dropReplies();
    const requested = await revisions.request('user-1', 'skill-1', 'use Firefox');
    expect(requested.status).toBe('PENDING');
    expect(revisionUpdateMany).not.toHaveBeenCalled();
    expect(await reviseObserver.getWaitingCount()).toBe(1);
    expect(await reviseObserver.getJob(revisionRow.id)).toBeDefined();

    // Retained job: restore replies, recheck DB row is still PENDING, retry by revisionId.
    proxy.restoreReplies();
    const revisionRecovery = new SkillJobReconciler(
      revisePrisma,
      {} as never,
      proxy.service,
      new BullSkillCompileQueue(proxy.service),
      revisePort,
    );
    await revisionRecovery.sweep();
    expect(await reviseObserver.getWaitingCount()).toBe(1);

    // Completed & removed job: worker settles row SUCCEEDED and removeOnComplete clears Redis.
    const reviseWorker = new Worker<{ revisionId: string }>(
      SKILL_REVISE_JOB,
      async (job) => {
        expect(job.data.revisionId).toBe(revisionRow.id);
        revisionRow.status = 'SUCCEEDED';
      },
      { connection: { url: REDIS_URL! }, prefix: proxy.policy.bullPrefix },
    );
    cleanups.push(() => reviseWorker.close());
    await vi.waitFor(async () => {
      expect(revisionRow.status).toBe('SUCCEEDED');
      expect(await reviseObserver.getJob(revisionRow.id)).toBeUndefined();
      expect(await reviseObserver.getWaitingCount()).toBe(0);
    });
    // Rechecking durable state skips retry so the removed job is not re-enqueued.
    await revisionRecovery.sweep();
    expect(await reviseObserver.getWaitingCount()).toBe(0);
  }, 15_000);

  it('reports a lost reply as unknown and never replays an intentional interbot send', async () => {
    const proxy = await redisProxy();
    const warm = await proxy.readyQueue();
    await warm.getWaitingCount();
    const port = new BullBotMessageQueue(proxy.service);
    const message = {
      userId: 'user',
      fromBotId: 'a',
      toBotId: 'b',
      toBotName: 'B',
      content: 'still there?',
      chainId: 'chain',
      hopCount: 1,
    };
    proxy.dropReplies();
    const sent = port.enqueue(message).catch((error: unknown) => error);
    await vi.waitFor(async () => expect(await proxy.observer.getWaitingCount()).toBe(1));
    const closed = new Promise<void>((resolve) => warm.once('ioredis:close', resolve));
    proxy.reconnect();
    await closed;
    const outcome = await sent;
    expect(outcome).toBeInstanceOf(QueueOutcomeUnknownError);
    expect((outcome as QueueOutcomeUnknownError).cause).toBeInstanceOf(Error);
    await proxy.readyQueue();
    await port.enqueue(message);
    expect(await proxy.observer.getWaitingCount()).toBe(2);
  }, 12_000);

  it('preserves Redis ReplyError and client-side validation errors so callers fail rows instead of stranding them', async () => {
    const bullPrefix = randomUUID();
    const service = new ProducerQueuesService(
      resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: bullPrefix }),
    );
    cleanups.push(() => service.onApplicationShutdown());

    // 1. Genuine Redis ReplyError (WRONGTYPE on the queue wait list key).
    const compileQueue = await service.withReadyQueue(SKILL_COMPILE_JOB, (q) => Promise.resolve(q));
    cleanups.push(() => compileQueue.obliterate({ force: true }));
    const client = await compileQueue.getBackend().client;
    await client.set(compileQueue.toKey('wait'), 'corrupted-not-a-list');
    cleanups.push(() => client.del(compileQueue.toKey('wait')));

    const recordingRow: {
      id: string;
      botId: string;
      state: 'RECORDING' | 'COMPILING' | 'FAILED';
      intent: string | null;
      cdpAvailable: boolean;
      warning: null;
      error: string | null;
      startedAt: Date;
      endedAt: Date | null;
    } = {
      id: 'rec-reply-err',
      botId: 'bot-1',
      state: 'RECORDING',
      intent: 'test',
      cdpAvailable: true,
      warning: null,
      error: null,
      startedAt: new Date(),
      endedAt: null,
    };
    const recordingPrisma = {
      recording: {
        findFirst: () => Promise.resolve(recordingRow),
        findUniqueOrThrow: () => Promise.resolve(recordingRow),
        updateMany: ({ data }: { data: Partial<typeof recordingRow> }) => {
          Object.assign(recordingRow, data);
          return Promise.resolve({ count: 1 });
        },
        update: ({ data }: { data: Partial<typeof recordingRow> }) => {
          Object.assign(recordingRow, data);
          return Promise.resolve({ ...recordingRow });
        },
      },
      recordingEvent: { groupBy: () => Promise.resolve([]) },
      skill: { findFirst: () => Promise.resolve(null) },
    } as unknown as PrismaService;
    const recordings = new RecordingsService(
      recordingPrisma,
      {
        onLimitReached: () => undefined,
        end: () => Promise.resolve({ flushedEvents: 1, lostEvents: 0 }),
      } as never,
      { onUnavailable: () => undefined, detach: () => Promise.resolve() } as never,
      { disarm: () => Promise.resolve() } as never,
      { correlate: () => Promise.resolve(0) } as never,
      {} as never,
      { emitRecordingState: vi.fn() } as never,
      new BullSkillCompileQueue(service),
    );

    const compileError = await new BullSkillCompileQueue(service)
      .enqueue('direct-reply-err')
      .catch((error: unknown) => error);
    expect(compileError).toBeInstanceOf(Error);
    expect(compileError).not.toBeInstanceOf(QueueOutcomeUnknownError);
    expect(compileError).not.toBeInstanceOf(QueueNotReadyError);
    expect((compileError as Error).name).toBe('ReplyError');
    expect((compileError as Error).message).toMatch(/WRONGTYPE/i);

    const stopped = await recordings.stop('user-1', recordingRow.id);
    expect(stopped.state).toBe('FAILED');
    expect(stopped.error).toMatch(/WRONGTYPE/i);

    // 2. Definite ReplyError on skill.revise settles the revision FAILED instead of PENDING.
    const reviseQueue = await service.withReadyQueue(SKILL_REVISE_JOB, (q) => Promise.resolve(q));
    cleanups.push(() => reviseQueue.obliterate({ force: true }));
    const reviseClient = await reviseQueue.getBackend().client;
    await reviseClient.set(reviseQueue.toKey('wait'), 'corrupted-not-a-list');
    cleanups.push(() => reviseClient.del(reviseQueue.toKey('wait')));

    const revisionRow: { id: string; status: 'PENDING' | 'FAILED'; error: string | null } = {
      id: 'rev-reply-err',
      status: 'PENDING',
      error: null,
    };
    const revisePrisma = {
      skill: { findFirst: () => Promise.resolve({ id: 'skill-1', botId: 'bot-1' }) },
      skillRevision: {
        create: () => Promise.resolve({ ...revisionRow }),
        updateMany: ({ data }: { data: { status: 'FAILED'; error: string } }) => {
          revisionRow.status = data.status;
          revisionRow.error = data.error;
          return Promise.resolve({ count: 1 });
        },
        findFirstOrThrow: () => Promise.resolve({ ...revisionRow }),
      },
    } as unknown as PrismaService;
    const revisions = new SkillReviseService(
      revisePrisma,
      {} as never,
      new BullSkillReviseQueue(service),
    );
    const requested = await revisions.request('user-1', 'skill-1', 'use Firefox');
    expect(requested.status).toBe('FAILED');
    expect(requested.error).toMatch(/WRONGTYPE/i);

    // 3. Client-side validation errors (BullMQ invalid jobId, TypeError, RangeError) are preserved.
    const invalidIdError = await service
      .withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('bad', {}, { jobId: 'bad:id' }))
      .catch((error: unknown) => error);
    expect(invalidIdError).toBeInstanceOf(Error);
    expect(invalidIdError).not.toBeInstanceOf(QueueOutcomeUnknownError);
    expect((invalidIdError as Error).message).toMatch(/Custom Id cannot contain :/);

    await expect(
      service.withReadyQueue(BOT_MESSAGE_JOB, () => Promise.reject(new TypeError('bad input'))),
    ).rejects.toThrow(TypeError);
    await expect(
      service.withReadyQueue(BOT_MESSAGE_JOB, () =>
        Promise.reject(new RangeError('out of bounds')),
      ),
    ).rejects.toThrow(RangeError);
  });

  it('maps pre-send ioredis enableOfflineQueue errors to QueueNotReadyError with cause', async () => {
    const bullPrefix = randomUUID();
    const service = new ProducerQueuesService(
      resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: bullPrefix }),
    );
    cleanups.push(() => service.onApplicationShutdown());
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    // Simulate the race window where the socket drops after the readiness check
    // and before the command is written: ioredis rejects locally with enableOfflineQueue.
    const error = await service
      .withReadyQueue(BOT_MESSAGE_JOB, async (q) => {
        const client = await q.getBackend().client;
        client.disconnect(false);
        return q.add('never-sent', {});
      })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(QueueNotReadyError);
    expect(error).not.toBeInstanceOf(QueueOutcomeUnknownError);
    expect((error as QueueNotReadyError).cause).toBeInstanceOf(Error);
    expect(((error as QueueNotReadyError).cause as Error).message).toContain('enableOfflineQueue');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(BOT_MESSAGE_JOB));
  });

  it('logs credential-safe warnings on post-dispatch timeouts and preserves cause', async () => {
    const proxy = await redisProxy();
    const warm = await proxy.readyQueue();
    await warm.getWaitingCount();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    proxy.dropReplies();
    const error = await proxy.service
      .withReadyQueue(BOT_MESSAGE_JOB, (q) => q.add('timed-out', {}))
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(QueueOutcomeUnknownError);
    expect((error as QueueOutcomeUnknownError).cause).toBeInstanceOf(Error);
    expect(((error as QueueOutcomeUnknownError).cause as Error).name).toBe('QueueDeadlineError');
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`${BOT_MESSAGE_JOB}.*QueueDeadlineError`)),
    );
    for (const [message] of warn.mock.calls) {
      expect(String(message)).not.toContain('redis://');
    }
  });

  it('rejects post-shutdown calls without leaking new sockets and closes sibling queues when one close fails', async () => {
    const bullPrefix = randomUUID();
    const service = new ProducerQueuesService(
      resolveProcessPolicy({ REDIS_URL, CREWAID_BULL_PREFIX: bullPrefix }),
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const first = await service.withReadyQueue(SKILL_COMPILE_JOB, (q) => Promise.resolve(q));
    const second = await service.withReadyQueue(SKILL_REVISE_JOB, (q) => Promise.resolve(q));
    const firstBackend = first.getBackend();
    const realFirstClose = firstBackend.close.bind(firstBackend);
    let failOnce = true;
    vi.spyOn(firstBackend, 'close').mockImplementation((force?: boolean) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error('non-connection close failure'));
      }
      return realFirstClose(force);
    });
    cleanups.push(() => realFirstClose(true));

    // Promise.allSettled must still close the sibling queue even when the first rejects.
    await expect(service.onApplicationShutdown()).resolves.toBeUndefined();
    expect((await second.getBackend().client).status).toBe('end');
    expect(second.closing).toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`${SKILL_COMPILE_JOB}.*Error`)),
    );

    // Calling withReadyQueue after shutdown must reject without opening a new Queue socket.
    const operation = vi.fn((q: Queue) => q.add('post-shutdown', {}));
    await expect(service.withReadyQueue(BOT_MESSAGE_JOB, operation)).rejects.toBeInstanceOf(
      QueueNotReadyError,
    );
    expect(operation).not.toHaveBeenCalled();
    expect((service as unknown as { queues: Map<string, Queue> }).queues.size).toBe(0);
  });
});
