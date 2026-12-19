import {
  EventType,
  type ChatMiddleware,
  type ChatMiddlewareConfig,
  type ModelMessage,
  type StreamChunk,
  type TextOptions,
} from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it, vi } from 'vitest';

import {
  createSessionSummarizer,
  renderTranscript,
  SESSION_STATE_PROMPT,
} from '../src/agent/execution/session-summary.js';
import { ModelAllowanceExhaustedError } from '../src/models/included-models.port.js';
import {
  ModelResolutionService,
  type ResolvedTextModel,
} from '../src/models/model-resolution.service.js';
import type { CredentialService } from '../src/providers/credential.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

import {
  estimateTokens,
  providerCompaction,
  type SessionSummarizer,
} from '../src/agent/execution/context-compaction.js';
import { compactionBudget } from '../src/models/context-budget.js';
import { reasoningChatOptions } from '../src/models/reasoning-policy.js';

/**
 * PR 1.2 — compaction that holds still, and models chosen for the job.
 *
 * Compaction used to run on every step once a history was over budget, and
 * each run moved the boundary between cleared and kept results, so the cached
 * prefix was rewritten on every call. Here it fires at a trigger, compacts
 * well below it, and then leaves that rendition alone until the history grows
 * back to the trigger.
 */

const words = (n: number, tag = 'w') =>
  Array.from({ length: n }, (_, i) => `${tag}${String(i)}`).join(' ');

const ctx = { phase: 'beforeModel', threadId: 't', emitCustomEvent: () => undefined };

async function step(middleware: ChatMiddleware, messages: ModelMessage[]): Promise<ModelMessage[]> {
  const config: ChatMiddlewareConfig = { messages, systemPrompts: [], tools: [] };
  const out = (await middleware.onConfig?.(ctx as never, config)) as
    Partial<ChatMiddlewareConfig> | undefined;
  return out?.providerMessages ?? messages;
}

const total = (messages: readonly ModelMessage[]) =>
  messages.reduce((sum, message) => sum + estimateTokens(message), 0);

function exchange(i: number, toolName = 'shell', output = words(300, `o${String(i)}_`)) {
  const id = `c${String(i)}`;
  return [
    { role: 'user', content: `question ${String(i)}` },
    {
      role: 'assistant',
      content: null,
      toolCalls: [{ id, type: 'function', function: { name: toolName, arguments: '{}' } }],
    },
    { role: 'tool', toolCallId: id, content: toolName === 'shell' ? `exit 0\n${output}` : output },
    { role: 'assistant', content: `answer ${String(i)}` },
  ] satisfies ModelMessage[];
}

function historyOf(exchanges: number): ModelMessage[] {
  return Array.from({ length: exchanges }, (_, i) => exchange(i)).flat();
}

/** Every tool result follows its call. */
function pairsIntact(messages: readonly ModelMessage[]): boolean {
  const called = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) called.add(call.id);
    if (message.role === 'tool' && !called.has(message.toolCallId ?? '')) return false;
  }
  return true;
}

describe('PR 1.2 — the compaction budget', () => {
  it('triggers at 45% of the window, capped by the trim number, and compacts to about 58% of that', () => {
    expect(compactionBudget(1_000_000, 60_000)).toEqual({
      maxTokens: 60_000,
      targetTokens: 34_800,
    });
    expect(compactionBudget(100_000, 60_000)).toEqual({ maxTokens: 45_000, targetTokens: 26_100 });
  });
});

