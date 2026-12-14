import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { Redis } from 'ioredis';
import type { ProcessPolicy } from './process-policy.js';
import { PROCESS_POLICY } from './queue-core.module.js';
import {
  RedisBusReplyEnvelopeSchema,
  RedisBusRequestEnvelopeSchema,
  redisBusChannel,
  redisBusReplyChannel,
} from './redis-bus.protocol.js';

const DEFAULT_BUS_PREFIX = 'crewaid';
const CONNECT_WAIT_MS = 1_500;
const CLOSE_QUIT_TIMEOUT_MS = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

export class RedisBusTimeoutError extends Error {
  constructor(channel: string, timeoutMs: number) {
    super(`Redis bus request on ${channel} timed out after ${String(timeoutMs)}ms`);
    this.name = 'RedisBusTimeoutError';
  }
}

export interface RedisBusRequestOptions<T> {
  readonly timeoutMs?: number;
  readonly parse?: (raw: unknown) => T;
}

export type RedisBusResponder = (
  payload: unknown,
  meta: { readonly correlationId: string; readonly fromInstanceId: string },
) => unknown;

type PendingRequest = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly parse: ((raw: unknown) => unknown) | undefined;
};

async function closeClient(client: Redis): Promise<void> {
  if (client.status === 'end') return;
  if (client.status !== 'ready') {
    client.disconnect(false);
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.quit().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_QUIT_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    client.disconnect(false);
  }
}

/**
 * Shared Redis Pub/Sub cross-process event bus (`CREWAID_REDIS_BUS_PREFIX`).
 *
 * Uses two dedicated `ioredis` connections (`pub` and `sub`) because a Redis
 * client in subscriber mode cannot issue `PUBLISH`. Defaults cleanly to a
 * zero-socket no-op when `PROCESS_POLICY` is absent or `policy.redisUrl === null`.
 */
@Injectable()
export class RedisBusService implements OnModuleInit, OnApplicationShutdown {
  readonly instanceId: string = randomUUID();
  readonly prefix: string;

  private readonly logger = new Logger(RedisBusService.name);
  private readonly replyChannel: string;
  private readonly handlers = new Map<string, Set<(raw: string) => void>>();
  private readonly pendingSubscribes = new Set<Promise<void>>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private pub?: Redis;
  private sub?: Redis;
  private closed = false;

  constructor(@Optional() @Inject(PROCESS_POLICY) private readonly policy?: ProcessPolicy) {
    this.prefix = policy?.redisBusPrefix ?? DEFAULT_BUS_PREFIX;
    this.replyChannel = redisBusReplyChannel(this.prefix, this.instanceId);
  }

  isConnected(): boolean {
    return !this.closed && this.pub?.status === 'ready' && this.sub?.status === 'ready';
  }

