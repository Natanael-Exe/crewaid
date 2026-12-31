import { describe, expect, it, vi } from 'vitest';
import { assembleTurn, type AssembledTurn, type TurnBot } from '../src/agent/turn-assembly.js';
import { createTurnFileTracker } from '../src/agent/turn-file-tracker.js';
import { executeOwned } from '../src/agent/persistence/owned-tanstack-persistence.js';
import type { ExecutionOutcome } from '../src/agent/execution/execution-backend.port.js';
import { OBSERVING_BUILTIN, type ToolContext } from '../src/agent/tool-registry.js';
import { RunProducerService } from '../src/chat/run-producer.service.js';
import {
  DelegateTaskService,
  type DelegatedTurnExecutor,
} from '../src/interbot/delegate-task.service.js';
import { delegateTaskTool } from '../src/interbot/delegate-task.tool.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { WorkspaceFileCaptureService } from '../src/work/workspace-file-capture.service.js';

vi.mock('../src/agent/turn-assembly.js', async (original) => ({
  ...(await original<typeof import('../src/agent/turn-assembly.js')>()),
  assembleTurn: vi.fn(),
}));
vi.mock('../src/agent/persistence/owned-tanstack-persistence.js', () => ({
  executeOwned: vi.fn(),
}));

const unused = <T>(): T => ({}) as T;
const bot: TurnBot = {
  id: 'coordinator',
  name: 'Coordinator',
  role: 'Coordinator',
  modelId: 'model',
  group: null,
  sandboxId: null,
  systemPrompt: '',
  approvalMode: 'ASK',
  autoReviewRules: [],
};
const lease = {
  userId: 'user',
  threadId: 'thread',
  botId: bot.id,
  runId: 'run',
  workerId: 'worker',
  epoch: 1,
};
const path = '/home/bot/shared/report.md';
const trigger = { triggerMessageId: 'trigger', triggerContent: '', chainId: null, hopCount: 0 };
const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheCreationTokens: 0 };
const completed: ExecutionOutcome = {
  runId: 'run',
  status: 'completed',
  finishReason: 'stop',
  workingMs: 1,
  usage: { ...usage, modelId: 'model', reportedCalls: 1, unreportedCalls: 0 },
};

function log() {
  const logger = { info: vi.fn(), warn: vi.fn(), child: () => logger };
  return logger as unknown as StructuredLogger;
}

