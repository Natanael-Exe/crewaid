import { entryTests } from '../worker-fixtures/entry.js';

import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { expect, it } from 'vitest';
import {
  cleanupRedisPrefix,
  minimalHostEnv,
  spawnCompiledProcess,
  waitForNewWorkerHeartbeat,
} from '../worker-fixtures/wave1a-harness.js';

entryTests('dist/ee/', 'cloud');

it.skipIf(!process.env.REDIS_URL || !process.env.DATABASE_URL)(
  'boots production cloud ops without billing or model credentials',
  async () => {
    const prefix = 'cloud-ops-' + randomUUID();
    const redis = new Redis(process.env.REDIS_URL!);
    const proc = spawnCompiledProcess(
      'dist/ee/worker.js',
      {
        ...minimalHostEnv(),
        NODE_ENV: 'production',
        LOG_LEVEL: 'error',
        CREWAID_EDITION: 'cloud',
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'artifacts,work',
        CREWAID_REDIS_BUS_PREFIX: prefix,
        CREWAID_BULL_PREFIX: prefix,
        DATABASE_URL: process.env.DATABASE_URL,
        REDIS_URL: process.env.REDIS_URL,
        CREWAID_CREDENTIAL_KEYRING: JSON.stringify({ 1: '7'.repeat(64) }),
        ARTIFACT_R2_ACCOUNT_ID: 'fixture',
        ARTIFACT_R2_ACCESS_KEY_ID: 'fixture',
        ARTIFACT_R2_SECRET_ACCESS_KEY: 'fixture',
        ARTIFACT_R2_BUCKET: 'fixture',
      },
      { preload: './test/worker-fixtures/boundary.mjs' },
    );
    try {
      await waitForNewWorkerHeartbeat(redis, prefix, new Set(), proc);
      expect(await proc.stopGracefully(), proc.logs()).toEqual([0, null]);
    } finally {
      await proc.killNow();
      await cleanupRedisPrefix(redis, prefix);
      redis.disconnect();
    }
  },
  20000,
);