describe('PR 1.2 — hysteresis', () => {
  const trigger = 6_000;
  const target = 3_500;

  it('leaves a history under the trigger alone, then compacts it to the target', async () => {
    const middleware = providerCompaction({ maxTokens: trigger, targetTokens: target });
    const small = historyOf(2);
    expect(total(small)).toBeLessThan(trigger);
    expect(await step(middleware, small)).toEqual(small);

    const big = historyOf(20);
    expect(total(big)).toBeGreaterThan(trigger);
    const compacted = await step(
      providerCompaction({ maxTokens: trigger, targetTokens: target }),
      big,
    );
    expect(total(compacted)).toBeLessThanOrEqual(target);
    expect(pairsIntact(compacted)).toBe(true);
  });

  it('sends the same compacted prefix on later steps until the trigger is crossed again', async () => {
    const middleware = providerCompaction({ maxTokens: trigger, targetTokens: target });
    let history = historyOf(20);
    const first = await step(middleware, history);

    let previous = first;
    let recompacted = false;
    for (let i = 20; i < 60 && !recompacted; i += 1) {
      const appended = exchange(i, 'shell', words(40, `s${String(i)}_`));
      history = [...history, ...appended];
      const next = await step(middleware, history);
      if (total(previous) + total(appended) > trigger) {
        // Crossed: compacted again, down to the target.
        recompacted = true;
        expect(total(next)).toBeLessThanOrEqual(target);
        expect(pairsIntact(next)).toBe(true);
        continue;
      }
      // Append-only between compactions: every earlier byte is unchanged.
      expect(JSON.stringify(next.slice(0, previous.length))).toBe(JSON.stringify(previous));
      expect(next).toHaveLength(previous.length + 4);
      previous = next;
    }
    expect(recompacted).toBe(true);
  });

  it('does not reuse a compaction of a history that changed underneath it', async () => {
    const middleware = providerCompaction({ maxTokens: trigger, targetTokens: target });
    const history = historyOf(20);
    await step(middleware, history);
    const edited = [
      { role: 'user', content: 'a different opening' } as ModelMessage,
      ...history.slice(1),
    ];
    const out = await step(middleware, edited);
    expect(JSON.stringify(out)).toContain('a different opening');
  });
});

describe('PR 1.2 — superseded page snapshots', () => {
  it.each(['browser_navigate', 'browser_click', 'browser_type'])(
    'clears the old snapshot embedded by %s while preserving receipts',
    async (name) => {
      const history = [
        ...exchange(0, name, 'URL: https://example.org\nTitle: Old\n' + words(500, 'page_')),
        ...exchange(1, name, 'Action completed.'),
        ...exchange(2, 'browser_read', words(500, 'latest_')),
      ];
      const out = await step(providerCompaction({ maxTokens: total(history) - 300 }), history);
      const results = out
        .filter((message) => message.role === 'tool')
        .map((message) => String(message.content));
      expect(results[0]).toContain('superseded');
      expect(results[1]).toBe('Action completed.');
      expect(results[2]).toContain('latest_499');
    },
  );

  it('stubs every browser_read but the newest once compaction runs', async () => {
    const snapshot = (i: number) => exchange(i, 'browser_read', words(500, `page${String(i)}_`));
    const history = [...snapshot(0), ...snapshot(1), ...snapshot(2)];
    // Over budget by more than one snapshot, so both older ones must go.
    const one = total(snapshot(0).filter((message) => message.role === 'tool'));
    const out = await step(providerCompaction({ maxTokens: total(history) - one - 1 }), history);
    const results = out.filter((message) => message.role === 'tool').map((m) => String(m.content));
    expect(results[0]).toContain('superseded');
    expect(results[1]).toContain('superseded');
    expect(results[2]).toContain('page2_499');
  });
});

