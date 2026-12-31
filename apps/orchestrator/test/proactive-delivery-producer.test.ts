import { describe, expect, it, vi } from 'vitest';
import type { StagedPrepAttachment } from '../src/interbot/prep-policy.js';
import { agentInstructions, WEB_SEARCH_INSTRUCTIONS } from '../src/agent/agent-instructions.js';
import { assembleTurn, type AssembledTurn, type TurnBot } from '../src/agent/turn-assembly.js';
import { createTurnFileTracker } from '../src/agent/turn-file-tracker.js';
import { executeOwned } from '../src/agent/persistence/owned-tanstack-persistence.js';
import type { ExecutionOutcome } from '../src/agent/execution/execution-backend.port.js';
import type { AgentAttachmentService } from '../src/agent/agent-attachment.service.js';
import { RunProducerService } from '../src/chat/run-producer.service.js';
import type { ProducedTrigger } from '../src/chat/chat-run.types.js';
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

const mainBot: TurnBot = {
  id: 'bot-main',
  name: 'Crewaid',
  role: 'Main Assistant',
  modelId: 'model-main',
  group: null,
  sandboxId: null,
  systemPrompt: '',
  approvalMode: 'ASK',
  autoReviewRules: [],
};

const lease = {
  userId: 'user-1',
  threadId: 'conv-main',
  botId: mainBot.id,
  runId: 'run-proactive-1',
  workerId: 'worker-1',
  epoch: 1,
};

const usage = {
  inputTokens: 12,
  outputTokens: 24,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  modelId: 'model-main',
  reportedCalls: 1,
  unreportedCalls: 0,
};

const staged: StagedPrepAttachment[] = [
  {
    attachmentId: 'att-staged-1',
    filename: 'brief.md',
    sizeBytes: 120,
    sourcePath: '/home/bot/agents/spec/brief.md',
    summary: 'Competitor brief',
    searchText: 'Competitor brief',
    fingerprint: 'fp-1',
  },
];

function createLogger(): StructuredLogger {
  const logger = { info: vi.fn(), warn: vi.fn(), child: () => logger };
  return logger as unknown as StructuredLogger;
}