describe('capture at run completion', () => {
  function setup(wasRequested: boolean, shouldFail = false, reply = 'Ready to read: report.md.') {
    const tracker = createTurnFileTracker();
    const order: string[] = [];
    const captureImplicit = vi.fn(
      async (input: Parameters<WorkspaceFileCaptureService['captureImplicit']>[0]) => {
        if (shouldFail) throw new Error('storage offline');
        order.push(await input.messageId());
        return [];
      },
    );
    const logger = log();
    const prisma = {
      message: {
        // No unanswered tool calls: the run starts from its trigger.
        findMany: vi.fn(async () => []),
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: 'assistant_reply', content: reply })
          .mockResolvedValueOnce({ taskId: null }),
      },
    } as unknown as PrismaService;
    const ensure = vi.fn();
    vi.mocked(assembleTurn).mockResolvedValue({
      instructions: {},
      resolvedTools: { toolSet: {} },
      computer: { wasRequested: () => wasRequested, ensure },
      fileTracker: tracker,
      pluginTools: { unavailable: [] },
      withheld: [],
      dispose: async () => {
        order.push('disposed');
      },
    } as unknown as AssembledTurn);
    vi.mocked(executeOwned).mockResolvedValue(completed);
    const service = new RunProducerService(
      prisma,
      unused(),
      unused(),
      { candidatesForInjection: async () => [] } as unknown as ConstructorParameters<
        typeof RunProducerService
      >[3],
      unused(),
      unused(),
      unused(),
      unused(),
      unused(),
      unused(),
      unused(),
      unused(),
      unused(),
      { finishRun: async () => {} } as unknown as ConstructorParameters<
        typeof RunProducerService
      >[13],
      unused(),
      undefined,
      undefined,
      { captureImplicit } as unknown as WorkspaceFileCaptureService,
    );
    const execute = () =>
      service.execute(lease, bot, trigger, new AbortController(), logger, {
        writeStatus: async () => {},
        postSystemMessage: async () => {},
      });
    return { tracker, captureImplicit, logger, order, ensure, execute };
  }

  it('never wakes the computer on an ordinary text-only turn', async () => {
    const fixture = setup(false);
    await expect(fixture.execute()).resolves.toEqual(completed);
    expect(fixture.captureImplicit).not.toHaveBeenCalled();
    expect(fixture.ensure).not.toHaveBeenCalled();
    expect(fixture.order).toEqual(['disposed']);
  });

  it.each([true, false])(
    'files produced output before disposal (computer requested in this run: %s)',
    async (requested) => {
      const fixture = setup(requested);
      fixture.tracker.hadPriorComputerWork = !requested;
      fixture.tracker.recordWritten(path);
      fixture.tracker.recordTouchedTask('task');
      await expect(fixture.execute()).resolves.toEqual(completed);
      expect(fixture.captureImplicit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          candidates: [{ path, mode: 'written' }],
          filing: { triggerMessageId: 'trigger', taskId: 'task' },
        }),
      );
      expect(fixture.order).toEqual(['assistant_reply', 'disposed']);
    },
  );

  it('files nothing the reply does not name, even after closing a task', async () => {
    const fixture = setup(true, false, 'Done — everything is in the shared folder.');
    fixture.tracker.recordWritten(path);
    fixture.tracker.recordTouchedTask('task');
    fixture.tracker.markShellUsed();
    await expect(fixture.execute()).resolves.toEqual(completed);
    expect(fixture.captureImplicit).not.toHaveBeenCalled();
    expect(fixture.ensure).not.toHaveBeenCalled();
  });

  it('logs capture failure and preserves the completed turn', async () => {
    const fixture = setup(true, true);
    fixture.tracker.recordWritten(path);
    await expect(fixture.execute()).resolves.toEqual(completed);
    expect(fixture.logger.warn).toHaveBeenCalledWith('turn.deliverable_capture.failed', {
      detail: 'storage offline',
    });
    expect(fixture.order).toEqual(['disposed']);
  });
});