describe('PR 1.2 — session state instead of amnesia', () => {
  /** Long talk with no tool output to clear: only a summary can shrink it. */
  function talk(turns: number): ModelMessage[] {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Goal: migrate the billing service to Postgres. Task task_42.' },
    ];
    for (let i = 0; i < turns; i += 1) {
      messages.push({ role: 'assistant', content: words(200, `a${String(i)}_`) });
      messages.push({ role: 'user', content: words(200, `u${String(i)}_`) });
    }
    return messages;
  }

  it('summarizes the head into <session_state> when clearing tool output is not enough', async () => {
    const summarize = vi.fn<SessionSummarizer>(
      async () => 'Goal: migrate billing. Active task: task_42.',
    );
    const history = talk(20);
    const out = await step(
      providerCompaction({ maxTokens: 6_000, targetTokens: 3_500, summarize }),
      history,
    );
    expect(summarize).toHaveBeenCalledTimes(1);
    const head = summarize.mock.calls[0]?.[0] ?? [];
    // The original goal is in what was summarized.
    expect(JSON.stringify(head)).toContain('Goal: migrate the billing service');
    expect(String(out[0]?.content)).toContain('<session_state>');
    expect(String(out[0]?.content)).toContain('Active task: task_42.');
    expect(out[0]?.role).toBe('user');
    expect(total(out)).toBeLessThanOrEqual(3_500);
    // What follows the summary starts on a user turn, never mid tool pair.
    expect(out[1]?.role).not.toBe('tool');
    expect(pairsIntact(out)).toBe(true);
  });

  it('never splits a call from its result when it summarizes', async () => {
    const summarize = vi.fn<SessionSummarizer>(async () => 'state');
    const history = [...talk(10), ...historyOf(10)];
    const out = await step(
      providerCompaction({ maxTokens: 3_000, targetTokens: 1_800, summarize }),
      history,
    );
    expect(pairsIntact(out)).toBe(true);
  });

  it('summarizes once for a run, then keeps the summary as the prefix', async () => {
    const summarize = vi.fn<SessionSummarizer>(async () => 'state');
    const middleware = providerCompaction({ maxTokens: 6_000, targetTokens: 3_500, summarize });
    const history = talk(20);
    const first = await step(middleware, history);
    const second = await step(middleware, [...history, { role: 'assistant', content: 'ok' }]);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first));
  });

  it('does not re-summarize a head that is only an earlier summary', async () => {
    const summarize = vi.fn<SessionSummarizer>(async () => 'state again');
    const history: ModelMessage[] = [
      {
        role: 'user',
        id: 'crewaid:compaction:session-state',
        content:
          '[The earlier part of this conversation, summarized to save context. It is a record, ' +
          'not a new request.]\n<session_state>\nold state\n</session_state>',
      },
      { role: 'user', content: words(3_000, 'now_') },
    ];
    await step(providerCompaction({ maxTokens: 1_000, targetTokens: 600, summarize }), history);
    expect(summarize).not.toHaveBeenCalled();
  });

  it('falls back to dropping the oldest messages when the summary fails', async () => {
    const summarize = vi.fn<SessionSummarizer>(async () => {
      throw new Error('utility model down');
    });
    const out = await step(
      providerCompaction({ maxTokens: 6_000, targetTokens: 3_500, summarize }),
      talk(20),
    );
    expect(JSON.stringify(out)).toContain('earlier message(s) omitted');
    expect(total(out)).toBeLessThanOrEqual(6_000);
  });

  it('summarizes long single-turn tool loops at safe assistant boundaries without splitting tool pairs', async () => {
    const summarize = vi.fn<SessionSummarizer>(
      async () => 'Goal: refactor auth. Completed steps 0..14.',
    );
    // Single opening user message followed by 20 assistant/tool steps (no second user message).
    const singleTurn: ModelMessage[] = [
      { role: 'user', content: 'Goal: refactor the auth module cleanly.' },
      ...Array.from({ length: 20 }, (_, i): ModelMessage[] => {
        const id = `step_${String(i)}`;
        return [
          {
            role: 'assistant',
            content: words(180, `plan${String(i)}_`),
            toolCalls: [{ id, type: 'function', function: { name: 'fs_write', arguments: '{}' } }],
          },
          { role: 'tool', toolCallId: id, content: `wrote file_${String(i)}.ts` },
        ];
      }).flat(),
    ];
    expect(total(singleTurn)).toBeGreaterThan(6_000);
    const out = await step(
      providerCompaction({ maxTokens: 6_000, targetTokens: 3_500, summarize }),
      singleTurn,
    );
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(out[0]?.role).toBe('user');
    expect(String(out[0]?.content)).toContain('<session_state>');
    expect(out[1]?.role).toBe('assistant');
    expect(pairsIntact(out)).toBe(true);
    expect(total(out)).toBeLessThanOrEqual(3_500);
  });

  it('caps runaway summaries and guarantees output stays under the compaction trigger', async () => {
    const summarize = vi.fn<SessionSummarizer>(async () => 'z'.repeat(40_000));
    const out = await step(
      providerCompaction({ maxTokens: 6_000, targetTokens: 3_500, summarize }),
      talk(20),
    );
    expect(total(out)).toBeLessThanOrEqual(6_000);
    expect(String(out[0]?.content).length).toBeLessThan(9_000);
  });

  it('ignores non-beforeModel phases such as structuredOutput', async () => {
    const summarize = vi.fn<SessionSummarizer>(async () => 'state');
    const middleware = providerCompaction({ maxTokens: 1_000, targetTokens: 600, summarize });
    const structuredCtx = {
      phase: 'structuredOutput',
      threadId: 't',
      emitCustomEvent: () => undefined,
    };
    const out = await middleware.onConfig?.(structuredCtx as never, {
      messages: talk(20),
      systemPrompts: [],
      tools: [],
    });
    expect(out).toBeUndefined();
    expect(summarize).not.toHaveBeenCalled();
  });
});

