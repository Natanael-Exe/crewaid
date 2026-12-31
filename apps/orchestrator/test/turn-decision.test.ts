import { describe, expect, it, vi } from 'vitest';
import { EventType, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { TEXT_WITHDRAWN_EVENT, type Json } from '@crewaid/shared';
import {
  DECISION_THRESHOLDS,
  TurnDecisionService,
  formatDecisionTailHints,
  interpretDecisionAnswers,
  opensWithReply,
  readDecisionTimeoutMs,
  type DecisionEvaluator,
} from '../src/agent/turn-decision.service.js';
import type { DecisionAnswer } from '../src/models/decision-call.js';
import { TanStackExecutionBackend } from '../src/agent/execution/tanstack-execution-backend.js';
import type { TanStackExecutionPersistence } from '../src/agent/execution/run-execution-state.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { CredentialService } from '../src/credentials/credential.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { toolFixture } from './mod-ai02-harness.js';

function choiceAnswer<T extends string>(value: T, confidence: number): DecisionAnswer {
  return {
    type: 'choice',
    value,
    probability: confidence,
    confidence,
    probabilities: { [value]: confidence },
  };
}

function boolAnswer(probability: number): DecisionAnswer {
  return {
    type: 'boolean',
    value: probability >= 0.5,
    probability,
  };
}

describe('interpretDecisionAnswers', () => {
  it('overrides reasoning when confidence meets threshold and skips memory search on trivial chatter', () => {
    const decision = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('off', 0.91),
        respond_first: boolAnswer(0.05),
        needs_memory_search: boolAnswer(0.12),
        memory_action: choiceAnswer('none', 0.95),
        tool_focus: choiceAnswer('none', 0.9),
      },
      { teammates: [], hasSandbox: false, latencyMs: 118 },
    );

    expect(decision.reasoningEffort).toBe('off');
    expect(decision.respondFirst).toBe(false);
    expect(decision.needsMemorySearch).toBe(false);
    expect(decision.triggerImmediateCapture).toBe(false);
    expect(decision.prewarmComputer).toBe(false);
    expect(decision.tailHints).toEqual([]);
    expect(decision.latencyMs).toBe(118);
  });

  it('keeps bot default reasoning without suppressing a confident opening reply', () => {
    const decision = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('high', DECISION_THRESHOLDS.reasoningConfidence - 0.05),
        respond_first: boolAnswer(0.95),
        needs_memory_search: boolAnswer(0.6),
        memory_action: choiceAnswer('none', 0.8),
        tool_focus: choiceAnswer('none', 0.8),
      },
      { teammates: [], hasSandbox: false, latencyMs: 90 },
    );

    expect(decision.reasoningEffort).toBeNull();
    expect(decision.respondFirst).toBe(true);
    expect(decision.needsMemorySearch).toBe(true);
  });

  it('can open before slow tool work even when the work needs little reasoning', () => {
    const heavy = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('high', 0.88),
        respond_first: boolAnswer(0.84),
        needs_memory_search: boolAnswer(0.7),
        memory_action: choiceAnswer('none', 0.9),
        tool_focus: choiceAnswer('files_code', 0.78),
      },
      { teammates: [], hasSandbox: true, latencyMs: 140 },
    );
    expect(heavy.reasoningEffort).toBe('high');
    expect(heavy.respondFirst).toBe(true);
    expect(heavy.tailHints.some((h) => h.includes('workspace files, shell, or coding tools'))).toBe(
      true,
    );

    const light = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('low', 0.85),
        respond_first: boolAnswer(0.92),
        needs_memory_search: boolAnswer(0.6),
        memory_action: choiceAnswer('none', 0.9),
        tool_focus: choiceAnswer('browser', 0.8),
      },
      { teammates: [], hasSandbox: false, latencyMs: 95 },
    );
    expect(light.reasoningEffort).toBe('low');
    expect(light.respondFirst).toBe(true);
  });

  it('requires a confident respond_first answer even for high reasoning effort', () => {
    const reasoning = { reasoning_effort: choiceAnswer('high', 0.9) };
    const context = { teammates: [], hasSandbox: false, latencyMs: 1 };
    expect(interpretDecisionAnswers(reasoning, context).respondFirst).toBe(false);
    expect(
      interpretDecisionAnswers({ ...reasoning, respond_first: boolAnswer(0.69) }, context)
        .respondFirst,
    ).toBe(false);
    expect(
      interpretDecisionAnswers({ ...reasoning, respond_first: boolAnswer(0.7) }, context)
        .respondFirst,
    ).toBe(true);
  });

  it('triggers immediate capture on high-confidence remember, tail hint on medium remember/update, and ALWAYS tail hint on forget', () => {
    const strongRemember = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('low', 0.8),
        respond_first: boolAnswer(0.1),
        needs_memory_search: boolAnswer(0.5),
        memory_action: choiceAnswer('remember', 0.92),
        tool_focus: choiceAnswer('none', 0.8),
      },
      { teammates: [], hasSandbox: false, latencyMs: 100 },
    );
    expect(strongRemember.triggerImmediateCapture).toBe(true);
    expect(strongRemember.tailHints).toEqual([]);

    const mediumUpdate = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('low', 0.8),
        respond_first: boolAnswer(0.1),
        needs_memory_search: boolAnswer(0.7),
        memory_action: choiceAnswer('update', 0.65),
        tool_focus: choiceAnswer('none', 0.8),
      },
      { teammates: [], hasSandbox: false, latencyMs: 100 },
    );
    expect(mediumUpdate.triggerImmediateCapture).toBe(false);
    expect(mediumUpdate.tailHints).toHaveLength(1);
    expect(mediumUpdate.tailHints[0]).toContain('`remember`');

    const strongForget = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('low', 0.8),
        respond_first: boolAnswer(0.1),
        needs_memory_search: boolAnswer(0.8),
        memory_action: choiceAnswer('forget', 0.98),
        tool_focus: choiceAnswer('none', 0.8),
      },
      { teammates: [], hasSandbox: false, latencyMs: 100 },
    );
    // Forget MUST stay a turn-tail hint so the main model verifies full conversation context first.
    expect(strongForget.triggerImmediateCapture).toBe(false);
    expect(strongForget.tailHints).toHaveLength(1);
    expect(strongForget.tailHints[0]).toContain('`forget`');
  });

  it('prewarms computer only when sandbox exists and emits delegation hint for specialist teammate', () => {
    const withSandbox = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('medium', 0.8),
        respond_first: boolAnswer(0.8),
        needs_memory_search: boolAnswer(0.5),
        memory_action: choiceAnswer('none', 0.9),
        tool_focus: choiceAnswer('browser', 0.72),
        needs_computer: boolAnswer(0.3),
        needs_browser: boolAnswer(0.91),
        delegation: choiceAnswer('bot-design', 0.77),
      },
      {
        teammates: [{ id: 'bot-design', name: 'Mina', role: 'UI Designer' }],
        hasSandbox: true,
        latencyMs: 130,
      },
    );
    expect(withSandbox.prewarmComputer).toBe(true);
    expect(withSandbox.tailHints.some((h) => h.includes('Mina (UI Designer)'))).toBe(true);

    const withoutSandbox = interpretDecisionAnswers(
      {
        reasoning_effort: choiceAnswer('medium', 0.8),
        respond_first: boolAnswer(0.8),
        needs_memory_search: boolAnswer(0.5),
        memory_action: choiceAnswer('none', 0.9),
        tool_focus: choiceAnswer('none', 0.7),
        needs_computer: boolAnswer(0.95),
        delegation: choiceAnswer('self', 0.9),
      },
      {
        teammates: [{ id: 'bot-design', name: 'Mina', role: 'UI Designer' }],
        hasSandbox: false,
        latencyMs: 110,
      },
    );
    expect(withoutSandbox.prewarmComputer).toBe(false);
    expect(withoutSandbox.tailHints).toEqual([]);
  });

  it('formats tail hints cleanly and omits empty arrays', () => {
    expect(formatDecisionTailHints([])).toBeUndefined();
    expect(formatDecisionTailHints(['Hint A', 'Hint B'])).toBe(
      'Routing notes for this turn:\n- Hint A\n- Hint B',
    );
  });
});

