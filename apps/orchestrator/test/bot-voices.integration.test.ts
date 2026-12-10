import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { BotSchema, BotWithSandboxSchema } from '@crewaid/shared';
import { fishVoiceProvider } from '../src/models/voice/fish-voice.js';
import {
  VOICE_ENGINE_FACTORY,
  type VoiceEngine,
  type VoiceEngineFactory,
} from '../src/models/voice/voice-engine.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { SpokenReplyService } from '../src/voice/spoken-reply.service.js';
import { VOICE_CONFIG, type VoiceConfig } from '../src/voice/voice.config.js';
import { signIn, signOutAndDelete } from './auth-fixture.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const MP3 = Buffer.from('ID3 a spoken reply');
const CLIP = Buffer.from('webm opus clip bytes');

type SpeakCall = { readonly key: string; readonly text: string; readonly voiceId: string };

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'D-243 BotVoice per provider',
  () => {
    const previousArtifactDir = process.env['ARTIFACT_DIR'];
    const previousKeyring = process.env['CREWAID_CREDENTIAL_KEYRING'];
    const apps: INestApplication[] = [];
    const speakCalls: SpeakCall[] = [];
    let userId: string;
    let token: string;
    let cleanupPrisma: PrismaService;

    const fakeFactory: VoiceEngineFactory = (key): VoiceEngine => ({
      async transcribe() {
        return { text: 'Hello', languageCode: 'en', durationSeconds: 1.5 };
      },
      async speak(text, voiceId) {
        speakCalls.push({ key, text, voiceId });
        return new Uint8Array(MP3);
      },
      async listVoices() {
        return [];
      },
    });

    async function bootWith(voiceConfig: VoiceConfig): Promise<INestApplication> {
      const { Test } = await import('@nestjs/testing');
      const { AppModule } = await import('../src/app.module.js');
      const { configureApp } = await import('../src/configure-app.js');
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(VOICE_CONFIG)
        .useValue(voiceConfig)
        .overrideProvider(VOICE_ENGINE_FACTORY)
        .useValue(fakeFactory)
        .overrideProvider(SANDBOX_PROVIDER)
        .useValue(new FakeProvider())
        .compile();
      const app = moduleRef.createNestApplication();
      configureApp(app);
      await app.init();
      apps.push(app);
      return app;
    }

    const auth = (req: request.Test): request.Test => req.set('authorization', `Bearer ${token}`);

    beforeAll(async () => {
      process.env['ARTIFACT_DIR'] ??= mkdtempSync(join(tmpdir(), 'crewaid-bot-voices-'));
      process.env['CREWAID_CREDENTIAL_KEYRING'] = JSON.stringify({ 1: 'cd'.repeat(32) });
      const app = await bootWith({ speech: 'elevenlabs', calls: 'elevenlabs' });
      cleanupPrisma = app.get(PrismaService);
      ({ token, userId } = await signIn(cleanupPrisma, { label: 'bot-voices' }));
      await app.close();
      apps.length = 0;
    });

    beforeEach(() => {
      speakCalls.length = 0;
    });

    afterAll(async () => {
      for (const app of apps) {
        await app.close().catch(() => undefined);
      }
      if (cleanupPrisma !== undefined && userId !== undefined) {
        await signOutAndDelete(cleanupPrisma, userId);
        await cleanupPrisma.$disconnect();
      }
      if (previousArtifactDir === undefined) delete process.env['ARTIFACT_DIR'];
      else process.env['ARTIFACT_DIR'] = previousArtifactDir;
      if (previousKeyring === undefined) delete process.env['CREWAID_CREDENTIAL_KEYRING'];
      else process.env['CREWAID_CREDENTIAL_KEYRING'] = previousKeyring;
    });

    it('keeps an ElevenLabs pick and a Fish pick side by side', async () => {
      // 1. Speech is elevenlabs. Create bot and set voiceId 'el-1'.
      const elApp = await bootWith({ speech: 'elevenlabs', calls: 'elevenlabs' });
      const elServer = () => request(elApp.getHttpServer());

      const created = await auth(elServer().post('/api/v1/bots')).send({
        name: 'Quill',
        role: 'Writer',
        avatarColor: '#4c6ef5',
        systemPrompt: '',
      });
      expect(created.status).toBe(201);
      const botId = BotSchema.parse(created.body).id;
      expect(created.body.voiceId).toBeNull();
      expect(created.body.voices).toBeUndefined();

      const setEl = await auth(elServer().patch(`/api/v1/bots/${botId}`)).send({ voiceId: 'el-1' });
      expect(setEl.status).toBe(200);
      expect(BotSchema.parse(setEl.body).voiceId).toBe('el-1');
      expect(setEl.body.voices).toBeUndefined();

      const listEl = await auth(elServer().get('/api/v1/bots'));
      expect(listEl.status).toBe(200);
      const elRows = BotWithSandboxSchema.array().parse(listEl.body);
      expect(elRows.find((row) => row.id === botId)?.voiceId).toBe('el-1');
      expect(
        (listEl.body as Array<Record<string, unknown>>).find((row) => row['id'] === botId)?.[
          'voices'
        ],
      ).toBeUndefined();
      await elApp.close();
      apps.pop();

      // 2. Re-compile with speech fish. GET /bots shows voiceId: null. Set 'fish-1'.
      const fishApp = await bootWith({ speech: 'fish', calls: 'elevenlabs' });
      const fishServer = () => request(fishApp.getHttpServer());

      const listFishBefore = await auth(fishServer().get('/api/v1/bots'));
      expect(listFishBefore.status).toBe(200);
      const fishRowsBefore = BotWithSandboxSchema.array().parse(listFishBefore.body);
      expect(fishRowsBefore.find((row) => row.id === botId)?.voiceId).toBeNull();
      expect(
        (listFishBefore.body as Array<Record<string, unknown>>).find(
          (row) => row['id'] === botId,
        )?.['voices'],
      ).toBeUndefined();

      const setFish = await auth(fishServer().patch(`/api/v1/bots/${botId}`)).send({
        voiceId: 'fish-1',
      });
      expect(setFish.status).toBe(200);
      expect(BotSchema.parse(setFish.body).voiceId).toBe('fish-1');
      expect(setFish.body.voices).toBeUndefined();
      await fishApp.close();
      apps.pop();

      // 3. Back on elevenlabs, GET /bots shows 'el-1'.
      const elAppAgain = await bootWith({ speech: 'elevenlabs', calls: 'elevenlabs' });
      const elServerAgain = () => request(elAppAgain.getHttpServer());

      const listElAgain = await auth(elServerAgain().get('/api/v1/bots'));
      expect(listElAgain.status).toBe(200);
      const elRowsAgain = BotWithSandboxSchema.array().parse(listElAgain.body);
      expect(elRowsAgain.find((row) => row.id === botId)?.voiceId).toBe('el-1');

      // Clearing on elevenlabs removes only the ELEVENLABS row; FISH remains.
      const cleared = await auth(elServerAgain().patch(`/api/v1/bots/${botId}`)).send({
        voiceId: null,
      });
      expect(cleared.status).toBe(200);
      expect(BotSchema.parse(cleared.body).voiceId).toBeNull();
      const prisma = elAppAgain.get(PrismaService);
      const remaining = await prisma.botVoice.findMany({ where: { botId } });
      expect(remaining).toEqual([{ botId, provider: 'FISH', voiceId: 'fish-1' }]);

      await elAppAgain.close();
      apps.pop();
    });

    it('speaks in the Fish house voice, never an ElevenLabs id, after a switch', async () => {
      const fishApp = await bootWith({ speech: 'fish', calls: 'elevenlabs' });
      const fishServer = () => request(fishApp.getHttpServer());
      const prisma = fishApp.get(PrismaService);

      const conn = await auth(fishServer().post('/api/v1/providers/connections')).send({
        kind: 'fish',
        name: 'Fish Audio',
        apiKey: 'fish_key_switch',
      });
      expect(conn.status).toBe(201);

      const created = await auth(fishServer().post('/api/v1/bots')).send({
        name: 'Echo',
        role: 'Reader',
        avatarColor: '#12b886',
        systemPrompt: '',
      });
      expect(created.status).toBe(201);
      const botId = created.body.id as string;

      // Bot has ONLY an ELEVENLABS voice row, no FISH row.
      await prisma.botVoice.create({
        data: { botId, provider: 'ELEVENLABS', voiceId: 'el-1' },
      });

      const conversation = await prisma.conversation.findFirstOrThrow({
        where: { botId },
      });
      const trigger = await prisma.message.create({
        data: { conversationId: conversation.id, author: 'USER', content: 'Say hi' },
      });
      await prisma.attachment.create({
        data: {
          ownerId: userId,
          messageId: trigger.id,
          filename: 'voice-message.webm',
          mimeType: 'audio/webm',
          sizeBytes: CLIP.length,
          storageKey: `bot-voices-test/${trigger.id}`,
          kind: 'VOICE_NOTE',
        },
      });
      const run = await prisma.agentTurn.create({
        data: {
          botId,
          conversationId: conversation.id,
          triggerMessageId: trigger.id,
          status: 'completed',
        },
      });
      // Stored as a run stores its reply.
      const row = toTranscriptRow(
        { id: `m_${randomUUID()}`, role: 'assistant', content: 'Hello from Fish.' },
        { threadBotId: botId, runId: run.id },
      );
      if (!row.ok) throw new Error('fixture');
      await prisma.message.create({ data: { conversationId: conversation.id, ...row.value } });

      await fishApp.get(SpokenReplyService).speakReply({
        userId,
        botId,
        threadId: conversation.id,
        runId: run.id,
        triggerMessageId: trigger.id,
      });

      expect(speakCalls).toEqual([
        {
          key: 'fish_key_switch',
          text: 'Hello from Fish.',
          voiceId: fishVoiceProvider.houseVoiceId,
        },
      ]);

      await fishApp.close();
      apps.pop();
    });

    it('a copied bot keeps every provider’s voice', async () => {
      const elApp = await bootWith({ speech: 'elevenlabs', calls: 'elevenlabs' });
      const elServer = () => request(elApp.getHttpServer());
      const prisma = elApp.get(PrismaService);

      const created = await auth(elServer().post('/api/v1/bots')).send({
        name: 'Origin',
        role: 'Planner',
        avatarColor: '#f59f00',
        systemPrompt: '',
      });
      expect(created.status).toBe(201);
      const sourceId = created.body.id as string;

      await prisma.botVoice.createMany({
        data: [
          { botId: sourceId, provider: 'ELEVENLABS', voiceId: 'el-1' },
          { botId: sourceId, provider: 'FISH', voiceId: 'fish-1' },
        ],
      });

      const dup = await auth(elServer().post(`/api/v1/bots/${sourceId}/duplicate`));
      expect(dup.status).toBe(201);
      const copyId = BotSchema.parse(dup.body).id;
      expect(dup.body.voiceId).toBe('el-1');
      expect(dup.body.voices).toBeUndefined();

      const copyVoices = await prisma.botVoice.findMany({
        where: { botId: copyId },
        orderBy: { provider: 'asc' },
      });
      expect(copyVoices).toEqual([
        { botId: copyId, provider: 'ELEVENLABS', voiceId: 'el-1' },
        { botId: copyId, provider: 'FISH', voiceId: 'fish-1' },
      ]);
      await elApp.close();
      apps.pop();

      // On Fish, GET /bots shows the copied bot's Fish pick too.
      const fishApp = await bootWith({ speech: 'fish', calls: 'elevenlabs' });
      const list = await auth(request(fishApp.getHttpServer()).get('/api/v1/bots'));
      expect(list.status).toBe(200);
      const fishRows = BotWithSandboxSchema.array().parse(list.body);
      expect(fishRows.find((row) => row.id === copyId)?.voiceId).toBe('fish-1');

      await fishApp.close();
      apps.pop();
    });
  },
);
