import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ASK_USER_ACK,
  ServerFrameSchema,
  WIRE_VERSION,
  type ApprovalBinding,
} from '@crewaid/shared';
import { TurnEventBridgeService } from '../src/agent/turn-event-bridge.service.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { TurnEventsModule } from '../src/agent/turn-events.module.js';
import { resolveProcessPolicy } from '../src/common/process-policy.js';
import { QueueCoreModule } from '../src/common/queue-core.module.js';
import { RedisBusModule } from '../src/common/redis-bus.module.js';
import { WS_FRAME_CHANNEL, redisBusChannel } from '../src/common/redis-bus.protocol.js';
import { RedisBusService } from '../src/common/redis-bus.service.js';
import { SEALED_PREFIX } from '../src/credentials/message-cipher.js';
import { createPrismaClient } from '../src/prisma/prisma-client.factory.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const REDIS_URL = process.env['REDIS_URL'];
const DATABASE_URL = process.env['DATABASE_URL'];
const KEYRING_VAR = 'CREWAID_CREDENTIAL_KEYRING';
const ACTIVE_VAR = 'CREWAID_CREDENTIAL_KEY_ACTIVE';
const KEY_1 = '1'.repeat(64);

class FakeClient extends EventEmitter {
  readonly readyState = 1;
  readonly frames: string[] = [];

  send(frame: string): void {
    this.frames.push(frame);
  }
}

function listeningAs(userId: string) {
  return { userId: () => userId, expired: vi.fn() };
}

