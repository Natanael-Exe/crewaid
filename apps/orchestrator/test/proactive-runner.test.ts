import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { ProactiveRunnerService } from '../src/proactive/proactive-runner.service.js';
import { RunProducerService } from '../src/chat/run-producer.service.js';
import { ModelAllowanceExhaustedError } from '../src/models/included-models.port.js';
import { isHiddenOperatorMessage } from '@crewaid/shared';

function makeRunnerHarness(overrides?: {
  gateDecision?: Record<string, unknown>;
  prepResult?: () => Promise<unknown>;
  mainStatusAfterPrep?: 'IDLE' | 'THINKING';
  triggerTurnStatus?: 'completed' | 'failed' | 'aborted' | null;
  startStoredBehavior?: (trigger: Record<string, unknown>) => Promise<void>;
}) {
  const userId = 'user-1';
  const mainBotId = 'bot-main';
  const specBotId = 'bot-spec';
  const now = new Date('2026-12-10T10:00:00Z');

  let mainStatus: 'IDLE' | 'THINKING' = 'IDLE';
  let initiativeRow: Record<string, unknown> | null = null;
  let triggerRow: Record<string, unknown> | null = null;
  let botReplyRow: Record<string, unknown> | null = null;

  const settings = {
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
    nextDueAt: new Date('2026-12-10T09:00:00Z'),
    pausedByBackoffAt: null,
    consecutiveIgnored: 0,
    updatedAt: new Date('2026-12-09T09:00:00Z'),
  };

  const prisma = {
    proactiveSettings: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...settings,
        ...data,
      })),
    },
    bot: {
      findFirst: vi.fn(async () => ({
        id: mainBotId,
        name: 'Crewaid',
        status: mainStatus,
        conversation: { id: 'conv-main' },
      })),
    },
    agentTurn: {
      findFirst: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        if (where?.['triggerMessageId'] !== undefined) {
          const status =
            overrides?.triggerTurnStatus === undefined ? 'completed' : overrides.triggerTurnStatus;
          return status === null ? null : { status };
        }
        return null;
      }),
    },
    runInterrupt: {
      count: vi.fn(async () => 0),
    },
    initiative: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        initiativeRow = {
          id: 'init-1',
          ...data,
          deliverableIds: [],
          mainMessageId: null,
          feedbackNote: null,
          resolvedAt: null,
          createdAt: now,
          updatedAt: now,
          targetBot: data['targetBotId'] === specBotId ? { name: 'Nova' } : null,
        };
        return initiativeRow;
      }),
      findFirst: vi.fn(async () => initiativeRow),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (initiativeRow) Object.assign(initiativeRow, data);
        return initiativeRow;
      }),
      deleteMany: vi.fn(async () => {
        initiativeRow = null;
        return { count: 1 };
      }),
    },
    message: {
      findFirst: vi.fn(async () => botReplyRow),
      deleteMany: vi.fn(async () => {
        triggerRow = null;
        return { count: 1 };
      }),
    },
  };

  const proactive = {
    ensureSettings: vi.fn(async () => ({ settings, timezone: 'UTC' })),
    reconcilePendingInitiatives: vi.fn(async () => ({ backoffPaused: false })),
  };

  const digest = {
    build: vi.fn(async () => ({
      digestText: 'Goal 1 active',
      blockedTopicKeys: [],
      cooldownTopicKeys: [],
      activeGoalIds: ['goal-1'],
      eligibleBotIds: [specBotId],
      busyBotIds: [],
    })),
  };

  const gate = {
    evaluate: vi.fn(
      async () =>
        overrides?.gateDecision ?? {
          kind: 'decision',
          decision: 'PREP_AND_PROPOSE',
          topicKey: 'competitor-pricing-watch',
          title: 'Competitor X lowered pricing',
          rationale: 'Aligned with Q1 growth goal.',
          goalId: 'goal-1',
          targetBotId: specBotId,
          questionOrPitch: 'Prepared comparison notes.',
          prepObjective: 'Research Competitor X pricing and draft comparison brief.md.',
        },
    ),
  };

  const models = {
    resolveUtility: vi.fn(async () => ({ modelId: 'utility-1' })),
  };

  const messages = {
    createUserMessage: vi.fn(
      async (
        _u: string,
        _b: string,
        input: { content: string },
        provenance: { goalId?: string; initiativeId?: string },
      ) => {
        triggerRow = {
          id: 'trig-1',
          conversationId: 'conv-main',
          author: 'USER',
          content: input.content,
          chainId: null,
          goalId: provenance.goalId ?? null,
          initiativeId: provenance.initiativeId ?? null,
          attachments: [],
        };
        return triggerRow;
      },
    ),
  };

  const events = {
    emitProactiveUpdated: vi.fn(),
  };

  const delegates = {
    runBackgroundPrep: vi.fn(async () => {
      if (overrides?.mainStatusAfterPrep !== undefined) {
        mainStatus = overrides.mainStatusAfterPrep;
      }
      if (overrides?.prepResult) return overrides.prepResult();
      return {
        status: 'completed',
        botId: specBotId,
        botName: 'Nova',
        summary: 'Drafted pricing comparison in brief.md',
        stagedAttachments: [
          {
            attachmentId: 'att-staged-1',
            filename: 'brief.md',
            sizeBytes: 42,
            sourcePath: '/home/bot/agents/bot-spec/brief.md',
            summary: 'Pricing diff',
            searchText: 'Pricing diff',
            fingerprint: 'fp-1',
          },
        ],
        files: ['/home/bot/agents/bot-spec/brief.md'],
        usage: { inputTokens: 10, outputTokens: 20, steps: 2 },
      };
    }),
  };

  const agentAttachments = {
    discardStaged: vi.fn(async () => undefined),
  };

  const turns = {
    startStored: vi.fn(async (_u: string, _b: string, trigger: Record<string, unknown>) => {
      if (overrides?.startStoredBehavior) {
        await overrides.startStoredBehavior(trigger);
        return;
      }
      botReplyRow = {
        id: 'reply-main-1',
        initiativeId: 'init-1',
        content: 'Here is what Nova found.',
      };
      if (initiativeRow) {
        initiativeRow['mainMessageId'] = 'reply-main-1';
        initiativeRow['deliverableIds'] = ['deliv-1'];
      }
    }),
  };

  const runner = new ProactiveRunnerService(
    prisma as never,
    proactive as never,
    digest as never,
    gate as never,
    models as never,
    messages as never,
    events as never,
    delegates as never,
    agentAttachments as never,
    turns as never,
  );

  return {
    runner,
    prisma,
    proactive,
    delegates,
    agentAttachments,
    turns,
    events,
    getInitiative: () => initiativeRow,
    getTrigger: () => triggerRow,
  };
}

