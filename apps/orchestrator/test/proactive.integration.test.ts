import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpException, HttpStatus, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OWNED_RESOURCE } from '../src/ownership/owned-resource.decorator.js';
import { ProactiveController } from '../src/proactive/proactive.controller.js';
import { ProactiveSweepService } from '../src/proactive/proactive.queue.js';
import { ProactiveRunnerService } from '../src/proactive/proactive-runner.service.js';
import { ProactiveService } from '../src/proactive/proactive.service.js';
import { ChatSendService } from '../src/chat/chat-send.service.js';
import { OnboardingService } from '../src/experience/onboarding.service.js';
import { AccountService } from '../src/account/account.service.js';
import { BotsService } from '../src/bots/bots.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ROUTINE_SCHEDULER, type RoutineScheduler } from '../src/routines/routine.queue.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { signIn, signOutAndDelete } from './auth-fixture.js';

describe('Proactive Chief of Staff (Task 7 unit & contract suite)', () => {
  it('resolves ProactiveController DI without design:paramtypes and pins @OwnedResource("initiative")', async () => {
    const expectedDeps = [
      { index: 0, param: ProactiveService },
      { index: 1, param: ProactiveRunnerService },
    ];
    const original = Reflect.getOwnMetadata('design:paramtypes', ProactiveController);
    Reflect.deleteMetadata('design:paramtypes', ProactiveController);
    try {
      const deps = Reflect.getMetadata('self:paramtypes', ProactiveController) as
        | Array<{ index: number; param: unknown }>
        | undefined;
      expect(deps?.slice().sort((a, b) => a.index - b.index)).toEqual(expectedDeps);

      const moduleRef = await Test.createTestingModule({
        controllers: [ProactiveController],
        providers: [
          { provide: ProactiveService, useValue: {} },
          { provide: ProactiveRunnerService, useValue: {} },
        ],
      }).compile();
      try {
        expect(moduleRef.get(ProactiveController)).toBeInstanceOf(ProactiveController);
      } finally {
        await moduleRef.close();
      }
    } finally {
      if (original === undefined) Reflect.deleteMetadata('design:paramtypes', ProactiveController);
      else Reflect.defineMetadata('design:paramtypes', original, ProactiveController);
    }

    expect(Reflect.getMetadata(OWNED_RESOURCE, ProactiveController.prototype.respond)).toEqual({
      kind: 'initiative',
      param: 'id',
    });
    expect(Reflect.getMetadata(OWNED_RESOURCE, ProactiveController.prototype.handoff)).toEqual({
      kind: 'initiative',
      param: 'id',
    });
  });

  it('enforces 5-min per-user manual cooldown with 429 + retryAfterSeconds on POST /proactive/run', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    try {
      const runForUser = vi.fn(async () => ({ outcome: 'silent' as const }));
      const controller = new ProactiveController({} as never, { runForUser } as never);

      await expect(controller.run({ userId: 'u-1' } as never)).resolves.toEqual({
        outcome: 'silent',
      });
      await expect(controller.run({ userId: 'u-2' } as never)).resolves.toEqual({
        outcome: 'silent',
      });

      vi.advanceTimersByTime(30_000); // 30s later: still inside 300s cooldown for u-1
      let thrown: unknown;
      try {
        await controller.run({ userId: 'u-1' } as never);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(HttpException);
      expect((thrown as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((thrown as HttpException).getResponse()).toMatchObject({
        retryAfterSeconds: 270,
      });

      vi.advanceTimersByTime(270_000); // cooldown elapsed
      await expect(controller.run({ userId: 'u-1' } as never)).resolves.toEqual({
        outcome: 'silent',
      });
      expect(runForUser).toHaveBeenCalledTimes(3);

      // u-3 returns 'busy' -> must NOT start cooldown lockout
      runForUser.mockResolvedValueOnce({ outcome: 'busy' as never });
      await expect(controller.run({ userId: 'u-3' } as never)).resolves.toEqual({
        outcome: 'busy',
      });
      runForUser.mockResolvedValueOnce({ outcome: 'no_model' as never });
      await expect(controller.run({ userId: 'u-3' } as never)).resolves.toEqual({
        outcome: 'no_model',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ProactiveSweepService backfills missing settings, enforces per-user advisory lock, and bounds concurrency', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    let concurrent = 0;
    let peak = 0;
    const dueIds = Array.from({ length: 6 }, (_, i) => `u-${i + 1}`);
    const settingsStore = new Map<string, Record<string, unknown>>(
      dueIds.map((id) => [
        id,
        { userId: id, enabled: true, pausedByBackoffAt: null, nextDueAt: now, lastEvaluatedAt: null },
      ]),
    );
    const ensureSettings = vi.fn(async (userId: string) => ({
      settings: { userId },
      timezone: 'UTC',
    }));

    const prisma = {
      user: {
        findMany: vi.fn(async () => [{ id: 'u-backfill' }]),
      },
      proactiveSettings: {
        findMany: vi.fn(async () => dueIds.map((userId) => ({ userId }))),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...vals: unknown[]) => {
            const uid = vals[1];
            // Simulate another worker already holding advisory lock on u-2.
            return [{ locked: uid !== 'u-2' }];
          }),
          proactiveSettings: {
            findUnique: vi.fn(async ({ where: { userId } }: { where: { userId: string } }) =>
              settingsStore.get(userId) ?? null,
            ),
            update: vi.fn(
              async ({
                where: { userId },
                data,
              }: {
                where: { userId: string };
                data: Record<string, unknown>;
              }) => {
                const row = settingsStore.get(userId)!;
                Object.assign(row, data);
                return row;
              },
            ),
          },
        };
        return fn(tx);
      }),
    };

    const runForUser = vi.fn(async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise((r) => setTimeout(r, 15));
      concurrent -= 1;
      return { outcome: 'silent' as const };
    });

    const sweep = new ProactiveSweepService(
      prisma as never,
      { ensureSettings } as never,
      { runForUser } as never,
      false,
      0,
    );

    const stats = await sweep.sweep(now);
    expect(ensureSettings).toHaveBeenCalledWith('u-backfill');
    expect(runForUser).not.toHaveBeenCalledWith('u-2', expect.anything());
    expect(stats.claimed).toBe(5);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it('OnboardingService.bootstrap seeds ProactiveSettings with 12h grace window when creating MAIN bot', async () => {
    const upsertProactive = vi.fn(async () => ({}));
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(async () => 1),
          user: { findFirst: vi.fn(async () => ({ name: 'Alex', settings: { timezone: 'UTC' } })) },
          bot: {
            findFirst: vi.fn(async () => null),
            count: vi.fn(async () => 0),
            create: vi.fn(async () => ({ id: 'bot-main', name: 'Crewaid', kind: 'MAIN' })),
          },
          userOnboarding: {
            upsert: vi.fn(async () => ({ welcomeSeen: true, discovery: 'NEW' })),
          },
          sandbox: { findFirst: vi.fn(async () => null) },
          conversation: { create: vi.fn(async () => ({ id: 'conv-main' })) },
          proactiveSettings: { upsert: upsertProactive },
        }),
      ),
    };
    const svc = new OnboardingService(prisma as never, { emitBotsChanged: vi.fn() } as never);
    await svc.bootstrap('u-new');
    expect(upsertProactive).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u-new' },
        create: expect.objectContaining({
          userId: 'u-new',
          enabled: true,
          nextDueAt: expect.any(Date),
        }),
      }),
    );
    const createdAt = Date.now();
    const firstArg = upsertProactive.mock.calls[0]?.[0] as unknown as {
      create: { nextDueAt: Date };
    };
    expect(firstArg.create.nextDueAt.getTime() - createdAt).toBeGreaterThanOrEqual(
      11.5 * 3600_000,
    );
  });

  it('ChatSendService.admit calls proactive.noteUserReplyToMain only for visible USER messages to MAIN and swallows errors', async () => {
    const noteUserReplyToMain = vi.fn(async () => {
      throw new Error('non-fatal');
    });
    const makeChat = (botKind: 'MAIN' | 'STANDARD') => {
      let lastStoredMessage: Record<string, unknown> | null = null;
      let agentTurnCreated = false;
      const tx = {
        $executeRaw: vi.fn(async () => 1),
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
          const sql = strings.join(' ');
          if (sql.includes('clock_timestamp')) return [{ now: new Date() }];
          if (sql.includes('"AgentTurn"')) {
            if (!agentTurnCreated) return [];
            return [
              {
                id: vals[0],
                triggerMessageId: lastStoredMessage?.['id'] ?? 'm-1',
                status: 'running',
                workerId: null,
                leaseExpiresAt: null,
                cancelRequested: false,
                activeKey: null,
                driverEpoch: 0,
              },
            ];
          }
          return [{ id: 'row-1' }];
        }),
        agentTurn: {
          findFirst: vi.fn(async () => null),
          create: vi.fn(async () => ({})),
          createMany: vi.fn(async () => {
            agentTurnCreated = true;
            return { count: 1 };
          }),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        runInterrupt: {
          findMany: vi.fn(async () => []),
          count: vi.fn(async () => 0),
        },
        bot: { update: vi.fn(async () => ({})) },
        message: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            lastStoredMessage = { id: data['id'] ?? 'm-1', sequence: 1, ...data };
            return lastStoredMessage;
          }),
          findFirst: vi.fn(async () => lastStoredMessage),
        },
      };
      const prisma = {
        bot: {
          findFirst: vi.fn(async () => ({
            id: 'bot-1',
            kind: botKind,
            name: 'Crewaid',
            role: 'Main',
            modelId: 'default',
            codingModelId: null,
            reasoningEffort: null,
            systemPrompt: '',
            autoReviewRules: [],
            approvalMode: 'ASK',
            sandboxId: null,
            group: null,
            conversation: { id: 'conv-1' },
            user: { settings: null },
          })),
        },
        attachment: { count: vi.fn(async () => 0), updateMany: vi.fn(async () => ({})) },
        task: { findFirst: vi.fn(async () => null) },
        message: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
        $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
      };
      const chat = new ChatSendService(
        prisma as never,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never,
        { emitCreated: vi.fn(), emitRunState: vi.fn() } as never,
        { use: vi.fn() } as never,
        { execute: vi.fn(async () => ({ status: 'completed', usage: {} })) } as never,
        { settle: vi.fn(async () => ({ kind: 'completed', botId: 'bot-1' })) } as never,
        { register: vi.fn(), start: vi.fn(), stop: vi.fn() } as never,
        undefined,
        { noteUserReplyToMain } as never,
      );
      vi.spyOn(chat as unknown as { start: () => Promise<void> }, 'start').mockResolvedValue(
        undefined,
      );
      return chat;
    };

    const asParams = (runId: string, id: string, content: string, threadId = 'conv-1') =>
      ({
        threadId,
        runId,
        tools: [],
        aguiContext: [],
        state: {},
        forwardedProps: {},
        messages: [{ id, role: 'user', content }],
      }) as unknown as Parameters<ChatSendService['admit']>[2];

    const mainChat = makeChat('MAIN');
    await mainChat.admit('u-1', 'bot-1', asParams('run-1', 'm-1', 'Hey Crewaid'));
    expect(noteUserReplyToMain).toHaveBeenCalledTimes(1);
    expect(noteUserReplyToMain).toHaveBeenCalledWith('u-1');

    // Hidden system event must NOT count as a user reply
    await mainChat.admit(
      'u-1',
      'bot-1',
      asParams('run-2', 'm-2', '[System Event] Proactive check-in'),
    );
    expect(noteUserReplyToMain).toHaveBeenCalledTimes(1);

    // STANDARD bot message must NOT call noteUserReplyToMain
    const stdChat = makeChat('STANDARD');
    await stdChat.admit('u-1', 'bot-1', asParams('run-3', 'm-3', 'Hello specialist'));
    expect(noteUserReplyToMain).toHaveBeenCalledTimes(1);
  });

  it('AccountService.reset (bots & memories) and BotsService.remove preserve choices and clean runtime state', async () => {
    const deleteInitiatives = vi.fn(async () => ({ count: 2 }));
    const updateInitiatives = vi.fn(async () => ({ count: 1 }));
    const updateProactiveSettings = vi.fn(async () => ({ count: 1 }));
    const emitProactiveUpdated = vi.fn();

    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ email: 'a@b.com' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
      routine: { findMany: vi.fn(async () => []) },
      skill: { deleteMany: vi.fn(async () => ({})) },
      attachment: { deleteMany: vi.fn(async () => ({})) },
      bot: { deleteMany: vi.fn(async () => ({})) },
      botGroup: { deleteMany: vi.fn(async () => ({})) },
      sandbox: { deleteMany: vi.fn(async () => ({})) },
      userOnboarding: { deleteMany: vi.fn(async () => ({})) },
      templateInstallation: { deleteMany: vi.fn(async () => ({})) },
      workflowChainState: { deleteMany: vi.fn(async () => ({})) },
      boardEntry: { deleteMany: vi.fn(async () => ({})) },
      boardRevision: { deleteMany: vi.fn(async () => ({})) },
      userSettings: { findFirst: vi.fn(async () => ({ timezone: 'UTC' })) },
      initiative: { deleteMany: deleteInitiatives, updateMany: updateInitiatives },
      proactiveSettings: { updateMany: updateProactiveSettings },
      memory: { deleteMany: vi.fn(async () => ({})) },
      memoryTombstone: { deleteMany: vi.fn(async () => ({})) },
    };

    const account = new AccountService(
      { $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)) } as never,
      { drainQueuedDeletions: vi.fn(async () => {}) } as never,
      { purgeQueued: vi.fn(async () => {}) } as never,
      { removeAccountLinks: vi.fn(), retireAccountLinks: vi.fn() } as never,
      { sweepAccountCleanup: vi.fn() } as never,
      { abortUserRuns: vi.fn() } as never,
      { kickUser: vi.fn() } as never,
      { unschedule: vi.fn() } as never,
      { emitBotsChanged: vi.fn(), emitProactiveUpdated } as never,
    );

    await account.reset('u-1', 'a@b.com', ['bots']);
    expect(deleteInitiatives).toHaveBeenCalledWith({ where: { userId: 'u-1' } });
    expect(updateProactiveSettings).toHaveBeenCalledWith({
      where: { userId: 'u-1' },
      data: expect.objectContaining({
        mutedBotIds: [],
        consecutiveIgnored: 0,
        pausedByBackoffAt: null,
        lastEvaluatedAt: null,
        lastDeliveredAt: null,
        nextDueAt: expect.any(Date),
      }),
    });
    const resetData = updateProactiveSettings.mock.calls[0]?.[0] as unknown as {
      data: Record<string, unknown>;
    };
    expect(resetData.data).not.toHaveProperty('enabled');
    expect(resetData.data).not.toHaveProperty('cadence');
    expect(resetData.data).not.toHaveProperty('mode');
    expect(emitProactiveUpdated).toHaveBeenCalledWith('u-1', { reason: 'settings' });

    tx.$queryRaw.mockResolvedValueOnce([{ email: 'a@b.com' }]);
    await account.reset('u-1', 'a@b.com', ['memories']);
    expect(deleteInitiatives).toHaveBeenCalledWith({
      where: { userId: 'u-1', status: 'DISMISSED_ANGLE' },
    });
    expect(updateInitiatives).toHaveBeenCalledWith({
      where: { userId: 'u-1', feedbackNote: { not: null } },
      data: { feedbackNote: null },
    });

    // BotsService.remove prunes deleted botId from ProactiveSettings.mutedBotIds
    const updateMuted = vi.fn(async () => ({}));
    const botsPrisma = {
      $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(async () => 1),
          bot: {
            findFirst: vi.fn(async () => ({
              id: 'bot-spec-1',
              userId: 'u-1',
              kind: 'STANDARD',
              name: 'Nova',
              sandboxId: null,
            })),
            delete: vi.fn(async () => ({})),
          },
          task: {
            findMany: vi.fn(async () => []),
            updateMany: vi.fn(async () => ({})),
          },
          deliverable: { findMany: vi.fn(async () => []) },
          attachment: { findMany: vi.fn(async () => []), deleteMany: vi.fn(async () => ({})) },
          proactiveSettings: {
            findUnique: vi.fn(async () => ({ mutedBotIds: ['bot-spec-1', 'bot-spec-2'] })),
            update: updateMuted,
          },
        }),
      ),
    };
    const botsService = new BotsService(
      botsPrisma as never,
      { emitBotsChanged: vi.fn(), emitWorkChanged: vi.fn() } as never,
      { attachSession: vi.fn(), listManagedSessions: vi.fn() } as never,
      { releaseSeat: vi.fn() } as never,
    );
    await botsService.remove('u-1', 'bot-spec-1');
    expect(updateMuted).toHaveBeenCalledWith({
      where: { userId: 'u-1' },
      data: { mutedBotIds: ['bot-spec-2'] },
    });
  });
});

