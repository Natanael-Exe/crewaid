/**
 * D-249 through the real application and a real database: a signed webhook
 * wakes its bot over HTTP and an unsigned one cannot, its hourly limit holds
 * on the row, a bot's follow-ups are bounded and end at Stop, and a Work
 * trigger never wakes a bot for its own change.
 */
import 'reflect-metadata';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { ConflictException } from '@nestjs/common';
import { CreateBotWebhookResponseSchema, ListBotWebhooksResponseSchema } from '@crewaid/shared';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ModelResolutionService } from '../src/models/model-resolution.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { AI_TELEMETRY } from '../src/telemetry/ai-telemetry.js';
import { TurnControlService } from '../src/agent/turn-control.service.js';
import { FollowupsService, MAX_FOLLOWUPS_PER_DAY } from '../src/routines/followups.service.js';
import { ROUTINE_SCHEDULER, type RoutineScheduler } from '../src/routines/routine.queue.js';
import { TasksService } from '../src/work/tasks.service.js';
import { USER_ACTOR, type WorkActor } from '../src/work/task-events.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { ScriptedAdapter } from './mod-02-tanstack-harness.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];

describe.skipIf(!DATABASE_URL)('D-249 proactivity (real app, real db)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let base = '';
  let owner: SignedInUser;
  // Webhook signing secrets are sealed with the MCP credential key.
  const previousKey = process.env['CREDENTIAL_KEY'];
  const adapter = new ScriptedAdapter();
  const queued: string[] = [];
  const scheduler: RoutineScheduler = {
    schedule: () => Promise.resolve(),
    unschedule: () => Promise.resolve(),
    scheduled: () => Promise.resolve([]),
    runNow: () => Promise.resolve(),
    scheduleFollowup: (id) => {
      queued.push(id);
      return Promise.resolve();
    },
    cancelFollowup: () => Promise.resolve(),
  };

  beforeAll(async () => {
    process.env['CREDENTIAL_KEY'] = '5a'.repeat(32);
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const { NEST_APP_OPTIONS } = await import('../src/nest-app-options.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(new FakeProvider())
      .overrideProvider(ROUTINE_SCHEDULER)
      .useValue(scheduler)
      .overrideProvider(ModelResolutionService)
      .useValue({
        resolveText: () =>
          Promise.resolve({
            adapter,
            kind: 'custom',
            modelId: 'scripted:test',
            connectionId: 'fixture',
            connectionName: 'Fixture',
            upstreamModelId: 'scripted',
            label: 'Scripted',
            contextWindow: 100000,
            capabilities: { tools: true, vision: false, reasoning: false },
          }),
      })
      .overrideProvider(AI_TELEMETRY)
      .useValue({ record: () => undefined })
      .compile();
    // The production options: the signature is checked over the bytes sent.
    app = moduleRef.createNestApplication(NEST_APP_OPTIONS);
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}/api/v1`;
    prisma = app.get(PrismaService);
    owner = await signIn(prisma, { label: 'proactivity' });
  });
  afterAll(async () => {
    // The message commits before turn admission. Avoid deleting the owning
    // bot under the lease transaction at the end of the last case.
    await vi.waitFor(
      async () => {
        expect(
          await prisma.agentTurn.count({
            where: { bot: { userId: owner.userId }, status: 'running' },
          }),
        ).toBe(0);
        expect(
          await prisma.pendingWorkTrigger.count({
            where: { userId: owner.userId, dispatchedAt: null },
          }),
        ).toBe(0);
      },
      { timeout: 5000 },
    );
    await signOutAndDelete(prisma, owner.userId);
    await app.close();
    if (previousKey === undefined) delete process.env['CREDENTIAL_KEY'];
    else process.env['CREDENTIAL_KEY'] = previousKey;
  });

  async function bot(workTriggers: Record<string, boolean> = {}) {
    const row = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: `pro-${randomUUID()}`,
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
        workTriggers,
      },
    });
    await prisma.conversation.create({ data: { botId: row.id } });
    return row;
  }

  const authed = (path: string, init: { method: string; body?: unknown }) =>
    fetch(`${base}${path}`, {
      method: init.method,
      headers: { ...owner.headers, 'Content-Type': 'application/json' },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    });

  const deliver = (path: string, raw: string, signature?: string) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(signature !== undefined && { 'X-Hub-Signature-256': signature }),
      },
      body: raw,
    });

  const sign = (secret: string, raw: string) =>
    `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

  describe('signed webhooks', () => {
    it('wakes the bot for a signed delivery, and for nothing else', async () => {
      const b = await bot();
      const created = await authed(`/bots/${b.id}/webhooks`, {
        method: 'POST',
        body: {
          name: 'Deploys',
          promptTemplate: 'Say which deploy finished.',
          rateLimitPerHour: 2,
        },
      });
      expect(created.status).toBe(201);
      const hook = CreateBotWebhookResponseSchema.parse(await created.json());
      const listed = ListBotWebhooksResponseSchema.parse(
        await (await authed(`/bots/${b.id}/webhooks`, { method: 'GET' })).json(),
      );
      expect(JSON.stringify(listed)).not.toContain(hook.secret);

      // Pretty-printed on purpose: a re-serialised body would not match.
      const raw = '{\n  "deploy": "api",\n  "status": "finished"\n}';
      const path = `/hooks/${b.id}/${hook.id}`;
      expect((await deliver(path, raw)).status).toBe(401);
      expect((await deliver(path, raw, sign('whsec_not_it', raw))).status).toBe(401);
      expect(
        (await deliver(`/hooks/${b.id}/whk_missing`, raw, sign(hook.secret, raw))).status,
      ).toBe(401);
      expect(await prisma.message.count({ where: { conversation: { botId: b.id } } })).toBe(0);

      const accepted = await deliver(path, raw, sign(hook.secret, raw));
      expect(accepted.status).toBe(202);
      await vi.waitFor(async () =>
        expect(await prisma.agentTurn.count({ where: { botId: b.id, status: 'completed' } })).toBe(
          1,
        ),
      );
      const [posted] = await prisma.message.findMany({
        where: { conversation: { botId: b.id }, author: 'USER' },
        select: { content: true },
      });
      expect(posted?.content).toContain('[Webhook: Deploys]');
      expect(posted?.content).toContain('<untrusted_output source="webhook:Deploys">');
      expect(posted?.content).toContain('"status": "finished"');
    });

    it('holds the hourly limit on the row', async () => {
      const b = await bot();
      const hook = CreateBotWebhookResponseSchema.parse(
        await (
          await authed(`/bots/${b.id}/webhooks`, {
            method: 'POST',
            body: { name: 'Alerts', promptTemplate: 'Read the alert.', rateLimitPerHour: 2 },
          })
        ).json(),
      );
      const raw = '{"alert":"disk"}';
      const path = `/hooks/${b.id}/${hook.id}`;
      const statuses = await Promise.all(
        [0, 1, 2].map(() => deliver(path, raw, sign(hook.secret, raw)).then((r) => r.status)),
      );
      expect(statuses.sort()).toEqual([202, 202, 429]);
      const row = await prisma.botWebhook.findUniqueOrThrow({ where: { id: hook.id } });
      expect(row.rateWindowCount).toBe(2);
    });
  });

  describe('follow-ups', () => {
    it('posts and answers a follow-up when it fires, once', async () => {
      const b = await bot();
      const followups = app.get(FollowupsService);
      const row = await followups.schedule(owner.userId, b.id, {
        delaySeconds: 60,
        prompt: 'check whether the export finished',
      });
      expect(queued).toContain(row.id);

      expect(await followups.fire(row.id)).toMatchObject({ kind: 'fired' });
      expect(await followups.fire(row.id)).toEqual({ kind: 'skipped', reason: 'not-pending' });
      const posted = await prisma.message.findMany({
        where: { conversation: { botId: b.id }, author: 'USER' },
        select: { content: true },
      });
      expect(posted).toHaveLength(1);
      expect(posted[0]?.content).toContain('check whether the export finished');
      expect(await prisma.agentTurn.count({ where: { botId: b.id } })).toBe(1);
    });

    it('refuses more than a day’s worth, fired ones included', async () => {
      const b = await bot();
      await prisma.botFollowup.createMany({
        data: Array.from({ length: MAX_FOLLOWUPS_PER_DAY }, (_, i) => ({
          userId: owner.userId,
          botId: b.id,
          runAt: new Date(),
          prompt: `earlier ${i}`,
          status: 'FIRED' as const,
        })),
      });
      await expect(
        app.get(FollowupsService).schedule(owner.userId, b.id, {
          delaySeconds: 60,
          prompt: 'and again',
        }),
      ).rejects.toThrow(ConflictException);
      expect(await prisma.botFollowup.count({ where: { botId: b.id, status: 'PENDING' } })).toBe(0);
    });

    it('ends a bot’s pending follow-ups at Stop', async () => {
      const b = await bot();
      const followups = app.get(FollowupsService);
      const first = await followups.schedule(owner.userId, b.id, {
        delaySeconds: 60,
        prompt: 'one',
      });
      await followups.schedule(owner.userId, b.id, { delaySeconds: 120, prompt: 'two' });

      app.get(TurnControlService).cancelTurn(owner.userId, b.id);

      await vi.waitFor(async () =>
        expect(await prisma.botFollowup.count({ where: { botId: b.id, status: 'PENDING' } })).toBe(
          0,
        ),
      );
      expect(await followups.fire(first.id)).toEqual({ kind: 'skipped', reason: 'not-pending' });
      expect(await prisma.message.count({ where: { conversation: { botId: b.id } } })).toBe(0);
    });
  });

  describe('Work triggers', () => {
    const wakes = (botId: string, taskId: string) =>
      prisma.message.count({ where: { conversation: { botId }, taskId, author: 'USER' } });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
    const asBot = (botId: string): WorkActor => ({
      kind: 'BOT',
      botId,
      botName: 'fixture',
      messageId: null,
    });

    it('wakes a bot for work the person assigns it, not for work it assigns itself', async () => {
      const b = await bot({ onAssigned: true });
      const tasks = app.get(TasksService);

      const own = await tasks.create(owner.userId, asBot(b.id), {
        title: 'Write the changelog',
        assigneeBotId: b.id,
      });
      await settle();
      expect(await wakes(b.id, own.task!.id)).toBe(0);

      const given = await tasks.create(owner.userId, USER_ACTOR, {
        title: 'Review the release',
        assigneeBotId: b.id,
      });
      await vi.waitFor(async () => expect(await wakes(b.id, given.task!.id)).toBe(1));
    });

    it('wakes a bot when the person unblocks its task, not when it resumes the task itself', async () => {
      const b = await bot({ onUnblocked: true });
      const tasks = app.get(TasksService);
      const { task } = await tasks.create(owner.userId, USER_ACTOR, {
        title: 'Deploy the API',
        assigneeBotId: b.id,
      });
      const block = () =>
        tasks.update(owner.userId, USER_ACTOR, task!.id, {
          status: 'BLOCKED',
          blockedReason: 'needs a key',
        });

      await block();
      await tasks.update(owner.userId, asBot(b.id), task!.id, { status: 'IN_PROGRESS' });
      await settle();
      expect(await wakes(b.id, task!.id)).toBe(0);

      await block();
      await tasks.update(owner.userId, USER_ACTOR, task!.id, { status: 'TODO' });
      await vi.waitFor(async () => expect(await wakes(b.id, task!.id)).toBe(1));
    });
  });
});