describe('ProactiveRunnerService & RunProducerService proactive delivery (Review Focus #3)', () => {
  it('fails silently and discards staged files if runBackgroundPrep throws ModelAllowanceExhaustedError or returns empty', async () => {
    const throwing = makeRunnerHarness({
      prepResult: async () => {
        throw new ModelAllowanceExhaustedError('monthly quota exceeded');
      },
    });
    const r1 = await throwing.runner.runForUser('user-1', {
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(r1).toEqual({ outcome: 'prep_empty' });
    expect(throwing.getInitiative()).toBeNull();
    expect(throwing.getTrigger()).toBeNull();
    expect(throwing.turns.startStored).not.toHaveBeenCalled();

    const blockedEmpty = makeRunnerHarness({
      prepResult: async () => ({
        status: 'blocked',
        botId: 'bot-spec',
        botName: 'Nova',
        summary: '',
        stagedAttachments: [
          {
            attachmentId: 'att-leaked',
            filename: 'tmp.md',
            sizeBytes: 10,
            searchText: null,
            fingerprint: 'fp',
          },
        ],
        files: [],
        blockedActions: ['shell (PREP_READ_ONLY)'],
        usage: { inputTokens: 5, outputTokens: 0, steps: 1 },
      }),
    });
    const r2 = await blockedEmpty.runner.runForUser('user-1', {
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(r2).toEqual({ outcome: 'prep_empty' });
    expect(blockedEmpty.agentAttachments.discardStaged).toHaveBeenCalledTimes(1);
    expect(blockedEmpty.getInitiative()).toBeNull();
  });

  it('rejects blocked-only prep prose refusal when zero attachments were staged', async () => {
    const blockedProse = makeRunnerHarness({
      prepResult: async () => ({
        status: 'blocked',
        botId: 'bot-spec',
        botName: 'Nova',
        summary: 'Sorry, shell is disabled in prep mode so I could not finish.',
        stagedAttachments: [],
        files: [],
        blockedActions: ['shell (PREP_READ_ONLY)'],
        usage: { inputTokens: 5, outputTokens: 12, steps: 1 },
      }),
    });
    const res = await blockedProse.runner.runForUser('user-1', {
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(res).toEqual({ outcome: 'prep_empty' });
    expect(blockedProse.getInitiative()).toBeNull();
    expect(blockedProse.turns.startStored).not.toHaveBeenCalled();
  });

  it('rolls back partial visible reply if AgentTurn failed without reaching completed status', async () => {
    const partialFailed = makeRunnerHarness({
      triggerTurnStatus: 'failed',
    });
    const res = await partialFailed.runner.runForUser('user-1', {
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(res).toEqual({ outcome: 'busy' });
    expect(partialFailed.prisma.initiative.deleteMany).toHaveBeenCalledTimes(1);
    expect(partialFailed.prisma.message.deleteMany).toHaveBeenCalledTimes(1);
    expect(partialFailed.agentAttachments.discardStaged).toHaveBeenCalledTimes(1);
    expect(partialFailed.events.emitProactiveUpdated).not.toHaveBeenCalled();
  });

  it('waits for the next scheduled time after a delivery turn ran and failed, instead of repeating it every sweep', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const failed = makeRunnerHarness({ triggerTurnStatus: 'failed' });
    await failed.runner.runForUser('user-1', { now });
    const written = failed.prisma.proactiveSettings.update.mock.calls.at(-1)?.[0].data;
    expect(written?.['nextDueAt']).toBeInstanceOf(Date);
    expect((written?.['nextDueAt'] as Date).getTime()).toBeGreaterThan(now.getTime());

    // The person got there first, so no turn ran: the next sweep may try again.
    const deferred = makeRunnerHarness({
      triggerTurnStatus: null,
      startStoredBehavior: async () => undefined,
    });
    await deferred.runner.runForUser('user-1', { now });
    expect(deferred.prisma.proactiveSettings.update).not.toHaveBeenCalled();
  });

  it('aborts silently and cleans up if MAIN becomes busy mid-prep or delivery produces no visible reply', async () => {
    const busyMidPrep = makeRunnerHarness({
      mainStatusAfterPrep: 'THINKING',
    });
    const resBusy = await busyMidPrep.runner.runForUser('user-1', {
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(resBusy).toEqual({ outcome: 'busy' });
    expect(busyMidPrep.agentAttachments.discardStaged).toHaveBeenCalledTimes(1);
    expect(busyMidPrep.turns.startStored).not.toHaveBeenCalled();
    expect(busyMidPrep.getInitiative()).toBeNull();

    const abortedDelivery = makeRunnerHarness({
      startStoredBehavior: async () => {
        // Simulates delivery deferred/aborted with zero visible reply persisted
      },
    });
    const resAbort = await abortedDelivery.runner.runForUser('user-1', {
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(resAbort).toEqual({ outcome: 'busy' });
    expect(abortedDelivery.prisma.initiative.deleteMany).toHaveBeenCalledTimes(1);
    expect(abortedDelivery.prisma.message.deleteMany).toHaveBeenCalledTimes(1);
    expect(abortedDelivery.agentAttachments.discardStaged).toHaveBeenCalledTimes(1);
    expect(abortedDelivery.events.emitProactiveUpdated).not.toHaveBeenCalled();
  });

  it('delivers curated PREP_AND_PROPOSE briefing via hidden [System Event] trigger and emits proactive.updated', async () => {
    const h = makeRunnerHarness();
    const res = await h.runner.runForUser('user-1', { now: new Date('2026-12-10T10:00:00Z') });

    expect(res.outcome).toBe('delivered');
    expect(res.initiative?.mainMessageId).toBe('reply-main-1');
    expect(res.initiative?.deliverableIds).toEqual(['deliv-1']);

    const trigger = h.getTrigger()!;
    expect(isHiddenOperatorMessage('USER', String(trigger['content']))).toBe(true);
    expect(h.turns.startStored).toHaveBeenCalledWith(
      'user-1',
      'bot-main',
      expect.objectContaining({
        id: 'trig-1',
        initiativeId: 'init-1',
        proactiveDelivery: true,
        stagedPrep: expect.objectContaining({
          publisherBotId: 'bot-spec',
          goalId: 'goal-1',
        }),
      }),
    );
    expect(h.events.emitProactiveUpdated).toHaveBeenCalledWith('user-1', {
      initiativeId: 'init-1',
      reason: 'created',
    });
  });

  it('excludes plugin and action tools from proactive delivery', () => {
    const definition = { inputSchema: z.object({}) };
    const tools = RunProducerService.filterProactiveDeliveryTools({
      gmail__list: definition,
      future_connector: definition,
      task_update: definition,
      shell: definition,
      browser_navigate: definition,
      fs_write: definition,
      delegate_task: definition,
      send_message: definition,
      attach_file: definition,
      send_email: definition,
      gmail__send: definition,
      present_visual: definition,
      memory_read: definition,
    });
    expect(Object.keys(tools)).toEqual(['present_visual', 'memory_read']);
  });
});
