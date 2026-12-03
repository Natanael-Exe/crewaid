import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { BotMessageDeliveryService } from '../src/interbot/bot-message.delivery.service.js';
import {
  BOT_MESSAGE_CONCURRENCY,
  BotMessageProcessor,
} from '../src/interbot/bot-message.processor.js';
import type {
  BotMessageJobData,
  WorkflowDeadlineQueue,
} from '../src/interbot/bot-message.queue.js';
import {
  DEFAULT_MAX_CHAIN_TOKENS,
  DEFAULT_MAX_HOPS,
  DEFAULT_MAX_REPEAT_SENDS,
  readChainLimits,
} from '../src/interbot/chain.config.js';
import { ChainNoticeService } from '../src/interbot/chain-notice.service.js';
import { DelegateTaskService } from '../src/interbot/delegate-task.service.js';
import { delegateTaskTool } from '../src/interbot/delegate-task.tool.js';
import { sendMessageTool } from '../src/interbot/send-message.tool.js';
import { WorkflowControlService } from '../src/interbot/workflow-control.service.js';
import {
  BoardStoreService,
  boardScopeKey,
  MANAGED_BOARD_PATH,
} from '../src/agent/board-store.service.js';
import { memoryTools } from '../src/agent/memory-tools.js';
import {
  OBSERVING_BUILTIN,
  SENSITIVE_BUILTIN,
  ToolRegistry,
  type ToolContext,
} from '../src/agent/tool-registry.js';
import { tool, type ToolDefinition } from '../src/agent/tool-contract.js';
import { TurnEventBus, type InternalBotEvent } from '../src/agent/turn-event.bus.js';
import { resolveFiling } from '../src/work/deliverable-filing.js';
import { TelegramApiClient } from '../src/telegram/telegram-api.js';
import { TelegramMessagingService } from '../src/telegram/telegram-messaging.service.js';
import { TELEGRAM_FALLBACK_SCAN_MS } from '../src/telegram/telegram-queue.service.js';
import { parseBotCursors } from '../src/telegram/telegram-cursors.js';
import { SpokenReplyService } from '../src/voice/spoken-reply.service.js';
import { VoiceService, splitSpeechSentences } from '../src/voice/voice.service.js';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import { z } from 'zod';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import type { TanStackTurns } from '../src/agent/tanstack-turns.js';
import type { ChainBudgetService } from '../src/interbot/chain-budget.service.js';
import type { MemoryService } from '../src/memory/memory.service.js';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';
import type { VoiceEngine } from '../src/models/voice/voice-engine.js';
import { elevenLabsVoiceProvider } from '../src/models/voice/elevenlabs-voice.js';

function noopLogger(): StructuredLogger {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as StructuredLogger;
}

