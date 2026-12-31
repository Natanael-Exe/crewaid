import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { EventType } from '@tanstack/ai';
import { Queue, WaitingError, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { createRunEventLog, RunEventWakeups } from '../src/agent/persistence/run-event-log.js';
import { RunLeaseService } from '../src/agent/persistence/run-lease.js';
import { ChatDeliveryController } from '../src/chat/chat-delivery.controller.js';
import { workerRedisConnection } from '../src/common/queue-config.js';
import { WorkerDrainService } from '../src/common/worker-drain.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { signIn, signOutAndDelete } from './auth-fixture.js';
import { userMessage } from './mod-ai06-owned-harness.js';
import {
  allocatePort,
  minimalHostEnv,
  spawnCompiledProcess,
  waitForHttpHealth,
} from './worker-fixtures/wave1a-harness.js';

it('recovers a late claim without admitting new business and waits for nested detached work', async () => {
  const drain = new WorkerDrainService();
  const worker = { pause: vi.fn(), close: vi.fn() };
  drain.register(worker);
  let finish!: () => void;
  let returned!: () => void;
  const detached = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const late = new Promise<void>((resolve) => {
    returned = resolve;
  });
  const work = vi.fn();
  const job = { id: 'claimed', queueName: 'test', moveToWait: vi.fn(() => late) };
  const close = vi.fn();
  const shutdown = () => drain.shutdown({ timeoutMs: 1000, close, force: vi.fn() });
  drain.track(
    'active',
    Promise.resolve().then(() => {
      drain.track('run', detached);
    }),
  );
  const done = shutdown();
  const again = shutdown();
  const claim = drain.process(job, 'token', work);
  await vi.waitFor(() => expect(job.moveToWait).toHaveBeenCalledWith('token'));
  finish();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(worker.close).not.toHaveBeenCalled();
  returned();
  await expect(claim).rejects.toBeInstanceOf(WaitingError);
  await Promise.all([done, again]);
  expect(work).not.toHaveBeenCalled();
  expect(worker.pause).toHaveBeenCalledExactlyOnceWith(true);
  expect(worker.close).toHaveBeenCalledExactlyOnceWith();
  expect(close).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'drains after lock loss without terminal events (deferred failure: %s)',
  async (deferred) => {
    const drain = new WorkerDrainService();
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const worker = {
      pause: vi.fn(),
      close: vi.fn(),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, listener);
        return worker;
      }),
    };
    drain.register(worker as never);
    const job = {
      id: 'lost-lock',
      queueName: 'skill.compile',
      moveToWait: vi.fn(),
      deferredFailure: deferred ? 'job stalled more than allowable limit' : undefined,
    };
    listeners.get('active')?.(job);
    // Bull handles a deferred failure without invoking the processor.
    if (!deferred) await drain.process(job, 'token', async () => 'done');
    // Neither 'completed' nor 'failed' fires after BullMQ loses a Redis lock/key.
    const close = vi.fn();
    const exitCode = await drain.shutdown({ timeoutMs: 500, close, force: vi.fn() });
    expect(exitCode).toBe(0);
    expect(worker.close).toHaveBeenCalledExactlyOnceWith();
    expect(close).toHaveBeenCalledOnce();
  },
);