async function runSpecialist(usedFallback: boolean) {
  const order: string[] = [];
  let delegated: ToolContext | undefined;
  const specialist = { ...bot, id: 'specialist', name: 'Specialist' };
  let offered: string[] = [];
  const executeTurn: DelegatedTurnExecutor = async (input) => {
    offered = Object.keys(input.toolSet);
    if (delegated === undefined) throw new Error('Delegated tools were not resolved');
    expect(await delegated.attachmentHost('inner_call')).toBe('coordinator_result');
    expect(delegated).toMatchObject({
      publisherBotId: specialist.id,
      announceToolCallId: 'parent_call',
      defaultFiling: { taskId: 'task', goalId: 'goal' },
    });
    await delegated.session();
    delegated.fileTracker?.recordWritten(path);
    return {
      status: 'completed',
      summary: usedFallback
        ? 'Tool results so far:\n- shell: report.md'
        : 'Finished the report: report.md.',
      usedFallback,
      steps: 1,
      usage,
    };
  };
  const captureImplicit = vi.fn(
    async (input: Parameters<WorkspaceFileCaptureService['captureImplicit']>[0]) => {
      order.push(await input.messageId());
      input.tracker.recordAttached(path);
      return [{ path, filename: 'report.md', deliverableId: 'file_deliverable' }];
    },
  );
  const service = new DelegateTaskService(
    {
      bot: { findFirst: async () => specialist, findMany: async () => [] },
    } as unknown as PrismaService,
    { resolveText: async () => ({}) } as unknown as ConstructorParameters<
      typeof DelegateTaskService
    >[1],
    {
      candidatesForInjection: async () => [],
      search: async () => [],
    } as unknown as ConstructorParameters<typeof DelegateTaskService>[2],
    {
      resolveFor: (context: ToolContext) => {
        delegated = context;
        return {
          toolSet: Object.fromEntries(
            ['ask_user', 'send_message', 'fs_read'].map((name) => [name, { description: name }]),
          ),
          behaviorOf: () => OBSERVING_BUILTIN,
        };
      },
    } as unknown as ConstructorParameters<typeof DelegateTaskService>[3],
    { toolsForBot: async () => ({}) } as unknown as ConstructorParameters<
      typeof DelegateTaskService
    >[4],
    {
      ensureReady: async () => ({
        status: { state: 'RUNNING' },
        lease: {
          release: async () => {
            order.push('disposed');
          },
        },
      }),
    } as unknown as ConstructorParameters<typeof DelegateTaskService>[5],
    unused(),
    { restrictedFor: async () => ({}) } as unknown as ConstructorParameters<
      typeof DelegateTaskService
    >[7],
    unused(),
    unused(),
    unused(),
    { peers: async () => [specialist] } as unknown as ConstructorParameters<
      typeof DelegateTaskService
    >[11],
    unused(),
    { maxHops: 4, maxTokens: 0, maxRepeatSends: 0 },
    unused(),
    log(),
    undefined,
    undefined,
    undefined,
    undefined,
    executeTurn,
    { captureImplicit } as unknown as WorkspaceFileCaptureService,
  );
  const internals = service as unknown as {
    claimSpecialist(): Promise<unknown>;
    closeRun(): Promise<void>;
  };
  vi.spyOn(internals, 'claimSpecialist').mockResolvedValue({
    kind: 'claimed',
    runId: 'delegated',
    conversationId: 'specialist_thread',
  });
  vi.spyOn(internals, 'closeRun').mockResolvedValue(undefined);
  const attachmentHost = vi.fn(async () => 'coordinator_result');
  const coordinatorTracker = createTurnFileTracker();
  const context = {
    userId: 'user',
    botId: bot.id,
    runId: lease.runId,
    trigger: { id: 'trigger', chainId: null, hopCount: 0 },
    attachmentHost,
    fileTracker: coordinatorTracker,
  } as unknown as ToolContext;
  const result = await delegateTaskTool({ service })
    .build(context)
    .execute?.(
      { botId: specialist.id, goal: 'Draft the report', taskId: 'task', goalId: 'goal' },
      { toolCallId: 'parent_call', messages: [] },
    );
  return { attachmentHost, order, captureImplicit, result, coordinatorTracker, specialist, offered };
}

it('gives a delegated specialist no way to ask the person directly', async () => {
  expect((await runSpecialist(false)).offered).toEqual(['fs_read']);
});

it('does not publish files mentioned only in fallback evidence', async () => {
  const { captureImplicit, result } = await runSpecialist(true);
  expect(captureImplicit).not.toHaveBeenCalled();
  expect(JSON.parse(String(result))).toMatchObject({
    files: [],
    deliverableIds: [],
    summary: expect.stringContaining('report.md'),
  });
});

it('claims the outer delegate result for the files a specialist names, before disposal', async () => {
  const { attachmentHost, order, captureImplicit, result, coordinatorTracker, specialist } =
    await runSpecialist(false);
  expect(attachmentHost.mock.calls).toEqual([['parent_call'], ['parent_call']]);
  expect(order).toEqual(['coordinator_result', 'disposed']);
  expect(captureImplicit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      candidates: [{ path, mode: 'written' }],
      toolCallId: 'parent_call',
      filing: {
        triggerMessageId: 'trigger',
        taskId: 'task',
        goalId: 'goal',
        publisherBotId: specialist.id,
      },
    }),
  );
  expect(JSON.parse(String(result))).toMatchObject({
    files: [path],
    deliverableIds: ['file_deliverable'],
  });
  // The coordinator's own end-of-turn capture must not file it again.
  expect(coordinatorTracker.attachedPaths).toEqual(new Set([path]));
});