describe('RunProducerService proactive delivery lifecycle', () => {
  function setup(
    triggerOverride?: Partial<ProducedTrigger>,
    owed: ReadonlyArray<{ id: string; fromBotId: string }> = [],
  ) {
    vi.mocked(executeOwned).mockClear();
    const order: string[] = [];
    const tracker = createTurnFileTracker();

    vi.mocked(assembleTurn).mockResolvedValue({
      instructions: {
        botPrompt: 'system',
        hasWebSearch: true,
        plugins: [{ name: 'linear', toolCount: 0 }],
      },
      language: 'en',
      resolvedTools: {
        toolSet: {
          shell: { description: 'shell' },
          browser_open: { description: 'browser' },
          delegate_task: { description: 'delegate' },
          ask_user: { description: 'ask' },
          web_search: { description: 'web search' },
          web_fetch: { description: 'web fetch' },
          present_visual: { description: 'visual' },
          memory_read: { description: 'memory' },
        },
        behaviorOf: () => undefined,
      },
      computer: { wasRequested: () => false, ensure: vi.fn() },
      fileTracker: tracker,
      pluginTools: { unavailable: [] },
      withheld: [],
      dispose: async () => {
        order.push('disposed');
      },
    } as unknown as AssembledTurn);

    const prisma = {
      message: {
        // No unanswered tool calls: the run starts from its trigger.
        findMany: vi.fn(async (args: { where: { expectReply?: boolean } }) =>
          args.where.expectReply === true ? owed : [],
        ),
        findFirst: vi.fn(async () => ({
          id: 'reply-main-1',
          content: 'Here is what Nova found.',
        })),
      },
      initiative: {
        updateMany: vi.fn(async (args: Record<string, unknown>) => {
          order.push('initiative.updated');
          return { count: 1, args };
        }),
      },
    } as unknown as PrismaService;

    const agentAttachments = {
      commitStagedToReply: vi.fn(async (input: { replyId: string }) => {
        order.push(`committed:${input.replyId}`);
        return { attachmentIds: ['att-staged-1'], deliverableIds: ['deliv-1'] };
      }),
      discardStaged: vi.fn(async () => {
        order.push('discarded');
      }),
    };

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
      { captureImplicit: vi.fn(async () => []) } as unknown as WorkspaceFileCaptureService,
      agentAttachments as unknown as AgentAttachmentService,
    );

    const trigger: ProducedTrigger = {
      triggerMessageId: 'trig-1',
      triggerContent: '[System Event]',
      chainId: null,
      hopCount: 0,
      initiativeId: 'init-1',
      proactiveDelivery: true,
      stagedPrep: {
        publisherBotId: 'bot-spec',
        goalId: 'goal-1',
        attachments: staged,
      },
      ...triggerOverride,
    };

    return {
      order,
      prisma,
      agentAttachments,
      execute: () =>
        service.execute(lease, mainBot, trigger, new AbortController(), createLogger(), {
          writeStatus: async () => {},
          postSystemMessage: async () => {},
        }),
    };
  }

  it('commits staged prep attachments onto reply.id, strips web tools and WEB_SEARCH_INSTRUCTIONS, and links Initiative before disposal', async () => {
    const completed: ExecutionOutcome = {
      runId: lease.runId,
      status: 'completed',
      finishReason: 'stop',
      workingMs: 5,
      usage,
    };
    vi.mocked(executeOwned).mockResolvedValue(completed);
    const fixture = setup();

    await expect(fixture.execute()).resolves.toEqual(completed);

    expect(vi.mocked(executeOwned)).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          initiativeId: 'init-1',
          maxSteps: 4,
          instructions: expect.objectContaining({
            plugins: [],
            hasWebSearch: false,
          }),
          tools: expect.objectContaining({
            present_visual: { description: 'visual' },
            memory_read: { description: 'memory' },
          }),
        }),
      }),
    );
    const passedRequest = vi.mocked(executeOwned).mock.calls[0]?.[0].request;
    const passedTools = passedRequest?.tools as Record<string, unknown>;
    expect(passedTools).not.toHaveProperty('shell');
    expect(passedTools).not.toHaveProperty('browser_open');
    expect(passedTools).not.toHaveProperty('delegate_task');
    expect(passedTools).not.toHaveProperty('ask_user');
    expect(passedTools).not.toHaveProperty('web_search');
    expect(passedTools).not.toHaveProperty('web_fetch');
    expect(agentInstructions(passedRequest?.instructions)).not.toContain(WEB_SEARCH_INSTRUCTIONS);

    expect(fixture.agentAttachments.commitStagedToReply).toHaveBeenCalledWith({
      userId: 'user-1',
      replyId: 'reply-main-1',
      triggerMessageId: 'trig-1',
      publisherBotId: 'bot-spec',
      goalId: 'goal-1',
      staged,
    });
    expect(fixture.agentAttachments.discardStaged).not.toHaveBeenCalled();
    expect(fixture.order).toEqual(['committed:reply-main-1', 'initiative.updated', 'disposed']);
  });

  it('clears hasWebSearch and omits WEB_SEARCH_INSTRUCTIONS on closing turns while keeping it on normal turns', async () => {
    const completed: ExecutionOutcome = {
      runId: lease.runId,
      status: 'completed',
      finishReason: 'stop',
      workingMs: 5,
      usage,
    };
    vi.mocked(executeOwned).mockResolvedValue(completed);

    const closingFixture = setup({
      proactiveDelivery: false,
      closing: true,
      initiativeId: undefined,
      stagedPrep: undefined,
    });
    await expect(closingFixture.execute()).resolves.toEqual(completed);
    const closingRequest = vi.mocked(executeOwned).mock.calls[0]?.[0].request;
    expect(closingRequest?.instructions.hasWebSearch).toBe(false);
    expect(closingRequest?.instructions.plugins).toEqual([]);
    expect(agentInstructions(closingRequest?.instructions)).not.toContain(WEB_SEARCH_INSTRUCTIONS);

    const normalFixture = setup({
      proactiveDelivery: false,
      closing: false,
      initiativeId: undefined,
      stagedPrep: undefined,
    });
    await expect(normalFixture.execute()).resolves.toEqual(completed);
    const normalRequest = vi.mocked(executeOwned).mock.calls[0]?.[0].request;
    expect(normalRequest?.instructions.hasWebSearch).toBe(true);
    expect(agentInstructions(normalRequest?.instructions)).toContain(WEB_SEARCH_INSTRUCTIONS);
  });

  it.each([
    ['a chat with the person', null, [], true],
    ['a coordinator that owes nobody', 'chain-1', [], true],
    ['a bot a teammate waits on', 'chain-1', [{ id: 'trig-1', fromBotId: 'bot-lead' }], false],
  ] as const)('offers ask_user to %s: %s, %j → %s', async (_name, chainId, owed, offered) => {
    vi.mocked(executeOwned).mockResolvedValue({
      runId: lease.runId,
      status: 'completed',
      finishReason: 'stop',
      workingMs: 5,
      usage,
    });
    const fixture = setup(
      { proactiveDelivery: false, initiativeId: undefined, stagedPrep: undefined, chainId },
      owed,
    );
    await fixture.execute();
    const tools = vi.mocked(executeOwned).mock.calls[0]?.[0].request.tools;
    expect(Object.keys(tools ?? {}).includes('ask_user')).toBe(offered);
    expect(tools).toHaveProperty('shell');
  });

  it('discards staged prep attachments when execution does not complete cleanly', async () => {
    const aborted: ExecutionOutcome = {
      runId: lease.runId,
      status: 'aborted',
      finishReason: 'abort',
      workingMs: 5,
      usage,
    };
    vi.mocked(executeOwned).mockResolvedValue(aborted);
    const fixture = setup();

    await expect(fixture.execute()).resolves.toEqual(aborted);

    expect(fixture.agentAttachments.commitStagedToReply).not.toHaveBeenCalled();
    expect(fixture.agentAttachments.discardStaged).toHaveBeenCalledWith('user-1', staged);
    expect(fixture.order).toEqual(['discarded', 'disposed']);
  });
});