describe.skipIf(!process.env['DATABASE_URL'])('Proactive HTTP & DB integration (Review Focus #5)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let proactive: ProactiveService;
  let chat: ChatSendService;
  let artifactDir: string;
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
    artifactDir = await mkdtemp(join(tmpdir(), 'crewaid-proactive-'));
    process.env['ARTIFACT_DIR'] = artifactDir;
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
    proactive = app.get(ProactiveService);
    chat = app.get(ChatSendService);
  });

  afterAll(async () => {
    for (const userId of userIds) await signOutAndDelete(prisma, userId);
    await app?.close();
    if (artifactDir !== undefined) await rm(artifactDir, { recursive: true, force: true });
  });

  it('enforces settings, foreign 404 ownership, 2-ignore backoff, and direct-reply recovery', async () => {
    const owner = await signIn(prisma);
    userIds.push(owner.userId);
    const other = await signIn(prisma);
    userIds.push(other.userId);

    const getRes = await request(app.getHttpServer())
      .get('/api/v1/proactive/settings')
      .set(owner.headers);
    expect(getRes.status).toBe(200);
    expect(getRes.body.settings.enabled).toBe(true);

    const patchRes = await request(app.getHttpServer())
      .patch('/api/v1/proactive/settings')
      .set(owner.headers)
      .send({ pauseAfterIgnored: 2 });
    expect(patchRes.status).toBe(200);

    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        kind: 'MAIN',
        name: `Crewaid-${randomUUID().slice(0, 6)}`,
        role: 'Main',
        avatarColor: '#4c6ef5',
        avatarShape: 'egg',
        systemPrompt: '',
        modelId: 'default',
        pinned: true,
        conversation: { create: {} },
      },
      include: { conversation: true },
    });

    const staleTime = new Date(Date.now() - 48 * 3600_000);
    await prisma.initiative.createMany({
      data: [
        {
          userId: owner.userId,
          kind: 'SUGGESTION',
          status: 'PROPOSED',
          topicKey: 't1',
          title: 'I1',
          summary: 'S1',
          rationale: 'R1',
          createdAt: staleTime,
        },
        {
          userId: owner.userId,
          kind: 'SUGGESTION',
          status: 'PROPOSED',
          topicKey: 't2',
          title: 'I2',
          summary: 'S2',
          rationale: 'R2',
          createdAt: staleTime,
        },
      ],
    });
    const rec = await proactive.reconcilePendingInitiatives(owner.userId);
    expect(rec.backoffPaused).toBe(true);

    const foreignInit = await prisma.initiative.findFirstOrThrow({
      where: { userId: owner.userId },
    });
    const crossRespond = await request(app.getHttpServer())
      .post(`/api/v1/proactive/initiatives/${foreignInit.id}/respond`)
      .set(other.headers)
      .send({ action: 'skip' });
    expect(crossRespond.status).toBe(404);

    // Reply in MAIN thread recovers backoff cleanly
    const admitted = await chat.admit(owner.userId, bot.id, {
      threadId: bot.conversation!.id,
      runId: `run_${randomUUID().slice(0, 8)}`,
      tools: [],
      aguiContext: [],
      state: {},
      forwardedProps: {},
      messages: [{ id: `msg_${randomUUID().slice(0, 8)}`, role: 'user', content: 'Thanks!' }],
    } as unknown as Parameters<ChatSendService['admit']>[2]);
    await vi.waitFor(async () => {
      const afterSettings = await proactive.getSettings(owner.userId);
      expect(afterSettings.settings.pausedByBackoffAt).toBeNull();
      expect(afterSettings.settings.consecutiveIgnored).toBe(0);
    });
    // Admission clears backoff before the detached turn finishes writing.
    // Deleting its owner during settlement can deadlock the cascade.
    if (admitted.kind !== 'started') throw new Error('Expected a new direct turn');
    await vi.waitFor(
      async () => {
        const turn = await prisma.agentTurn.findUniqueOrThrow({
          where: { id: admitted.runId },
          select: { endedAt: true },
        });
        expect(turn.endedAt).not.toBeNull();
      },
      { timeout: 5000 },
    );
  });
});
