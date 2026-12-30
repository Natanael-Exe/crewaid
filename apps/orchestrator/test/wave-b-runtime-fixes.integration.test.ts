import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SkillsService } from '../src/skills/skills.service.js';
import { BoardStoreService } from '../src/agent/board-store.service.js';
import { CrewDigestService } from '../src/proactive/crew-digest.service.js';
import { ProactiveService } from '../src/proactive/proactive.service.js';
import { RoutineRunnerService } from '../src/routines/routine-runner.service.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { StructuredLogger } from '../src/logging/structured-logger.js';

const hasDb = Boolean(process.env['DATABASE_URL']);

describe.skipIf(!hasDb)('Wave B4/B5/B6 integration fixes', () => {
  let prisma: PrismaService;
  let userId: string;
  let otherUserId: string;
  let botId: string;
  let otherBotId: string;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.onModuleInit();

    const suffix = randomUUID().slice(0, 8);
    const user = await prisma.user.create({
      data: { email: `waveb-${suffix}@test.local`, name: 'WaveB User' },
    });
    const otherUser = await prisma.user.create({
      data: { email: `waveb-other-${suffix}@test.local`, name: 'Other User' },
    });
    userId = user.id;
    otherUserId = otherUser.id;

    const bot = await prisma.bot.create({
      data: {
        userId,
        name: 'Avery',
        role: 'Ops',
        avatarColor: '#3B82F6',
        systemPrompt: 'Ops bot',
        modelId: 'pm_test',
        conversation: { create: {} },
      },
    });
    const otherBot = await prisma.bot.create({
      data: {
        userId: otherUserId,
        name: 'Foreign',
        role: 'Ops',
        avatarColor: '#10B981',
        systemPrompt: 'Foreign bot',
        modelId: 'pm_test',
        conversation: { create: {} },
      },
    });
    botId = bot.id;
    otherBotId = otherBot.id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await prisma.onModuleDestroy();
  });

  it('B4: repairs a SUCCEEDED run with documented discrepancy, redacts PII, keeps status truthful, and refuses invalid evidence', async () => {
    const skills = new SkillsService(prisma);
    const v1 = await prisma.skill.create({
      data: {
        botId,
        name: 'export_leads',
        description: 'Exports leads.',
        paramsSchema: { type: 'object', properties: {} },
        steps: ['Open table', 'Read rows'],
        script: 'export default async function(ctx) { return { rows: 0 }; }',
        version: 1,
        status: 'APPROVED',
      },
    });
    const okRun = await prisma.skillRun.create({
      data: {
        skillId: v1.id,
        params: {},
        status: 'SUCCEEDED',
        startedAt: new Date(Date.now() - 5_000),
        endedAt: new Date(Date.now() - 1_000),
      },
    });
    const cancelledRun = await prisma.skillRun.create({
      data: {
        skillId: v1.id,
        params: {},
        status: 'CANCELLED',
        startedAt: new Date(Date.now() - 5_000),
        endedAt: new Date(Date.now() - 500),
      },
    });
    const foreignSkill = await prisma.skill.create({
      data: {
        botId: otherBotId,
        name: 'export_leads',
        description: 'Foreign.',
        paramsSchema: { type: 'object', properties: {} },
        steps: ['Read'],
        script: 'export default async function() { return {}; }',
        version: 1,
        status: 'APPROVED',
      },
    });
    const foreignRun = await prisma.skillRun.create({
      data: {
        skillId: foreignSkill.id,
        params: {},
        status: 'SUCCEEDED',
        startedAt: new Date(Date.now() - 5_000),
        endedAt: new Date(Date.now() - 1_000),
      },
    });

    // Refuses succeeded repair without runId
    await expect(
      skills.reviseBotSkill({
        userId,
        botId,
        name: 'export_leads',
        failureSummary: 'Expected 12 rows; observed 0 rows.',
        script: 'export default async function(ctx) { return { rows: 12 }; }',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Refuses cancelled run and cross-bot run
    await expect(
      skills.reviseBotSkill({
        userId,
        botId,
        name: 'export_leads',
        runId: cancelledRun.id,
        failureSummary: 'Expected 12 rows; observed 0 rows.',
        script: 'export default async function(ctx) { return { rows: 12 }; }',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      skills.reviseBotSkill({
        userId,
        botId,
        name: 'export_leads',
        runId: foreignRun.id,
        failureSummary: 'Expected 12 rows; observed 0 rows.',
        script: 'export default async function(ctx) { return { rows: 12 }; }',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Refuses trivial summary on SUCCEEDED run
    await expect(
      skills.reviseBotSkill({
        userId,
        botId,
        name: 'export_leads',
        runId: okRun.id,
        failureSummary: 'broken',
        script: 'export default async function(ctx) { return { rows: 12 }; }',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Succeeds with concrete expected-vs-observed summary, redacts email PII, keeps status SUCCEEDED
    const repaired = await skills.reviseBotSkill({
      userId,
      botId,
      name: 'export_leads',
      runId: okRun.id,
      failureCategory: 'wrong_result',
      failureSummary: 'Expected lead alice@example.com row; observed 0 rows due to tbody wrapper.',
      script: 'export default async function(ctx) { return { rows: 12 }; }',
    });
    expect(repaired.version).toBe(2);
    expect(repaired.targetRunId).toBe(okRun.id);
    expect(repaired.targetRunStatus).toBe('SUCCEEDED');

    const storedRun = await prisma.skillRun.findUniqueOrThrow({ where: { id: okRun.id } });
    expect(storedRun.status).toBe('SUCCEEDED');
    expect(storedRun.failureCategory).toBe('wrong_result');
    expect(storedRun.failureSummary).not.toContain('alice@example.com');
    expect(storedRun.failureSummary).toContain('observed 0 rows');

    // Stale runId from v1 is now refused once v2 is approved
    await expect(
      skills.reviseBotSkill({
        userId,
        botId,
        name: 'export_leads',
        runId: okRun.id,
        failureSummary: 'Attempting stale revision against v1 run.',
        script: 'export default async function(ctx) { return { rows: 13 }; }',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('B5: BoardStoreService serves managed Postgres entries without waking an asleep seat', async () => {
    const store = new BoardStoreService(prisma);
    const scopeKey = `user:${userId}`;
    await prisma.boardEntry.create({
      data: {
        userId,
        scopeKey,
        ownerBotId: botId,
        ownerName: 'Avery',
        content: '- [ ] Confirm launch checklist',
        version: 1,
      },
    });
    await prisma.boardRevision.create({
      data: {
        userId,
        scopeKey,
        ownerBotId: botId,
        kind: 'ADD',
        snapshot: '- [ ] Confirm launch checklist',
      },
    });

    const sessionSpy = vi.fn(async () => {
      throw new Error('sandbox must not be woken on asleep read');
    });
    const res = await store.read({
      userId,
      botId,
      botName: 'Avery',
      groupId: null,
      sandboxId: null,
      computerWasRequested: () => false,
      session: sessionSpy,
    } as never);

    expect(res.kind).toBe('read');
    if (res.kind === 'read') {
      expect(res.text).toContain('Confirm launch checklist');
    }
    expect(sessionSpy).not.toHaveBeenCalled();
  });

  it('B6: undismiss sets unmutedAt and excludes old cooldowns while preserving newer skips', async () => {
    // respond() stamps unmutedAt with the wall clock. Keep the prior skips
    // inside the same 14-day window that the digest evaluates.
    const now = new Date();
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);

    // 1. Old skipped initiative on same topic, then dismissed, then undismissed
    await prisma.initiative.create({
      data: {
        userId,
        kind: 'SUGGESTION',
        status: 'SKIPPED',
        topicKey: 'pricing-watch',
        title: 'Old pricing check',
        summary: 'Old',
        createdAt: twoDaysAgo,
        resolvedAt: twoDaysAgo,
      },
    });
    const dismissed = await prisma.initiative.create({
      data: {
        userId,
        kind: 'SUGGESTION',
        status: 'DISMISSED_ANGLE',
        topicKey: 'pricing-watch',
        title: 'Pricing check',
        summary: 'Check competitor pricing',
        createdAt: oneHourAgo,
        resolvedAt: oneHourAgo,
      },
    });
    // Separate topic that stays muted/skipped
    await prisma.initiative.create({
      data: {
        userId,
        kind: 'SUGGESTION',
        status: 'SKIPPED',
        topicKey: 'other-topic',
        title: 'Other topic',
        summary: 'Skip',
        createdAt: oneHourAgo,
        resolvedAt: oneHourAgo,
      },
    });

    const proactive = new ProactiveService(
      prisma,
      { resolveUtility: vi.fn() } as never,
      { createUserMessage: vi.fn(), createInboundBotMessage: vi.fn() } as never,
      { write: vi.fn() } as never,
      new TurnEventBus(),
    );
    await proactive.respond(userId, dismissed.id, { action: 'undismiss' });

    const digestService = new CrewDigestService(prisma);
    const afterUnmute = await digestService.build(
      userId,
      { mutedBotIds: [] },
      'UTC',
      new Date(Date.now() + 5_000),
    );
    expect(afterUnmute.blockedTopicKeys).not.toContain('pricing-watch');
    expect(afterUnmute.cooldownTopicKeys).not.toContain('pricing-watch');
    expect(afterUnmute.cooldownTopicKeys).toContain('other-topic');

    // A NEW skip AFTER unmutedAt still enters cooldown
    const later = new Date(Date.now() + 10_000);
    await prisma.initiative.create({
      data: {
        userId,
        kind: 'SUGGESTION',
        status: 'SKIPPED',
        topicKey: 'pricing-watch',
        title: 'Later pricing skip',
        summary: 'Skipped later',
        createdAt: later,
        resolvedAt: later,
      },
    });
    const afterLaterSkip = await digestService.build(
      userId,
      { mutedBotIds: [] },
      'UTC',
      new Date(Date.now() + 20_000),
    );
    expect(afterLaterSkip.cooldownTopicKeys).toContain('pricing-watch');
  });

  it('B6: RoutineRunnerService skips utility pre-check when silentOnNoAction is false', async () => {
    const routine = await prisma.routine.create({
      data: {
        botId,
        name: 'Always run report',
        cron: '0 9 * * *',
        timezone: 'UTC',
        prompt: 'Write daily summary',
        preCheckPrompt: 'Check if files changed on disk',
        silentOnNoAction: false,
        enabled: true,
      },
    });

    const resolveUtility = vi.fn();
    const runner = new RoutineRunnerService(
      prisma,
      {
        createUserMessage: vi.fn(async () => ({
          id: `msg-${randomUUID().slice(0, 8)}`,
          conversationId: 'conv-1',
          author: 'USER',
          fromBotId: null,
          content: 'Write daily summary',
          parts: [],
          stopReason: null,
          chainId: null,
          hopCount: 0,
          createdAt: new Date(),
          attachments: [],
        })),
      } as never,
      { startStored: vi.fn(async () => undefined) } as never,
      new TurnEventBus(),
      { runToCompletion: vi.fn() } as never,
      { schedule: vi.fn(), unschedule: vi.fn() },
      new StructuredLogger(),
      { resolveUtility } as never,
    );

    const outcome = await runner.run(routine.id);
    expect(outcome.kind).toBe('ran');
    expect(resolveUtility).not.toHaveBeenCalled();
  });
});
