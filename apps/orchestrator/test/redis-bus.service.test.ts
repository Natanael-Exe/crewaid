import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveProcessPolicy } from '../src/common/process-policy.js';
import { QueueCoreModule } from '../src/common/queue-core.module.js';
import { RedisBusModule } from '../src/common/redis-bus.module.js';
import {
  WORK_NUDGE_CHANNEL,
  WS_FRAME_CHANNEL,
  WorkNudgeEventSchema,
  WsFrameBridgeEventSchema,
  redisBusChannel,
} from '../src/common/redis-bus.protocol.js';
import { RedisBusService, RedisBusTimeoutError } from '../src/common/redis-bus.service.js';

const REDIS_URL = process.env['REDIS_URL'];

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function allocateClosedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('redis-bus.protocol', () => {
  it('formats prefixed channels independently from BullMQ prefixes', () => {
    expect(redisBusChannel('crewaid', WS_FRAME_CHANNEL)).toBe('crewaid:ws-frame');
    expect(redisBusChannel('custom-bus', WORK_NUDGE_CHANNEL)).toBe('custom-bus:work-nudge');
  });

  it('accepts all Wave 1A WsFrameBridgeEventSchema variants and rejects unapproved fields or frames', () => {
    const validEvents = [
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'recording.state',
        botId: 'cm_bot_1',
        ts: Date.now(),
        payload: { recordingId: 'cm_rec_1', state: 'READY' },
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'skill.compiled',
        botId: 'cm_bot_1',
        ts: Date.now(),
        payload: { recordingId: 'cm_rec_1', skillId: 'cm_skill_1' },
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'usage.notice',
        userId: 'cm_user_1',
        ts: Date.now(),
        payload: { kind: 'model', level: 80, resetsAt: '2026-12-31T00:00:00.000Z' },
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'rehydrate-message',
        botId: 'cm_bot_1',
        messageId: 'cm_msg_1',
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'rehydrate-approval',
        botId: 'cm_bot_1',
        runId: 'cm_run_1',
        toolCallId: 'cm_int_1',
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'rehydrate-settled',
        botId: 'cm_bot_1',
        threadId: 'cm_thread_1',
        runId: 'cm_run_1',
        outcome: 'completed',
        messageIds: ['cm_msg_1'],
      },
    ];

    for (const event of validEvents) {
      expect(WsFrameBridgeEventSchema.safeParse(event).success, event.kind).toBe(true);
    }

    const rejectedEvents: unknown[] = [
      // Unapproved extra fields on direct metadata envelopes or payloads
      { ...validEvents[0], userId: 'cm_attacker' },
      { ...validEvents[0], extra: 'nope' },
      {
        ...validEvents[0],
        payload: { recordingId: 'cm_rec_1', state: 'READY', error: 'unredacted vendor text' },
      },
      {
        ...validEvents[1],
        payload: { recordingId: 'cm_rec_1', skillId: 'cm_skill_1', name: 'private skill' },
      },
      { ...validEvents[2], botId: 'cm_bot_1' },
      // Sensitive plaintext smuggled into rehydration events
      { ...validEvents[3], content: 'plaintext leak' },
      { ...validEvents[4], args: { secret: 'token' } },
      { ...validEvents[5], reply: 'plaintext reply' },
      // Arbitrary ServerFrame / unapproved Wave 1A frame types
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'error',
        botId: 'cm_bot_1',
        ts: Date.now(),
        payload: { code: 'UNKNOWN', message: 'free-form detail' },
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'approval.resolved',
        botId: 'cm_bot_1',
        ts: Date.now(),
        payload: {
          botId: 'cm_bot_1',
          turnId: 'cm_run_1',
          toolCallId: 'tc_1',
          approved: false,
          reason: 'sensitive reason',
        },
      },
      {
        v: 1,
        eventId: randomUUID(),
        kind: 'frame',
        frame: {
          id: randomUUID(),
          type: 'bot.status',
          botId: 'cm_bot_1',
          ts: Date.now(),
          payload: { botId: 'cm_bot_1', status: 'IDLE' },
        },
      },
      // Wrong schema version
      { ...validEvents[0], v: 2 },
    ];

    for (const invalid of rejectedEvents) {
      expect(WsFrameBridgeEventSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates WorkNudgeEventSchema strictly', () => {
    expect(
      WorkNudgeEventSchema.safeParse({
        v: 1,
        kind: 'autostart',
        userId: 'cm_user_1',
        taskId: 'cm_task_1',
      }).success,
    ).toBe(true);
    expect(
      WorkNudgeEventSchema.safeParse({
        v: 1,
        kind: 'trigger',
        userId: 'cm_user_1',
        taskId: 'cm_task_1',
      }).success,
    ).toBe(true);
    expect(
      WorkNudgeEventSchema.safeParse({
        v: 1,
        kind: 'autostart',
        userId: 'cm_user_1',
        taskId: 'cm_task_1',
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      WorkNudgeEventSchema.safeParse({
        v: 1,
        kind: 'unknown',
        userId: 'cm_user_1',
        taskId: 'cm_task_1',
      }).success,
    ).toBe(false);
  });
});

describe('RedisBusService without Redis', () => {
  it('acts as a safe no-op when PROCESS_POLICY is absent or redisUrl is null', async () => {
    const withoutPolicy = new RedisBusService();
    await withoutPolicy.onModuleInit();
    expect(withoutPolicy.instanceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(withoutPolicy.isConnected()).toBe(false);
    const unsub1 = withoutPolicy.subscribe(WS_FRAME_CHANNEL, vi.fn());
    await expect(withoutPolicy.publish(WS_FRAME_CHANNEL, { ok: true })).resolves.toBeUndefined();
    await expect(withoutPolicy.request('rpc.ping', { ping: 1 })).resolves.toBeNull();
    unsub1();
    await withoutPolicy.onApplicationShutdown();

    const noRedisPolicy = resolveProcessPolicy({});
    const withoutRedis = new RedisBusService(noRedisPolicy);
    await withoutRedis.onModuleInit();
    expect(withoutRedis.isConnected()).toBe(false);
    const unsub2 = withoutRedis.subscribe(WS_FRAME_CHANNEL, vi.fn());
    await expect(withoutRedis.publish(WS_FRAME_CHANNEL, { ok: true })).resolves.toBeUndefined();
    await expect(withoutRedis.request('rpc.ping', { ping: 1 })).resolves.toBeNull();
    unsub2();
    await withoutRedis.onApplicationShutdown();
  });

  it('boots RedisBusModule cleanly when QueueCoreModule / PROCESS_POLICY is not imported', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [RedisBusModule],
    }).compile();
    cleanups.push(() => moduleRef.close());
    await moduleRef.init();
    const bus = moduleRef.get(RedisBusService);
    expect(bus.isConnected()).toBe(false);
    await expect(bus.publish(WS_FRAME_CHANNEL, { hello: 'world' })).resolves.toBeUndefined();
  });
});

