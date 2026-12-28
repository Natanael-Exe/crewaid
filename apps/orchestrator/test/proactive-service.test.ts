import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ProactiveService } from '../src/proactive/proactive.service.js';
import { DefaultModelUnsetError } from '../src/models/model-resolution.service.js';

function makeHarness(overrides?: {
  settingsRow?: Record<string, unknown> | null;
  initiativeRow?: Record<string, unknown> | null;
  bots?: Array<Record<string, unknown>>;
  userMessagesSince?: Array<{ author: string; content: string; createdAt: Date }>;
  resolveUtility?: () => Promise<unknown>;
}) {
  const userId = 'user-1';
  const mainBotId = 'bot-main';
  const specialistId = 'bot-spec';
  const now = new Date('2026-12-10T10:00:00Z');

  let settings =
    overrides?.settingsRow === undefined
      ? {
          userId,
          enabled: true,
          cadence: 'DAILY',
          customDays: [1, 3, 5],
          preferredHour: 9,
          quietStartHour: 22,
          quietEndHour: 8,
          mode: 'HYBRID',
          maxPerWeek: 5,
          pauseAfterIgnored: 2,
          mutedBotIds: [],
          lastEvaluatedAt: null,
          lastDeliveredAt: null,
          nextDueAt: new Date('2026-12-11T09:00:00Z'),
          pausedByBackoffAt: null,
          consecutiveIgnored: 0,
          updatedAt: new Date('2026-12-09T09:00:00Z'),
        }
      : overrides.settingsRow;

  const initiative =
    overrides?.initiativeRow === undefined
      ? {
          id: 'init-1',
          userId,
          kind: 'PREPARED_BRIEF',
          status: 'PROPOSED',
          topicKey: 'competitor-pricing-watch',
          title: 'Competitor launched Starter tier',
          summary: 'Drafted positioning comparison and 3 LinkedIn hooks.',
          rationale: 'Aligned with Launch Q1 goal.',
          targetBotId: specialistId,
          targetBot: { id: specialistId, name: 'Nova' },
          goalId: 'goal-1',
          mainMessageId: 'msg-main-1',
          deliverableIds: ['deliv-1'],
          feedbackNote: null,
          resolvedAt: null,
          createdAt: new Date('2026-12-09T09:00:00Z'),
          updatedAt: new Date('2026-12-09T09:00:00Z'),
        }
      : overrides.initiativeRow;

  const bots = overrides?.bots ?? [
    { id: mainBotId, name: 'Crewaid', role: 'Chief of Staff', kind: 'MAIN' },
    { id: specialistId, name: 'Nova', role: 'Marketing Lead', kind: 'STANDARD' },
  ];

  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({ id: userId, createdAt: new Date('2026-12-01T00:00:00Z') })),
    },
    userSettings: {
      findFirst: vi.fn(async () => ({ timezone: 'UTC', systemTimezone: 'UTC' })),
    },
    proactiveSettings: {
      findUnique: vi.fn(async () => settings),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        settings = {
          enabled: true,
          cadence: 'DAILY',
          customDays: [1, 3, 5],
          preferredHour: 9,
          quietStartHour: 22,
          quietEndHour: 8,
          mode: 'HYBRID',
          maxPerWeek: 5,
          pauseAfterIgnored: 2,
          mutedBotIds: [],
          lastEvaluatedAt: null,
          lastDeliveredAt: null,
          pausedByBackoffAt: null,
          consecutiveIgnored: 0,
          updatedAt: now,
          ...data,
        };
        return settings;
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        settings = { ...(settings ?? {}), ...data, updatedAt: now };
        return settings;
      }),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (!settings) return { count: 0 };
        settings = { ...settings, ...data, updatedAt: now };
        return { count: 1 };
      }),
    },
    bot: {
      findMany: vi.fn(async () =>
        bots.filter((b) => b['kind'] === 'STANDARD'),
      ),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (where['kind'] === 'MAIN') {
          const b = bots.find((item) => item['kind'] === 'MAIN');
          return b ? { ...b, conversation: { id: 'conv-main' } } : null;
        }
        if (where['id'] !== undefined) {
          const b = bots.find((item) => item['id'] === where['id']);
          return b ? { ...b, conversation: { id: `conv-${String(where['id'])}` } } : null;
        }
        return null;
      }),
    },
    deliverable: {
      findMany: vi.fn(async () => [{ id: 'deliv-1', title: 'positioning-comparison.md' }]),
    },
    initiative: {
      findMany: vi.fn(async () => (initiative ? [initiative] : [])),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!initiative) return null;
        if (where['id'] !== undefined && where['id'] !== initiative['id']) return null;
        if (where['userId'] !== undefined && where['userId'] !== initiative['userId']) return null;
        // A read is a snapshot: later writes to the row do not reach it.
        return { ...initiative };
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(initiative!, data);
        return initiative;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!initiative) return { count: 0 };
        if (where['status'] !== undefined && where['status'] !== initiative['status']) {
          return { count: 0 };
        }
        Object.assign(initiative, data);
        return { count: 1 };
      }),
    },
    message: {
      findMany: vi.fn(async () => overrides?.userMessagesSince ?? []),
    },
    memory: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  };

  const models = {
    resolveUtility: vi.fn(
      overrides?.resolveUtility ?? (async () => ({ modelId: 'model-1' })),
    ),
  };
  const messages = {
    createUserMessage: vi.fn(async (_u: string, _b: string, input: { content?: string }) => ({
      id: 'msg-accept-1',
      conversationId: 'conv-main',
      author: 'USER',
      fromBotId: null,
      content: input.content ?? '',
      chainId: null,
      hopCount: 0,
      attachments: [],
    })),
    createInboundBotMessage: vi.fn(async (input: Record<string, unknown>) => ({
      id: 'msg-handoff-1',
      conversationId: 'conv-bot-spec',
      author: 'BOT',
      fromBotId: input['fromBotId'],
      content: input['content'],
      chainId: input['chainId'],
      hopCount: 0,
      attachments: [],
      deduplicated: false,
    })),
  };
  const memories = {
    write: vi.fn(async () => undefined),
  };
  const events = {
    emitCreated: vi.fn(),
    emitProactiveUpdated: vi.fn(),
  };
  const turns = {
    startStored: vi.fn(async () => undefined),
    dispatchStored: vi.fn(async () => undefined),
  };

  const service = new ProactiveService(
    prisma as never,
    models as never,
    messages as never,
    memories as never,
    events as never,
    turns as never,
  );

  return { service, prisma, models, messages, memories, events, turns, userId, initiative };
}