describe('readDecisionTimeoutMs', () => {
  it('defaults to 2000ms and validates explicit bounds', () => {
    expect(readDecisionTimeoutMs(undefined)).toBe(2_000);
    expect(readDecisionTimeoutMs('  ')).toBe(2_000);
    expect(readDecisionTimeoutMs('1500')).toBe(1_500);
    expect(() => readDecisionTimeoutMs('50')).toThrow(/AGENT_DECISION_TIMEOUT_MS/);
    expect(() => readDecisionTimeoutMs('not-a-number')).toThrow(/AGENT_DECISION_TIMEOUT_MS/);
  });
});

describe('TurnDecisionService', () => {
  function mockDeps(overrides?: {
    decisionModel?: string | null;
    dedicatedKey?: string | null;
    openRouterConnId?: string | null;
    connKey?: string | null;
    messages?: Array<{
      id: string;
      author: 'USER' | 'BOT' | 'SYSTEM';
      content: string;
      startsTopic?: boolean;
    }>;
    teammates?: Array<{ id: string; name: string; role: string }>;
  }) {
    const prisma = {
      userSettings: {
        findFirst: vi
          .fn()
          .mockResolvedValue(
            overrides?.decisionModel === undefined
              ? { decisionModel: 'typesafe/jev-1.16' }
              : { decisionModel: overrides.decisionModel },
          ),
      },
      providerConnection: {
        findFirst: vi
          .fn()
          .mockResolvedValue(
            overrides?.openRouterConnId === null
              ? null
              : { id: overrides?.openRouterConnId ?? 'conn-or-1' },
          ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue(overrides?.messages ?? []),
      },
      bot: {
        findMany: vi.fn().mockResolvedValue(overrides?.teammates ?? []),
      },
    } as unknown as PrismaService;
    const credentials = {
      decisionCredentialFor: vi.fn().mockResolvedValue(overrides?.dedicatedKey ?? null),
      credentialFor: vi
        .fn()
        .mockResolvedValue(
          overrides?.connKey === undefined ? 'sk-or-from-connection' : overrides.connKey,
        ),
    } as unknown as CredentialService;
    return { prisma, credentials };
  }

  it('uses hosted cloud config directly when HOSTED_DECISION_MODEL is provided', async () => {
    const { prisma, credentials } = mockDeps({ decisionModel: null, openRouterConnId: null });
    const service = new TurnDecisionService(prisma, credentials, {
      model: 'typesafe/jev-1.16',
      apiKey: 'sk-or-hosted',
    });

    await expect(service.resolveConfig('user-1')).resolves.toEqual({
      model: 'typesafe/jev-1.16',
      apiKey: 'sk-or-hosted',
    });
    expect(prisma.userSettings.findFirst).not.toHaveBeenCalled();
  });

  it('bypasses cleanly on cloud edition when HOSTED_DECISION_MODEL is absent', async () => {
    const prev = process.env['CREWAID_EDITION'];
    process.env['CREWAID_EDITION'] = 'cloud';
    try {
      const { prisma, credentials } = mockDeps({ decisionModel: 'typesafe/jev-1.16' });
      const service = new TurnDecisionService(prisma, credentials);
      await expect(service.resolveConfig('user-1')).resolves.toBeNull();
      expect(prisma.userSettings.findFirst).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env['CREWAID_EDITION'];
      else process.env['CREWAID_EDITION'] = prev;
    }
  });

  it('resolves dedicated key first, then falls back to active OpenRouter connection, and bypasses when unconfigured', async () => {
    const prev = process.env['CREWAID_EDITION'];
    process.env['CREWAID_EDITION'] = 'selfhosted';
    try {
      // Dedicated key wins over connection key.
      const d1 = mockDeps({ dedicatedKey: 'sk-or-dedicated', connKey: 'sk-or-conn' });
      const s1 = new TurnDecisionService(d1.prisma, d1.credentials);
      await expect(s1.resolveConfig('u1')).resolves.toEqual({
        model: 'typesafe/jev-1.16',
        apiKey: 'sk-or-dedicated',
      });

      // Connection key reused automatically when no dedicated key is saved.
      const d2 = mockDeps({ dedicatedKey: null, connKey: 'sk-or-conn' });
      const s2 = new TurnDecisionService(d2.prisma, d2.credentials);
      await expect(s2.resolveConfig('u1')).resolves.toEqual({
        model: 'typesafe/jev-1.16',
        apiKey: 'sk-or-conn',
      });

      // Disabled when model is null.
      const d3 = mockDeps({ decisionModel: null });
      const s3 = new TurnDecisionService(d3.prisma, d3.credentials);
      await expect(s3.resolveConfig('u1')).resolves.toBeNull();

      // Disabled when model is set but no OpenRouter key exists anywhere.
      const d4 = mockDeps({ dedicatedKey: null, openRouterConnId: null });
      const s4 = new TurnDecisionService(d4.prisma, d4.credentials);
      await expect(s4.resolveConfig('u1')).resolves.toBeNull();
    } finally {
      if (prev === undefined) delete process.env['CREWAID_EDITION'];
      else process.env['CREWAID_EDITION'] = prev;
    }
  });

  it('sends the current topic only, and never spends its window on empty tool rows', async () => {
    const { prisma, credentials } = mockDeps({
      messages: [
        { id: 'trigger-1', author: 'USER', content: 'And the second one?' },
        { id: 'a2', author: 'BOT', content: 'The first file is clean.' },
        { id: 'divider', author: 'SYSTEM', content: 'New topic', startsTopic: true },
        { id: 'a1', author: 'BOT', content: 'Your salary review is on Friday.' },
      ],
    });
    const service = new TurnDecisionService(prisma, credentials, {
      model: 'typesafe/jev-1.16',
      apiKey: 'sk-or-hosted',
    });
    let state: unknown;
    service.setEvaluatorForTests(async (req) => {
      state = req.state;
      return {};
    });
    await service.evaluate({
      userId: 'u1',
      bot: { id: 'bot-1', name: 'Aria', role: 'Lead', sandboxId: null },
      threadId: 'thread-1',
      triggerMessageId: 'trigger-1',
      triggerContent: 'And the second one?',
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    expect(state).toMatchObject({
      recentHistory: [{ role: 'assistant', text: 'The first file is clean.' }],
    });
    expect(JSON.stringify(state)).not.toContain('salary');
    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ author: { in: ['USER', 'BOT'] }, content: { not: '' } }, { startsTopic: true }],
        }),
      }),
    );
  });

  it('opens with a line only for a new request from a person', () => {
    const decision = interpretDecisionAnswers(
      { reasoning_effort: choiceAnswer('high', 0.9), respond_first: boolAnswer(0.9) },
      { teammates: [], hasSandbox: false, latencyMs: 1 },
    );
    expect(decision.respondFirst).toBe(true);
    expect(opensWithReply(decision, { triggerContent: 'Audit the repo.' })).toBe(true);
    expect(opensWithReply(null, { triggerContent: 'Audit the repo.' })).toBe(false);
    expect(
      opensWithReply(decision, { triggerContent: 'Audit the repo.', continuation: 'Carry on.' }),
    ).toBe(false);
    expect(
      opensWithReply(decision, { triggerContent: '[System Event] Background process exited.' }),
    ).toBe(false);
  });

  it('passes filtered history, teammates, and sandbox questions to evaluator and fails open on error', async () => {
    const prev = process.env['CREWAID_EDITION'];
    process.env['CREWAID_EDITION'] = 'selfhosted';
    try {
      const { prisma, credentials } = mockDeps({
        dedicatedKey: 'sk-or-dedicated',
        messages: [
          { id: 'trigger-1', author: 'USER', content: 'Audit the repo and check the site.' },
          { id: 'prev-1', author: 'BOT', content: 'Ready when you are.' },
        ],
        teammates: [{ id: 'bot-2', name: 'Rex', role: 'Security Auditor' }],
      });
      const service = new TurnDecisionService(prisma, credentials);
      const captured: Parameters<DecisionEvaluator>[0][] = [];
      service.setEvaluatorForTests(async (req) => {
        captured.push(req);
        return {
          reasoning_effort: choiceAnswer('high', 0.9),
          respond_first: boolAnswer(0.85),
          needs_memory_search: boolAnswer(0.75),
          memory_action: choiceAnswer('none', 0.95),
          tool_focus: choiceAnswer('files_code', 0.8),
          needs_computer: boolAnswer(0.92),
          needs_browser: boolAnswer(0.4),
          delegation: choiceAnswer('bot-2', 0.72),
        };
      });

      const warn = vi.fn();
      const decision = await service.evaluate({
        userId: 'u1',
        bot: { id: 'bot-1', name: 'Aria', role: 'Lead', sandboxId: 'sb-1' },
        threadId: 'thread-1',
        triggerMessageId: 'trigger-1',
        triggerContent: 'Audit the repo and check the site.',
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn },
      });

      expect(captured).toHaveLength(1);
      expect(Object.keys(captured[0]!.questions)).toEqual(
        expect.arrayContaining([
          'reasoning_effort',
          'needs_computer',
          'needs_browser',
          'delegation',
        ]),
      );
      expect(decision).not.toBeNull();
      expect(decision?.reasoningEffort).toBe('high');
      expect(decision?.respondFirst).toBe(true);
      expect(decision?.prewarmComputer).toBe(true);
      expect(decision?.tailHints.some((h) => h.includes('Rex (Security Auditor)'))).toBe(true);

      // Personal details reach the decision provider as vault tokens only.
      await service.evaluate({
        userId: 'u1',
        bot: { id: 'bot-1', name: 'Aria', role: 'Lead', sandboxId: null },
        threadId: 'thread-1',
        triggerMessageId: 'trigger-1',
        triggerContent: 'Email dana.private@acme-corp.com about the audit.',
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn },
      });
      expect(JSON.stringify(captured[1])).not.toContain('dana.private@acme-corp.com');
      expect(JSON.stringify(captured[1]?.state)).toContain('[[EMAIL_1');

      // Fail-open when evaluator throws.
      service.setEvaluatorForTests(async () => {
        throw new Error('upstream timeout');
      });
      const failed = await service.evaluate({
        userId: 'u1',
        bot: { id: 'bot-1', name: 'Aria', role: 'Lead', sandboxId: null },
        threadId: 'thread-1',
        triggerMessageId: 'trigger-1',
        triggerContent: 'Hello',
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn },
      });
      expect(failed).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        'turn.decision.failed',
        expect.objectContaining({ detail: 'upstream timeout' }),
      );
    } finally {
      if (prev === undefined) delete process.env['CREWAID_EDITION'];
      else process.env['CREWAID_EDITION'] = prev;
    }
  });
});

