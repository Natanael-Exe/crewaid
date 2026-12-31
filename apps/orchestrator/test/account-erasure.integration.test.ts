import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RESET_ITEMS } from '@crewaid/shared';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ARTIFACT_STORE, type ArtifactStore } from '../src/attachments/artifact-store.js';
import { ChatSendService } from '../src/chat/chat-send.service.js';
import { OUTBOX_MAX_ATTEMPTS } from '../src/common/outbox-sweeper.js';
import { ConnectorWsHost } from '../src/connectors/connector-ws.host.js';
import { ComposioService } from '../src/integrations/composio/composio.service.js';
import { MemoryDistillService, type ExtractorFor } from '../src/memory/memory-distill.service.js';
import { lockMemoryDistillation } from '../src/memory/memory.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ROUTINE_SCHEDULER, type RoutineScheduler } from '../src/routines/routine.queue.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { signIn, signOutAndDelete } from './auth-fixture.js';
import { FakeComposio } from './composio-fixture.js';

describe.skipIf(!process.env['DATABASE_URL'])('Account erasure', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let assets: ArtifactStore;
  let composio: ComposioService;
  let chat: ChatSendService;
  let connectors: ConnectorWsHost;
  let artifactDir: string;
  const composioPort = new FakeComposio();
  const userIds: string[] = [];
  const sandboxProvider = {
    providerId: 'test',
    listManagedSessions: vi.fn(async () => []),
    retainWorkspace: vi.fn(async () => 'deleted'),
  };
  const routineScheduler: RoutineScheduler = {
    schedule: vi.fn(async () => undefined),
    unschedule: vi.fn(async () => undefined),
    scheduled: vi.fn(async () => []),
  };

  beforeAll(async () => {
    artifactDir = await mkdtemp(join(tmpdir(), 'crewaid-account-erasure-'));
    process.env['ARTIFACT_DIR'] = artifactDir;
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(sandboxProvider)
      .overrideProvider(ROUTINE_SCHEDULER)
      .useValue(routineScheduler)
      .compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    assets = app.get<ArtifactStore>(ARTIFACT_STORE);
    composio = app.get(ComposioService);
    chat = app.get(ChatSendService);
    connectors = app.get(ConnectorWsHost);
    composio.setPortForTests(composioPort);
  });

  afterAll(async () => {
    for (const userId of userIds) await signOutAndDelete(prisma, userId);
    await app?.close();
    if (artifactDir !== undefined) await rm(artifactDir, { recursive: true, force: true });
  });

  async function fixture() {
    const actor = await signIn(prisma);
    const { userId } = actor;
    userIds.push(userId);
    const email = `${userId}@test.invalid`;
    const credential = await prisma.account.create({
      data: { id: randomUUID(), userId, providerId: 'credential', accountId: userId },
    });
    const sandbox = await prisma.sandbox.create({
      data: { userId, provider: sandboxProvider.providerId },
    });
    const bot = await prisma.bot.create({
      data: {
        userId,
        sandboxId: sandbox.id,
        kind: 'MAIN',
        name: 'Old assistant',
        role: 'Old role',
        avatarColor: '#000000',
        systemPrompt: 'Old instructions',
      },
    });
    const routine = await prisma.routine.create({
      data: {
        botId: bot.id,
        name: 'Morning check',
        prompt: 'Check status',
        cron: '0 9 * * *',
        timezone: 'UTC',
      },
    });
    await prisma.userOnboarding.create({ data: { userId, welcomeSeen: true } });
    const project = await prisma.project.create({
      data: { userId, name: 'A project', color: '#000000' },
    });
    await prisma.task.create({
      data: { userId, projectId: project.id, title: 'A task', rank: 'a0' },
    });
    const connection = await prisma.providerConnection.create({
      data: { userId, kind: 'OPENAI', name: 'My models' },
    });
    const model = await prisma.providerModel.create({
      data: {
        connectionId: connection.id,
        upstreamModelId: 'example',
        label: 'Example',
        contextWindow: 4096,
      },
    });
    await prisma.userSettings.create({
      data: {
        userId,
        defaultModelId: model.id,
        codingModelId: model.id,
        utilityModelId: model.id,
        decisionModel: 'typesafe/jev-1.16',
        decisionApiKeyCiphertext: 'sealed-decision-key',
        decisionApiKeyVersion: 1,
        decisionApiKeySetAt: new Date(),
        language: 'fr',
      },
    });

    const recording = await prisma.recording.create({ data: { botId: bot.id } });
    const screenshotKey = `recordings/${recording.id}/click.png`;
    await assets.put(screenshotKey, Buffer.from('image'), 'image/png');
    await prisma.recordingEvent.create({
      data: {
        recordingId: recording.id,
        tsOffsetMs: 0,
        layer: 'X11',
        type: 'click',
        payload: {},
        screenshotKey,
      },
    });
    const skill = await prisma.skill.create({
      data: {
        botId: bot.id,
        sourceRecordingId: recording.id,
        name: 'recorded',
        description: '',
        script: '',
        paramsSchema: {},
      },
    });
    const storageKey = `attachments/${randomUUID()}`;
    await assets.put(storageKey, Buffer.from('file'), 'text/plain');
    await prisma.attachment.create({
      data: {
        ownerId: userId,
        storageKey,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        sizeBytes: 4,
      },
    });

    return {
      ...actor,
      email,
      bot,
      routine,
      sandbox,
      skill,
      storageKey,
      screenshotKey,
      credential,
      model,
    };
  }

  async function linkedApp(userId: string) {
    const accountId = `account-${randomUUID()}`;
    const sessionId = `session-${randomUUID()}`;
    const server = await prisma.mcpServer.create({
      data: {
        userId,
        name: 'Connected app',
        slug: 'gmail',
        backend: 'COMPOSIO',
        transport: null,
        composioConnection: {
          create: { toolkit: 'gmail', authConfigId: 'test', accountId, sessionId },
        },
      },
    });
    return { serverId: server.id, accountId, sessionId };
  }

  it('requires a recent sign-in and the correct email, and waits for computer transitions', async () => {
    const owner = await fixture();
    const other = await signIn(prisma);
    userIds.push(other.userId);
    const server = request(app.getHttpServer());
    await server.delete('/api/v1/account').send({ email: owner.email }).expect(401);
    await server.post('/api/v1/auth/delete-user').set(owner.headers).send({}).expect(404);
    await server
      .delete('/api/v1/account')
      .set(other.headers)
      .send({ email: owner.email })
      .expect(400);
    await server
      .post('/api/v1/account/reset')
      .set(owner.headers)
      .send({ email: owner.email, userId: other.userId })
      .expect(400);
    await prisma.session.updateMany({
      where: { userId: owner.userId },
      data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1_000) },
    });
    await server.get('/api/v1/models').set(owner.headers).expect(200);
    await server
      .delete('/api/v1/account')
      .set(owner.headers)
      .send({ email: owner.email })
      .expect(403);
    await server
      .post('/api/v1/account/reset')
      .set(owner.headers)
      .send({ email: owner.email })
      .expect(403);
    await prisma.session.updateMany({
      where: { userId: owner.userId },
      data: { createdAt: new Date() },
    });
    await prisma.sandbox.update({ where: { id: owner.sandbox.id }, data: { state: 'STARTING' } });
    await server
      .post('/api/v1/account/reset')
      .set(owner.headers)
      .send({ email: owner.email })
      .expect(409);
    expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).not.toBeNull();
    expect(await assets.get(owner.storageKey)).not.toBeNull();
    await prisma.userSettings.delete({ where: { userId: owner.userId } });
  });

  it('rolls back atomically on DB failure, then revokes external apps and respects retry caps after commit', async () => {
    const owner = await fixture();
    const other = await signIn(prisma);
    userIds.push(other.userId);
    const linked = await linkedApp(owner.userId);
    // The only way to produce this cross-owner reference is to bypass the API.
    // It forces a foreign-key failure on User DELETE after prepareWorkspaceCleanup ran.
    await prisma.userSettings.create({
      data: { userId: other.userId, defaultModelId: owner.model.id },
    });
    const erase = () =>
      request(app.getHttpServer())
        .delete('/api/v1/account')
        .set(owner.headers)
        .send({ email: owner.email });
    try {
      await erase().expect(500);
      expect(await prisma.session.count({ where: { userId: owner.userId } })).toBe(1);
      expect(
        await prisma.account.findUnique({ where: { id: owner.credential.id } }),
      ).not.toBeNull();
      expect(await prisma.skill.findUnique({ where: { id: owner.skill.id } })).not.toBeNull();
      expect(
        await prisma.userSettings.findUnique({ where: { userId: owner.userId } }),
      ).not.toBeNull();
      expect(
        await prisma.composioConnection.findUnique({ where: { serverId: linked.serverId } }),
      ).not.toBeNull();
      expect(await prisma.sandboxDeletion.count({ where: { sandboxId: owner.sandbox.id } })).toBe(
        0,
      );
      expect(await prisma.composioDeletion.count({ where: { remoteId: linked.accountId } })).toBe(
        0,
      );
      expect(await assets.get(owner.storageKey)).not.toBeNull();
      expect(composioPort.deleteAccount).not.toHaveBeenCalledWith(
        linked.accountId,
        expect.anything(),
      );
    } finally {
      await prisma.userSettings.deleteMany({ where: { userId: other.userId } });
    }

    let sessionVerified = false;
    let failAccountAttempts = 1;
    composioPort.deleteSession.mockImplementation(async (id) => {
      if (id !== linked.sessionId) return;
      expect(await prisma.user.count({ where: { id: owner.userId } })).toBe(0);
      expect(await prisma.composioConnection.count({ where: { serverId: linked.serverId } })).toBe(
        0,
      );
      sessionVerified = true;
    });
    composioPort.deleteAccount.mockImplementation(async (id) => {
      if (id === linked.accountId && failAccountAttempts > 0) {
        failAccountAttempts -= 1;
        throw new Error('Provider unavailable');
      }
      composioPort.accounts.delete(id);
    });
    try {
      const response = await erase().expect(204);
      expect(response.headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringMatching(/session_token=.*Max-Age=0/i)]),
      );
      await expect
        .poll(async () => {
          const row = await prisma.composioDeletion.findUnique({
            where: { kind_remoteId: { kind: 'ACCOUNT', remoteId: linked.accountId } },
          });
          return row !== null && row.attempts === 1 && row.retryAt.getTime() > Date.now();
        })
        .toBe(true);
      expect(sessionVerified).toBe(true);
      expect(await prisma.composioDeletion.count({ where: { remoteId: linked.sessionId } })).toBe(
        0,
      );

      // Exhausting attempts drops the stuck row instead of looping forever.
      await prisma.composioDeletion.updateMany({
        where: { remoteId: linked.accountId },
        data: { retryAt: new Date(0), attempts: OUTBOX_MAX_ATTEMPTS - 1 },
      });
      failAccountAttempts = 1;
      await composio.sweepAccountCleanup();
      expect(await prisma.composioDeletion.count({ where: { remoteId: linked.accountId } })).toBe(
        0,
      );
      expect(composioPort.deleteAccount).toHaveBeenCalledWith(linked.accountId, expect.anything());
    } finally {
      composioPort.deleteSession.mockImplementation(async () => undefined);
      composioPort.deleteAccount.mockImplementation(async (id) => {
        composioPort.accounts.delete(id);
      });
    }
  });

  it.each(['reset', 'delete'] as const)(
    '%s erases just the owner’s workspace, stored bytes, and active runtime state',
    async (action) => {
      const owner = await fixture();
      const other = await signIn(prisma);
      userIds.push(other.userId);
      const otherBot = await prisma.bot.create({
        data: {
          userId: other.userId,
          name: 'Keep',
          role: '',
          avatarColor: '#000000',
          systemPrompt: '',
        },
      });
      const magicLinkId = randomUUID();
      const electronCodeId = randomUUID();
      const secondToken = randomUUID();
      await prisma.session.create({
        data: {
          id: randomUUID(),
          token: secondToken,
          userId: owner.userId,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const expiresAt = new Date(Date.now() + 60_000);
      await prisma.verification.createMany({
        data: [
          {
            id: magicLinkId,
            identifier: `magic-link:${magicLinkId}`,
            value: JSON.stringify({ type: 'magic-link', email: owner.email }),
            expiresAt,
          },
          {
            id: electronCodeId,
            identifier: `electron:${electronCodeId}`,
            value: JSON.stringify({ userId: owner.userId }),
            expiresAt,
          },
        ],
      });

      const abortSpy = vi.spyOn(chat, 'abortUserRuns');
      const kickSpy = vi.spyOn(connectors, 'kickUser');
      try {
        const server = request(app.getHttpServer());
        const call =
          action === 'reset'
            ? server.post('/api/v1/account/reset')
            : server.delete('/api/v1/account');
        await call.set(owner.headers).send({ email: owner.email.toUpperCase() }).expect(204);

        expect(abortSpy).toHaveBeenCalledWith(owner.userId, [owner.bot.id]);
        expect(kickSpy).toHaveBeenCalledWith(owner.userId);
        expect(routineScheduler.unschedule).toHaveBeenCalledWith(owner.routine.id);
      } finally {
        abortSpy.mockRestore();
        kickSpy.mockRestore();
      }

      expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).toBeNull();
      expect(await prisma.skill.findUnique({ where: { id: owner.skill.id } })).toBeNull();
      expect(await prisma.task.count({ where: { userId: owner.userId } })).toBe(0);
      const settings = await prisma.userSettings.findUnique({ where: { userId: owner.userId } });
      if (action === 'reset') {
        // A reset with no `items` (an older desktop) erases every model, so the
        // choices pointing at them go, but the person's language stays.
        expect(settings).toMatchObject({
          defaultModelId: null,
          codingModelId: null,
          utilityModelId: null,
          decisionModel: null,
          decisionApiKeyCiphertext: null,
          decisionApiKeyVersion: null,
          decisionApiKeySetAt: null,
          language: 'fr',
        });
      } else {
        expect(settings).toBeNull();
      }
      expect(await prisma.providerConnection.count({ where: { userId: owner.userId } })).toBe(0);
      expect(await prisma.bot.findUnique({ where: { id: otherBot.id } })).not.toBeNull();
      await expect.poll(() => assets.get(owner.storageKey)).toBeNull();
      await expect.poll(() => assets.get(owner.screenshotKey)).toBeNull();
      await expect
        .poll(() => sandboxProvider.retainWorkspace.mock.calls)
        .toContainEqual([
          expect.objectContaining({ botId: owner.sandbox.id, orphaned: true, retentionMs: 0 }),
        ]);

      const credential = await prisma.account.findUnique({ where: { id: owner.credential.id } });
      if (action === 'reset') {
        expect(credential).toMatchObject({ userId: owner.userId });
        const server = request(app.getHttpServer());
        const response = await server
          .post('/api/v1/onboarding/bootstrap')
          .set(owner.headers)
          .send({})
          .expect(200);
        expect(response.body).toMatchObject({
          isNewAccount: true,
          onboarding: { welcomeSeen: false },
        });
      } else {
        expect(await prisma.user.findUnique({ where: { id: owner.userId } })).toBeNull();
        expect(await prisma.verification.findUnique({ where: { id: magicLinkId } })).toBeNull();
        expect(await prisma.verification.findUnique({ where: { id: electronCodeId } })).toBeNull();
        expect(credential).toBeNull();
        const server = request(app.getHttpServer());
        await server.get('/api/v1/models').set(owner.headers).expect(401);
        await server
          .get('/api/v1/models')
          .set('Authorization', `Bearer ${secondToken}`)
          .expect(401);
      }
      await request(app.getHttpServer()).get('/api/v1/models').set(other.headers).expect(200);
      await prisma.verification.deleteMany({ where: { id: { in: [magicLinkId, electronCodeId] } } });
    },
  );

  function resetOnly(
    owner: { headers: { Authorization: string }; email: string },
    items: string[],
  ) {
    return request(app.getHttpServer())
      .post('/api/v1/account/reset')
      .set(owner.headers)
      .send({ email: owner.email, items });
  }

  /** Settings that still name a kept model would block the user's cascade in afterAll. */
  async function releaseModels(userId: string) {
    await prisma.userSettings.deleteMany({ where: { userId } });
  }

  it('reset with only memories and work keeps bots, files and links', async () => {
    const owner = await fixture();
    const linked = await linkedApp(owner.userId);
    await prisma.memory.create({
      data: { userId: owner.userId, kind: 'FACT', source: 'TOLD', text: 'Likes tea' },
    });
    const abortSpy = vi.spyOn(chat, 'abortUserRuns');
    const kickSpy = vi.spyOn(connectors, 'kickUser');
    vi.mocked(routineScheduler.unschedule).mockClear();
    try {
      await resetOnly(owner, ['memories', 'work']).expect(204);
      expect(abortSpy).not.toHaveBeenCalled();
      expect(kickSpy).not.toHaveBeenCalled();
      expect(routineScheduler.unschedule).not.toHaveBeenCalled();
    } finally {
      abortSpy.mockRestore();
      kickSpy.mockRestore();
    }

    expect(await prisma.memory.count({ where: { userId: owner.userId } })).toBe(0);
    expect(await prisma.task.count({ where: { userId: owner.userId } })).toBe(0);
    expect(await prisma.project.count({ where: { userId: owner.userId } })).toBe(0);
    expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).not.toBeNull();
    expect(await prisma.skill.findUnique({ where: { id: owner.skill.id } })).not.toBeNull();
    expect(await prisma.routine.findUnique({ where: { id: owner.routine.id } })).not.toBeNull();
    expect(await assets.get(owner.storageKey)).not.toBeNull();
    expect(await prisma.providerConnection.count({ where: { userId: owner.userId } })).toBe(1);
    expect(
      await prisma.composioConnection.findUnique({ where: { serverId: linked.serverId } }),
    ).not.toBeNull();
    expect(await prisma.userSettings.findUnique({ where: { userId: owner.userId } })).toMatchObject(
      { defaultModelId: owner.model.id },
    );
    await releaseModels(owner.userId);
  });

  /** One of each link to the outside: a plugin, Telegram, a paired folder and a model. */
  async function linkedFixture() {
    const owner = await fixture();
    const { userId } = owner;
    const linked = await linkedApp(userId);
    await prisma.telegramLinkTicket.create({
      data: { tokenHash: randomUUID(), userId, expiresAt: new Date(Date.now() + 60_000) },
    });
    await prisma.localConnector.create({
      data: { userId, name: 'Laptop', tokenHash: randomUUID(), tokenPrefix: 'test' },
    });
    return { ...owner, linked };
  }

  async function linksOf(userId: string) {
    return {
      models: await prisma.providerConnection.count({ where: { userId } }),
      plugins: await prisma.mcpServer.count({ where: { userId } }),
      telegram: await prisma.telegramLinkTicket.count({ where: { userId } }),
      localConnectors: await prisma.localConnector.count({ where: { userId } }),
    };
  }

  it('the default selection starts the crew over and leaves every outside link alone', async () => {
    const owner = await linkedFixture();
    const { userId } = owner;
    await prisma.memory.create({
      data: { userId, kind: 'FACT', source: 'TOLD', text: 'Likes tea' },
    });
    const kickSpy = vi.spyOn(connectors, 'kickUser');
    composioPort.deleteAccount.mockClear();
    try {
      await resetOnly(owner, [...DEFAULT_RESET_ITEMS]).expect(204);
      // The connector client never reconnects after this close.
      expect(kickSpy).not.toHaveBeenCalled();
    } finally {
      kickSpy.mockRestore();
    }

    expect(await prisma.bot.count({ where: { userId } })).toBe(0);
    expect(await prisma.memory.count({ where: { userId } })).toBe(0);
    expect(await prisma.project.count({ where: { userId } })).toBe(0);
    expect(await linksOf(userId)).toEqual({
      models: 1,
      plugins: 1,
      telegram: 1,
      localConnectors: 1,
    });
    expect(composioPort.deleteAccount).not.toHaveBeenCalled();
    expect(await prisma.userSettings.findUnique({ where: { userId } })).toMatchObject({
      defaultModelId: owner.model.id,
      language: 'fr',
    });
    await releaseModels(userId);
  });

  it.each(['plugins', 'telegram', 'localConnectors'] as const)(
    'reset with only %s drops that link and nothing else',
    async (item) => {
      const owner = await linkedFixture();
      const { userId } = owner;
      const abortSpy = vi.spyOn(chat, 'abortUserRuns');
      const kickSpy = vi.spyOn(connectors, 'kickUser');
      try {
        await resetOnly(owner, [item]).expect(204);
        expect(abortSpy).not.toHaveBeenCalled();
        expect(kickSpy).toHaveBeenCalledTimes(item === 'localConnectors' ? 1 : 0);
      } finally {
        abortSpy.mockRestore();
        kickSpy.mockRestore();
      }

      expect(await linksOf(userId)).toEqual({
        models: 1,
        plugins: 1,
        telegram: 1,
        localConnectors: 1,
        [item]: 0,
      });
      if (item === 'plugins') {
        await expect
          .poll(() => composioPort.deleteAccount.mock.calls.map(([id]) => id))
          .toContain(owner.linked.accountId);
      }
      expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).not.toBeNull();
      expect(await prisma.task.count({ where: { userId } })).toBe(1);
      await releaseModels(userId);
    },
  );

  it('erased memories are not learned again from the chats a reset kept', async () => {
    const owner = await fixture();
    const { userId } = owner;
    const conversation = await prisma.conversation.create({ data: { botId: owner.bot.id } });
    for (let line = 0; line < 10; line += 1) {
      await prisma.message.create({
        data: { conversationId: conversation.id, author: 'USER', content: `I like tea ${line}` },
      });
    }
    let reads = 0;
    const extractorFor: ExtractorFor = async (sweptUserId) => async () => {
      // The sweep covers every bot on the server; propose nothing for the rest.
      if (sweptUserId !== userId) return [];
      reads += 1;
      // The reset lands while the first pass is still waiting on its model.
      if (reads === 1) await resetOnly(owner, ['memories']).expect(204);
      return [{ text: 'Likes tea', kind: 'FACT', scope: 'workspace' }];
    };
    const distiller = app.get(MemoryDistillService);
    await distiller.sweep(extractorFor);
    await distiller.sweep(extractorFor);

    expect(await prisma.memory.count({ where: { userId } })).toBe(0);
    expect(reads).toBe(1);
    await releaseModels(userId);
  });

  it('waits for a memory pass that is already writing, then erases what it wrote', async () => {
    const owner = await fixture();
    const { userId } = owner;
    let reset: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(
      async (tx) => {
        await lockMemoryDistillation(tx, userId);
        reset = resetOnly(owner, ['memories'])
          .expect(204)
          .then(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The foreign key takes a share lock on the account, so a reset that
        // locked the account before queueing here would deadlock.
        await tx.memory.create({
          data: { userId, kind: 'FACT', source: 'DISTILLED', text: 'Likes tea' },
        });
      },
      { timeout: 10_000 },
    );
    await reset;
    expect(await prisma.memory.count({ where: { userId } })).toBe(0);
    await releaseModels(userId);
  });

  it('reset with bots keeps Work unassigned and user deliverables', async () => {
    const owner = await fixture();
    const { userId } = owner;
    const task = await prisma.task.findFirstOrThrow({ where: { userId } });
    await prisma.task.update({ where: { id: task.id }, data: { assigneeBotId: owner.bot.id } });
    const link = await prisma.deliverable.create({
      data: { userId, kind: 'LINK', title: 'Spec', url: 'https://example.com/spec' },
    });
    const reportKey = `attachments/${randomUUID()}`;
    await assets.put(reportKey, Buffer.from('report'), 'text/plain');
    const report = await prisma.attachment.create({
      data: {
        ownerId: userId,
        storageKey: reportKey,
        filename: 'report.txt',
        mimeType: 'text/plain',
        sizeBytes: 6,
      },
    });
    const delivered = await prisma.deliverable.create({
      data: { userId, kind: 'FILE', title: 'Report', botId: owner.bot.id, attachmentId: report.id },
    });
    const crewWide = await prisma.memory.create({
      data: { userId, kind: 'FACT', source: 'TOLD', text: 'Crew-wide' },
    });
    const botOnly = await prisma.memory.create({
      data: { userId, botId: owner.bot.id, kind: 'FACT', source: 'TOLD', text: 'Bot only' },
    });

    const kickSpy = vi.spyOn(connectors, 'kickUser');
    try {
      await resetOnly(owner, ['bots']).expect(204);
      expect(kickSpy).not.toHaveBeenCalled();
    } finally {
      kickSpy.mockRestore();
    }

    expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).toBeNull();
    expect(await prisma.skill.findUnique({ where: { id: owner.skill.id } })).toBeNull();
    expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({
      assigneeBotId: null,
    });
    expect(await prisma.taskEvent.count({ where: { taskId: task.id, type: 'UNASSIGNED' } })).toBe(
      1,
    );
    expect(await prisma.deliverable.findUnique({ where: { id: link.id } })).not.toBeNull();
    expect(await prisma.deliverable.findUnique({ where: { id: delivered.id } })).toBeNull();
    await expect.poll(() => assets.get(reportKey)).toBeNull();
    await expect.poll(() => assets.get(owner.storageKey)).toBeNull();
    expect(await prisma.memory.findUnique({ where: { id: crewWide.id } })).not.toBeNull();
    expect(await prisma.memory.findUnique({ where: { id: botOnly.id } })).toBeNull();
    expect(await prisma.providerConnection.count({ where: { userId } })).toBe(1);
    expect(await prisma.userSettings.findUnique({ where: { userId } })).toMatchObject({
      defaultModelId: owner.model.id,
      language: 'fr',
    });
    await releaseModels(userId);
  });

  it('reset with models moves kept bots to the default model', async () => {
    const owner = await fixture();
    const { userId } = owner;
    await prisma.bot.update({
      where: { id: owner.bot.id },
      data: { modelId: owner.model.id, codingModelId: owner.model.id },
    });
    const included = await prisma.providerConnection.create({
      data: { userId, kind: 'CREWAID', name: 'Included' },
    });
    const includedModel = await prisma.providerModel.create({
      data: {
        connectionId: included.id,
        upstreamModelId: 'included',
        label: 'Included',
        contextWindow: 4096,
      },
    });
    const second = await prisma.bot.create({
      data: {
        userId,
        name: 'Second',
        role: '',
        avatarColor: '#000000',
        systemPrompt: '',
        modelId: includedModel.id,
      },
    });

    await resetOnly(owner, ['models']).expect(204);

    expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).toMatchObject({
      modelId: 'default',
      codingModelId: null,
    });
    expect(await prisma.bot.findUnique({ where: { id: second.id } })).toMatchObject({
      modelId: includedModel.id,
    });
    expect(await prisma.userSettings.findUnique({ where: { userId } })).toMatchObject({
      defaultModelId: null,
      codingModelId: null,
      utilityModelId: null,
      language: 'fr',
    });
    expect(
      await prisma.providerConnection.count({ where: { userId, kind: { not: 'CREWAID' } } }),
    ).toBe(0);
    expect(
      await prisma.providerModel.findUnique({ where: { id: includedModel.id } }),
    ).not.toBeNull();
  });

  it('a starting computer blocks only a reset that erases bots', async () => {
    const owner = await fixture();
    await prisma.sandbox.update({ where: { id: owner.sandbox.id }, data: { state: 'STARTING' } });
    await resetOnly(owner, ['memories']).expect(204);
    await resetOnly(owner, ['bots']).expect(409);
    expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).not.toBeNull();
    await releaseModels(owner.userId);
  });

  it('refuses an empty, duplicate or unknown selection', async () => {
    const owner = await fixture();
    await resetOnly(owner, []).expect(400);
    await resetOnly(owner, ['bots', 'bots']).expect(400);
    await resetOnly(owner, ['email']).expect(400);
    expect(await prisma.bot.findUnique({ where: { id: owner.bot.id } })).not.toBeNull();
    await releaseModels(owner.userId);
  });
});
