import type { MemoryJobKind } from '@prisma/client';
import type { ProducerQueues } from '../common/producer-queues.service.js';

export const MEMORY_CAPTURE_JOB = 'memory.capture' as const;
export const MEMORY_DREAM_JOB = 'memory.dream' as const;
export const MEMORY_REFLECT_JOB = 'memory.reflect' as const;

export const MEMORY_JOB_QUEUE = 'MEMORY_JOB_QUEUE' as const;
/** True when BullMQ + `MemoryJobReconciler` manage memory jobs instead of local `setInterval`. */
export const MEMORY_ON_QUEUE = 'MEMORY_ON_QUEUE' as const;

export type MemoryQueueName =
  typeof MEMORY_CAPTURE_JOB | typeof MEMORY_DREAM_JOB | typeof MEMORY_REFLECT_JOB;

export function memoryQueueNameOf(kind: MemoryJobKind): MemoryQueueName {
  switch (kind) {
    case 'CAPTURE':
      return MEMORY_CAPTURE_JOB;
    case 'DREAM':
      return MEMORY_DREAM_JOB;
    case 'REFLECT':
      return MEMORY_REFLECT_JOB;
  }
}

export interface MemoryJobQueue {
  readonly enqueue: (
    jobId: string,
    kind: MemoryJobKind,
    options?: { readonly delayMs?: number | undefined },
  ) => Promise<void>;
}

/**
 * Separate bounded queues per job kind (`memory.capture`, `memory.dream`, `memory.reflect`)
 * so nightly dreaming can never starve interactive delta capture. Redis carries only
 * `{ jobId }`; all scope and input state lives in Postgres.
 */
export class BullMemoryJobQueue implements MemoryJobQueue {
  constructor(private readonly queues: ProducerQueues) {}

  enqueue: MemoryJobQueue['enqueue'] = async (jobId, kind, options) => {
    const queueName = memoryQueueNameOf(kind);
    const delay =
      options?.delayMs !== undefined && options.delayMs > 0
        ? Math.floor(options.delayMs)
        : undefined;
    await this.queues.withReadyQueue(queueName, (queue) =>
      queue.add(
        queueName,
        { jobId },
        {
          jobId,
          ...(delay === undefined ? {} : { delay }),
          removeOnComplete: true,
          removeOnFail: true,
        },
      ),
    );
  };
}
