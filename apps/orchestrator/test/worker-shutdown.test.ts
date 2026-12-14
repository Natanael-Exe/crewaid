import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Queue, WaitingError, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { workerRedisConnection } from '../src/common/queue-config.js';
import { WorkerDrainService } from '../src/common/worker-drain.service.js';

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
  },
);