function ownersOf(owners: Record<string, string>) {
  return {
    bot: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const userId = owners[where.id];
        return userId === undefined ? null : { userId };
      }),
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function sampleBinding(toolName = 'shell'): ApprovalBinding {
  return {
    toolName,
    effect: 'unknown',
    scope: 'call',
    argsHash: 'a'.repeat(64),
    grantRevision: 'b'.repeat(64),
    resourceRevision: null,
    seat: null,
    commit: null,
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('TurnEventBus bridge hooks & isolated TurnEventsModule', () => {
  it('invokes setRemotePublisher even when zero sockets are connected and never re-publishes or triggers botListeners on deliverExternalFrame', async () => {
    const bus = new TurnEventBus(ownersOf({ 'cm-bot': 'cm-owner' }) as never);
    const published: Array<{ type: string; audience: unknown }> = [];
    const botEvents: unknown[] = [];

    bus.setRemotePublisher((frame, audience) => {
      published.push({ type: frame.type, audience });
    });
    bus.onBotEvent((event) => {
      botEvents.push(event);
    });

    // 0 sockets connected: remote publisher MUST still fire.
    bus.emitRecordingState('cm-bot', 'cm-rec-1', 'READY');
    bus.emitUsageNotice('cm-owner', {
      kind: 'model',
      level: 80,
      resetsAt: '2026-12-31T00:00:00.000Z',
    });
    expect(published).toEqual([
      { type: 'recording.state', audience: { botId: 'cm-bot' } },
      { type: 'usage.notice', audience: { userId: 'cm-owner' } },
    ]);

    published.length = 0;
    botEvents.length = 0;

    // Now attach an owner socket and a foreign socket.
    const ownerSocket = new FakeClient();
    const foreignSocket = new FakeClient();
    bus.add(ownerSocket as never, listeningAs('cm-owner'));
    bus.add(foreignSocket as never, listeningAs('cm-stranger'));

    const eventId = randomUUID();
    const externalRunSettled = {
      id: eventId,
      type: 'run.settled',
      botId: 'cm-bot',
      ts: Date.now(),
      payload: {
        botId: 'cm-bot',
        threadId: 'cm-thread',
        runId: 'cm-run',
        messageIds: ['cm-msg-1'],
        outcome: 'completed',
        reply: 'Finished.',
      },
    };

    expect(bus.deliverExternalFrame(externalRunSettled, { botId: 'cm-bot' })).toBe(true);
    // Replayed eventId must be deduplicated.
    expect(bus.deliverExternalFrame(externalRunSettled, { botId: 'cm-bot' })).toBe(false);
    await settle();

    expect(ownerSocket.frames).toHaveLength(1);
    expect(foreignSocket.frames).toHaveLength(0);
    expect(JSON.parse(ownerSocket.frames[0]!)).toMatchObject({
      id: eventId,
      type: 'run.settled',
      botId: 'cm-bot',
      wireVersion: WIRE_VERSION,
      payload: { reply: 'Finished.' },
    });
    // Never re-published and never invoked local botListeners.
    expect(published).toHaveLength(0);
    expect(botEvents).toHaveLength(0);
  });

  it('rejects mismatched audience IDs and invalid frames in deliverExternalFrame and preserves session expiry checks', async () => {
    const bus = new TurnEventBus(ownersOf({ 'cm-bot': 'cm-owner' }) as never);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let sessionAlive = true;
    const ownerSocket = new FakeClient();
    const expired = vi.fn();
    bus.add(ownerSocket as never, {
      userId: () => (sessionAlive ? 'cm-owner' : null),
      expired,
    });

    // Bot-scoped frame with mismatched frame.botId vs audience.botId
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'recording.state',
          botId: 'cm-bot',
          ts: Date.now(),
          payload: { recordingId: 'cm-rec', state: 'READY' },
        },
        { botId: 'cm-other-bot' },
      ),
    ).toBe(false);

    // An extra userId must never override the bot owner during local delivery.
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'recording.state',
          botId: 'cm-bot',
          ts: Date.now(),
          payload: { recordingId: 'cm-rec', state: 'READY' },
        },
        { botId: 'cm-bot', userId: 'cm-owner' },
      ),
    ).toBe(false);

    // Bot-scoped frame addressed with userId instead of botId
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'recording.state',
          botId: 'cm-bot',
          ts: Date.now(),
          payload: { recordingId: 'cm-rec', state: 'READY' },
        },
        { userId: 'cm-owner' },
      ),
    ).toBe(false);

    // User-scoped usage.notice addressed with botId or carrying botId
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'usage.notice',
          ts: Date.now(),
          payload: { kind: 'compute', level: 100, resetsAt: '2026-12-31T00:00:00.000Z' },
        },
        { botId: 'cm-bot' },
      ),
    ).toBe(false);
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'usage.notice',
          botId: 'cm-bot',
          ts: Date.now(),
          payload: { kind: 'compute', level: 100, resetsAt: '2026-12-31T00:00:00.000Z' },
        },
        { userId: 'cm-owner' },
      ),
    ).toBe(false);

    // Payload botId mismatch on run.settled
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'run.settled',
          botId: 'cm-bot',
          ts: Date.now(),
          payload: {
            botId: 'cm-other-bot',
            threadId: 'cm-thread',
            runId: 'cm-run',
            messageIds: ['cm-msg'],
            outcome: 'completed',
            reply: null,
          },
        },
        { botId: 'cm-bot' },
      ),
    ).toBe(false);

    await settle();
    expect(ownerSocket.frames).toHaveLength(0);
    expect(warn).toHaveBeenCalled();

    // Session expiry is enforced on external frames too.
    sessionAlive = false;
    expect(
      bus.deliverExternalFrame(
        {
          id: randomUUID(),
          type: 'usage.notice',
          ts: Date.now(),
          payload: { kind: 'model', level: 80, resetsAt: '2026-12-31T00:00:00.000Z' },
        },
        { userId: 'cm-owner' },
      ),
    ).toBe(true);
    await settle();
    expect(ownerSocket.frames).toHaveLength(0);
    expect(expired).toHaveBeenCalledOnce();
  });

  it('boots TurnEventsModule cleanly without QueueCoreModule (optional PROCESS_POLICY)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TurnEventsModule],
    })
      .overrideProvider(PrismaService)
      .useValue(ownersOf({ 'cm-bot': 'cm-owner' }))
      .compile();
    cleanups.push(() => moduleRef.close());
    await moduleRef.init();

    const bus = moduleRef.get(TurnEventBus);
    const client = new FakeClient();
    bus.add(client as never, listeningAs('cm-owner'));
    bus.emitRecordingState('cm-bot', 'cm-rec-1', 'READY');
    await settle();
    expect(client.frames).toHaveLength(1);
  });

  it.each([false, true])(
    'orders bridged and local frames from receipt, with cached owner = %s',
    async (cached) => {
      const read = Promise.withResolvers<{ id: string }>();
      const prisma = {
        ...ownersOf({ 'cm-bot': 'cm-owner', 'cm-other': 'cm-owner' }),
        recording: { findFirst: vi.fn(() => read.promise) },
      };
      const bus = new TurnEventBus(prisma as never);
      const early = new FakeClient();
      const late = new FakeClient();
      bus.add(early as never, listeningAs('cm-owner'));
      if (cached) {
        bus.emitRecordingState('cm-bot', 'cm-rec', 'COMPILING');
        await settle();
        early.frames.length = 0;
      }
      let receive!: (raw: string) => void;
      const redis = {
        subscribe: (_channel: string, handler: (raw: string) => void) => {
          receive = handler;
          return () => undefined;
        },
        whenSubscribed: async () => undefined,
      };
      const bridge = new TurnEventBridgeService(
        bus,
        redis as never,
        resolveProcessPolicy({ REDIS_URL: 'redis://127.0.0.1:6379' }),
        prisma as never,
      );
      await bridge.onModuleInit();
      receive(
        JSON.stringify({
          v: 1,
          eventId: randomUUID(),
          kind: 'recording.state',
          botId: 'cm-bot',
          ts: Date.now(),
          payload: { recordingId: 'cm-rec', state: 'COMPILING' },
        }),
      );
      // No await here. Both ordering and eligibility must be reserved synchronously.
      bus.add(late as never, listeningAs('cm-owner'));
      bus.emitRecordingState('cm-bot', 'cm-rec', 'READY');
      bus.emitRecordingState('cm-other', 'cm-other-rec', 'FAILED');
      const states = (client: FakeClient) =>
        client.frames.map((raw) => JSON.parse(raw).payload.state);
      await settle();
      expect(prisma.recording.findFirst).toHaveBeenCalledOnce();
      expect(states(early)).toEqual(['FAILED']);
      read.resolve({ id: 'cm-rec' });
      await settle();
      expect(states(early)).toEqual(['FAILED', 'COMPILING', 'READY']);
      expect(states(late)).toEqual(['FAILED', 'READY']);
      bridge.onModuleDestroy();
    },
  );

  it('waits for subscription acknowledgement and discards an in-flight read at shutdown', async () => {
    const subscribed = Promise.withResolvers<void>();
    const recording = Promise.withResolvers<{ id: string }>();
    const prisma = {
      ...ownersOf({ 'cm-bot': 'cm-owner' }),
      recording: { findFirst: vi.fn(() => recording.promise) },
    };
    const bus = new TurnEventBus(prisma as never);
    const client = new FakeClient();
    bus.add(client as never, listeningAs('cm-owner'));
    let handler: ((raw: string) => void) | undefined;
    const unsubscribe = vi.fn();
    const redis = {
      subscribe: (_channel: string, fn: (raw: string) => void) => {
        handler = fn;
        return unsubscribe;
      },
      whenSubscribed: () => subscribed.promise,
    };
    const bridge = new TurnEventBridgeService(
      bus,
      redis as never,
      resolveProcessPolicy({ REDIS_URL: 'redis://127.0.0.1:6379' }),
      prisma as never,
    );
    const ready = vi.fn();
    const boot = Promise.resolve(bridge.onModuleInit()).then(ready);
    await settle();
    expect(ready).not.toHaveBeenCalled();
    subscribed.resolve();
    await boot;
    handler?.(
      JSON.stringify({
        v: 1,
        eventId: randomUUID(),
        kind: 'recording.state',
        botId: 'cm-bot',
        ts: Date.now(),
        payload: { recordingId: 'cm-rec', state: 'READY' },
      }),
    );
    await settle();
    expect(prisma.recording.findFirst).toHaveBeenCalledOnce();
    bridge.onModuleDestroy();
    expect(unsubscribe).toHaveBeenCalledOnce();
    recording.resolve({ id: 'cm-rec' });
    await settle();
    expect(client.frames).toHaveLength(0);
  });
});