describe('PR 2.3 — Decoupled parallel inter-bot delivery, ceilings & provenance', () => {
  it('raises BotMessageProcessor concurrency to 16 and dispatches 3 bot deliveries concurrently without waiting for slow turns', async () => {
    expect(BOT_MESSAGE_CONCURRENCY).toBe(16);

    let activeDispatches = 0;
    let resolveSlowTurn!: () => void;
    const slowTurnSettled = new Promise<void>((resolve) => {
      resolveSlowTurn = resolve;
    });
    const dispatchedBots: string[] = [];

    const prisma = {
      bot: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in.map((id) => ({ id, name: `Bot-${id}` })),
        ),
      },
      task: { findFirst: vi.fn().mockResolvedValue(null) },
      routine: { findFirst: vi.fn().mockResolvedValue(null) },
      goal: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;

    let msgSeq = 0;
    const messages = {
      createInboundBotMessage: vi.fn(async (input: { content: string }) => {
        msgSeq += 1;
        return { id: `msg_${msgSeq}`, content: input.content, attachments: [] };
      }),
    } as unknown as MessagesService;

    const turns = {
      startStored: vi.fn(async () => {
        await slowTurnSettled;
      }),
      dispatchStored: vi.fn(async (_userId: string, botId: string) => {
        activeDispatches += 1;
        dispatchedBots.push(botId);
        // Fire-and-forget: does NOT await slowTurnSettled.
        void slowTurnSettled;
      }),
    } as unknown as TanStackTurns;

    const delivery = new BotMessageDeliveryService(
      prisma,
      messages,
      turns,
      { emitCreated: vi.fn() } as unknown as TurnEventBus,
      {
        post: vi.fn().mockResolvedValue(undefined),
        notifyModel: vi.fn().mockResolvedValue(undefined),
      } as unknown as ChainNoticeService,
      {
        sendsBetween: vi.fn().mockResolvedValue(0),
        spentTokens: vi.fn().mockResolvedValue(0),
      } as unknown as ChainBudgetService,
      readChainLimits({}),
      noopLogger(),
    );

    const outcomes = await Promise.all(
      ['bot_1', 'bot_2', 'bot_3'].map((toBotId, idx) =>
        delivery.deliver({
          userId: 'usr_1',
          fromBotId: 'bot_coord',
          toBotId,
          toBotName: `Bot-${toBotId}`,
          content: `Task ${idx + 1}`,
          chainId: 'chain_fanout',
          hopCount: 1,
          deliveryKey: `fanout_${idx}`,
        }),
      ),
    );

    expect(outcomes.every((o) => o.kind === 'delivered')).toBe(true);
    expect(activeDispatches).toBe(3);
    expect(dispatchedBots.sort()).toEqual(['bot_1', 'bot_2', 'bot_3']);
    // `startStored` (blocking) was never awaited by fire-and-forget delivery.
    expect(turns.startStored).not.toHaveBeenCalled();
    resolveSlowTurn();
  });

  it('enforces safe default chain ceilings (12 / 3 / 500K) and injects model-visible [System Event] waking sender on failure', async () => {
    const defaults = readChainLimits({});
    expect(defaults).toEqual({
      maxHops: DEFAULT_MAX_HOPS,
      maxRepeatSends: DEFAULT_MAX_REPEAT_SENDS,
      maxTokens: DEFAULT_MAX_CHAIN_TOKENS,
    });
    expect(defaults).toEqual({ maxHops: 12, maxRepeatSends: 3, maxTokens: 500_000 });

    const systemEvents: Array<{ botId: string; content: string }> = [];
    const woken: Array<{ userId: string; botId: string; content: string }> = [];

    const messages = {
      createSystemMessage: vi.fn(
        async ({ botId, content }: { botId: string; content: string }) => ({
          id: 'sys_1',
          botId,
          content,
        }),
      ),
      createSystemEventMessage: vi.fn(
        async ({ botId, content }: { botId: string; content: string }) => {
          const body = `[System Event] ${content}`;
          systemEvents.push({ botId, content: body });
          return { id: 'evt_1', content: body, attachments: [] };
        },
      ),
    } as unknown as MessagesService;

    const turns = {
      dispatchStored: vi.fn(async (userId: string, botId: string, trigger: { content: string }) => {
        woken.push({ userId, botId, content: trigger.content });
      }),
    } as unknown as TanStackTurns;

    const notice = new ChainNoticeService(
      messages,
      { emitCreated: vi.fn() } as unknown as TurnEventBus,
      noopLogger(),
      turns,
    );

    const prisma = {
      bot: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'bot_a', name: 'Alpha' },
          { id: 'bot_b', name: 'Bravo' },
        ]),
      },
    } as unknown as PrismaService;

    const delivery = new BotMessageDeliveryService(
      prisma,
      messages,
      turns,
      { emitCreated: vi.fn() } as unknown as TurnEventBus,
      notice,
      {
        sendsBetween: vi.fn().mockResolvedValue(0),
        spentTokens: vi.fn().mockResolvedValue(0),
      } as unknown as ChainBudgetService,
      defaults,
      noopLogger(),
    );

    // Hop 13 exceeds default maxHops = 12 and wakes sender with a model-visible [System Event].
    const hopOutcome = await delivery.deliver({
      userId: 'usr_1',
      fromBotId: 'bot_a',
      toBotId: 'bot_b',
      toBotName: 'Bravo',
      content: 'ping 13',
      chainId: 'chain_loop',
      hopCount: 13,
      expectReply: true,
    });
    expect(hopOutcome).toEqual({ kind: 'hop-limit', maxHops: 12 });
    expect(systemEvents).toHaveLength(1);
    expect(systemEvents[0]?.content).toContain('[System Event]');
    expect(systemEvents[0]?.content).toContain('CHAIN_MAX_HOPS');
    expect(woken).toHaveLength(1);
    expect(woken[0]?.botId).toBe('bot_a');

    // Processor onFailed after final attempt also notifies & wakes sender.
    const processor = new BotMessageProcessor(delivery, notice);
    await processor.onFailed(
      {
        id: 'job_1',
        name: 'bot.message',
        attemptsMade: 3,
        data: {
          userId: 'usr_1',
          fromBotId: 'bot_a',
          toBotId: 'bot_b',
          toBotName: 'Bravo',
          content: 'check report',
          chainId: 'chain_err',
          hopCount: 1,
          expectReply: true,
        },
      } as unknown as Job<BotMessageJobData>,
      new Error('DB connection lost'),
    );
    expect(systemEvents).toHaveLength(2);
    expect(systemEvents[1]?.content).toContain('could not be delivered');
    expect(woken).toHaveLength(2);
  });

  it('propagates routineId and goalId across send_message and files deliverables under propagated goalId', async () => {
    const sent: BotMessageJobData[] = [];
    const entry = sendMessageTool({
      queue: { enqueue: async (job) => void sent.push(job) },
      directory: { peers: async () => [{ id: 'bot_b', name: 'Bravo' }] },
      notice: { post: async () => undefined },
      budget: {
        spentTokens: async () => 0,
        sendsBetween: async () => 0,
        participatedInChain: async () => false,
      },
      limits: readChainLimits({}),
      tasks: {
        ofMessage: async () => null,
        owned: async () => null,
        contextOfMessage: async () => ({
          taskId: null,
          routineId: 'rtn_daily',
          goalId: 'goal_q2',
        }),
        ownedRoutine: async (_u, id) => id,
        ownedGoal: async (_u, id) => id,
      },
    });
    const built = entry.build({
      userId: 'usr_1',
      botId: 'bot_a',
      trigger: { id: 'msg_rtn', chainId: null, hopCount: 0 },
    } as unknown as ToolContext) as ToolDefinition & {
      execute: (input: unknown, opts: { toolCallId: string }) => Promise<string>;
    };

    const res = await built.execute(
      { toBot: 'Bravo', content: 'Draft Q2 update' },
      { toolCallId: 'tc1' },
    );
    expect(res).toContain('queued for Bravo');
    expect(sent[0]?.routineId).toBe('rtn_daily');
    expect(sent[0]?.goalId).toBe('goal_q2');

    // resolveFiling picks up trigger.goalId even without a taskId or routine relation.
    const tx = {
      message: {
        findFirst: vi.fn().mockResolvedValue({ taskId: null, goalId: 'goal_q2', routine: null }),
      },
      goal: {
        findFirst: vi.fn().mockResolvedValue({ id: 'goal_q2', projectId: 'proj_growth' }),
      },
    };
    const filing = await resolveFiling(tx as never, 'usr_1', { triggerMessageId: 'msg_delegated' });
    expect(filing).toEqual({ taskId: null, goalId: 'goal_q2', projectId: 'proj_growth' });
  });
});