class MultiCallScriptedAdapter extends BaseTextAdapter<string> {
  readonly kind = 'text' as const;
  readonly name = 'multi-call-scripted';
  readonly calls: Array<TextOptions<Record<string, unknown>>> = [];
  constructor(
    private readonly scripts: ReadonlyArray<() => AsyncGenerator<StreamChunk, void, unknown>>,
  ) {
    super({}, 'scripted-model');
  }
  async *chatStream(options: TextOptions<Record<string, unknown>>) {
    const index = this.calls.length;
    this.calls.push(options);
    const script = this.scripts[index];
    if (script === undefined) return;
    for await (const chunk of script()) yield chunk;
  }
  async structuredOutput(): Promise<{ data: unknown; rawText: string }> {
    return { data: {}, rawText: '{}' };
  }
}

type Opening = NonNullable<TanStackExecutionPersistence['opening']>;

function openingBackend(
  f: ReturnType<typeof toolFixture>,
  adapter: MultiCallScriptedAdapter,
  opening: Opening,
  warn: (event: string, fields?: Record<string, unknown>) => void = () => {},
) {
  return new TanStackExecutionBackend({
    resolveModel: async () => ({
      adapter,
      modelId: 'scripted-model',
      connectionId: 'fixture',
      connectionName: 'Fixture',
      kind: 'openrouter',
      upstreamModelId: 'openai/gpt-5',
      label: 'Fixture',
      contextWindow: 10000,
      capabilities: { tools: true, vision: false, reasoning: true },
    }),
    openPersistence: async (input) => {
      await f.persistence.stores.runs.createOrResume({
        runId: input.runId,
        threadId: input.threadId,
        startedAt: Date.now(),
      });
      return {
        persistence: f.persistence,
        opening,
        reserve: async () => {},
        withdraw: async () => {},
        assertLive: async () => {},
        boundary: async (_next, operation) => operation(),
        progress: async () => {},
        authorizeResume: f.authorizeResume,
        budget: {
          steps: 0,
          workingMs: 0,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            reportedCalls: 0,
            unreportedCalls: 0,
          },
        },
      };
    },
    loadAttachments: async () => new Map(),
    logger: { warn },
  });
}

