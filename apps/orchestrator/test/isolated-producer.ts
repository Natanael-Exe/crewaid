import type { Queue } from 'bullmq';
import type { ProducerQueues } from '../src/common/producer-queues.service.js';

/** Adapter suites supply their own isolated queue, often with a matching clock or worker. */
export function isolatedProducer(queue: Queue): ProducerQueues {
  return { withReadyQueue: (_name, operation) => operation(queue) };
}