describe('ProactiveService', () => {
  it('lazily creates default settings with 12h grace and reports modelReady=false on DefaultModelUnsetError', async () => {
    const h = makeHarness({
      settingsRow: null,
      resolveUtility: async () => {
        throw new DefaultModelUnsetError();
      },
    });
    const res = await h.service.getSettings(h.userId);
    expect(res.settings.enabled).toBe(true);
    expect(res.settings.mode).toBe('HYBRID');
    expect(res.modelReady).toBe(false);
    expect(res.crew).toEqual([{ id: 'bot-spec', name: 'Nova', role: 'Marketing Lead' }]);
    expect(h.prisma.proactiveSettings.create).toHaveBeenCalledTimes(1);
  });

  it('prunes stale mutedBotIds on getSettings and rejects empty customDays on merged CUSTOM_DAYS update', async () => {
    const h = makeHarness({
      settingsRow: {
        userId: 'user-1',
        enabled: true,
        cadence: 'CUSTOM_DAYS',
        customDays: [1, 3],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        mode: 'HYBRID',
        maxPerWeek: 5,
        pauseAfterIgnored: 2,
        mutedBotIds: ['bot-spec', 'bot-deleted'],
        lastEvaluatedAt: null,
        lastDeliveredAt: null,
        nextDueAt: new Date('2026-12-11T09:00:00Z'),
        pausedByBackoffAt: null,
        consecutiveIgnored: 0,
        updatedAt: new Date('2026-12-09T09:00:00Z'),
      },
    });

    const got = await h.service.getSettings(h.userId);
    expect(got.settings.mutedBotIds).toEqual(['bot-spec']);

    await expect(
      h.service.updateSettings(h.userId, { customDays: [] }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Switching off CUSTOM_DAYS while clearing customDays is allowed
    const updated = await h.service.updateSettings(h.userId, {
      cadence: 'WEEKLY',
      customDays: [],
      resumeBackoff: true,
    });
    expect(updated.settings.cadence).toBe('WEEKLY');
    expect(h.events.emitProactiveUpdated).toHaveBeenCalledWith('user-1', { reason: 'settings' });
  });

  it('respond accept posts confirmation USER message on MAIN, dispatches turn, resets backoff, and replays idempotently', async () => {
    const h = makeHarness({
      settingsRow: {
        userId: 'user-1',
        enabled: true,
        cadence: 'DAILY',
        customDays: [1, 3, 5],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        mode: 'HYBRID',
        maxPerWeek: 5,
        pauseAfterIgnored: 2,
        mutedBotIds: [],
        lastEvaluatedAt: null,
        lastDeliveredAt: null,
        nextDueAt: new Date('2026-12-11T09:00:00Z'),
        pausedByBackoffAt: new Date('2026-12-09T10:00:00Z'),
        consecutiveIgnored: 2,
        updatedAt: new Date('2026-12-09T09:00:00Z'),
      },
    });

    const first = await h.service.respond('user-1', 'init-1', { action: 'accept' });
    expect(first).toEqual({ ok: true, status: 'ACCEPTED', idempotent: false });
    expect(h.messages.createUserMessage).toHaveBeenCalledWith(
      'user-1',
      'bot-main',
      {
        content: expect.stringContaining('Competitor launched Starter tier'),
      },
      { goalId: 'goal-1', initiativeId: 'init-1' },
    );
    expect(h.turns.dispatchStored).toHaveBeenCalledTimes(1);
    expect(h.prisma.proactiveSettings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ consecutiveIgnored: 0, pausedByBackoffAt: null }),
      }),
    );

    const replay = await h.service.respond('user-1', 'init-1', { action: 'skip' });
    expect(replay).toEqual({ ok: true, status: 'ACCEPTED', idempotent: true });
    expect(h.messages.createUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: 'accept' as const, status: 'ACCEPTED' },
    { action: 'dismiss_angle' as const, status: 'DISMISSED_ANGLE' },
  ])('respond $action leaves the proposal open when its work fails, so a retry runs it', async (step) => {
    const h = makeHarness();
    const failing = step.action === 'accept' ? h.messages.createUserMessage : h.memories.write;
    failing.mockRejectedValueOnce(new Error('connection terminated'));

    await expect(
      h.service.respond('user-1', 'init-1', { action: step.action, note: 'yes please' }),
    ).rejects.toThrow('connection terminated');
    expect(h.initiative).toMatchObject({
      status: 'PROPOSED',
      resolvedAt: null,
      feedbackNote: null,
    });
    expect(h.events.emitProactiveUpdated).not.toHaveBeenCalled();

    const retried = await h.service.respond('user-1', 'init-1', { action: step.action });
    expect(retried).toEqual({ ok: true, status: step.status, idempotent: false });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('respond accept stays accepted when only the turn fails: the message is already posted', async () => {
    const h = makeHarness();
    h.turns.dispatchStored.mockRejectedValueOnce(new Error('queue unavailable'));

    await expect(h.service.respond('user-1', 'init-1', { action: 'accept' })).rejects.toThrow(
      'queue unavailable',
    );
    expect(h.initiative).toMatchObject({ status: 'ACCEPTED' });
    const replay = await h.service.respond('user-1', 'init-1', { action: 'accept' });
    expect(replay).toMatchObject({ idempotent: true });
    expect(h.messages.createUserMessage).toHaveBeenCalledTimes(1);
  });

  it('respond dismiss_angle writes ACTIVE PREFERENCE memory and undismiss reverses it to SKIPPED', async () => {
    const h = makeHarness();

    const dismissed = await h.service.respond('user-1', 'init-1', {
      action: 'dismiss_angle',
      note: 'Focusing on SEO right now',
    });
    expect(dismissed).toEqual({ ok: true, status: 'DISMISSED_ANGLE', idempotent: false });
    expect(h.memories.write).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        botId: 'bot-spec',
        kind: 'PREFERENCE',
        detail: 'proactive:dismiss_angle:competitor-pricing-watch',
      }),
    );

    const undismissed = await h.service.respond('user-1', 'init-1', { action: 'undismiss' });
    expect(undismissed).toEqual({ ok: true, status: 'SKIPPED', idempotent: false });
    expect(h.prisma.initiative.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'init-1', userId: 'user-1', status: 'DISMISSED_ANGLE' }),
        data: expect.objectContaining({ status: 'SKIPPED', unmutedAt: expect.any(Date) }),
      }),
    );
    expect(h.prisma.memory.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'user-1',
          kind: 'PREFERENCE',
          status: 'ACTIVE',
        }),
        data: expect.objectContaining({ status: 'FORGOTTEN' }),
      }),
    );

    // Replay undismiss is idempotent
    const replay = await h.service.respond('user-1', 'init-1', { action: 'undismiss' });
    expect(replay).toEqual({ ok: true, status: 'SKIPPED', idempotent: true });
  });

  it('respond undismiss throws ConflictException when initiative is still PROPOSED', async () => {
    const h = makeHarness();
    await expect(h.service.respond('user-1', 'init-1', { action: 'undismiss' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('handoffToSpecialist writes expectReply=false BOT message into specialist thread and accepts initiative', async () => {
    const h = makeHarness();
    const res = await h.service.handoffToSpecialist('user-1', 'init-1');
    expect(res).toEqual({ botId: 'bot-spec', threadId: 'conv-bot-spec', messageId: 'msg-handoff-1' });
    expect(h.messages.createInboundBotMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        toBotId: 'bot-spec',
        fromBotId: 'bot-main',
        expectReply: false,
        goalId: 'goal-1',
        initiativeId: 'init-1',
      }),
    );
    expect(h.events.emitCreated).toHaveBeenCalledWith('bot-spec', expect.anything());
    expect(h.events.emitProactiveUpdated).toHaveBeenCalledWith('user-1', {
      initiativeId: 'init-1',
      reason: 'resolved',
    });
  });

  it('handoffToSpecialist throws NotFoundException when targetBotId is null', async () => {
    const h = makeHarness({
      initiativeRow: {
        id: 'init-1',
        userId: 'user-1',
        kind: 'CHECK_IN',
        status: 'PROPOSED',
        topicKey: 'weekly-checkin',
        title: 'Weekly check-in',
        summary: 'What is top priority?',
        rationale: null,
        targetBotId: null,
        targetBot: null,
        goalId: null,
        mainMessageId: 'msg-1',
        deliverableIds: [],
        feedbackNote: null,
        resolvedAt: null,
        createdAt: new Date('2026-12-09T09:00:00Z'),
        updatedAt: new Date('2026-12-09T09:00:00Z'),
      },
    });
    await expect(h.service.handoffToSpecialist('user-1', 'init-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('reconcilePendingInitiatives ignores hidden [System Event] turns and pauses after pauseAfterIgnored', async () => {
    const h = makeHarness({
      settingsRow: {
        userId: 'user-1',
        enabled: true,
        cadence: 'DAILY',
        customDays: [1, 3, 5],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        mode: 'HYBRID',
        maxPerWeek: 5,
        pauseAfterIgnored: 2,
        mutedBotIds: [],
        lastEvaluatedAt: null,
        lastDeliveredAt: null,
        nextDueAt: new Date('2026-12-10T09:00:00Z'),
        pausedByBackoffAt: null,
        consecutiveIgnored: 1,
        updatedAt: new Date('2026-12-09T09:00:00Z'),
      },
      initiativeRow: {
        id: 'init-1',
        userId: 'user-1',
        kind: 'SUGGESTION',
        status: 'PROPOSED',
        topicKey: 'seo-audit',
        title: 'Run SEO check',
        summary: 'Want me to inspect rankings?',
        rationale: null,
        targetBotId: 'bot-spec',
        goalId: null,
        mainMessageId: 'msg-main-1',
        deliverableIds: [],
        feedbackNote: null,
        resolvedAt: null,
        createdAt: new Date('2026-12-08T09:00:00Z'),
        updatedAt: new Date('2026-12-08T09:00:00Z'),
      },
      userMessagesSince: [
        {
          author: 'USER',
          content: '[System Event] Routine fired',
          createdAt: new Date('2026-12-09T10:00:00Z'),
        },
      ],
    });

    const result = await h.service.reconcilePendingInitiatives(
      'user-1',
      new Date('2026-12-10T10:00:00Z'),
    );
    expect(result.backoffPaused).toBe(true);
    expect(h.initiative!['status']).toBe('IGNORED');
    expect(h.prisma.proactiveSettings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          consecutiveIgnored: 2,
          pausedByBackoffAt: new Date('2026-12-10T10:00:00Z'),
        }),
      }),
    );
  });

  it('noteUserReplyToMain marks open PROPOSED initiatives ENGAGED and resets backoff', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const h = makeHarness({
      settingsRow: {
        userId: 'user-1',
        enabled: true,
        cadence: 'DAILY',
        customDays: [1, 3, 5],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        mode: 'HYBRID',
        maxPerWeek: 5,
        pauseAfterIgnored: 2,
        mutedBotIds: [],
        lastEvaluatedAt: null,
        lastDeliveredAt: null,
        nextDueAt: new Date('2026-12-10T09:00:00Z'),
        pausedByBackoffAt: new Date('2026-12-09T10:00:00Z'),
        consecutiveIgnored: 2,
        updatedAt: new Date('2026-12-09T09:00:00Z'),
      },
    });
    await h.service.noteUserReplyToMain('user-1', now);
    expect(h.prisma.initiative.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1', status: 'PROPOSED' },
        data: { status: 'ENGAGED', resolvedAt: now },
      }),
    );
    expect(h.prisma.proactiveSettings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          consecutiveIgnored: 0,
          pausedByBackoffAt: null,
        }),
      }),
    );
  });

  it('does not increment consecutiveIgnored when concurrent resolve claims PROPOSED before reconcile updateMany', async () => {
    const h = makeHarness({
      initiativeRow: {
        id: 'init-1',
        userId: 'user-1',
        kind: 'SUGGESTION',
        status: 'PROPOSED',
        topicKey: 'seo-audit',
        title: 'Run SEO check',
        summary: 'Want me to inspect rankings?',
        rationale: null,
        targetBotId: 'bot-spec',
        goalId: null,
        mainMessageId: 'msg-main-1',
        deliverableIds: [],
        feedbackNote: null,
        resolvedAt: null,
        createdAt: new Date('2026-12-08T09:00:00Z'),
        updatedAt: new Date('2026-12-08T09:00:00Z'),
      },
    });
    h.prisma.initiative.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await h.service.reconcilePendingInitiatives(
      'user-1',
      new Date('2026-12-10T10:00:00Z'),
    );
    expect(res.backoffPaused).toBe(false);
    expect(h.prisma.proactiveSettings.update).not.toHaveBeenCalled();
  });
});
