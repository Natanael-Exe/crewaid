import { BullRegistrar, ProcessorDecoratorService, WorkerHost } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ProcessPolicy } from './process-policy.js';
import { ProducerQueuesService } from './producer-queues.service.js';
import { RedisBusService } from './redis-bus.service.js';
import { WorkerDrainService } from './worker-drain.service.js';

function isWorkerHost(instance: unknown): instance is WorkerHost {
  return instance instanceof WorkerHost;
}

/** Called once after application init and before listening or declaring readiness. */
export async function startConsumers(
  app: INestApplicationContext,
  policy: ProcessPolicy,
): Promise<void> {
  const drain = app.get(WorkerDrainService);
  if (drain.isDraining || ![...policy.consumerGroups].some((group) => group !== 'telegram')) return;
  // Nest binds each processor at registration time. Keep the adapter local
  // to this application context so other contexts never inherit its jobs.
  app.get(ProcessorDecoratorService).decorate = (processor) => (job, token, signal) =>
    drain.process(job, token, () => processor(job, token, signal));
  app.get(BullRegistrar).register();
  const ready = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const provider of module.providers.values()) {
      const instance: unknown = provider.instance;
      if (provider.isAlias || !isWorkerHost(instance)) continue;
      const worker = instance.worker;
      drain.register(worker);
      // Combined deployments still serve HTTP while Redis reconnects.
      if (!policy.httpEnabled) ready.push(worker.waitUntilReady());
    }
  }
  await Promise.all(ready);
}

export function installWorkerShutdown(
  app: INestApplicationContext & { close(signal?: string): Promise<void> },
  policy: ProcessPolicy,
  stopAdmission: () => Promise<void> | void,
): (signal?: string) => Promise<number> {
  const drain = app.get(WorkerDrainService);
  const shutdown = (signal?: string) =>
    drain.shutdown({
      timeoutMs: policy.shutdownTimeoutMs,
      stopAdmission,
      close: () => app.close(signal),
      force: async () => {
        await Promise.allSettled([
          app.get(PrismaService).$disconnect(),
          app.get(RedisBusService).onApplicationShutdown(),
          app.get(ProducerQueuesService).onApplicationShutdown(),
        ]);
      },
    });
  const onSignal = (signal: NodeJS.Signals) => {
    if (drain.isDraining) return;
    void shutdown(signal).then(
      (code) => process.exit(code),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  return async (signal) => {
    const status = await shutdown(signal);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    return status;
  };
}
