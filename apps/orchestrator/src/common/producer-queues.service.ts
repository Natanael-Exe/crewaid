import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';

import type { ProcessPolicy } from './process-policy.js';
import { producerRedisConnection } from './queue-config.js';

const READINESS_MS = 1_000;
const RESPONSE_MS = 1_000;

export class QueueNotReadyError extends Error {
  constructor(name: string) {
    super(`Queue ${name} is not ready. No operation was sent.`);
  }
}

export class QueueOutcomeUnknownError extends Error {
  constructor(name: string) {
    super(`Queue ${name} did not acknowledge the operation. Its outcome is unknown.`);
  }
}

class QueueDeadlineError extends Error {}

async function bounded<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new QueueDeadlineError()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type ProducerQueues = Pick<ProducerQueuesService, 'withReadyQueue'>;

export class ProducerQueuesService implements OnApplicationShutdown {
  private readonly logger = new Logger(ProducerQueuesService.name);
  private readonly queues = new Map<string, Queue>();
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly policy: ProcessPolicy) {}

  private queue(name: string): Queue {
    const cached = this.queues.get(name);
    if (cached) return cached;
    if (this.policy.redisUrl === null) throw new QueueNotReadyError(name);
    const queue = new Queue(name, {
      connection: producerRedisConnection(this.policy.redisUrl),
      prefix: this.policy.bullPrefix,
    });
    // Connection errors may contain Redis credentials. Only log the internal queue name.
    queue.on('error', () => this.logger.warn(`Producer connection error on ${name}`));
    this.queues.set(name, queue);
    return queue;
  }

  private async close(queue: Queue): Promise<void> {
    if (this.queues.get(queue.name) !== queue) return;
    this.queues.delete(queue.name);
    // A reconnecting producer cannot buffer QUIT. Close its owned Redis socket
    // directly before letting Queue finish its own shutdown bookkeeping.
    const pending = (async () => {
      await queue.getBackend().close(true);
      await queue.close();
    })();
    this.closing.add(pending);
    try {
      await pending;
    } finally {
      this.closing.delete(pending);
    }
  }

  async withReadyQueue<T>(name: string, operation: (queue: Queue) => Promise<T>): Promise<T> {
    let queue: Queue | undefined;
    try {
      queue = this.queue(name);
      await bounded(queue.waitUntilReady(), READINESS_MS);
      // BullMQ 6 caches initialization. During a later reconnect that promise
      // stays resolved even though ioredis cannot send a new command.
      const status = (await queue.getBackend().client).status;
      if (status === 'end' || queue.closing !== undefined) {
        await this.close(queue).catch(() => undefined);
        throw new QueueNotReadyError(name);
      }
      if (status !== 'ready') throw new QueueNotReadyError(name);
    } catch (error) {
      // A failed initialization is cached by BullMQ. Let the next request
      // create a fresh client rather than reusing a rejected or hung one.
      if (queue && !(error instanceof QueueNotReadyError)) {
        await this.close(queue).catch(() => undefined);
      }
      throw new QueueNotReadyError(name);
    }
    // Never race readiness.then(operation) against the deadline. It would
    // publish a timed-out request as soon as Redis came back.
    try {
      return await bounded(operation(queue), RESPONSE_MS);
    } catch (error) {
      // Replies are ordered on each connection. Don't let the next request's
      // reply be consumed by an earlier command that never got one.
      if (error instanceof QueueDeadlineError) {
        await this.close(queue).catch(() => undefined);
      }
      // A timeout cannot revoke a write. Only the caller knows whether the
      // durable intent and its job ID allow reconciliation.
      throw new QueueOutcomeUnknownError(name);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([
      ...[...this.queues.values()].map((queue) => this.close(queue)),
      ...this.closing,
    ]);
  }
}