describe('TanStackExecutionBackend — respondFirst two-phase opening bubble', () => {
  it('streams a fast non-reasoning opening bubble first and passes its text once in the main loop tail', async () => {
    const saveOpening = vi.fn(async () => {});
    const openingSaved = vi.fn();
    const f = toolFixture([], [], { mode: 'FULL', initialRunId: 'run-rf-1' });
    await f.persistence.stores.messages.saveThread(f.threadId, [
      { id: 'user-1', role: 'user', content: 'Refactor the billing module.' },
    ]);

    const adapter = new MultiCallScriptedAdapter([
      async function* () {
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'raw-ack',
          delta: 'On it — digging into the billing module now.',
          timestamp: 100,
        };
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'ack',
          threadId: 'ack',
          finishReason: 'stop',
          usage: { promptTokens: 40, completionTokens: 9, totalTokens: 49 },
          timestamp: 101,
        };
      },
      async function* () {
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'main-msg',
          role: 'assistant',
          timestamp: 200,
        };
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'main-msg',
          delta: 'Done! Here is what changed.',
          timestamp: 201,
        };
        yield {
          type: EventType.TEXT_MESSAGE_END,
          messageId: 'main-msg',
          timestamp: 202,
        };
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'run-rf-1',
          threadId: f.threadId,
          finishReason: 'stop',
          timestamp: 203,
        };
      },
    ]);

    const backend = openingBackend(f, adapter, { reserve: async () => true, save: saveOpening });

    const request: ExecutionRequest = {
      model: { userId: 'owner', modelRef: 'scripted-model' },
      botId: 'owned-bot',
      threadId: f.threadId,
      runId: 'run-rf-1',
      triggerMessageId: 'user-1',
      triggerContent: 'Refactor the billing module for dana.private@acme-corp.com.',
      instructions: { identity: { name: 'Aria', role: 'Engineer' }, botPrompt: '', memory: '' },
      tools: f.resolved.toolSet,
      policy: f.policy,
      reasoningEffort: 'high',
      reasoningOverrideSource: 'internal',
      respondFirst: true,
    };

    const emitted: Json[] = [];
    const outcome = await backend.execute(request, {
      appendEvent: async (event) => {
        emitted.push(event);
      },
      checkpoint: async () => {},
      persistUsage: async () => {},
      status: () => {},
      releaseForApproval: async () => {},
      openingSaved,
    });

    expect(adapter.calls).toHaveLength(2);
    // The bubble is stored, so it outlives the live stream, and announced.
    expect(saveOpening).toHaveBeenCalledExactlyOnceWith(
      'On it — digging into the billing module now.',
    );
    expect(openingSaved).toHaveBeenCalledExactlyOnceWith('opening-run-rf-1');
    expect(JSON.stringify(adapter.calls[0]?.messages)).not.toContain('dana.private@acme-corp.com');
    // The opening call's tokens count toward the turn.
    expect(outcome.usage).toMatchObject({ inputTokens: 40, outputTokens: 9 });
    const chunks = emitted as Array<{ type?: string; messageId?: string; delta?: string }>;
    // Phase A emitted a real opening bubble before the main loop's message.
    const ackStartIndex = chunks.findIndex(
      (c) => c.type === EventType.TEXT_MESSAGE_START && c.messageId === 'opening-run-rf-1',
    );
    const ackEndIndex = chunks.findIndex(
      (c) => c.type === EventType.TEXT_MESSAGE_END && c.messageId === 'opening-run-rf-1',
    );
    const mainStartIndex = chunks.findIndex(
      (c) => c.type === EventType.TEXT_MESSAGE_START && c.messageId !== 'opening-run-rf-1',
    );
    expect(ackStartIndex).toBeGreaterThanOrEqual(0);
    expect(ackEndIndex).toBeGreaterThan(ackStartIndex);
    expect(mainStartIndex).toBeGreaterThan(ackEndIndex);

    // Phase B receives the one-shot carry-over notice in its uncached message tail (preserving cached system prefix).
    const phaseBPrompts = (adapter.calls[1]?.systemPrompts ?? []).map((p) =>
      typeof p === 'string' ? p : p.content,
    );
    expect(
      phaseBPrompts.some((p) => p.includes('On it — digging into the billing module now.')),
    ).toBe(false);
    expect(JSON.stringify(adapter.calls[1]?.messages ?? [])).toContain(
      'On it — digging into the billing module now.',
    );
  });

  it('fails open and still runs the main loop if Phase A throws', async () => {
    const saveOpening = vi.fn(async () => {});
    const f = toolFixture([], [], { mode: 'FULL', initialRunId: 'run-rf-2' });
    await f.persistence.stores.messages.saveThread(f.threadId, [
      { id: 'user-1', role: 'user', content: 'Refactor the billing module.' },
    ]);

    const warn = vi.fn();
    const adapter = new MultiCallScriptedAdapter([
      async function* () {
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'raw-ack',
          delta: 'On it — digging into ',
          timestamp: 100,
        };
        throw new Error('phase A hiccup');
      },
      async function* () {
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'main-msg',
          role: 'assistant',
          timestamp: 200,
        };
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'main-msg',
          delta: 'Still completed cleanly.',
          timestamp: 201,
        };
        yield {
          type: EventType.TEXT_MESSAGE_END,
          messageId: 'main-msg',
          timestamp: 202,
        };
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'run-rf-2',
          threadId: f.threadId,
          finishReason: 'stop',
          timestamp: 203,
        };
      },
    ]);

    const backend = openingBackend(
      f,
      adapter,
      { reserve: async () => true, save: saveOpening },
      warn,
    );

    const emitted: Json[] = [];
    await backend.execute(
      {
        model: { userId: 'owner', modelRef: 'scripted-model' },
        botId: 'owned-bot',
        threadId: f.threadId,
        runId: 'run-rf-2',
        triggerMessageId: 'user-1',
        triggerContent: 'Refactor the billing module.',
        instructions: { identity: { name: 'Aria', role: 'Engineer' }, botPrompt: '', memory: '' },
        tools: f.resolved.toolSet,
        policy: f.policy,
        reasoningEffort: 'high',
        reasoningOverrideSource: 'internal',
        respondFirst: true,
      },
      {
        appendEvent: async (event) => {
          emitted.push(event);
        },
        checkpoint: async () => {},
        persistUsage: async () => {},
        status: () => {},
        releaseForApproval: async () => {},
      },
    );

    const chunks = emitted as Array<{
      type?: string;
      name?: string;
      messageId?: string;
      delta?: string;
      value?: { length?: number };
    }>;
    // The half sentence is taken back and the main loop never hears of it.
    const shown = chunks
      .filter(
        (c) => c.type === EventType.TEXT_MESSAGE_CONTENT && c.messageId === 'opening-run-rf-2',
      )
      .map((c) => c.delta ?? '')
      .join('');
    expect(shown).not.toBe('');
    expect(chunks.find((c) => c.name === TEXT_WITHDRAWN_EVENT)?.value?.length).toBe(shown.length);
    expect(JSON.stringify(adapter.calls[1]?.messages)).not.toContain('already sent');
    expect(saveOpening).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'turn.opening_ack.failed',
      expect.objectContaining({ detail: 'phase A hiccup' }),
    );
    expect(
      chunks.some(
        (c) =>
          c.type === EventType.TEXT_MESSAGE_CONTENT &&
          typeof c.delta === 'string' &&
          c.delta.includes('Still completed'),
      ),
    ).toBe(true);
  });

  it('goes straight to work when a recovered run has already opened', async () => {
    const f = toolFixture([], [], { mode: 'FULL', initialRunId: 'run-rf-3' });
    await f.persistence.stores.messages.saveThread(f.threadId, [
      { id: 'user-1', role: 'user', content: 'Refactor the billing module.' },
    ]);
    const saveOpening = vi.fn(async () => {});
    const adapter = new MultiCallScriptedAdapter([
      async function* () {
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'main-msg',
          role: 'assistant',
          timestamp: 200,
        };
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'main-msg',
          delta: 'Finished.',
          timestamp: 201,
        };
        yield { type: EventType.TEXT_MESSAGE_END, messageId: 'main-msg', timestamp: 202 };
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'run-rf-3',
          threadId: f.threadId,
          finishReason: 'stop',
          timestamp: 203,
        };
      },
    ]);
    const emitted: Json[] = [];
    const outcome = await openingBackend(f, adapter, {
      reserve: async () => false,
      save: saveOpening,
    }).execute(
      {
        model: { userId: 'owner', modelRef: 'scripted-model' },
        botId: 'owned-bot',
        threadId: f.threadId,
        runId: 'run-rf-3',
        triggerMessageId: 'user-1',
        triggerContent: 'Refactor the billing module.',
        instructions: { identity: { name: 'Aria', role: 'Engineer' }, botPrompt: '', memory: '' },
        tools: f.resolved.toolSet,
        policy: f.policy,
        reasoningEffort: 'high',
        reasoningOverrideSource: 'internal',
        respondFirst: true,
      },
      {
        appendEvent: async (event) => {
          emitted.push(event);
        },
        checkpoint: async () => {},
        persistUsage: async () => {},
        status: () => {},
        releaseForApproval: async () => {},
      },
    );
    expect(outcome.status).toBe('completed');
    expect(adapter.calls).toHaveLength(1);
    expect(saveOpening).not.toHaveBeenCalled();
    expect(JSON.stringify(emitted)).not.toContain('opening-run-rf-3');
  });
});