it('lets an in-flight POST /chat admission commit and hand off to ChatSendService.start while refusing new SSE streams', async () => {
  const drain = new WorkerDrainService();
  const admitStarted = Promise.withResolvers<void>();
  const releaseAdmit = Promise.withResolvers<void>();
  const finishProducer = Promise.withResolvers<void>();
  let producerStarted = false;
  const controller = new ChatDeliveryController(
    { join: vi.fn() } as never,
    {
      parse: vi.fn(async () => ({})),
      admit: vi.fn(async () => {
        admitStarted.resolve();
        await releaseAdmit.promise;
        producerStarted = true;
        void drain.followOn('run-1', () => finishProducer.promise);
        return { kind: 'started' as const, runId: 'run-1' };
      }),
    } as never,
  );
  const req = { headers: {} } as never;
  const res = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    destroyed: false,
  });
  drain.trackResponse(new Promise<void>((resolve) => res.once('close', resolve)));
  const request = controller
    .send_('bot-1', {}, { userId: 'user-1' } as never, req, res as never)
    .catch((error: unknown) => {
      res.emit('close');
      return error;
    });

  await admitStarted.promise;
  const close = vi.fn();
  const closeHttp = vi.fn(() => controller.closeOpenStreams());
  const shutdown = drain.shutdown({ timeoutMs: 1000, closeHttp, close, force: vi.fn() });
  await vi.waitFor(() => expect(closeHttp).toHaveBeenCalled());

  releaseAdmit.resolve();
  expect(await request).toBeInstanceOf(ServiceUnavailableException);
  expect(producerStarted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(close).not.toHaveBeenCalled();

  finishProducer.resolve();
  expect(await shutdown).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it('keeps serving HTTP until background work is done, then waits for open responses', async () => {
  const drain = new WorkerDrainService();
  const job = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  void drain.track('job', job.promise);
  const order: string[] = [];
  const shutdown = drain.shutdown({
    timeoutMs: 1000,
    stopAdmission: () => void order.push('recovery stopped'),
    closeHttp: () => {
      order.push('http closed');
      // A request that was already open when the server closed.
      drain.trackResponse(response.promise);
    },
    close: async () => void order.push('app closed'),
    force: vi.fn(),
  });
  // A client polling throughout must not hold the job phase open.
  drain.trackResponse(new Promise<void>((resolve) => setTimeout(resolve, 5)));

  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(order).toEqual(['recovery stopped']);

  job.resolve();
  await vi.waitFor(() => expect(order).toContain('http closed'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(order).not.toContain('app closed');

  response.resolve();
  expect(await shutdown).toBe(0);
  expect(order).toEqual(['recovery stopped', 'http closed', 'app closed']);
});

it('closes HTTP before it forces work that outlives the deadline', async () => {
  const drain = new WorkerDrainService();
  void drain.track('stuck', new Promise(() => {}));
  const closeHttp = vi.fn(() => expect(drain.signal.aborted).toBe(false));
  const close = vi.fn();
  const force = vi.fn(async () => {});
  const code = await drain.shutdown({ timeoutMs: 40, closeHttp, close, force });
  expect(code).toBe(1);
  expect(closeHttp).toHaveBeenCalledOnce();
  expect(drain.signal.aborted).toBe(true);
  expect(force).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
});

it('does not close HTTP a second time when forced work settles after the deadline', async () => {
  const drain = new WorkerDrainService();
  void drain.track(
    'abortable',
    new Promise<void>((resolve) => drain.signal.addEventListener('abort', () => resolve())),
  );
  const closeHttp = vi.fn();
  const code = await drain.shutdown({
    timeoutMs: 30,
    closeHttp,
    close: vi.fn(),
    force: vi.fn(async () => {}),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(code).toBe(1);
  expect(closeHttp).toHaveBeenCalledOnce();
});

describe.skipIf(!process.env.REDIS_URL || !process.env.DATABASE_URL)(
  'compiled signal handling',
  () => {
    it.each([
      ['worker', 'graceful'],
      ['combined', 'detached'],
      ['combined', 'late'],
      ['worker', 'hung'],
      ['combined', 'hung'],
      ['worker', 'disconnect'],
    ])(
      'drains %s with %s work',
      async (role, mode) => {
        const prefix = randomUUID();
        const redisUrl = process.env.REDIS_URL!;
        const options = { connection: workerRedisConnection(redisUrl), prefix };
        const queue = new Queue('skill.compile', options);
        const subscriber = new Redis(redisUrl);
        const frames: string[] = [];
        subscriber.on('message', (_key, message) => frames.push(message));
        await subscriber.subscribe(prefix + ':ws-frame');
        const active = await queue.add('compile', { recordingId: 'first' });
        const child = spawn(
          process.execPath,
          [
            '--import',
            './test/worker-fixtures/lifecycle.mjs',
            role === 'worker' ? 'dist/worker.js' : 'dist/main.js',
          ],
          {
            env: {
              ...process.env,
              CREWAID_EDITION: 'selfhosted',
              CREWAID_PROCESS_ROLE: role,
              SKILL_COMPILE_WORKER: 'true',
              CREWAID_WORKER_GROUPS: role === 'worker' ? 'skills' : '',
              PORT: '0',
              ARTIFACT_DIR: process.env.ARTIFACT_DIR || '/tmp',
              ARTIFACT_SHARED_FS: 'true',
              CREWAID_BULL_PREFIX: prefix,
              CREWAID_REDIS_BUS_PREFIX: prefix,
              LOG_LEVEL: 'error',
              WORKER_SHUTDOWN_TIMEOUT_MS: mode === 'hung' || mode === 'disconnect' ? '300' : '2500',
              TEST_MODE: mode,
            },
          },
        );
        const done = once(child, 'exit');
        let log = '';
        child.stdout.on('data', (data) => {
          log += data;
        });
        child.stderr.on('data', (data) => {
          log += data;
        });
        let replica: Worker | undefined;
        try {
          await vi.waitFor(
            () =>
              expect(log).toContain(mode === 'late' ? 'fixture/claimed' : 'fixture/started-first'),
            {
              timeout: 9000,
              interval: 10,
            },
          );
          const start = Date.now();
          child.kill('SIGTERM');
          await vi.waitFor(() => expect(log).toContain('fixture/pause-skill.compile-true'), {
            timeout: 500,
            interval: 10,
          });
          child.kill('SIGTERM');
          await queue.add('compile', { recordingId: 'second' });
          const hung = mode === 'hung';
          const failed = hung || mode === 'disconnect';
          const result = await done;
          expect(result, log).toEqual([failed ? 1 : 0, null]);
          expect(Date.now() - start).toBeLessThan(5900);
          expect(log.match(/fixture\/pause-skill.compile-true/g)).toHaveLength(1);
          expect(log).not.toContain('fixture/started-second');
          expect(await queue.isPaused()).toBe(false);
          if (mode === 'late') {
            expect(log).not.toContain('fixture/started-first');
            expect(await active.getState()).toBe('waiting');
            expect((await queue.getJob(active.id!))?.attemptsMade).toBe(0);
          } else if (hung) {
            expect(log).toContain('fixture/close-skill.compile-true');
            expect(log).not.toContain('fixture/close-skill.compile-false');
            expect(log).not.toContain('fixture/destroy');
            expect(Date.now() - start).toBeGreaterThanOrEqual(285);
            const redis = new Redis(redisUrl);
            try {
              await vi.waitFor(
                async () => expect(await redis.exists(queue.toKey(active.id + ':lock'))).toBe(0),
                { timeout: 2000 },
              );
            } finally {
              redis.disconnect();
            }
            replica = new Worker(queue.name, async () => undefined, {
              ...options,
              stalledInterval: 200,
            });
            await vi.waitFor(async () => expect(await active.getState()).toBe('completed'), {
              timeout: 3000,
            });
          } else {
            expect(log).toMatch(/fixture\/wrote[\s\S]*fixture\/destroy/);
            if (mode === 'disconnect') expect(Date.now() - start).toBeGreaterThanOrEqual(5100);
            else if (role === 'worker') expect(frames.join('')).toContain('fixture-recording');
          }
        } finally {
          if (child.exitCode === null) child.kill('SIGKILL');
          subscriber.disconnect();
          await replica?.close(true);
          await queue.obliterate({ force: true });
          await queue.close();
        }
      },
      20000,
    );

    it('answers requests while a job drains, and refuses them once it exits', async () => {
      const prefix = randomUUID();
      const port = await allocatePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const options = { connection: workerRedisConnection(process.env.REDIS_URL!), prefix };
      const queue = new Queue('skill.compile', options);
      const child = spawn(
        process.execPath,
        ['--import', './test/worker-fixtures/lifecycle.mjs', 'dist/main.js'],
        {
          env: {
            ...process.env,
            CREWAID_EDITION: 'selfhosted',
            CREWAID_PROCESS_ROLE: 'combined',
            SKILL_COMPILE_WORKER: 'true',
            CREWAID_WORKER_GROUPS: '',
            PORT: String(port),
            ARTIFACT_DIR: process.env.ARTIFACT_DIR || '/tmp',
            ARTIFACT_SHARED_FS: 'true',
            CREWAID_BULL_PREFIX: prefix,
            CREWAID_REDIS_BUS_PREFIX: prefix,
            LOG_LEVEL: 'error',
            WORKER_SHUTDOWN_TIMEOUT_MS: '8000',
            TEST_MODE: 'graceful',
            TEST_WORK_MS: '1500',
          },
        },
      );
      const done = once(child, 'exit');
      let log = '';
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (data) => {
          log += data;
        });
      }
      const status = () =>
        fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) }).then(
          (response) => response.status,
          () => 'refused' as const,
        );
      try {
        await vi.waitFor(async () => expect(await status(), log).toBe(200), {
          timeout: 9000,
          interval: 50,
        });
        await queue.add('compile', { recordingId: 'first' });
        await vi.waitFor(() => expect(log).toContain('fixture/started-first'), {
          timeout: 5000,
          interval: 10,
        });
        child.kill('SIGTERM');
        await vi.waitFor(() => expect(log).toContain('fixture/pause-skill.compile-true'), {
          timeout: 500,
          interval: 10,
        });
        expect(log).not.toContain('fixture/wrote');
        expect(await status(), log).toBe(200);
        expect(log).not.toContain('fixture/wrote');

        expect(await done, log).toEqual([0, null]);
        expect(log).toMatch(/fixture\/wrote[\s\S]*fixture\/destroy/);
        expect(await status()).toBe('refused');
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        await queue.obliterate({ force: true });
        await queue.close();
      }
    }, 30000);

    it('drains cleanly and exits 0 promptly after a job loses its Redis key and lock before process returns', async () => {
      const prefix = randomUUID();
      const redisUrl = process.env.REDIS_URL!;
      const options = { connection: workerRedisConnection(redisUrl), prefix };
      const queue = new Queue('skill.compile', options);
      const redis = new Redis(redisUrl);
      const active = await queue.add('compile', { recordingId: 'first' });
      const child = spawn(
        process.execPath,
        ['--import', './test/worker-fixtures/lifecycle.mjs', 'dist/worker.js'],
        {
          env: {
            ...process.env,
            CREWAID_EDITION: 'selfhosted',
            CREWAID_PROCESS_ROLE: 'worker',
            SKILL_COMPILE_WORKER: 'true',
            CREWAID_WORKER_GROUPS: 'skills',
            ARTIFACT_DIR: process.env.ARTIFACT_DIR || '/tmp',
            ARTIFACT_SHARED_FS: 'true',
            CREWAID_BULL_PREFIX: prefix,
            CREWAID_REDIS_BUS_PREFIX: prefix,
            LOG_LEVEL: 'error',
            WORKER_SHUTDOWN_TIMEOUT_MS: '3000',
            TEST_MODE: 'graceful',
          },
        },
      );
      const done = once(child, 'exit');
      let log = '';
      child.stdout.on('data', (data) => {
        log += data;
      });
      child.stderr.on('data', (data) => {
        log += data;
      });
      try {
        await vi.waitFor(() => expect(log).toContain('fixture/started-first'), {
          timeout: 9000,
          interval: 10,
        });
        // Remove the job hash and lock before process() returns so BullMQ's
        // moveToCompleted fails without emitting 'completed' or 'failed'.
        await redis.del(queue.toKey(active.id!), queue.toKey(active.id! + ':lock'));
        await vi.waitFor(
          () => {
            expect(log).toContain('fixture/wrote');
            expect(log).toMatch(/Missing (key|lock) for job/);
          },
          { timeout: 5000, interval: 20 },
        );
        const start = Date.now();
        child.kill('SIGTERM');
        const result = await done;
        expect(result, log).toEqual([0, null]);
        expect(Date.now() - start).toBeLessThan(2000);
        expect(log).toContain('fixture/destroy');
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        redis.disconnect();
        await queue.obliterate({ force: true });
        await queue.close();
      }
    }, 20000);

    it('drains combined mode promptly with an open SSE chat stream on SIGTERM', async () => {
      const prefix = randomUUID();
      const port = await allocatePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const keyring =
        process.env['CREWAID_CREDENTIAL_KEYRING'] || JSON.stringify({ 1: '7'.repeat(64) });
      const prisma = new PrismaService();
      await prisma.$connect();
      const proc = spawnCompiledProcess(
        'dist/main.js',
        {
          ...minimalHostEnv(),
          NODE_ENV: 'test',
          LOG_LEVEL: 'error',
          CREWAID_EDITION: 'selfhosted',
          CREWAID_PROCESS_ROLE: 'combined',
          CREWAID_DISABLED_WORKER_GROUPS: 'skills',
          CREWAID_WORKER_GROUPS: '',
          DATABASE_URL: process.env.DATABASE_URL!,
          REDIS_URL: process.env.REDIS_URL!,
          CREWAID_BULL_PREFIX: prefix,
          CREWAID_REDIS_BUS_PREFIX: prefix,
          CREWAID_CREDENTIAL_KEYRING: keyring,
          CREWAID_CREDENTIAL_KEY_ACTIVE: '1',
          ARTIFACT_DIR: process.env.ARTIFACT_DIR || '/tmp',
          ARTIFACT_SHARED_FS: 'true',
          PORT: String(port),
          BETTER_AUTH_SECRET: 'combined-sse-shutdown-test-secret-000000',
          BETTER_AUTH_URL: baseUrl,
          SKILL_COMPILE_WORKER: 'false',
          BOT_MESSAGE_WORKER: 'false',
          ROUTINE_WORKER: 'false',
          TELEGRAM_WORKER: 'false',
          PROACTIVE_SWEEP_INTERVAL_MS: '0',
          SANDBOX_PROVIDER: 'docker',
          SANDBOX_SUPERVISOR_URL: 'http://127.0.0.1:1',
          SANDBOX_SUPERVISOR_SECRET: 'combined-sse-supervisor-secret-000000',
          SANDBOX_RECONCILE_ON_BOOT: 'false',
          SANDBOX_IDLE_STOP_MS: '0',
          SANDBOX_HEALTH_INTERVAL_MS: '0',
          SANDBOX_MAX_RUNNING: '1000000',
          ARTIFACT_REAP_INTERVAL_MS: '0',
          ARTIFACT_REAP_ON_BOOT: 'false',
          ACCOUNT_CLEANUP_INTERVAL_MS: '0',
          RATE_LIMIT_PER_MINUTE: '0',
          WORKER_SHUTDOWN_TIMEOUT_MS: '4000',
        },
        { preload: null },
      );
      let userId: string | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        await waitForHttpHealth(baseUrl, proc);
        const owner = await signIn(prisma, { label: 'combined_sse_shutdown' });
        userId = owner.userId;
        const bot = await prisma.bot.create({
          data: {
            userId: owner.userId,
            name: `sse-shutdown-${prefix.slice(0, 8)}`,
            role: 'fixture',
            avatarColor: '#8B6F47',
            systemPrompt: '',
          },
        });
        const thread = await prisma.conversation.create({ data: { botId: bot.id } });
        const triggerMessageId = await userMessage(prisma, bot.id, thread.id, 'hello');
        const claim = await new RunLeaseService(prisma).claim({
          userId: owner.userId,
          botId: bot.id,
          threadId: thread.id,
          runId: randomUUID(),
          triggerMessageId,
        });
        if (claim.kind !== 'claimed') throw new Error('expected claimed run lease');
        const log = createRunEventLog(
          prisma,
          { userId: owner.userId, botId: bot.id, threadId: thread.id, runId: claim.lease.runId },
          { wakeups: new RunEventWakeups(), writer: claim.lease },
        );
        await log.append([
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: 'm1',
            delta: 'stream-open-before-sigterm',
            timestamp: Date.now(),
          },
        ]);

        const response = await fetch(
          `${baseUrl}/api/v1/bots/${bot.id}/chat?runId=${claim.lease.runId}`,
          { headers: owner.headers },
        );
        expect(response.status).toBe(200);
        reader = response.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain('stream-open-before-sigterm');

        const start = Date.now();
        proc.child.kill('SIGTERM');
        const result = await proc.exit;
        expect(result, proc.logs()).toEqual([0, null]);
        expect(Date.now() - start).toBeLessThan(3000);
      } finally {
        await reader?.cancel().catch(() => undefined);
        await proc.killNow();
        if (userId) await signOutAndDelete(prisma, userId).catch(() => undefined);
        await prisma.$disconnect().catch(() => undefined);
      }
    }, 30000);
  },
);
