import 'reflect-metadata';
import { isWorkerHealthy } from '../src/worker-health.js';
import { randomUUID } from 'node:crypto';
import { BullRegistrar, getQueueToken, WorkerHost } from '@nestjs/bullmq';
import { ModulesContainer, NestFactory } from '@nestjs/core';
import { expect, it } from 'vitest';
import { resolveProcessPolicy } from '../src/common/process-policy.js';
import { WorkerModule } from '../src/worker/worker.module.js';
import { entryTests } from './worker-fixtures/entry.js';

entryTests('dist/', 'selfhosted');

it.skipIf(!process.env.REDIS_URL || !process.env.DATABASE_URL).each([
  ['skills', ['skill.compile', 'skill.revise'], 2],
  ['artifacts,work', ['artifact.reap', 'task.series'], 2],
  ['memory', ['memory.capture', 'memory.dream', 'memory.reflect'], 3],
] as const)(
  'binds only the selected %s processors and a single registrar',
  async (groups, queues, expectedWorkers) => {
    const policy = resolveProcessPolicy({
      ...process.env,
      CREWAID_PROCESS_ROLE: 'worker',
      CREWAID_WORKER_GROUPS: groups,
      CREWAID_BULL_PREFIX: randomUUID(),
    });
    const app = await NestFactory.createApplicationContext(WorkerModule.forPolicy(policy), {
      logger: false,
      abortOnError: false,
    });
    try {
      const modules = [...app.get(ModulesContainer).values()];
      expect(modules.flatMap((m) => [...m.controllers.keys()])).toEqual([]);
      expect(modules.filter((m) => m.providers.has(BullRegistrar))).toHaveLength(1);
      const providers = modules.flatMap((m) => [...m.providers.values()]);
      expect(providers.filter((p) => p.instance instanceof WorkerHost)).toHaveLength(
        expectedWorkers,
      );
      const names = providers.map((p) => p.name);
      for (const name of [
        'SkillJobReconciler',
        'MemoryJobReconciler',
        'TaskSeriesReconciler',
        'ArtifactReapScheduler',
        'TaskStartService',
        'TanStackTurns',
        'ChatSendService',
        'AuthService',
        'SandboxService',
      ]) {
        expect(names).not.toContain(name);
      }
      for (const name of queues)
        expect(app.get(getQueueToken(name)).opts.prefix).toBe(policy.bullPrefix);
    } finally {
      await app.close();
    }
  },
);

it('requires a recent heartbeat, Redis connectivity and open admission', () => {
  const ready = { timestamp: 1000, redisConnected: true, draining: false };
  expect(isWorkerHealthy(ready, 25999)).toBe(true);
  expect(isWorkerHealthy(ready, 26000)).toBe(false);
  expect(isWorkerHealthy(ready, 999)).toBe(false);
  expect(isWorkerHealthy({ ...ready, draining: true }, 1001)).toBe(false);
  expect(isWorkerHealthy({ ...ready, redisConnected: false }, 1001)).toBe(false);
  expect(isWorkerHealthy({}, 1001)).toBe(false);
});
