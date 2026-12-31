import type { DynamicModule, INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ProcessPolicy } from '../common/process-policy.js';
import { installWorkerShutdown, startConsumers } from '../common/worker-shutdown.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { WorkerHealthService } from './worker-health.service.js';

export interface WorkerHandle {
  readonly app: INestApplicationContext;
  readonly shutdown: () => Promise<number>;
}

export async function bootstrapWorker(
  rootModule: DynamicModule,
  policy: ProcessPolicy,
): Promise<WorkerHandle> {
  if (policy.role !== 'worker') throw new Error('CREWAID_PROCESS_ROLE=worker is required');
  const app = await NestFactory.createApplicationContext(rootModule, { bufferLogs: true });
  app.useLogger(app.get(StructuredLogger));
  const health = app.get(WorkerHealthService);
  const shutdown = installWorkerShutdown(app, policy, {
    stopAdmission: () => health.markDraining(),
  });
  try {
    await startConsumers(app, policy);
    await health.start();
  } catch (error) {
    await shutdown();
    throw error;
  }
  return { app, shutdown };
}