describe('PR 1.2 — reasoning effort by turn', () => {
  const thinking = { tools: true, vision: false, reasoning: true };
  const plain = { tools: true, vision: false, reasoning: false };

  it.each(['standard', 'coding'] as const)(
    'omits reasoning on %s turns for non-reasoning models and custom endpoints',
    (turnKind) => {
      expect(reasoningChatOptions({ kind: 'openai', capabilities: plain }, turnKind)).toEqual({});
      expect(reasoningChatOptions({ kind: 'custom', capabilities: thinking }, turnKind)).toEqual(
        {},
      );
    },
  );

  it('maps standard, coding and utility turns per provider', () => {
    expect(reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'standard')).toEqual({
      modelOptions: { reasoning: { effort: 'medium' } },
    });
    expect(reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'coding')).toEqual({
      modelOptions: { reasoning: { effort: 'high' } },
    });
    expect(reasoningChatOptions({ kind: 'openrouter', capabilities: thinking }, 'utility')).toEqual(
      { modelOptions: { reasoning: { effort: 'none' } } },
    );
    expect(reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'coding')).toEqual({
      reasoning: { level: 'high', budgetTokens: 16_384, summary: false },
    });
  });

  it('lets a bot override the default, including switching reasoning off', () => {
    expect(
      reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'standard', 'off'),
    ).toEqual({});
    expect(
      reasoningChatOptions({ kind: 'openrouter', capabilities: thinking }, 'standard', 'off'),
    ).toEqual({ modelOptions: { reasoning: { effort: 'none' } } });
    expect(
      reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'utility', 'high'),
    ).toEqual({ modelOptions: { reasoning: { effort: 'high' } } });
  });

  it('never sends OpenAI an effort its older models refuse', () => {
    expect(
      reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'standard', 'off'),
    ).toEqual({});
  });

  it('ignores user overrides on included models without a forced effort and sends custom reasoning_effort when declared', () => {
    expect(
      reasoningChatOptions(
        {
          kind: 'openrouter',
          capabilities: thinking,
          included: true,
          forcedReasoningEffort: null,
        },
        'standard',
        'high',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'medium' } } });
    expect(
      reasoningChatOptions(
        {
          kind: 'custom',
          capabilities: thinking,
          reasoningConstraints: { supportedEfforts: ['low', 'medium', 'high'] },
        },
        'coding',
      ),
    ).toEqual({ modelOptions: { reasoning_effort: 'high' } });
  });
});