describe('PR 2.3 — Parallel delegate_task specialist sub-runner', () => {
  it('runs 2 specialists concurrently in isolated contexts, strips recursive delegation tools, charges usage, and returns structured handoffs', async () => {
    const active = new Set<string>();
    let maxConcurrent = 0;
    const seenToolsByBot = new Map<string, string[]>();
    const reportedUsage: Array<{ inputTokens: number; outputTokens: number }> = [];

    const registry = new ToolRegistry();
    registry.register({
      name: 'lookup_data',
      behavior: OBSERVING_BUILTIN,
      build: () =>
        tool({
          description: 'Read local data',
          inputSchema: z.object({ key: z.string() }),
          execute: async ({ key }) => `value:${key}`,
        }),
    });
    registry.register({
      name: 'risky_action',
      behavior: SENSITIVE_BUILTIN,
      build: () =>
        tool({
          description: 'Needs human approval',
          inputSchema: z.object({ target: z.string() }),
          execute: async () => 'EXECUTED',
        }),
    });
    registry.register({
      name: 'send_message',
      behavior: OBSERVING_BUILTIN,
      build: () =>
        tool({ description: 'send', inputSchema: z.object({}), execute: async () => 'ok' }),
    });
    registry.register({
      name: 'delegate_task',
      behavior: OBSERVING_BUILTIN,
      build: () =>
        tool({ description: 'delegate', inputSchema: z.object({}), execute: async () => 'ok' }),
    });

    const specialists = [
      {
        id: 'bot_researcher',
        kind: 'STANDARD',
        name: 'Nova',
        role: 'Researcher',
        modelId: 'default',
        codingModelId: null,
        reasoningEffort: null,
        systemPrompt: 'You research markets.',
        autoReviewRules: [],
        approvalMode: 'ASK',
        sandboxId: null,
        group: { id: 'grp_1', name: 'Launch', instructions: 'Ship Q2' },
        conversation: { id: 'conv_nova' },
        user: { settings: null },
      },
      {
        id: 'bot_writer',
        kind: 'STANDARD',
        name: 'Quill',
        role: 'Writer',
        modelId: 'default',
        codingModelId: null,
        reasoningEffort: null,
        systemPrompt: 'You write crisp copy.',
        autoReviewRules: [],
        approvalMode: 'ASK',
        sandboxId: null,
        group: { id: 'grp_1', name: 'Launch', instructions: 'Ship Q2' },
        conversation: { id: 'conv_quill' },
        user: { settings: null },
      },
    ];

    const prisma = {
      bot: {
        findFirst: vi.fn(
          async ({ where }: { where: { id: string } }) =>
            specialists.find((s) => s.id === where.id) ?? null,
        ),
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaService;

    const fakeResolved = {
      kind: 'anthropic',
      modelId: 'default',
      upstreamModelId: 'claude-haiku-4-5',
      label: 'Haiku',
      adapter: {},
    } as unknown as ResolvedTextModel;

    const service = new DelegateTaskService(
      prisma,
      { resolveText: vi.fn().mockResolvedValue(fakeResolved) } as never,
      {
        candidatesForInjection: vi.fn().mockResolvedValue([]),
        search: vi.fn().mockResolvedValue([]),
        namesFor: vi.fn().mockResolvedValue(new Map()),
      } as never,
      registry,
      {
        toolsForBot: vi
          .fn()
          .mockResolvedValue({ tools: [], servers: [], unavailable: [], refusals: [] }),
      } as never,
      { ensureReady: vi.fn(), acquire: vi.fn(), release: vi.fn() } as never,
      { connect: vi.fn() } as never,
      { restrictedFor: vi.fn() } as never,
      { grant: vi.fn() } as never,
      { releaseSeatForBot: vi.fn() } as never,
      {
        read: vi.fn().mockResolvedValue({
          snapshot: {
            mode: 'ASK',
            rules: [],
            grantRevision: 'b'.repeat(64),
            grantValid: true,
            seat: null,
            resourceRevision: null,
          },
        }),
      } as never,
      {
        peers: vi.fn().mockResolvedValue([
          { id: 'bot_researcher', name: 'Nova' },
          { id: 'bot_writer', name: 'Quill' },
        ]),
      } as never,
      {
        spentTokens: vi.fn().mockResolvedValue(0),
        sendsBetween: vi.fn().mockResolvedValue(0),
        participatedInChain: vi.fn().mockResolvedValue(false),
      } as never,
      readChainLimits({}),
      { record: vi.fn() },
      noopLogger(),
      undefined,
      undefined,
      async (input) => {
        active.add(input.botId);
        maxConcurrent = Math.max(maxConcurrent, active.size);
        seenToolsByBot.set(input.botId, Object.keys(input.toolSet));

        // Verify specialist policy refuses approval-gated tools cleanly without executing them.
        const riskyResult = await input.toolSet['risky_action']?.execute?.(
          { target: 'prod' },
          { toolCallId: 'tc_risk', messages: [] },
        );
        expect(String(riskyResult)).toContain('APPROVAL_REQUIRED');

        await new Promise((resolve) => setTimeout(resolve, 40));
        active.delete(input.botId);
        return {
          status: 'completed',
          summary: `${input.botName} completed: ${input.userPrompt.slice(0, 40)}`,
          steps: 2,
          usage: {
            inputTokens: 120,
            outputTokens: 45,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
          },
        };
      },
    );

    const toolDef = delegateTaskTool({ service }).build({
      userId: 'usr_1',
      botId: 'bot_coord',
      botName: 'Gideon',
      trigger: { id: 'msg_root', chainId: null, hopCount: 0 },
      attachmentHost: async () => 'tr_1',
      reportDelegatedUsage: (u) =>
        reportedUsage.push({ inputTokens: u.inputTokens, outputTokens: u.outputTokens }),
    } as unknown as ToolContext) as ToolDefinition & {
      execute: (
        input: unknown,
        opts: { toolCallId: string; messages: unknown[] },
      ) => Promise<string>;
    };

    const [rawA, rawB] = await Promise.all([
      toolDef.execute(
        { botId: 'Nova', goal: 'Audit competitors' },
        { toolCallId: 'tc1', messages: [] },
      ),
      toolDef.execute(
        { botId: '@Quill', goal: 'Draft launch headline' },
        { toolCallId: 'tc2', messages: [] },
      ),
    ]);

    expect(maxConcurrent).toBe(2);
    // Recursive delegation & user-chat send_message are excluded from delegated specialist toolsets.
    expect(seenToolsByBot.get('bot_researcher')).not.toContain('delegate_task');
    expect(seenToolsByBot.get('bot_researcher')).not.toContain('send_message');
    expect(seenToolsByBot.get('bot_researcher')).toContain('lookup_data');

    const handoffA = JSON.parse(rawA) as {
      status: string;
      botName: string;
      blockedActions?: string[];
    };
    const handoffB = JSON.parse(rawB) as { status: string; botName: string };
    expect(handoffA.status).toBe('completed');
    expect(handoffA.botName).toBe('Nova');
    expect(handoffA.blockedActions).toEqual(['risky_action (APPROVAL_REQUIRED)']);
    expect(handoffB.status).toBe('completed');
    expect(handoffB.botName).toBe('Quill');
    expect(reportedUsage).toHaveLength(2);
    expect(reportedUsage[0]).toEqual({ inputTokens: 120, outputTokens: 45 });
  });
});

describe('PR 2.3 — BoardStoreService locking/scope, Group Memory & Durable Workflows', () => {
  it('scopes board by groupId ?? userId (not transient sandboxId), rejects stale optimistic lock, and allows cleanup of deleted bots entries', async () => {
    expect(boardScopeKey({ userId: 'usr_1', groupId: 'grp_launch' })).toBe('group:grp_launch');
    expect(boardScopeKey({ userId: 'usr_1', groupId: null })).toBe('user:usr_1');

    let disk: string | null = null;
    const entries = [
      {
        id: 'be_1',
        userId: 'usr_1',
        scopeKey: 'group:grp_launch',
        ownerBotId: 'bot_deleted',
        ownerName: 'OldBot',
        content: '- [ ] Orphaned task',
        version: 2,
        deleted: false,
        createdAt: new Date(),
      },
    ];
    const revisions: Array<{ kind: string }> = [{ kind: 'ADD' }];
    let forceStaleCount = false;
    let aliveBots = new Set<string>(['bot_diana']);

    const tx = {
      boardEntry: {
        findMany: vi.fn(async () => entries.filter((e) => !e.deleted)),
        updateMany: vi.fn(async ({ data }: { data: { content?: string; deleted?: boolean } }) => {
          if (forceStaleCount) return { count: 0 };
          if (data.content !== undefined) entries[0]!.content = data.content;
          if (data.deleted !== undefined) entries[0]!.deleted = data.deleted;
          entries[0]!.version += 1;
          return { count: 1 };
        }),
      },
      boardRevision: {
        findFirst: vi.fn(async () => ({ id: 'rev_1' })),
        create: vi.fn(async ({ data }: { data: { kind: string } }) => {
          revisions.push({ kind: data.kind });
          return { id: `rev_${revisions.length}` };
        }),
      },
      bot: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          aliveBots.has(where.id) ? { id: where.id } : null,
        ),
      },
    };
    const prisma = {
      ...tx,
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
    } as unknown as PrismaService;

    const store = new BoardStoreService(prisma);
    const dianaCtx = {
      userId: 'usr_1',
      botId: 'bot_diana',
      botName: 'Diana',
      groupId: 'grp_launch',
      sandboxId: 'sb_new_rebuilt',
      session: async () => ({
        readTextFile: async ({ path }: { path: string }) => {
          if (path !== MANAGED_BOARD_PATH) throw new Error(path);
          return disk;
        },
        writeTextFile: async ({ content }: { content: string }) => {
          disk = content;
        },
      }),
    } as unknown as ToolContext;

    // Stale version conflict (`count === 0`) refuses without appending a revision.
    forceStaleCount = true;
    const conflict = await store.update(dianaCtx, 'Orphaned task', 'Updated');
    expect(conflict).toEqual({ kind: 'conflict' });
    expect(revisions).toHaveLength(1);

    // Deleted bot's entry CAN be removed cleanly by a surviving teammate.
    forceStaleCount = false;
    const removed = await store.update(dianaCtx, '- [ ] Orphaned task', '');
    expect(removed.kind).toBe('removed');
    expect(revisions.at(-1)?.kind).toBe('DELETE');
  });

  it('supports group-scoped memory remember/read/forget and refuses group scope when ungrouped', async () => {
    const written: Array<{ botId: string | null; groupId?: string | null; text: string }> = [];
    const memories = {
      liveFor: vi.fn(async () =>
        written.map((row, idx) => ({
          id: `mem_${idx + 1}`,
          botId: row.botId,
          groupId: row.groupId ?? null,
          authorBotId: 'bot_a',
          text: row.text,
        })),
      ),
      namesFor: vi.fn(async () => new Map([['bot_a', 'Alpha']])),
      findEquivalent: vi.fn(async () => null),
      totalCharsFor: vi.fn(async () => 0),
      write: vi.fn(
        async (input: { botId: string | null; groupId?: string | null; text: string }) => {
          written.push(input);
        },
      ),
      matching: vi.fn(async () =>
        written.map((row, idx) => ({
          id: `mem_${idx + 1}`,
          botId: row.botId,
          groupId: row.groupId ?? null,
          text: row.text,
        })),
      ),
      forget: vi.fn(async () => undefined),
    } as unknown as MemoryService;

    const tools = memoryTools(memories);
    const rememberDef = tools.find((t) => t.name === 'remember')!;
    const readDef = tools.find((t) => t.name === 'memory_read')!;

    // Ungrouped bot is refused cleanly.
    const soloRemember = rememberDef.build({
      userId: 'usr_1',
      botId: 'bot_solo',
      groupId: null,
      attachmentHost: async () => 'tr_1',
    } as unknown as ToolContext) as ToolDefinition & {
      execute: (args: unknown, opts: { toolCallId: string }) => Promise<string>;
    };
    expect(
      await soloRemember.execute(
        { fact: 'Launch is Friday', kind: 'fact', scope: 'group', detail: '' },
        { toolCallId: 'tc1' },
      ),
    ).toContain('not in a group');

    // Grouped bot writes groupId and sees "Shared with your group:" on memory_read.
    const groupedCtx = {
      userId: 'usr_1',
      botId: 'bot_a',
      groupId: 'grp_launch',
      attachmentHost: async () => 'tr_2',
    } as unknown as ToolContext;
    const groupedRemember = rememberDef.build(groupedCtx) as ToolDefinition & {
      execute: (args: unknown, opts: { toolCallId: string }) => Promise<string>;
    };
    const groupedRead = readDef.build(groupedCtx) as ToolDefinition & {
      execute: (args: unknown, opts: { toolCallId: string }) => Promise<string>;
    };

    expect(
      await groupedRemember.execute(
        { fact: 'Launch is Friday', kind: 'fact', scope: 'group', detail: '' },
        { toolCallId: 'tc2' },
      ),
    ).toContain('Remembered');
    expect(written[0]).toMatchObject({
      botId: null,
      groupId: 'grp_launch',
      text: 'Launch is Friday',
    });
    expect(await groupedRead.execute({}, { toolCallId: 'tc3' })).toContain(
      'Shared with your group:',
    );
  });

  it('schedules durable BullMQ workflow wrap-up deadlines and updates respondedOwners atomically inside a transaction', async () => {
    const scheduled: Array<{ userId: string; chainId: string; delayMs: number }> = [];
    const cancelled: string[] = [];
    const deadlineQueue: WorkflowDeadlineQueue = {
      scheduleDeadline: async (userId, chainId, delayMs) => {
        scheduled.push({ userId, chainId, delayMs });
      },
      cancelDeadline: async (chainId) => {
        cancelled.push(chainId);
      },
    };

    const state = {
      chainId: 'chain_1',
      userId: 'usr_1',
      rootBotId: 'bot_root',
      groupId: 'grp_1',
      status: 'WRAPPING_UP' as 'ACTIVE' | 'WRAPPING_UP' | 'CLOSED',
      expectedOwners: ['bot_1', 'bot_2'],
      respondedOwners: [] as string[],
      closeoutPublished: false,
      deadlineAt: new Date(Date.now() + 60_000),
      stoppedAt: null,
      closedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let txCount = 0;
    let lockQueries = 0;
    const txClient = {
      $queryRaw: vi.fn(async () => {
        lockQueries += 1;
        return [{ chainId: state.chainId }];
      }),
      workflowChainState: {
        findFirst: vi.fn(async () => ({ ...state, respondedOwners: [...state.respondedOwners] })),
        updateMany: vi.fn(
          async ({
            data,
          }: {
            data: { respondedOwners?: string[]; status?: 'CLOSED'; closeoutPublished?: boolean };
          }) => {
            if (data.respondedOwners) state.respondedOwners = data.respondedOwners;
            if (data.status) state.status = data.status;
            if (data.closeoutPublished !== undefined)
              state.closeoutPublished = data.closeoutPublished;
            return { count: 1 };
          },
        ),
      },
    };
    // Serialized fake transaction queue simulating Postgres FOR UPDATE row lock.
    let chainLock = Promise.resolve();
    const prisma = {
      ...txClient,
      $transaction: vi.fn(async <T>(fn: (tx: typeof txClient) => Promise<T>) => {
        txCount += 1;
        const run = chainLock.then(() => fn(txClient));
        chainLock = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      }),
      bot: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'bot_1', name: 'One' },
          { id: 'bot_2', name: 'Two' },
        ]),
      },
      message: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const workflow = new WorkflowControlService(
      prisma,
      {
        createSystemMessage: vi.fn(async (input) => ({ id: 'sys_1', ...input })),
      } as unknown as MessagesService,
      { cancelRun: vi.fn() } as unknown as TanStackTurns,
      { emitCreated: vi.fn() } as unknown as TurnEventBus,
      { enqueue: vi.fn().mockResolvedValue(undefined) },
      noopLogger(),
      deadlineQueue,
    );

    // Concurrent responses from both owners both record without overwriting each other,
    // and finalizeWrapUp cancels the durable BullMQ deadline.
    await Promise.all([
      workflow.recordOwnerResponse('usr_1', 'chain_1', 'bot_1'),
      workflow.recordOwnerResponse('usr_1', 'chain_1', 'bot_2'),
    ]);

    expect(txCount).toBe(2);
    expect(lockQueries).toBe(2);
    expect(state.respondedOwners.sort()).toEqual(['bot_1', 'bot_2']);
    expect(state.status).toBe('CLOSED');
    expect(cancelled).toContain('chain_1');
    expect(scheduled).toHaveLength(0);
    workflow.onModuleDestroy();
  });
});