  async onModuleInit(): Promise<void> {
    if (this.pub || this.closed || !this.policy?.redisUrl) return;
    // Pub/Sub is best effort. Never replay stale notifications after reconnect.
    const options = {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      autoResubscribe: false,
      commandTimeout: CONNECT_WAIT_MS,
    };
    const pub = new Redis(this.policy.redisUrl, options);
    const sub = new Redis(this.policy.redisUrl, options);
    this.pub = pub;
    this.sub = sub;
    // Redis connection errors and handler exceptions can contain credentials.
    pub.on('error', () => this.logger.warn('Redis bus publisher connection error'));
    sub.on('error', () => this.logger.warn('Redis bus subscriber connection error'));
    sub.on('message', (channel: string, raw: string) => {
      for (const listener of this.handlers.get(channel) ?? []) {
        try {
          listener(raw);
        } catch {
          this.logger.warn('Redis bus subscriber handler failed');
        }
      }
    });
    this.subscribe(this.replyChannel, (raw) => this.handleReply(raw));
    // Rebuild from the current subscriptions, including any changes made offline.
    sub.on('ready', () => this.trackSubscribe([...this.handlers.keys()]));

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(
          [pub, sub].map((client) => new Promise<void>((resolve) => client.once('ready', resolve))),
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CONNECT_WAIT_MS);
          timer.unref();
        }),
      ]);
      await this.whenSubscribed();
    } finally {
      clearTimeout(timer);
    }
  }

  private trackSubscribe(channels: string[]): void {
    if (this.closed || this.sub?.status !== 'ready' || !channels.length) return;
    const pending = this.sub
      .subscribe(...channels)
      .then(() => undefined)
      .catch(() => {
        if (!this.closed) this.logger.warn('Redis bus subscription failed');
      })
      .finally(() => this.pendingSubscribes.delete(pending));
    this.pendingSubscribes.add(pending);
  }

  async whenSubscribed(): Promise<void> {
    await Promise.all(this.pendingSubscribes);
  }

  /** The publisher has offline replay disabled and a bounded command timeout. */
  async heartbeat(payload: string): Promise<boolean> {
    if (!this.pub || !this.isConnected()) return false;
    try {
      await this.pub.set(`${this.prefix}:worker:heartbeat:${this.instanceId}`, payload, 'EX', 30);
      return true;
    } catch {
      this.logger.warn('Worker heartbeat failed');
      return false;
    }
  }

  async publish(channel: string, payload: unknown): Promise<void> {
    if (this.closed || this.pub?.status !== 'ready') return;
    try {
      const serialized = JSON.stringify(payload);
      if (serialized !== undefined) {
        await this.pub.publish(redisBusChannel(this.prefix, channel), serialized);
      }
    } catch {
      this.logger.warn('Redis bus publish failed');
    }
  }

  subscribe(channel: string, handler: (raw: string) => void): () => void {
    if (!this.policy?.redisUrl || this.closed) return () => undefined;
    const qualified = redisBusChannel(this.prefix, channel);
    const handlers = this.handlers.get(qualified) ?? new Set<(raw: string) => void>();
    handlers.add(handler);
    if (!this.handlers.has(qualified)) {
      this.handlers.set(qualified, handlers);
      this.trackSubscribe([qualified]);
    }
    return () => {
      if (!handlers.delete(handler) || handlers.size > 0 || this.closed) return;
      this.handlers.delete(qualified);
      if (this.sub?.status === 'ready') {
        void this.sub
          .unsubscribe(qualified)
          .catch(() => this.logger.warn('Redis bus unsubscribe failed'));
      }
    };
  }

  async request<T>(
    channel: string,
    payload: unknown,
    options?: RedisBusRequestOptions<T>,
  ): Promise<T | null> {
    const pub = this.pub;
    if (!pub || !this.isConnected()) return null;
    await this.whenSubscribed();
    if (!this.isConnected()) return null;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const correlationId = randomUUID();
    const serialized = JSON.stringify({
      v: 1,
      correlationId,
      replyTo: this.replyChannel,
      fromInstanceId: this.instanceId,
      payload,
    });
    // Start receiving the reply before sending. Shutdown, timeout and publish
    // failure can all occur before Redis acknowledges the command.
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(correlationId);
        reject(new RedisBusTimeoutError(channel, timeoutMs));
      }, timeoutMs);
      timer.unref();
      this.pendingRequests.set(correlationId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        parse: options?.parse,
      });
      void pub.publish(redisBusChannel(this.prefix, channel), serialized).catch(() => {
        clearTimeout(timer);
        this.pendingRequests.delete(correlationId);
        reject(new Error('Redis bus request publish failed'));
      });
    });
  }

  respond(channel: string, handler: RedisBusResponder): () => void {
    return this.subscribe(channel, (raw) => {
      void this.handleRequest(raw, handler);
    });
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Redis bus closed before reply arrived'));
    }
    this.pendingRequests.clear();
    this.handlers.clear();
    const clients = [this.sub, this.pub].filter((client) => client !== undefined);
    await Promise.all(clients.map(closeClient));
  }

  private handleReply(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = RedisBusReplyEnvelopeSchema.safeParse(json);
    if (!parsed.success) return;
    const pending = this.pendingRequests.get(parsed.data.correlationId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(parsed.data.correlationId);
    if (!parsed.data.ok) {
      pending.reject(new Error('Redis bus request failed'));
      return;
    }
    if (pending.parse !== undefined) {
      try {
        pending.resolve(pending.parse(parsed.data.payload));
      } catch (error: unknown) {
        pending.reject(
          error instanceof Error ? error : new Error('Redis bus reply validation failed'),
        );
      }
      return;
    }
    pending.resolve(parsed.data.payload);
  }

  private async handleRequest(raw: string, handler: RedisBusResponder): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = RedisBusRequestEnvelopeSchema.safeParse(json);
    if (!parsed.success) return;
    const envelope = parsed.data;
    if (envelope.replyTo !== redisBusReplyChannel(this.prefix, envelope.fromInstanceId)) {
      this.logger.warn('Redis bus refused request with invalid replyTo channel');
      return;
    }
    try {
      const result = await handler(envelope.payload, {
        correlationId: envelope.correlationId,
        fromInstanceId: envelope.fromInstanceId,
      });
      await this.publish(envelope.replyTo, {
        v: 1,
        correlationId: envelope.correlationId,
        ok: true,
        ...(result === undefined ? {} : { payload: result }),
      });
    } catch {
      await this.publish(envelope.replyTo, {
        v: 1,
        correlationId: envelope.correlationId,
        ok: false,
      });
    }
  }
}