describe('CredentialService — decision API key vault & rotation', () => {
  it('encrypts, decrypts, rotates across keyring versions, and clears the dedicated decision key', async () => {
    let row: {
      userId: string;
      decisionApiKeyCiphertext: string | null;
      decisionApiKeyVersion: number | null;
      decisionApiKeySetAt: Date | null;
    } | null = null;

    const prisma = {
      userSettings: {
        upsert: vi.fn(
          async (args: {
            where: { userId: string };
            create: {
              userId: string;
              decisionApiKeyCiphertext: string;
              decisionApiKeyVersion: number;
              decisionApiKeySetAt: Date;
            };
            update: {
              decisionApiKeyCiphertext: string;
              decisionApiKeyVersion: number;
              decisionApiKeySetAt: Date;
            };
          }) => {
            row = row === null ? { ...args.create } : { ...row, ...args.update };
            return row;
          },
        ),
        updateMany: vi.fn(
          async (args: {
            where: { userId: string };
            data: {
              decisionApiKeyCiphertext: string | null;
              decisionApiKeyVersion: number | null;
              decisionApiKeySetAt?: Date | null;
            };
          }) => {
            if (row !== null && row.userId === args.where.userId) {
              row = { ...row, ...args.data };
              return { count: 1 };
            }
            return { count: 0 };
          },
        ),
        findFirst: vi.fn(async (args: { where: { userId: string } }) =>
          row !== null && row.userId === args.where.userId ? row : null,
        ),
      },
      providerConnection: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaService;

    const v1Key = '11'.repeat(32);
    const v2Key = '22'.repeat(32);
    const prevRing = process.env['CREWAID_CREDENTIAL_KEYRING'];
    const prevActive = process.env['CREWAID_CREDENTIAL_KEY_ACTIVE'];
    try {
      process.env['CREWAID_CREDENTIAL_KEYRING'] = JSON.stringify({ '1': v1Key });
      delete process.env['CREWAID_CREDENTIAL_KEY_ACTIVE'];

      const svcV1 = new CredentialService(prisma);
      await svcV1.setDecisionCredential('user-1', 'sk-or-v1-secret-decision-key');
      expect(row?.decisionApiKeyCiphertext).toBeTruthy();
      expect(row?.decisionApiKeyCiphertext).not.toContain('sk-or-v1-secret-decision-key');
      expect(row?.decisionApiKeyVersion).toBe(1);
      await expect(svcV1.decisionCredentialFor('user-1')).resolves.toBe(
        'sk-or-v1-secret-decision-key',
      );

      // Rotate keyring to version 2.
      process.env['CREWAID_CREDENTIAL_KEYRING'] = JSON.stringify({ '1': v1Key, '2': v2Key });
      process.env['CREWAID_CREDENTIAL_KEY_ACTIVE'] = '2';
      const svcV2 = new CredentialService(prisma);
      const report = await svcV2.rotate('user-1');
      expect(report).toEqual({ rotated: 1, skipped: 0, failed: 0 });
      expect(row?.decisionApiKeyVersion).toBe(2);
      await expect(svcV2.decisionCredentialFor('user-1')).resolves.toBe(
        'sk-or-v1-secret-decision-key',
      );

      // Clear credential.
      await svcV2.clearDecisionCredential('user-1');
      await expect(svcV2.decisionCredentialFor('user-1')).resolves.toBeNull();
    } finally {
      if (prevRing === undefined) delete process.env['CREWAID_CREDENTIAL_KEYRING'];
      else process.env['CREWAID_CREDENTIAL_KEYRING'] = prevRing;
      if (prevActive === undefined) delete process.env['CREWAID_CREDENTIAL_KEY_ACTIVE'];
      else process.env['CREWAID_CREDENTIAL_KEY_ACTIVE'] = prevActive;
    }
  });
});
