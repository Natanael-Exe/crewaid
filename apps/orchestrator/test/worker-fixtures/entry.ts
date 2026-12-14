import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { expect, it, vi } from 'vitest';

export function entryTests(directory: string, edition: string) {
  const worker = directory + 'worker.js';
  const env = {
    ...process.env,
    CREWAID_EDITION: edition,
    CREWAID_PROCESS_ROLE: 'worker',
    CREWAID_WORKER_GROUPS: 'skills',
    ARTIFACT_SHARED_FS: 'true',
    ARTIFACT_DIR: process.env.ARTIFACT_DIR || '/tmp',
    BETTER_AUTH_SECRET: '',
    BETTER_AUTH_URL: '',
    LOG_LEVEL: 'error',
    CREWAID_BULL_PREFIX: randomUUID(),
    CREWAID_REDIS_BUS_PREFIX: randomUUID(),
  };

  it('rejects a mismatched role and edition before initializing dependencies', () => {
    for (const [entry, variables, error] of [
      [worker, { CREWAID_PROCESS_ROLE: '', CREWAID_WORKER_GROUPS: '' }, 'CREWAID_PROCESS_ROLE'],
      [directory + 'main.js', {}, 'CREWAID_PROCESS_ROLE'],
      ...[worker, directory + 'main.js'].map(
        (entry) =>
          [
            entry,
            { CREWAID_EDITION: edition === 'cloud' ? 'selfhosted' : 'cloud' },
            'CREWAID_EDITION',
          ] as const,
      ),
    ] as const) {
      const result = spawnSync(process.execPath, [entry], {
        encoding: 'utf8',
        env: { ...env, ...variables },
        timeout: 4000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
    }
  }, 15000);

  it.skipIf(!env.DATABASE_URL || !env.REDIS_URL)(
    'boots the compiled worker without HTTP or maintenance, publishes health and drains',
    async () => {
      const redis = new Redis(env.REDIS_URL!);
      const child = spawn(
        process.execPath,
        ['--import', './test/worker-fixtures/boundary.mjs', worker],
        { env },
      );
      const done = once(child, 'exit');
      let errors = '';
      child.stderr.on('data', (data) => {
        errors += data;
      });
      child.stdout.resume();
      try {
        const file = () => JSON.parse(readFileSync('/tmp/crewaid-worker-ready.json', 'utf8'));
        const probe = () => spawnSync(process.execPath, ['dist/worker-health.js']).status;
        await vi.waitFor(
          async () => {
            expect(child.exitCode, errors).toBeNull();
            const state = file();
            expect(state).toMatchObject({ draining: false, redisConnected: true });
            const key = env.CREWAID_REDIS_BUS_PREFIX + ':worker:heartbeat:' + state.instanceId;
            expect(await redis.ttl(key)).toBeGreaterThan(20);
            expect(probe()).toBe(0);
          },
          { timeout: 7000 },
        );
        child.kill('SIGTERM');
        expect(await done, errors).toEqual([0, null]);
        expect(file().draining).toBe(true);
        expect(probe()).toBe(1);
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        redis.disconnect();
      }
    },
    15000,
  );
}