describe.skipIf(!REDIS_URL)('RedisBusService with real Redis', () => {
  it('publishes and subscribes across instances under CREWAID_REDIS_BUS_PREFIX separately from CREWAID_BULL_PREFIX', async () => {
    const busPrefix = `bus-${randomUUID()}`;
    const otherBusPrefix = `bus-${randomUUID()}`;
    const sharedBullPrefix = `bull-${randomUUID()}`;

    const pubBus = new RedisBusService(
      resolveProcessPolicy({
        REDIS_URL,
        CREWAID_BULL_PREFIX: sharedBullPrefix,
        CREWAID_REDIS_BUS_PREFIX: busPrefix,
      }),
    );
    const subBus = new RedisBusService(
      resolveProcessPolicy({
        REDIS_URL,
        CREWAID_BULL_PREFIX: sharedBullPrefix,
        CREWAID_REDIS_BUS_PREFIX: busPrefix,
      }),
    );
    const isolatedBus = new RedisBusService(
      resolveProcessPolicy({
        REDIS_URL,
        CREWAID_BULL_PREFIX: sharedBullPrefix,
        CREWAID_REDIS_BUS_PREFIX: otherBusPrefix,
      }),
    );
    cleanups.push(() => pubBus.onApplicationShutdown());
    cleanups.push(() => subBus.onApplicationShutdown());
    cleanups.push(() => isolatedBus.onApplicationShutdown());

    const rawTap = new Redis(REDIS_URL!);
    cleanups.push(() => rawTap.quit());
    const rawMessages: Array<{ channel: string; payload: string }> = [];
    rawTap.on('message', (channel, payload) => rawMessages.push({ channel, payload }));
    await rawTap.subscribe(
      redisBusChannel(busPrefix, WS_FRAME_CHANNEL),
      redisBusChannel(sharedBullPrefix, WS_FRAME_CHANNEL),
    );

    const received: string[] = [];
    const isolatedReceived: string[] = [];
    const throwingHandler = vi.fn(() => {
      throw new Error('boom');
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const unsub1 = subBus.subscribe(WS_FRAME_CHANNEL, throwingHandler);
    const unsub2 = subBus.subscribe(WS_FRAME_CHANNEL, (raw) => received.push(raw));
    const unsubIsolated = isolatedBus.subscribe(WS_FRAME_CHANNEL, (raw) =>
      isolatedReceived.push(raw),
    );

    await Promise.all([pubBus.onModuleInit(), subBus.onModuleInit(), isolatedBus.onModuleInit()]);
    expect(pubBus.isConnected()).toBe(true);
    expect(subBus.isConnected()).toBe(true);
    expect(pubBus.instanceId).not.toBe(subBus.instanceId);

    await pubBus.publish(WS_FRAME_CHANNEL, { marker: 'first' });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(JSON.parse(received[0]!)).toEqual({ marker: 'first' });
    expect(throwingHandler).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalled();

    // Raw Redis tap proves exact `${redisBusPrefix}:ws-frame` channel and zero BullMQ prefix overlap.
    await vi.waitFor(() => expect(rawMessages).toHaveLength(1));
    expect(rawMessages[0]?.channel).toBe(`${busPrefix}:ws-frame`);
    expect(isolatedReceived).toHaveLength(0);

    // Unsubscribing stops further deliveries.
    unsub1();
    unsub2();
    unsubIsolated();
    await pubBus.publish(WS_FRAME_CHANNEL, { marker: 'second' });
    await vi.waitFor(() => expect(rawMessages).toHaveLength(2));
    expect(received).toHaveLength(1);
  });

  it('supports request/respond RPC with typed parsing, timeouts, and replyTo channel confinement', async () => {
    const busPrefix = `rpc-${randomUUID()}`;
    const policy = resolveProcessPolicy({ REDIS_URL, CREWAID_REDIS_BUS_PREFIX: busPrefix });
    const caller = new RedisBusService(policy);
    const responder = new RedisBusService(policy);
    cleanups.push(() => caller.onApplicationShutdown());
    cleanups.push(() => responder.onApplicationShutdown());

    const wsFrameTap: string[] = [];
    responder.subscribe(WS_FRAME_CHANNEL, (raw) => wsFrameTap.push(raw));
    responder.respond('rpc.echo', (payload) => {
      const value = payload as { text?: string; fail?: boolean };
      if (value.fail) throw new Error('sensitive responder traceback');
      return { echoed: value.text ?? '' };
    });

    await Promise.all([caller.onModuleInit(), responder.onModuleInit()]);

    const reply = await caller.request(
      'rpc.echo',
      { text: 'hello' },
      {
        timeoutMs: 2_000,
        parse: (raw) => {
          const obj = raw as { echoed?: unknown };
          if (typeof obj?.echoed !== 'string') throw new Error('bad reply');
          return obj.echoed;
        },
      },
    );
    expect(reply).toBe('hello');

    await expect(caller.request('rpc.echo', { fail: true }, { timeoutMs: 2_000 })).rejects.toThrow(
      /^Redis bus request failed$/,
    );

    await expect(
      caller.request('rpc.nobody', { ping: true }, { timeoutMs: 120 }),
    ).rejects.toBeInstanceOf(RedisBusTimeoutError);

    // Spoofed replyTo targeting ws-frame must be refused by respond().
    const rawPub = new Redis(REDIS_URL!);
    cleanups.push(() => rawPub.quit());
    await rawPub.publish(
      redisBusChannel(busPrefix, 'rpc.echo'),
      JSON.stringify({
        v: 1,
        correlationId: randomUUID(),
        replyTo: redisBusChannel(busPrefix, WS_FRAME_CHANNEL),
        fromInstanceId: randomUUID(),
        payload: { text: 'spoof' },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wsFrameTap).toHaveLength(0);
  });

  it('rejects outstanding requests on shutdown and does not reconnect', async () => {
    const policy = resolveProcessPolicy({ REDIS_URL, CREWAID_REDIS_BUS_PREFIX: randomUUID() });
    const bus = new RedisBusService(policy);
    cleanups.push(() => bus.onApplicationShutdown());
    const received = vi.fn();
    bus.subscribe('rpc.pending', received);
    await bus.onModuleInit();
    const rejected = expect(bus.request('rpc.pending', {})).rejects.toThrow(/closed/);
    await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
    await bus.onApplicationShutdown();
    await rejected;
    expect(bus.isConnected()).toBe(false);
    await expect(bus.request('rpc.pending', {})).resolves.toBeNull();
  });

  it('never logs raw REDIS_URL credentials when Redis is unreachable and closes cleanly', async () => {
    const closedPort = await allocateClosedPort();
    const secret = `s3cr3t-${randomUUID()}`;
    const policy = resolveProcessPolicy({
      REDIS_URL: `redis://default:${secret}@127.0.0.1:${String(closedPort)}`,
      CREWAID_REDIS_BUS_PREFIX: `err-${randomUUID()}`,
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const bus = new RedisBusService(policy);
    cleanups.push(() => bus.onApplicationShutdown());
    await bus.onModuleInit();

    expect(bus.isConnected()).toBe(false);
    await expect(bus.publish(WS_FRAME_CHANNEL, { test: true })).resolves.toBeUndefined();
    await bus.onApplicationShutdown();

    for (const [msg] of [...warn.mock.calls, ...error.mock.calls]) {
      expect(String(msg)).not.toContain(secret);
      expect(String(msg)).not.toContain('redis://');
    }
  });

  it('wires RedisBusModule with QueueCoreModule as a shared singleton', async () => {
    const policy = resolveProcessPolicy({
      REDIS_URL,
      CREWAID_REDIS_BUS_PREFIX: `nest-${randomUUID()}`,
      CREWAID_BULL_PREFIX: `bull-${randomUUID()}`,
    });
    const moduleRef = await Test.createTestingModule({
      imports: [QueueCoreModule.forPolicy(policy), RedisBusModule],
    }).compile();
    cleanups.push(() => moduleRef.close());
    await moduleRef.init();

    const bus = moduleRef.get(RedisBusService);
    expect(bus.isConnected()).toBe(true);
  });
});
