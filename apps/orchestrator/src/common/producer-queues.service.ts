import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';

import type { ProcessPolicy } from './process-policy.js';
import { producerRedisConnection } from './queue-config.js';

const READINESS_MS = 1_000;
const RESPONSE_MS = 1_000;

export class QueueNotReadyError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`Queue ${name} is not ready. No operation was sent.`, ...(options ? [options] : []));
    this.name = 'QueueNotReadyError';
  }
}

export class QueueOutcomeUnknownError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(
      `Queue ${name} did not acknowledge the operation. Its outcome is unknown.`,
      ...(options ? [options] : []),
    );
    this.name = 'QueueOutcomeUnknownError';
  }
}

class QueueDeadlineError extends Error {
  constructor() {
    super('Queue operation exceeded its deadline.');
    this.name = 'QueueDeadlineError';
  }
}

const BULLMQ_PRE_SEND_VALIDATION_RE =
  /^(?:Custom Id cannot|JobId cannot|End date must be|Priority should|Jitter should|Deduplication |Debounce option|The following options cannot be used together|The size of job )/;

function isOfflineQueueError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('enableOfflineQueue');
}

function isRedisReplyError(error: unknown): boolean {
  return error instanceof Error && error.name === 'ReplyError';
}

function isPreSendClientValidationError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    error instanceof RangeError ||
    (error instanceof Error && BULLMQ_PRE_SEND_VALIDATION_RE.test(error.message))
  );
}

/** Credential-safe summary for logs: only error name and optional syscall code. */
function describeErrorKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = 'code' in error && typeof error.code === 'string' ? `:${error.code}` : '';
  return `${error.name}${code}`;
}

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
  private closed = false;

  constructor(private readonly policy: ProcessPolicy) {}

  private queue(name: string): Queue {
    if (this.closed) throw new QueueNotReadyError(name);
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
      try {
        await queue.getBackend().close(true);
      } finally {
        await queue.close().catch(() => undefined);
      }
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
      if (this.closed || status === 'end' || queue.closing !== undefined) {
        await this.close(queue).catch(() => undefined);
        throw new QueueNotReadyError(name);
      }
      if (status !== 'ready') throw new QueueNotReadyError(name);
    } catch (error) {
      if (error instanceof QueueNotReadyError) throw error;
      // A failed initialization is cached by BullMQ. Let the next request
      // create a fresh client rather than reusing a rejected or hung one.
      if (queue) {
        await this.close(queue).catch(() => undefined);
      }
      this.logger.warn(
        `Queue ${name} did not become ready before send (${describeErrorKind(error)})`,
      );
      throw new QueueNotReadyError(name, { cause: error });
    }
    // Never race readiness.then(operation) against the deadline. It would
    // publish a timed-out request as soon as Redis came back.
    try {
      return await bounded(operation(queue), RESPONSE_MS);
    } catch (error) {
      if (error instanceof QueueNotReadyError) throw error;
      // The socket dropped between the readiness check and write: ioredis
      // refused locally without writing to Redis.
      if (isOfflineQueueError(error)) {
        this.logger.warn(
          `Queue ${name} rejected before send (${describeErrorKind(error)})`,
        );
        throw new QueueNotReadyError(name, { cause: error });
      }
      // Definite Redis rejections (OOM, READONLY, NOPERM, WRONGTYPE, ERR) and
      // client-side validation errors prove nothing was written; surface them
      // so callers settle durable rows FAILED instead of leaving them stranded.
      if (isRedisReplyError(error) || isPreSendClientValidationError(error)) {
        throw error;
      }
      // Replies are ordered on each connection. Don't let the next request's
      // reply be consumed by an earlier command that never got one.
      if (error instanceof QueueDeadlineError) {
        await this.close(queue).catch(() => undefined);
      }
      this.logger.warn(
        `Queue ${name} outcome unknown after dispatch (${describeErrorKind(error)})`,
      );
      // A timeout or socket drop cannot revoke a write. Only the caller knows
      // whether the durable intent and its job ID allow reconciliation.
      throw new QueueOutcomeUnknownError(name, { cause: error });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.closed = true;
    const inFlight = [...this.closing];
    const tasks: Array<{ readonly label: string; readonly promise: Promise<void> }> = [
      ...inFlight.map((promise) => ({ label: 'in-flight', promise })),
      ...[...this.queues.values()].map((queue) => ({
        label: queue.name,
        promise: this.close(queue),
      })),
    ];
    const results = await Promise.allSettled(tasks.map((task) => task.promise));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        const label = tasks[index]?.label ?? 'unknown';
        this.logger.warn(
          `Failed to close producer queue ${label} (${describeErrorKind(result.reason)})`,
        );
      }
    }
  }
}
