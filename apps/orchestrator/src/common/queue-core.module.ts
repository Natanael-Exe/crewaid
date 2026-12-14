import { BullModule } from '@nestjs/bullmq';
import { Module, type DynamicModule, type InjectionToken, type Provider } from '@nestjs/common';

import { resolveProcessPolicy, type ProcessPolicy } from './process-policy.js';
import { ProducerQueuesService } from './producer-queues.service.js';
import { WorkerDrainService } from './worker-drain.service.js';
import { workerRedisConnection } from './queue-config.js';

export const PROCESS_POLICY = Symbol('PROCESS_POLICY');

/** Features can be imported from several paths. Only the application root chooses a policy. */
@Module({})
export class QueueCoreModule {
  static forPolicy(policy: ProcessPolicy = resolveProcessPolicy()): DynamicModule {
    // Telegram owns its own client outside Nest's BullMQ integration.
    const nestConsumers = [...policy.consumerGroups].some((group) => group !== 'telegram');
    return {
      module: QueueCoreModule,
      global: true,
      imports:
        policy.redisUrl !== null && nestConsumers
          ? [
              BullModule.forRoot({
                connection: workerRedisConnection(policy.redisUrl),
                prefix: policy.bullPrefix,
                extraOptions: { manualRegistration: true },
              }),
            ]
          : [],
      providers: [
        WorkerDrainService,
        { provide: PROCESS_POLICY, useValue: policy },
        {
          provide: ProducerQueuesService,
          inject: [PROCESS_POLICY],
          useFactory: (resolved: ProcessPolicy) => new ProducerQueuesService(resolved),
        },
      ],
      exports: [PROCESS_POLICY, ProducerQueuesService, WorkerDrainService],
    };
  }
}

/** A producer remains available when the corresponding consumer runs elsewhere. */
export function queuePort<T>(
  provide: InjectionToken,
  Adapter: new (queues: ProducerQueuesService) => T,
  fallback: T,
): Provider {
  return {
    provide,
    inject: [PROCESS_POLICY, ProducerQueuesService],
    useFactory: (policy: ProcessPolicy, queues: ProducerQueuesService) =>
      policy.redisUrl === null ? fallback : new Adapter(queues),
  };
}