describe('PR 2.3 — Event-driven multi-bot Telegram & Voice fixes', () => {
  it('delivers unselected Bot B reply + approval with [BotName] + Reply button without wiping cursors on /bots switch, uses sendVoice for VOICE_NOTE, and differentiates 409 codes', async () => {
    expect(TELEGRAM_FALLBACK_SCAN_MS).toBe(60_000);

    // TurnEventBus emits internal events even with 0 desktop WebSocket clients.
    const bus = new TurnEventBus({} as PrismaService);
    const receivedEvents: InternalBotEvent[] = [];
    const unsub = bus.onBotEvent((evt) => receivedEvents.push(evt));
    bus.emitRunStarted('bot_b', 'conv_b', 'run_1');
    bus.emitRunSettled({
      botId: 'bot_b',
      threadId: 'conv_b',
      runId: 'run_1',
      messageIds: ['m1'],
      outcome: 'completed',
      reply: 'Done',
    });
    bus.emitApprovalRequested('bot_b', {
      turnId: 'run_1',
      toolCallId: 'tc_1',
      toolName: 'shell',
      args: {},
      binding: {
        toolName: 'shell',
        effect: 'unknown',
        scope: 'call',
        argsHash: 'a'.repeat(64),
        grantRevision: 'b'.repeat(64),
        resourceRevision: null,
        seat: null,
        commit: null,
      },
    });
    unsub();
    expect(receivedEvents.map((e) => e.type)).toEqual([
      'run.started',
      'run.settled',
      'approval.requested',
    ]);

    // TelegramApiClient supports sendVoice and sendChatAction.
    const apiCalls: Array<{ method: string; body: unknown }> = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      apiCalls.push({ method: String(url).split('/').at(-1) ?? '', body: init?.body });
      return new Response(JSON.stringify({ ok: true, result: true }));
    });
    const client = new TelegramApiClient('123456:abcdefghijklmnopqrstuvwxyz0123456789', fetcher);
    await client.chatAction('42', 'typing');
    await client.voice('42', new Uint8Array([1, 2, 3]), 'reply.mp3', 'audio/mpeg');
    expect(apiCalls.map((c) => c.method)).toEqual(['sendChatAction', 'sendVoice']);

    // Multi-bot delivery: Bot A is selected, Bot B has a reply, voice note, and pending approval.
    const sentTexts: Array<{ text: string; buttons?: unknown }> = [];
    const sentVoices: string[] = [];
    const sentDocs: string[] = [];
    let storedCursors: Record<string, unknown> = {
      bot_a: { lastMessageSequence: 5, lastRunSequence: 2, notifiedInterruptIds: [] },
      bot_b: { lastMessageSequence: 10, lastRunSequence: 3, notifiedInterruptIds: [] },
    };

    const connection = {
      id: 'conn_1',
      userId: 'usr_1',
      selectedBotId: 'bot_a',
      chatId: '42',
      lastMessageSequence: 5,
      lastRunSequence: 2,
      selectedAt: new Date(Date.now() - 60_000),
      createdAt: new Date(Date.now() - 60_000),
      botCursorsSince: new Date(Date.now() - 60_000),
      notifiedInterruptIds: [] as string[],
      get botCursors() {
        return storedCursors;
      },
    };

    const prisma = {
      bot: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'bot_a', name: 'Alpha', conversation: { id: 'conv_a' } },
          { id: 'bot_b', name: 'Bravo', conversation: { id: 'conv_b' } },
        ]),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'bot_a'
            ? { id: 'bot_a', name: 'Alpha', status: 'IDLE', conversation: { id: 'conv_a' } }
            : { id: 'bot_b', name: 'Bravo', status: 'IDLE', conversation: { id: 'conv_b' } },
        ),
      },
      message: {
        findMany: vi.fn(async ({ where }: { where: { conversationId: string } }) => {
          if (where.conversationId === 'conv_b') {
            return [
              {
                sequence: 11,
                runId: 'run_b1',
                run: { status: 'completed' },
                content: 'Finished the audit.',
                parts: null,
              },
            ];
          }
          return [];
        }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      attachment: {
        findMany: vi.fn(async ({ where }: { where: { message: { conversationId: string } } }) => {
          if (where.message.conversationId === 'conv_b') {
            return [{ id: 'att_voice', kind: 'VOICE_NOTE' }];
          }
          return [];
        }),
      },
      telegramAttachmentDelivery: { upsert: vi.fn().mockResolvedValue({}) },
      runInterrupt: {
        findMany: vi.fn(async ({ where }: { where: { run: { botId: string } } }) => {
          if (where.run.botId === 'bot_b') {
            return [
              {
                id: 'int_b1',
                runId: 'run_b2',
                conversationId: 'conv_b',
                nativeInterruptId: 'nat_1',
                payload: { toolName: 'shell', args: { command: 'pnpm deploy' } },
              },
            ];
          }
          return [];
        }),
      },
      agentTurn: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      telegramConnection: {
        updateMany: vi.fn(async ({ data }: { data: { botCursors?: Record<string, unknown> } }) => {
          if (data.botCursors) storedCursors = data.botCursors;
          return { count: 1 };
        }),
      },
    };

    const fakeApi = {
      text: vi.fn(async (_chatId: string, text: string, buttons?: unknown) => {
        sentTexts.push({ text, buttons });
      }),
      voice: vi.fn(async (_chatId: string, _bytes: Uint8Array, filename: string) => {
        sentVoices.push(filename);
      }),
      document: vi.fn(async (_chatId: string, _bytes: Uint8Array, filename: string) => {
        sentDocs.push(filename);
      }),
      answer: vi.fn().mockResolvedValue(undefined),
      chatAction: vi.fn().mockResolvedValue(undefined),
    };

    const messaging = new TelegramMessagingService(
      prisma as never,
      {
        owned: vi.fn().mockResolvedValue(connection),
        resolve: vi.fn().mockResolvedValue(connection),
      } as never,
      { clientForConnection: vi.fn(() => fakeApi) } as never,
      {
        awaitingApproval: vi.fn().mockResolvedValue(false),
        parse: vi.fn(async (body) => body),
        admit: vi.fn().mockRejectedValue(new ConflictException({ code: 'RUN_BUSY' })),
      } as never,
      {} as never,
      {} as never,
      {
        openForDownload: vi.fn(async () => ({
          attachment: { filename: 'spoken-reply.mp3', mimeType: 'audio/mpeg' },
          stream: {
            async *[Symbol.asyncIterator]() {
              yield Buffer.from('mp3bytes');
            },
            destroy: vi.fn(),
          },
        })),
      } as never,
      {} as never,
      noopLogger(),
    );

    await messaging.deliver('usr_1', 'conn_1');

    // Bot B's message arrived with [Bravo] prefix and "Reply to Bravo" inline switch button!
    const msgOut = sentTexts.find((s) => s.text.includes('Finished the audit.'));
    expect(msgOut?.text).toBe('[Bravo]\n\nFinished the audit.');
    expect(JSON.stringify(msgOut?.buttons)).toContain('Reply to Bravo');
    expect(JSON.stringify(msgOut?.buttons)).toContain('b:bot_b');

    // Bot B's pending approval card also arrived with [Bravo] prefix!
    const approvalOut = sentTexts.find((s) => s.text.includes('Approval requested'));
    expect(approvalOut?.text).toContain('[Bravo]');

    // Voice note went via sendVoice, NOT sendDocument!
    expect(sentVoices).toEqual(['spoken-reply.mp3']);
    expect(sentDocs).toEqual([]);

    // Switching to Bot B via callback preserves Bot A's cursor AND Bot B's cursor (no wipe)!
    await messaging.handle({
      telegramBotId: 'tg_1',
      connectionId: 'conn_1',
      update: {
        update_id: 99,
        callback_query: {
          id: 'cb_1',
          from: { id: 42, is_bot: false, first_name: 'Ana' },
          message: { message_id: 1, chat: { id: 42, type: 'private' } },
          data: 'b:bot_b',
        },
      },
    });
    const parsedAfterSwitch = parseBotCursors({
      ...connection,
      selectedBotId: 'bot_b',
      botCursors: storedCursors,
    });
    expect(parsedAfterSwitch['bot_a']?.lastMessageSequence).toBe(5);
    expect(parsedAfterSwitch['bot_b']?.lastMessageSequence).toBe(11);

    // 409 RUN_BUSY gives a busy message, NOT the approval message!
    sentTexts.length = 0;
    await messaging.handle({
      telegramBotId: 'tg_1',
      connectionId: 'conn_1',
      update: {
        update_id: 100,
        message: {
          message_id: 2,
          chat: { id: 42, type: 'private' },
          from: { id: 42, is_bot: false, first_name: 'Ana' },
          text: 'hello',
        },
      },
    });
    expect(sentTexts.at(-1)?.text).toContain('busy right now');
    expect(sentTexts.at(-1)?.text).not.toContain('/approvals');
  });

  it('speaks on folded voice notes, multi-run continuations, stall closing replies, and chunks streaming TTS', async () => {
    // 1. Sentence chunking keeps short prose as 1 chunk and splits long replies cleanly.
    expect(splitSpeechSentences('Short reply.')).toEqual(['Short reply.']);
    const longProse =
      'First sentence explains the audit findings in clear detail so the listener gets immediate feedback. ' +
      'Second sentence summarizes the database indexing improvements across every multi-tenant table. ' +
      'Third sentence describes the rollout plan and rollback verification steps for production.';
    const chunks = splitSpeechSentences(longProse, 120);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c.length <= 120)).toBe(true);

    // 2. VoiceService.speakStreamed emits chunks incrementally and concatenates mp3 bytes.
    const spokenChunks: string[] = [];
    const fakeEngine: VoiceEngine = {
      transcribe: vi.fn(),
      listVoices: vi.fn(),
      speak: vi.fn(async (text: string) => {
        spokenChunks.push(text);
        return Buffer.from(`MP3(${text.slice(0, 8)})`);
      }),
    };
    const voiceService = new VoiceService(
      {
        providerConnection: { findFirst: vi.fn().mockResolvedValue({ id: 'pc_1' }) },
      } as unknown as PrismaService,
      { credentialFor: vi.fn().mockResolvedValue('sk_test') } as never,
      {} as never,
      () => fakeEngine,
      elevenLabsVoiceProvider,
      noopLogger(),
    );
    const streamedCallbacks: number[] = [];
    const combined = await voiceService.speakStreamed(
      'usr_1',
      `${'First long sentence about quarterly results and regional growth across teams. '.repeat(4)}` +
        `${'Second long sentence covering engineering milestones and delivery reliability. '.repeat(4)}`,
      null,
      (chunk) => {
        streamedCallbacks.push(chunk.index);
      },
    );
    expect(spokenChunks.length).toBeGreaterThan(1);
    expect(streamedCallbacks).toEqual(spokenChunks.map((_, idx) => idx));
    expect(combined.length).toBeGreaterThan(0);

    // 3. SpokenReplyService detects a folded voice note via triggerMessageIds and finds prose from an earlier continuation run!
    let attachmentWhere: unknown;
    let messageWhere: unknown;
    const spokenService = new SpokenReplyService(
      {
        attachment: {
          count: vi.fn(async (args: { where: unknown }) => {
            attachmentWhere = args.where;
            return 1;
          }),
        },
        message: {
          findFirst: vi.fn(async (args: { where: unknown }) => {
            messageWhere = args.where;
            return { id: 'msg_earlier_run_prose', content: 'Here is the complete answer.' };
          }),
        },
        botVoice: { findFirst: vi.fn().mockResolvedValue(null) },
      } as unknown as PrismaService,
      voiceService,
      {
        store: vi.fn().mockResolvedValue({
          id: 'att_spoken_1',
          filename: 'spoken-reply.mp3',
          mimeType: 'audio/mpeg',
          sizeBytes: 16,
          storageKey: 'k1',
          kind: 'VOICE_NOTE',
          durationMs: 1000,
        }),
        claimForMessage: vi.fn().mockResolvedValue(undefined),
      } as never,
      { emitMessageAttachments: vi.fn() } as unknown as TurnEventBus,
      noopLogger(),
      { speech: 'elevenlabs', houseVoiceId: 'voice_house' } as never,
    );

    const clipId = await spokenService.speakReply({
      userId: 'usr_1',
      botId: 'bot_1',
      threadId: 'conv_1',
      runId: 'run_continuation_2',
      triggerMessageId: 'msg_text_2',
      triggerMessageIds: ['msg_text_2', 'msg_folded_voice_1'],
    });
    expect(clipId).toBe('att_spoken_1');
    expect(attachmentWhere).toMatchObject({
      messageId: { in: ['msg_text_2', 'msg_folded_voice_1'] },
      kind: 'VOICE_NOTE',
    });
    expect(JSON.stringify(messageWhere)).toContain('triggerMessageId');

    // 4. RunSettlementService triggers replyAloud even on stall closing replies with folded trigger IDs.
    const replyAloudCalls: Array<{ triggerMessageIds?: readonly string[] }> = [];
    const settlement = new RunSettlementService(
      {
        agentTurn: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
        message: {
          findFirst: vi.fn().mockResolvedValue({ sequence: 10, content: 'Stall closing reply.' }),
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ id: 'msg_2' }, { id: 'msg_folded_voice' }])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]),
        },
        $transaction: vi.fn(async () => new Set(['run_stall'])),
      } as unknown as PrismaService,
      { emitRunSettled: vi.fn(), emitCreated: vi.fn() } as unknown as TurnEventBus,
      {
        createSystemMessage: vi.fn(async (input) => ({ id: 'sys_stall', ...input })),
      } as unknown as MessagesService,
      {
        replyAloud: vi.fn((run: { triggerMessageIds?: readonly string[] }) => {
          replyAloudCalls.push(run);
        }),
      } as unknown as SpokenReplyService,
    );

    await settlement.settle(
      {
        userId: 'usr_1',
        botId: 'bot_1',
        threadId: 'conv_1',
        runId: 'run_stall',
        workerId: 'w1',
        epoch: 1,
      },
      { id: 'bot_1', name: 'Alpha' } as never,
      { triggerMessageId: 'msg_2', triggerContent: 'go', chainId: null, hopCount: 0 },
      {
        status: 'completed',
        stall: { repeats: 3, why: 'same-result', tool: 'browser_read' },
      },
      noopLogger(),
      vi.fn().mockResolvedValue(null),
    );

    expect(replyAloudCalls).toHaveLength(1);
    expect(replyAloudCalls[0]?.triggerMessageIds).toEqual(['msg_2', 'msg_folded_voice']);
  });
});