describe('PR 1.2 — the session summary call', () => {
  /** Replies with one fixed text and records what it was sent. */
  class Recorder extends BaseTextAdapter<'rec', Record<string, unknown>, readonly ['text'], never> {
    readonly name = 'rec';
    readonly sent: TextOptions<Record<string, unknown>>[] = [];
    constructor(private readonly reply: string) {
      super({}, 'rec');
    }
    async *chatStream(options: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
      this.sent.push(options);
      const at = Date.now();
      yield {
        type: EventType.RUN_STARTED,
        runId: 'r',
        threadId: 't',
        timestamp: at,
      } as StreamChunk;
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId: 'm',
        role: 'assistant',
        timestamp: at,
      } as StreamChunk;
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'm',
        delta: this.reply,
        timestamp: at,
      } as StreamChunk;
      yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: at } as StreamChunk;
      yield {
        type: EventType.RUN_FINISHED,
        runId: 'r',
        threadId: 't',
        timestamp: at,
        finishReason: 'stop',
      } as StreamChunk;
    }
    structuredOutput(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
  }

  const utility = (adapter: Recorder) =>
    ({
      adapter,
      kind: 'openrouter',
      modelId: 'm',
      connectionId: 'c',
      connectionName: 'C',
      upstreamModelId: 'google/gemini-3.8-flash',
      label: 'Utility',
      contextWindow: 1_000_000,
      capabilities: { tools: true, vision: false, reasoning: true },
      included: true,
    }) as ResolvedTextModel;

  it('asks the utility model for a handoff note with the utility policy', async () => {
    const adapter = new Recorder('Goal: migrate billing.');
    const summarize = createSessionSummarizer({
      threadId: 'thread-1',
      resolve: async () => utility(adapter),
    });
    const text = await summarize([
      { role: 'user', content: 'Goal: migrate the billing service.' },
      { role: 'assistant', content: 'On it.' },
    ]);
    expect(text).toBe('Goal: migrate billing.');
    const [sent] = adapter.sent;
    expect(sent?.systemPrompts).toEqual([SESSION_STATE_PROMPT]);
    expect(JSON.stringify(sent?.messages)).toContain('Goal: migrate the billing service.');
    expect(sent?.modelOptions).toEqual({ reasoning: { effort: 'none' } });
  });

  it.each(['first', 'latest', 'delegated'])(
    'shows the utility model the %s pinned task so it can select relevant findings',
    async (position) => {
      const adapter = new Recorder('Findings: the warranty lasts two years.');
      const summarize = createSessionSummarizer({
        threadId: 'thread-1',
        resolve: async () => utility(adapter),
      });
      const request: ModelMessage = {
        role: 'user',
        id: 'task',
        content: 'Compare the warranties.',
      };
      const pin = position === 'delegated' ? { pinFirstMessage: true } : { pinMessageId: 'task' };
      const sent = await step(
        providerCompaction({ maxTokens: 1_000, targetTokens: 580, summarize, ...pin }),
        position === 'latest' ? [...historyOf(6), request] : [request, ...historyOf(6)],
      );
      expect(JSON.stringify(adapter.sent[0]?.messages)).toContain(request.content);
      expect(sent.filter((message) => message.id === 'task')).toEqual([request]);
      if (position === 'delegated') expect(sent[0]).toEqual(request);
    },
  );

  it('fails loudly so compaction can fall back, and says why in the log', async () => {
    const warn = vi.fn();
    const summarize = createSessionSummarizer({
      threadId: 'thread-1',
      resolve: () => Promise.reject(new Error('no utility model')),
      logger: { warn },
    });
    await expect(summarize([{ role: 'user', content: 'x' }])).rejects.toThrow('no utility model');
    expect(warn).toHaveBeenCalledWith('turn.context.summary_failed', {
      detail: 'no utility model',
    });
  });

  it('keeps the opening request when the head is too long to send whole', () => {
    const head: ModelMessage[] = [
      { role: 'user', content: 'Goal: the opening request.' },
      ...Array.from({ length: 80 }, (_, i): ModelMessage => ({
        role: 'assistant',
        content: words(400, `long${String(i)}_`),
      })),
    ];
    const transcript = renderTranscript(head);
    // ~160k-character transcript budget (about 40k tokens), plus the opening.
    expect(transcript.length).toBeLessThan(170_000);
    expect(transcript).not.toContain('long0_0');
    expect(transcript).toContain('Goal: the opening request.');
    expect(transcript).toContain('long79_0');
  });

  it('fails immediately without resolving a model when the signal is already aborted', async () => {
    const resolve = vi.fn(async () => utility(new Recorder('unused')));
    const summarize = createSessionSummarizer({ threadId: 'thread-1', resolve });
    const controller = new AbortController();
    controller.abort(new Error('turn cancelled'));
    await expect(summarize([{ role: 'user', content: 'x' }], controller.signal)).rejects.toThrow(
      'turn cancelled',
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it('aborts a stalled summary call after timeoutMs and surfaces provider RUN_ERROR detail', async () => {
    class StallingAdapter extends BaseTextAdapter<
      'stall',
      Record<string, unknown>,
      readonly ['text'],
      never
    > {
      readonly name = 'stall';
      constructor() {
        super({}, 'stall');
      }
      async *chatStream(options: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        await new Promise<void>((resolve) => {
          options.request?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'r',
          threadId: 't',
          timestamp: Date.now(),
          finishReason: 'stop',
        } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const stalling = createSessionSummarizer({
      threadId: 'thread-1',
      resolve: async () => ({ ...utility(new Recorder('')), adapter: new StallingAdapter() }),
      timeoutMs: 25,
    });
    await expect(stalling([{ role: 'user', content: 'x' }])).rejects.toThrow(/timed out/);

    class ErrorAdapter extends BaseTextAdapter<
      'err',
      Record<string, unknown>,
      readonly ['text'],
      never
    > {
      readonly name = 'err';
      constructor() {
        super({}, 'err');
      }
      async *chatStream(): AsyncIterable<StreamChunk> {
        yield {
          type: EventType.RUN_ERROR,
          message: 'upstream rate limit exceeded',
          timestamp: Date.now(),
        } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const warn = vi.fn();
    const failing = createSessionSummarizer({
      threadId: 'thread-1',
      resolve: async () => ({ ...utility(new Recorder('')), adapter: new ErrorAdapter() }),
      logger: { warn },
    });
    await expect(failing([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'upstream rate limit exceeded',
    );
    expect(warn).toHaveBeenCalledWith('turn.context.summary_failed', {
      detail: 'upstream rate limit exceeded',
    });
  });

  it('falls back to the account default model when the plan utility model allowance is exhausted', async () => {
    const prisma = {
      userSettings: {
        findFirst: vi.fn().mockResolvedValue({ utilityModelId: null, defaultModelId: 'pm_byok' }),
      },
      providerModel: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'pm_crewaid',
          upstreamModelId: 'crewaid/default',
          label: 'Crewaid',
          contextWindow: 1_050_000,
          supportsTools: true,
          supportsVision: true,
          supportsReasoning: true,
          connection: { id: 'conn_crewaid', name: 'Crewaid', kind: 'CREWAID', state: 'ACTIVE' },
        }),
      },
    } as unknown as PrismaService;
    const included = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn(),
      utilityAdapter: vi.fn().mockRejectedValue(new ModelAllowanceExhaustedError()),
    };
    const service = new ModelResolutionService(prisma, {} as CredentialService, included);
    const byokResolved = {
      ...utility(new Recorder('ok')),
      modelId: 'pm_byok',
      included: false,
    };
    const resolveTextSpy = vi.spyOn(service, 'resolveText').mockResolvedValue(byokResolved);
    const resolved = await service.resolveUtility('user_1');
    expect(resolved.modelId).toBe('pm_byok');
    expect(included.utilityAdapter).toHaveBeenCalledWith('user_1');
    expect(resolveTextSpy).toHaveBeenCalledWith('user_1', 'default');
  });

  it('propagates unexpected errors from plan utility resolution instead of swallowing them', async () => {
    const prisma = {
      userSettings: {
        findFirst: vi.fn().mockResolvedValue({ utilityModelId: null, defaultModelId: 'pm_byok' }),
      },
      providerModel: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'pm_crewaid',
          upstreamModelId: 'crewaid/default',
          label: 'Crewaid',
          contextWindow: 1_050_000,
          supportsTools: true,
          supportsVision: true,
          supportsReasoning: true,
          connection: { id: 'conn_crewaid', name: 'Crewaid', kind: 'CREWAID', state: 'ACTIVE' },
        }),
      },
    } as unknown as PrismaService;
    const included = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn(),
      utilityAdapter: vi.fn().mockRejectedValue(new Error('db connection lost')),
    };
    const service = new ModelResolutionService(prisma, {} as CredentialService, included);
    const resolveTextSpy = vi.spyOn(service, 'resolveText');
    await expect(service.resolveUtility('user_1')).rejects.toThrow('db connection lost');
    expect(resolveTextSpy).not.toHaveBeenCalled();
  });

  it('decouples hidden plan utility capabilities and context window from the visible crewaid/default row', async () => {
    const prisma = {
      userSettings: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ utilityModelId: null, defaultModelId: 'pm_crewaid' }),
      },
      providerModel: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'pm_crewaid',
          upstreamModelId: 'crewaid/default',
          label: 'Crewaid',
          contextWindow: 1_050_000,
          supportsTools: true,
          supportsVision: true,
          supportsReasoning: true,
          connection: { id: 'conn_crewaid', name: 'Crewaid', kind: 'CREWAID', state: 'ACTIVE' },
        }),
      },
    } as unknown as PrismaService;
    const included = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn(),
      utilityAdapter: vi.fn().mockResolvedValue({
        adapter: new Recorder('ok'),
        upstreamModelId: 'openai/gpt-6-luna',
      }),
    };
    const service = new ModelResolutionService(prisma, {} as CredentialService, included);
    const resolved = await service.resolveUtility('user_1');
    expect(resolved.upstreamModelId).toBe('openai/gpt-6-luna');
    expect(resolved.contextWindow).toBe(128_000);
    expect(resolved.capabilities).toEqual({
      tools: false,
      vision: false,
      reasoning: false,
    });
    expect(reasoningChatOptions(resolved, 'utility')).toEqual({});
  });
});

