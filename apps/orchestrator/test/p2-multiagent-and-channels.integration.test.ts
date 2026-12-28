/**
 * D-250 through the real application and a real database: an inter-bot
 * fan-out starts every recipient without waiting on any turn, and a message
 * that cannot land tells the sender's model; a delegation is a run of its
 * specialist, holding that bot's active key and sending every tool call
 * through the chat turn's policy runtime; what reached the specialist
 * meanwhile is answered once it ends; a run a dead process left behind is
 * closed rather than keeping its specialist busy; and two boards on one
 * machine keep to their own files.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ModelResolutionService } from '../src/models/model-resolution.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { AI_TELEMETRY } from '../src/telemetry/ai-telemetry.js';
import { ChatSendService } from '../src/chat/chat-send.service.js';
import { AgentBrowserService } from '../src/agent/agent-browser.service.js';
import { BoardStoreService, MANAGED_BOARD_PATH } from '../src/agent/board-store.service.js';
import { AgentSessionService } from '../src/agent/agent-session.service.js';
import { ToolPolicyStateService } from '../src/agent/policy/state.service.js';
import { TanStackTurns } from '../src/agent/tanstack-turns.js';
import { tool } from '../src/agent/tool-contract.js';
import {
  CONTAINED_BUILTIN,
  SENSITIVE_BUILTIN,
  ToolRegistry,
  type ToolContext,
} from '../src/agent/tool-registry.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { NO_PLUGIN_TOOLS, TurnPlugins } from '../src/agent/turn-plugins.js';
import type { DelegatedTurnInput } from '../src/agent/execution/delegated-turn-runner.js';
import { BotMessageDeliveryService } from '../src/interbot/bot-message.delivery.service.js';
import { ChainBudgetService } from '../src/interbot/chain-budget.service.js';
import { CHAIN_LIMITS } from '../src/interbot/chain.config.js';
import {
  DELEGATED_RUN_ABANDONED_MS,
  DelegateTaskService,
  type DelegatedTurnExecutor,
} from '../src/interbot/delegate-task.service.js';
import { PrismaPeerDirectory } from '../src/interbot/peer-directory.js';
import { WorkflowControlService } from '../src/interbot/workflow-control.service.js';
import { StructuredLogger } from '../src/logging/structured-logger.js';
import { MemoryService } from '../src/memory/memory.service.js';
import { IdentityService } from '../src/sandbox/identity.service.js';
import { SandboxReadinessService } from '../src/sandbox/sandbox-readiness.service.js';
import { SeatService } from '../src/sandbox/seat.service.js';
import { SeatControlService } from '../src/screen/seat-control.service.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { ScriptedAdapter } from './mod-02-tanstack-harness.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];

describe.skipIf(!DATABASE_URL)('D-250 multi-agent (real app, real db)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: SignedInUser;
  const adapter = new ScriptedAdapter();
  const drafted: string[] = [];
  const executed: string[] = [];

  beforeAll(async () => {
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(new FakeProvider())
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
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    owner = await signIn(prisma, { label: 'multiagent' });
    const registry = app.get(ToolRegistry, { strict: false });
    // A contained draft runs unattended in the default mode; an effect the
    // policy cannot classify asks first.
    registry.register({
      name: 'p23_draft_note',
      behavior: CONTAINED_BUILTIN,
      build: () =>
        tool({
          description: 'Write a draft note',
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => {
            drafted.push(text);
            return `drafted ${text}`;
          },
        }),
    });
    registry.register({
      name: 'p23_send_invoice',
      behavior: SENSITIVE_BUILTIN,
      build: () =>
        tool({
          description: 'Send an invoice',
          inputSchema: z.object({ to: z.string() }),
          execute: async ({ to }) => {
            executed.push(to);
            return 'sent';
          },
        }),
    });
  });
  afterAll(async () => {
    if (owner !== undefined) await signOutAndDelete(prisma, owner.userId);
    await app?.close();
  });

  async function bot(name = `ma-${randomUUID()}`) {
    const row = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name,
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
      },
    });
    const conversation = await prisma.conversation.create({ data: { botId: row.id } });
    return { ...row, conversationId: conversation.id };
  }

  /** The production service, with the model loop replaced by `execute`. */
  function delegation(execute: DelegatedTurnExecutor) {
    const get = <T>(token: Parameters<INestApplication['get']>[0]) =>
      app.get<T>(token, { strict: false });
    return new DelegateTaskService(
      prisma,
      get(ModelResolutionService),
      get(MemoryService),
      get(ToolRegistry),
      get(TurnPlugins),
      get(SandboxReadinessService),
      get(AgentBrowserService),
      get(AgentSessionService),
      get(IdentityService),
      get(SeatService),
      get(ToolPolicyStateService),
      get(PrismaPeerDirectory),
      get(ChainBudgetService),
      get(CHAIN_LIMITS),
      get(AI_TELEMETRY),
      get(StructuredLogger),
      get(WorkflowControlService),
      get(SeatControlService),
      get(TurnEventBus),
      get(TanStackTurns),
      execute,
    );
  }

  const coordinatorContext = (coordinator: { id: string; name: string }): ToolContext =>
    ({
      userId: owner.userId,
      botId: coordinator.id,
      botName: coordinator.name,
      runId: `coordinator-run-${randomUUID()}`,
      trigger: { id: `trigger-${randomUUID()}`, chainId: null, hopCount: 0 },
      attachmentHost: async () => 'host',
    }) as unknown as ToolContext;

  const finished = (summary: string) =>
    Promise.resolve({
      status: 'completed' as const,
      summary,
      steps: 1,
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheCreationTokens: 0 },
    });

  const call = (input: DelegatedTurnInput, name: string, args: unknown, id: string) =>
    input.toolSet[name]?.execute?.(args, { toolCallId: id, messages: [] });

  it('starts every recipient of a fan-out at once, without waiting on any of their turns', async () => {
    const sender = await bot();
    const recipients = [await bot(), await bot(), await bot()];
    const delivery = app.get(BotMessageDeliveryService, { strict: false });
    const chainId = randomUUID();
    // A "slow" reply is 30 words; at 100 ms a word each turn runs for 3 s, so
    // three deliveries that each waited out their turn would take 9.
    adapter.wordDelayMs = 100;
    try {
      const started = Date.now();
      for (const [n, recipient] of recipients.entries()) {
        const outcome = await delivery.deliver({
          userId: owner.userId,
          fromBotId: sender.id,
          toBotId: recipient.id,
          toBotName: recipient.name,
          content: 'slow work please',
          chainId,
          hopCount: 1,
          deliveryKey: `${chainId}:${n}`,
        });
        expect(outcome.kind).toBe('delivered');
      }
      expect(Date.now() - started).toBeLessThan(3_000);
      const runs = await prisma.agentTurn.findMany({
        where: { botId: { in: recipients.map((recipient) => recipient.id) } },
      });
      expect(runs.map((run) => run.status)).toEqual(['running', 'running', 'running']);
    } finally {
      adapter.wordDelayMs = 2;
    }
    await vi.waitFor(
      async () => {
        const runs = await prisma.agentTurn.findMany({
          where: { botId: { in: recipients.map((recipient) => recipient.id) } },
        });
        expect(runs.every((run) => run.status === 'completed')).toBe(true);
      },
      { timeout: 15_000 },
    );
  });

  it('tells the sender’s model when its message cannot land, and wakes it to act on that', async () => {
    const sender = await bot();
    const receiver = await bot();
    await prisma.bot.delete({ where: { id: receiver.id } });
    const delivery = app.get(BotMessageDeliveryService, { strict: false });
    const chainId = randomUUID();
    const outcome = await delivery.deliver({
      userId: owner.userId,
      fromBotId: sender.id,
      toBotId: receiver.id,
      toBotName: 'Reviewer',
      content: 'please review the draft',
      chainId,
      hopCount: 1,
      deliveryKey: `${chainId}:gone`,
    });
    expect(outcome).toMatchObject({ kind: 'bot-gone', missing: 'receiver' });
    const rows = await prisma.message.findMany({
      where: { conversationId: sender.conversationId },
      select: { id: true, author: true, content: true },
    });
    const event = rows.find((row) => row.content.startsWith('[System Event]'));
    expect(event?.content).toContain('Reviewer');
    expect(rows.some((row) => row.author === 'SYSTEM')).toBe(true);
    await vi.waitFor(
      async () => {
        const woken = await prisma.agentTurn.findFirst({
          where: { botId: sender.id, triggerMessageId: event?.id ?? '' },
        });
        expect(woken?.status).toBe('completed');
      },
      { timeout: 10_000 },
    );
  });

  it('delegates to two specialists at once, each under its own key', async () => {
    const coordinator = await bot();
    const first = await bot();
    const second = await bot();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside = 0;
    let bothInside: () => void = () => {};
    const together = new Promise<void>((resolve) => {
      bothInside = resolve;
    });
    const service = delegation(async (input) => {
      inside += 1;
      if (inside === 2) bothInside();
      await held;
      return finished(input.botName);
    });
    const context = coordinatorContext(coordinator);
    const results = Promise.all([
      service.run(context, { botId: first.id, goal: 'Audit competitors' }),
      service.run(context, { botId: second.id, goal: 'Draft the headline' }),
    ]);
    await together;
    const holding = await prisma.agentTurn.findMany({
      where: { botId: { in: [first.id, second.id] }, activeKey: { not: null } },
    });
    expect(holding.map((run) => run.delegatedByRunId)).toEqual([context.runId, context.runId]);
    release();
    expect((await results).map((result) => result.ok)).toEqual([true, true]);
  });

  it('shows a delegated specialist working, then free', async () => {
    const coordinator = await bot();
    const specialist = await bot();
    const shown = vi.spyOn(app.get(TurnEventBus, { strict: false }), 'emitBotStatus');
    const during: unknown[] = [];
    const ofSpecialist = () =>
      shown.mock.calls.filter(([botId]) => botId === specialist.id).map(([, status]) => status);
    try {
      const service = delegation(async () => {
        during.push(...ofSpecialist());
        return finished('done');
      });
      await service.run(coordinatorContext(coordinator), {
        botId: specialist.id,
        goal: 'Audit competitors',
      });
      expect(during).toEqual(['ACTING']);
      expect(ofSpecialist()).toEqual(['ACTING', 'IDLE']);
    } finally {
      shown.mockRestore();
    }
  });

  it('closes the specialist’s plugin connections when its model cannot be resolved', async () => {
    const coordinator = await bot();
    const specialist = await bot();
    const dispose = vi.fn(async () => undefined);
    const plugins = vi
      .spyOn(app.get(TurnPlugins, { strict: false }), 'toolsForBot')
      .mockResolvedValue({ ...NO_PLUGIN_TOOLS, dispose });
    const models = vi
      .spyOn(app.get(ModelResolutionService, { strict: false }), 'resolveText')
      .mockRejectedValue(new Error('no model is configured'));
    try {
      await delegation(async () => finished('never reached'))
        .run(coordinatorContext(coordinator), { botId: specialist.id, goal: 'Audit' })
        .catch(() => undefined);
      expect(plugins).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      plugins.mockRestore();
      models.mockRestore();
    }
  });

  it('holds the specialist’s key for the delegation, refuses a second one meanwhile, and frees it after', async () => {
    const coordinator = await bot();
    const specialist = await bot();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const service = delegation(async () => {
      started();
      await held;
      return finished('done');
    });
    const context = coordinatorContext(coordinator);
    const first = service.run(context, { botId: specialist.id, goal: 'Audit competitors' });
    await running;

    const active = await prisma.agentTurn.findFirstOrThrow({
      where: { botId: specialist.id, activeKey: specialist.id },
    });
    expect(active.status).toBe('running');
    expect(active.delegatedByRunId).toBe(context.runId);
    expect(active.conversationId).toBe(specialist.conversationId);
    const second = await service.run(coordinatorContext(coordinator), {
      botId: specialist.id,
      goal: 'Draft the headline',
    });
    expect(second).toMatchObject({ ok: false });
    expect(second.ok ? '' : second.reason).toContain('busy with other work');

    release();
    const result = await first;
    expect(result).toMatchObject({ ok: true, handoff: { status: 'completed', summary: 'done' } });
    const closed = await prisma.agentTurn.findUniqueOrThrow({ where: { id: active.id } });
    expect(closed).toMatchObject({ status: 'completed', activeKey: null });
    expect(closed.endedAt).not.toBeNull();
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: specialist.id } })).status).toBe(
      'IDLE',
    );
  });

  it('records an allowed call in the run’s dispatch ledger, and withdraws one that needs approval', async () => {
    const coordinator = await bot();
    const specialist = await bot();
    drafted.length = 0;
    executed.length = 0;
    const outputs: unknown[] = [];
    const service = delegation(async (input) => {
      outputs.push(await call(input, 'p23_draft_note', { text: 'brief' }, 'call-draft'));
      outputs.push(await call(input, 'p23_send_invoice', { to: 'acme' }, 'call-invoice'));
      return finished('drafted; invoice blocked');
    });
    const result = await service.run(coordinatorContext(coordinator), {
      botId: specialist.id,
      goal: 'Prepare and send the invoice',
    });
    expect(drafted).toEqual(['brief']);
    expect(executed).toEqual([]);
    expect(String(outputs[1])).toContain('APPROVAL_REQUIRED');
    expect(result).toMatchObject({
      ok: true,
      handoff: { blockedActions: ['p23_send_invoice (APPROVAL_REQUIRED)'] },
    });

    const run = await prisma.agentTurn.findFirstOrThrow({
      where: { botId: specialist.id, delegatedByRunId: { not: null } },
    });
    const dispatches = await prisma.toolDispatch.findMany({ where: { runId: run.id } });
    expect(dispatches).toEqual([
      expect.objectContaining({
        toolName: 'p23_draft_note',
        toolCallId: `${run.id}:call-draft`,
        status: 'COMMITTED',
      }),
    ]);
    const asked = await prisma.runInterrupt.findMany({ where: { runId: run.id } });
    expect(asked.map((row) => row.status)).toEqual(['cancelled']);
    expect(
      await prisma.runInterrupt.count({
        where: { userId: owner.userId, status: 'pending', run: { botId: specialist.id } },
      }),
    ).toBe(0);
  });

  it('answers a message that reached the specialist during the delegation once it ends', async () => {
    const coordinator = await bot();
    const specialist = await bot();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const service = delegation(async () => {
      started();
      await held;
      return finished('done');
    });
    const delegated = service.run(coordinatorContext(coordinator), {
      botId: specialist.id,
      goal: 'Audit competitors',
    });
    await running;

    const chat = app.get(ChatSendService, { strict: false });
    const messageId = `user-${randomUUID()}`;
    const admitted = await chat.admit(
      owner.userId,
      specialist.id,
      await chat.parse({
        threadId: specialist.conversationId,
        runId: `run-${randomUUID()}`,
        messages: [{ id: messageId, role: 'user', content: 'are you free?' }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      }),
    );
    expect(admitted.kind).toBe('steered');

    release();
    await delegated;
    await vi.waitFor(
      async () => {
        const answer = await prisma.agentTurn.findFirst({
          where: { botId: specialist.id, triggerMessageId: messageId },
        });
        expect(answer?.status).toBe('completed');
      },
      { timeout: 10_000 },
    );
  });

  it('closes a delegated run its process left behind, so its specialist is free again', async () => {
    const specialist = await bot();
    const abandoned = await prisma.agentTurn.create({
      data: {
        botId: specialist.id,
        conversationId: specialist.conversationId,
        triggerMessageId: randomUUID(),
        activeKey: specialist.id,
        status: 'running',
        delegatedByRunId: 'coordinator-run',
        startedAt: new Date(Date.now() - DELEGATED_RUN_ABANDONED_MS - 1_000),
      },
    });
    const other = await bot();
    const recent = await prisma.agentTurn.create({
      data: {
        botId: other.id,
        conversationId: other.conversationId,
        triggerMessageId: randomUUID(),
        status: 'running',
        delegatedByRunId: 'coordinator-run',
      },
    });
    const service = delegation(() => finished('unused'));
    expect(await service.sweepAbandonedRuns()).toBeGreaterThanOrEqual(1);
    expect(await prisma.agentTurn.findUniqueOrThrow({ where: { id: abandoned.id } })).toMatchObject(
      { status: 'failed', errorCode: 'WORKER_LOST', activeKey: null },
    );
    expect((await prisma.agentTurn.findUniqueOrThrow({ where: { id: recent.id } })).status).toBe(
      'running',
    );
    await prisma.agentTurn.update({
      where: { id: recent.id },
      data: { status: 'aborted', endedAt: new Date() },
    });
  });

  it('keeps a group’s board and the board outside any group in separate files on one machine', async () => {
    const files = new Map<string, string>();
    const machine = {
      readTextFile: async ({ path }: { path: string }) => files.get(path) ?? null,
      writeTextFile: async ({ path, content }: { path: string; content: string }) => {
        files.set(path, content);
      },
    };
    const groupId = `grp-${randomUUID()}`;
    const context = (botId: string, botName: string, group: string | null) =>
      ({
        userId: owner.userId,
        botId,
        botName,
        groupId: group,
        sandboxId: 'one-machine',
        session: async () => machine,
      }) as unknown as ToolContext;
    const grouped = context((await bot()).id, 'Grouped', groupId);
    const solo = context((await bot()).id, 'Solo', null);
    const store = app.get(BoardStoreService, { strict: false });
    const groupFile = `/home/bot/groups/${groupId}/BOARD.md`;

    expect(await store.add(grouped, 'ship the launch post')).toMatchObject({ kind: 'written' });
    expect(await store.add(solo, 'renew the domain')).toMatchObject({ kind: 'written' });
    expect(files.get(groupFile)).toContain('ship the launch post');
    expect(files.get(groupFile)).not.toContain('renew the domain');
    expect(files.get(MANAGED_BOARD_PATH)).toContain('renew the domain');
    expect(files.get(MANAGED_BOARD_PATH)).not.toContain('ship the launch post');

    const groupedRead = await store.read(grouped);
    expect(groupedRead).toMatchObject({ kind: 'read' });
    expect(groupedRead.kind === 'read' && groupedRead.restored).not.toBe(true);
    expect(
      await prisma.boardRevision.count({
        where: { userId: owner.userId, kind: 'EXTERNAL_EDIT' },
      }),
    ).toBe(0);
    // Each entry keeps its owner, so the other board's bot cannot take it over.
    expect(await store.update(solo, 'ship the launch post', 'done')).toMatchObject({
      kind: 'not-found',
    });
  });
});