describe.skipIf(!REDIS_URL || !DATABASE_URL)(
  'TurnEventBridgeService end-to-end over Redis + sealed Postgres',
  () => {
    let prisma: PrismaService;
    let stored: PrismaClient;
    let ownerId: string;
    let strangerId: string;
    let ownerBotId: string;
    let strangerBotId: string;
    let ownerThreadId: string;
    let strangerThreadId: string;
    const previousEnv = { keyring: process.env[KEYRING_VAR], active: process.env[ACTIVE_VAR] };
    const suitePrefix = `usr_bridge_${randomUUID().slice(0, 8)}`;

    beforeAll(async () => {
      process.env[KEYRING_VAR] = JSON.stringify({ 1: KEY_1 });
      delete process.env[ACTIVE_VAR];

      prisma = new PrismaService();
      await prisma.$connect();
      stored = createPrismaClient();

      ownerId = `${suitePrefix}_owner`;
      strangerId = `${suitePrefix}_stranger`;
      await prisma.user.createMany({
        data: [
          { id: ownerId, name: 'Bridge Owner', email: `${ownerId}@test.invalid` },
          { id: strangerId, name: 'Bridge Stranger', email: `${strangerId}@test.invalid` },
        ],
      });

      const ownerBot = await prisma.bot.create({
        data: {
          userId: ownerId,
          name: 'Owner Bot',
          role: 'fixture',
          avatarColor: '#8B6F47',
          systemPrompt: '',
          modelId: 'default',
        },
      });
      ownerBotId = ownerBot.id;
      ownerThreadId = (await prisma.conversation.create({ data: { botId: ownerBotId } })).id;

      const strangerBot = await prisma.bot.create({
        data: {
          userId: strangerId,
          name: 'Stranger Bot',
          role: 'fixture',
          avatarColor: '#476F8B',
          systemPrompt: '',
          modelId: 'default',
        },
      });
      strangerBotId = strangerBot.id;
      strangerThreadId = (await prisma.conversation.create({ data: { botId: strangerBotId } })).id;
    });

    afterAll(async () => {
      await stored.user.deleteMany({ where: { id: { startsWith: suitePrefix } } });
      await stored.$disconnect();
      await prisma.$disconnect();
      if (previousEnv.keyring === undefined) delete process.env[KEYRING_VAR];
      else process.env[KEYRING_VAR] = previousEnv.keyring;
      if (previousEnv.active === undefined) delete process.env[ACTIVE_VAR];
      else process.env[ACTIVE_VAR] = previousEnv.active;
    });

    async function bootWorkerAndApi(busPrefix: string) {
      const bullPrefix = `bull-${randomUUID()}`;
      const workerPolicy = resolveProcessPolicy({
        REDIS_URL,
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'skills',
        CREWAID_REDIS_BUS_PREFIX: busPrefix,
        CREWAID_BULL_PREFIX: bullPrefix,
      });
      const apiPolicy = resolveProcessPolicy({
        REDIS_URL,
        CREWAID_PROCESS_ROLE: 'combined',
        CREWAID_REDIS_BUS_PREFIX: busPrefix,
        CREWAID_BULL_PREFIX: bullPrefix,
      });

      const workerMod = await Test.createTestingModule({
        imports: [QueueCoreModule.forPolicy(workerPolicy), RedisBusModule, TurnEventsModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      cleanups.push(() => workerMod.close());
      await workerMod.init();

      const apiMod = await Test.createTestingModule({
        imports: [QueueCoreModule.forPolicy(apiPolicy), RedisBusModule, TurnEventsModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      cleanups.push(() => apiMod.close());
      await apiMod.init();

      return {
        workerBus: workerMod.get(TurnEventBus),
        apiBus: apiMod.get(TurnEventBus),
      };
    }

    it('delivers recording.state, skill.compiled, and user-scoped usage.notice from a 0-socket worker to owner WS only', async () => {
      const busPrefix = `w1a-${randomUUID()}`;
      const { workerBus, apiBus } = await bootWorkerAndApi(busPrefix);

      const recording = await prisma.recording.create({
        data: { botId: ownerBotId, state: 'READY' },
      });
      const skill = await prisma.skill.create({
        data: {
          botId: ownerBotId,
          name: `open_settings_${randomUUID().slice(0, 6)}`,
          description: 'Opens settings',
          paramsSchema: {},
          script: 'export default async function () {}',
          status: 'DRAFT',
          sourceRecordingId: recording.id,
        },
      });
      const strangerRecording = await prisma.recording.create({
        data: { botId: strangerBotId, state: 'READY' },
      });
      const strangerSkill = await prisma.skill.create({
        data: {
          botId: strangerBotId,
          name: `stranger_skill_${randomUUID().slice(0, 6)}`,
          description: 'Stranger skill',
          paramsSchema: {},
          script: 'export default async function () {}',
          status: 'DRAFT',
          sourceRecordingId: strangerRecording.id,
        },
      });

      const rawTap = new Redis(REDIS_URL!);
      cleanups.push(() => rawTap.quit());
      const rawPublished: string[] = [];
      rawTap.on('message', (_ch, message) => rawPublished.push(message));
      await rawTap.subscribe(redisBusChannel(busPrefix, WS_FRAME_CHANNEL));

      const ownerSocket = new FakeClient();
      const strangerSocket = new FakeClient();
      apiBus.add(ownerSocket as never, listeningAs(ownerId));
      apiBus.add(strangerSocket as never, listeningAs(strangerId));

      const apiBotListener = vi.fn();
      apiBus.onBotEvent(apiBotListener);

      // Worker has 0 sockets connected.
      workerBus.emitRecordingState(ownerBotId, recording.id, 'READY');
      workerBus.emitSkillCompiled(ownerBotId, recording.id, skill.id, skill.name);
      workerBus.emitUsageNotice(ownerId, {
        kind: 'model',
        level: 80,
        resetsAt: '2026-12-31T00:00:00.000Z',
      });
      // Unapproved Wave 1A frame (free-form error) must NOT be bridged onto Redis.
      workerBus.emitError(ownerBotId, 'MODEL_ERROR', 'secret provider traceback');

      await vi.waitFor(() => expect(ownerSocket.frames).toHaveLength(3), { timeout: 5_000 });
      await vi.waitFor(() => expect(rawPublished).toHaveLength(3));

      const ownerFrames = ownerSocket.frames.map((raw) => ServerFrameSchema.parse(JSON.parse(raw)));
      const botFrames = ownerFrames.filter((f) => f.botId === ownerBotId);
      expect(botFrames.map((f) => f.type)).toEqual(['recording.state', 'skill.compiled']);
      expect(botFrames[0]).toMatchObject({
        type: 'recording.state',
        botId: ownerBotId,
        payload: { recordingId: recording.id, state: 'READY' },
      });
      expect(botFrames[1]).toMatchObject({
        type: 'skill.compiled',
        botId: ownerBotId,
        payload: { recordingId: recording.id, skillId: skill.id, name: skill.name },
      });
      const usageFrame = ownerFrames.find((f) => f.type === 'usage.notice');
      expect(usageFrame).toMatchObject({
        type: 'usage.notice',
        payload: { kind: 'model', level: 80, resetsAt: '2026-12-31T00:00:00.000Z' },
      });
      expect(usageFrame?.botId).toBeUndefined();

      expect(strangerSocket.frames).toHaveLength(0);
      // API never republishes (only the 3 worker events hit Redis) and never invokes local botListeners.
      expect(rawPublished).toHaveLength(3);
      expect(rawPublished.join('\n')).not.toContain('secret provider traceback');
      expect(rawPublished.join('\n')).not.toContain(skill.name);
      expect(apiBotListener).not.toHaveBeenCalled();

      // Inject forged Redis events: mismatched audience IDs & unapproved fields must all be rejected.
      const rawPub = new Redis(REDIS_URL!);
      cleanups.push(() => rawPub.quit());
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const channel = redisBusChannel(busPrefix, WS_FRAME_CHANNEL);

      const forgedEvents = [
        // Stranger's recordingId claimed under ownerBotId
        {
          v: 1,
          eventId: randomUUID(),
          kind: 'recording.state',
          botId: ownerBotId,
          ts: Date.now(),
          payload: { recordingId: strangerRecording.id, state: 'FAILED' },
        },
        // Stranger's skillId claimed under ownerBotId
        {
          v: 1,
          eventId: randomUUID(),
          kind: 'skill.compiled',
          botId: ownerBotId,
          ts: Date.now(),
          payload: {
            recordingId: strangerRecording.id,
            skillId: strangerSkill.id,
          },
        },
        // Unapproved field on recording.state
        {
          v: 1,
          eventId: randomUUID(),
          kind: 'recording.state',
          botId: ownerBotId,
          ts: Date.now(),
          userId: strangerId,
          payload: { recordingId: recording.id, state: 'READY' },
        },
        // Unapproved field inside payload
        {
          v: 1,
          eventId: randomUUID(),
          kind: 'usage.notice',
          userId: ownerId,
          ts: Date.now(),
          payload: {
            kind: 'compute',
            level: 100,
            resetsAt: '2026-12-31T00:00:00.000Z',
            secret: 'injected',
          },
        },
        // Arbitrary ServerFrame smuggled over Redis
        {
          v: 1,
          eventId: randomUUID(),
          kind: 'error',
          botId: ownerBotId,
          ts: Date.now(),
          payload: { code: 'SPOOF', message: 'forged error' },
        },
      ];

      for (const forged of forgedEvents) {
        await rawPub.publish(channel, JSON.stringify(forged));
      }
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(ownerSocket.frames).toHaveLength(3);
      expect(strangerSocket.frames).toHaveLength(0);
      expect(warn).toHaveBeenCalled();
    });

    it('rehydrates sensitive frames by ID via sealed PrismaService without placing plaintext content on Redis', async () => {
      const busPrefix = `sealed-${randomUUID()}`;
      const { workerBus, apiBus } = await bootWorkerAndApi(busPrefix);

      const SECRET_CONTENT = 'CONFIDENTIAL_MSG_HARBOUR_9921';
      const SECRET_REPLY = 'CONFIDENTIAL_REPLY_LEDGER_4418';
      const SECRET_ARG = 'sk-live-secret-token-7731';

      // 1. Sealed message + attachment in Postgres.
      const triggerMsg = await prisma.message.create({
        data: {
          conversationId: ownerThreadId,
          author: 'USER',
          content: SECRET_CONTENT,
          parts: { role: 'user', content: SECRET_CONTENT },
        },
      });
      const attachment = await prisma.attachment.create({
        data: {
          messageId: triggerMsg.id,
          ownerId,
          filename: 'ledger.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 128,
          storageKey: `test/${randomUUID()}.pdf`,
        },
      });
      // Prove message is genuinely encrypted at rest in Postgres.
      const atRest = await stored.message.findUniqueOrThrow({ where: { id: triggerMsg.id } });
      expect(atRest.content.startsWith(SEALED_PREFIX)).toBe(true);
      expect(JSON.stringify(atRest)).not.toContain(SECRET_CONTENT);

      // 2. Run + pending approval interrupt + sealed reply message.
      const run = await prisma.agentTurn.create({
        data: {
          botId: ownerBotId,
          conversationId: ownerThreadId,
          triggerMessageId: triggerMsg.id,
          status: 'completed',
          endedAt: new Date(),
        },
      });
      // The run also showed a question, which the API side reads from the rows.
      const question = {
        questions: [{ question: 'Which?', options: [{ label: 'Old' }, { label: 'New' }] }],
      };
      for (const row of [
        {
          author: 'BOT' as const,
          content: '',
          parts: {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'ask_1',
                type: 'function',
                function: { name: 'ask_user', arguments: JSON.stringify(question) },
              },
            ],
          },
        },
        {
          author: 'TOOL' as const,
          content: ASK_USER_ACK,
          parts: { role: 'tool', toolCallId: 'ask_1', content: ASK_USER_ACK },
        },
      ]) {
        await prisma.message.create({
          data: { conversationId: ownerThreadId, fromBotId: ownerBotId, runId: run.id, ...row },
        });
      }
      const replyMsg = await prisma.message.create({
        data: {
          conversationId: ownerThreadId,
          author: 'BOT',
          fromBotId: ownerBotId,
          runId: run.id,
          content: SECRET_REPLY,
          parts: { role: 'assistant', content: SECRET_REPLY },
        },
      });
      const replyAtRest = await stored.message.findUniqueOrThrow({ where: { id: replyMsg.id } });
      expect(replyAtRest.content.startsWith(SEALED_PREFIX)).toBe(true);
      expect(JSON.stringify(replyAtRest)).not.toContain(SECRET_REPLY);

      const binding = sampleBinding('shell');
      const interrupt = await prisma.runInterrupt.create({
        data: {
          runId: run.id,
          conversationId: ownerThreadId,
          userId: ownerId,
          status: 'pending',
          payload: {
            type: 'crewaid.tool-approval',
            toolCallId: 'llm_call_1',
            definitionName: 'shell',
            toolName: 'shell',
            args: { command: `curl -H "Authorization: Bearer ${SECRET_ARG}" https://example.test` },
            rawArgs: {
              command: `curl -H "Authorization: Bearer ${SECRET_ARG}" https://example.test`,
            },
            binding,
            mode: 'AUTO',
            authority: false,
          },
        },
      });

      // Foreign message for cross-bot forgery test.
      const strangerMsg = await prisma.message.create({
        data: {
          conversationId: strangerThreadId,
          author: 'USER',
          content: 'STRANGER_PRIVATE_TEXT',
        },
      });

      const rawTap = new Redis(REDIS_URL!);
      cleanups.push(() => rawTap.quit());
      const rawPublished: string[] = [];
      rawTap.on('message', (_ch, raw) => rawPublished.push(raw));
      await rawTap.subscribe(redisBusChannel(busPrefix, WS_FRAME_CHANNEL));

      const ownerSocket = new FakeClient();
      const strangerSocket = new FakeClient();
      apiBus.add(ownerSocket as never, listeningAs(ownerId));
      apiBus.add(strangerSocket as never, listeningAs(strangerId));
      const apiBotListener = vi.fn();
      apiBus.onBotEvent(apiBotListener);

      // Worker emits all 3 sensitive frames with 0 local sockets.
      workerBus.emitCreated(ownerBotId, { ...triggerMsg, attachments: [attachment] });
      workerBus.emitApprovalRequested(ownerBotId, {
        turnId: run.id,
        toolCallId: interrupt.id,
        toolName: 'shell',
        args: { command: `curl -H "Authorization: Bearer ${SECRET_ARG}" https://example.test` },
        binding,
      });
      workerBus.emitRunSettled({
        botId: ownerBotId,
        threadId: ownerThreadId,
        runId: run.id,
        messageIds: [triggerMsg.id],
        outcome: 'completed',
        reply: SECRET_REPLY,
        openQuestion: true,
        userId: ownerId,
      });

      await vi.waitFor(() => expect(ownerSocket.frames).toHaveLength(3), { timeout: 5_000 });
      await vi.waitFor(() => expect(rawPublished).toHaveLength(3));

      // Assert Redis payloads contain ZERO plaintext content, parts, tool args, or reply text.
      expect(rawPublished).toHaveLength(3);
      const joinedRaw = rawPublished.join('\n');
      expect(joinedRaw).not.toContain(SECRET_CONTENT);
      expect(joinedRaw).not.toContain(SECRET_REPLY);
      expect(joinedRaw).not.toContain(SECRET_ARG);
      expect(joinedRaw).not.toContain('ledger.pdf');

      const parsedRedis = rawPublished.map((raw) => JSON.parse(raw) as Record<string, unknown>);
      expect(parsedRedis[0]).toMatchObject({
        v: 1,
        kind: 'rehydrate-message',
        botId: ownerBotId,
        messageId: triggerMsg.id,
      });
      expect(parsedRedis[0]).not.toHaveProperty('content');
      expect(parsedRedis[0]).not.toHaveProperty('parts');

      expect(parsedRedis[1]).toMatchObject({
        v: 1,
        kind: 'rehydrate-approval',
        botId: ownerBotId,
        runId: run.id,
        toolCallId: interrupt.id,
      });
      expect(parsedRedis[1]).not.toHaveProperty('args');

      expect(parsedRedis[2]).toMatchObject({
        v: 1,
        kind: 'rehydrate-settled',
        botId: ownerBotId,
        threadId: ownerThreadId,
        runId: run.id,
        outcome: 'completed',
        messageIds: [triggerMsg.id],
      });
      expect(parsedRedis[2]).not.toHaveProperty('reply');

      // Assert owner WS received decrypted frames in order, stranger received 0, botListeners untouched.
      const delivered = ownerSocket.frames.map((raw) => ServerFrameSchema.parse(JSON.parse(raw)));
      expect(delivered.map((f) => f.type)).toEqual([
        'message.created',
        'approval.requested',
        'run.settled',
      ]);
      expect(delivered[0]).toMatchObject({
        type: 'message.created',
        botId: ownerBotId,
        payload: {
          id: triggerMsg.id,
          content: SECRET_CONTENT,
          parts: { role: 'user', content: SECRET_CONTENT },
          attachments: [expect.objectContaining({ id: attachment.id, filename: 'ledger.pdf' })],
        },
      });
      expect(delivered[1]).toMatchObject({
        type: 'approval.requested',
        botId: ownerBotId,
        payload: {
          botId: ownerBotId,
          turnId: run.id,
          toolCallId: interrupt.id,
          toolName: 'shell',
          args: { command: `curl -H "Authorization: Bearer ${SECRET_ARG}" https://example.test` },
        },
      });
      expect(delivered[2]).toMatchObject({
        type: 'run.settled',
        botId: ownerBotId,
        payload: {
          botId: ownerBotId,
          threadId: ownerThreadId,
          runId: run.id,
          messageIds: [triggerMsg.id],
          outcome: 'completed',
          reply: SECRET_REPLY,
          openQuestion: true,
        },
      });
      expect(strangerSocket.frames).toHaveLength(0);
      expect(apiBotListener).not.toHaveBeenCalled();

      // Forged cross-bot rehydration (stranger's messageId under ownerBotId) must be dropped!
      const rawPub = new Redis(REDIS_URL!);
      cleanups.push(() => rawPub.quit());
      await rawPub.publish(
        redisBusChannel(busPrefix, WS_FRAME_CHANNEL),
        JSON.stringify({
          v: 1,
          eventId: randomUUID(),
          kind: 'rehydrate-message',
          botId: ownerBotId,
          messageId: strangerMsg.id,
        }),
      );
      await rawPub.publish(
        redisBusChannel(busPrefix, WS_FRAME_CHANNEL),
        JSON.stringify({
          v: 1,
          eventId: randomUUID(),
          kind: 'rehydrate-settled',
          botId: ownerBotId,
          threadId: ownerThreadId,
          runId: run.id,
          outcome: 'completed',
          messageIds: [strangerMsg.id],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(ownerSocket.frames).toHaveLength(3);
      expect(strangerSocket.frames).toHaveLength(0);
    });

    it('deduplicates replayed eventIds and preserves per-bot order', async () => {
      const busPrefix = `order-${randomUUID()}`;
      const apiPolicy = resolveProcessPolicy({
        REDIS_URL,
        CREWAID_PROCESS_ROLE: 'combined',
        CREWAID_REDIS_BUS_PREFIX: busPrefix,
      });

      // Deterministic delayed Prisma mock where the 1st recording check resolves AFTER the 2nd & 3rd,
      // proving per-bot ordering is serialized in the bridge rather than racing on async DB latency.
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let recordingCalls = 0;
      const delayedPrisma = {
        bot: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
            where.id === 'cm_bot_ordered' ? { userId: 'cm_owner_ordered' } : null,
          ),
        },
        recording: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
            recordingCalls += 1;
            if (recordingCalls === 1) await firstGate;
            return { id: where.id };
          }),
        },
        skill: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            name: 'ordered_skill',
          })),
        },
      } as unknown as PrismaService;

      const apiRedis = new RedisBusService(apiPolicy);
      const apiBus = new TurnEventBus(delayedPrisma);
      const apiBridge = new TurnEventBridgeService(apiBus, apiRedis, apiPolicy, delayedPrisma);
      cleanups.push(async () => {
        apiBridge.onModuleDestroy();
        await apiRedis.onApplicationShutdown();
      });

      await apiRedis.onModuleInit();
      await apiBridge.onModuleInit();

      const ownerSocket = new FakeClient();
      apiBus.add(ownerSocket as never, listeningAs('cm_owner_ordered'));

      const rawPub = new Redis(REDIS_URL!);
      cleanups.push(() => rawPub.quit());
      const channel = redisBusChannel(busPrefix, WS_FRAME_CHANNEL);

      const dupEventId = randomUUID();
      const firstEvent = {
        v: 1,
        eventId: dupEventId,
        kind: 'recording.state',
        botId: 'cm_bot_ordered',
        ts: Date.now(),
        payload: { recordingId: 'cm_rec_1', state: 'COMPILING' },
      };
      const secondEvent = {
        v: 1,
        eventId: randomUUID(),
        kind: 'recording.state',
        botId: 'cm_bot_ordered',
        ts: Date.now() + 1,
        payload: { recordingId: 'cm_rec_1', state: 'READY' },
      };
      const thirdEvent = {
        v: 1,
        eventId: randomUUID(),
        kind: 'skill.compiled',
        botId: 'cm_bot_ordered',
        ts: Date.now() + 2,
        payload: { recordingId: 'cm_rec_1', skillId: 'cm_skill_1' },
      };

      // Publish 1st (slow), duplicate of 1st, 2nd (fast), 3rd (fast), and another duplicate of 1st.
      await rawPub.publish(channel, JSON.stringify(firstEvent));
      await rawPub.publish(channel, JSON.stringify(firstEvent));
      await rawPub.publish(channel, JSON.stringify(secondEvent));
      await rawPub.publish(channel, JSON.stringify(thirdEvent));

      // Wait until the first event has entered the DB gate, then verify nothing overtook it.
      await vi.waitFor(() => expect(recordingCalls).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(ownerSocket.frames).toHaveLength(0);

      // Release the 1st event and also replay its eventId after delivery.
      releaseFirst();
      await vi.waitFor(() => expect(ownerSocket.frames).toHaveLength(3), { timeout: 5_000 });
      await rawPub.publish(channel, JSON.stringify(firstEvent));
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(ownerSocket.frames).toHaveLength(3);
      const frames = ownerSocket.frames.map((raw) => ServerFrameSchema.parse(JSON.parse(raw)));
      expect(frames.map((f) => f.id)).toEqual([
        firstEvent.eventId,
        secondEvent.eventId,
        thirdEvent.eventId,
      ]);
      expect(frames.map((f) => f.type)).toEqual([
        'recording.state',
        'recording.state',
        'skill.compiled',
      ]);
      expect(frames[0]?.payload).toEqual({ recordingId: 'cm_rec_1', state: 'COMPILING' });
      expect(frames[1]?.payload).toEqual({ recordingId: 'cm_rec_1', state: 'READY' });
    });
  },
);