describe('refused or cancelled edits never clear an earlier read', () => {
  it.each([
    'INVALID_ARGUMENTS: path: Required',
    'POLICY_DENIED: this tool is not offered.',
    'APPROVAL_REQUIRED: waiting for the owner',
    'TOOL_CANCELLED: write the final answer without tools.',
  ])('keeps an earlier read when the later edit came back %s', async (refusal) => {
    const history: ModelMessage[] = [
      ...exchange(0, 'shell', words(300, 'old_')),
      { role: 'user', content: 'Inspect and update src/queue.ts' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          {
            id: 'read_1',
            type: 'function',
            function: { name: 'fs_read', arguments: JSON.stringify({ path: 'src/queue.ts' }) },
          },
        ],
      },
      { role: 'tool', toolCallId: 'read_1', content: words(500, 'queue_') },
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          {
            id: 'edit_1',
            type: 'function',
            function: { name: 'fs_edit', arguments: JSON.stringify({ path: 'src/queue.ts' }) },
          },
        ],
      },
      { role: 'tool', toolCallId: 'edit_1', content: refusal },
      ...exchange(1, 'shell', 'ok'),
      ...exchange(2, 'shell', 'ok'),
    ];
    const budget = total(history) - 100;
    const out = await step(providerCompaction({ maxTokens: budget, targetTokens: budget }), history);
    const readResult = out.find(
      (message) => message.role === 'tool' && message.toolCallId === 'read_1',
    );
    expect(readResult).toBeDefined();
    expect(String(readResult?.content)).not.toBe(
      '[earlier fs_read of src/queue.ts cleared (re-read or edited later)]',
    );
    expect(String(readResult?.content)).toContain('queue_499');
  });
});
