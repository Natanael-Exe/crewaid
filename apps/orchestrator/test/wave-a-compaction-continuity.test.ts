import { EventType, type ModelMessage } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';
import { renderTranscript, SESSION_STATE_PROMPT } from '../src/agent/execution/session-summary.js';
import {
  MAX_SCREENSHOTS_BEFORE_COMPACT,
  SESSION_STATE_ID,
  providerCompaction,
} from '../src/agent/execution/context-compaction.js';
import {
  compactionBudget,
  estimateFixedOverhead,
  ContextBudgetError,
} from '../src/models/context-budget.js';
import {
  RETAINED_SCREENSHOTS,
  projectToolHistory,
  placeToolImages,
  FOLLOW_UP_LEAD,
} from '../src/agent/execution/tool-history-projection.js';
import { buildPersistenceCommitMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import {
  RunExecutionState,
  type TanStackExecutionPersistence,
} from '../src/agent/execution/run-execution-state.js';
import { createTurnLimitAccount } from '../src/agent/turn-limits.js';
import { DEFAULT_MAX_CONTINUATIONS, readMaxContinuations } from '../src/agent/agent-loop.config.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import type { ToolSet } from '../src/agent/tool-contract.js';

describe('Wave A Task 5 — compaction #2, screenshot hysteresis, checkpoint durability & bounds', () => {
  it('does NOT clip an existing 5,500-char <session_state> message down to 2,000 chars in renderTranscript', () => {
    const longState = `<session_state>\nGoal: launch\nDecisions:\n${'D'.repeat(4_800)}\nOpen: final-marker-xyz\n</session_state>`;
    const rendered = renderTranscript([
      {
        role: 'user',
        id: SESSION_STATE_ID,
        content: `[The earlier part of this conversation, summarized to save context. It is a record, not a new request.]\n${longState}`,
      },
      { role: 'user', content: 'next step' },
    ]);
    expect(rendered).toContain('final-marker-xyz');
    expect(SESSION_STATE_PROMPT).toMatch(/merge|earlier.*<session_state>/i);
  });

  it('accounts for fixed system+tool overhead in compactionBudget on small-window models without breaking 1M defaults', () => {
    expect(compactionBudget(1_000_000, 60_000)).toEqual({
      maxTokens: 60_000,
      targetTokens: 34_800,
    });
    expect(compactionBudget(32_000, 60_000, 18_000)).toEqual({
      maxTokens: 6_000,
      targetTokens: 3_480,
    });
  });

  it('fails before sending a catalog that consumes all available input', () => {
    const tokens = estimateFixedOverhead(
      ['system'],
      [{ name: 'large', description: 'x'.repeat(16_000) }],
    );
    expect(() => compactionBudget(4_000, 60_000, tokens)).toThrow(ContextBudgetError);
    expect(() => compactionBudget(1, 60_000)).toThrow(ContextBudgetError);
  });

  it('retains the coding goal when the utility model cannot summarize the tail', async () => {
    const goal: ModelMessage = { role: 'user', content: 'Keep the goal' };
    const messages: ModelMessage[] = [
      goal,
      { role: 'assistant', content: 'x'.repeat(4000) },
      { role: 'user', content: 'next' },
    ];
    const summarize = vi.fn().mockRejectedValue(new Error('unavailable'));
    const middleware = providerCompaction({
      maxTokens: 500,
      targetTokens: 290,
      pinFirstMessage: true,
      summarize,
    });
    const result = await middleware.onConfig?.(
      { phase: 'beforeModel', threadId: 't' } as never,
      { messages } as never,
    );
    expect(summarize).toHaveBeenCalledOnce();
    expect(result?.providerMessages?.[0]).toEqual(goal);
    expect(result?.providerMessages?.at(-1)?.content).toBe('next');
  });

  it('leaves 1..6 screenshots byte-identical in projectToolHistory and stubs older screenshots only when compaction fires', async () => {
    const shotTool = {
      toModelOutput: async ({ output }: { output: unknown }) => ({
        type: 'content' as const,
        value: [
          {
            type: 'file' as const,
            data: { type: 'data' as const, data: String((output as { base64: string }).base64) },
            mediaType: 'image/png',
          },
        ],
      }),
    };
    const tools = { capture_screen: shotTool } as unknown as ToolSet;
    const msgs: ModelMessage[] = [{ role: 'user', content: 'watch' }];
    for (let i = 1; i <= 3; i++) {
      msgs.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: `s${i}`,
              type: 'function',
              function: { name: 'capture_screen', arguments: '{}' },
            },
          ],
        },
        { role: 'tool', toolCallId: `s${i}`, content: JSON.stringify({ base64: `png_${i}` }) },
      );
    }
    const projected = await projectToolHistory(msgs, tools);
    const images = projected.filter(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
    );
    expect(images).toHaveLength(3);

    // Build MAX_SCREENSHOTS_BEFORE_COMPACT + 1 screenshots and pass through providerCompaction
    expect(MAX_SCREENSHOTS_BEFORE_COMPACT).toBeGreaterThan(RETAINED_SCREENSHOTS);
    const many: ModelMessage[] = [{ role: 'user', content: 'watch many' }];
    for (let i = 1; i <= MAX_SCREENSHOTS_BEFORE_COMPACT + 1; i++) {
      many.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: `m${i}`,
              type: 'function',
              function: { name: 'capture_screen', arguments: '{}' },
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: `m${i}`,
          content: [
            { type: 'image', source: { type: 'data', mimeType: 'image/png', value: `p${i}` } },
          ],
        },
      );
    }
    const summarize = vi.fn(async () => 'A summary would discard the first screen action.');
    const compact = providerCompaction({ maxTokens: 100_000, targetTokens: 58_000, summarize });
    const out = await compact.onConfig?.(
      { phase: 'beforeModel', threadId: 't' } as never,
      { messages: many, systemPrompts: [], tools: [] } as never,
    );
    const keptImages = (out?.providerMessages ?? []).filter(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
    );
    expect(keptImages).toHaveLength(RETAINED_SCREENSHOTS);
    expect(summarize).not.toHaveBeenCalled();
    expect(out?.providerMessages).toHaveLength(many.length);
    const upload: ModelMessage = {
      role: 'user',
      content: [
        { type: 'text', content: FOLLOW_UP_LEAD },
        {
          type: 'image',
          source: { type: 'data', mimeType: 'image/png', value: 'user-attachment' },
        },
      ],
    };
    const followUps = placeToolImages([...many, upload], 'follow-up');
    const routed = providerCompaction({ maxTokens: 100_000, targetTokens: 58_000 });
    const step = (messages: ModelMessage[]) =>
      routed.onConfig?.({ phase: 'beforeModel', threadId: 't' } as never, { messages } as never);
    expect(await step(followUps.slice(0, -4))).toBeUndefined();
    const after = (await step(followUps))?.providerMessages;
    expect(after?.at(-1)).toEqual(upload);
    expect(JSON.stringify(after)).toContain('"p5"');
    expect(JSON.stringify(after)).toContain('"p6"');
    expect(JSON.stringify(after)).toContain('"p7"');
    expect(JSON.stringify(after)).not.toContain('"p4"');
    expect(JSON.stringify(followUps)).toContain('"p4"');
  });

  it('pins <session_state> at index 0 when eviction fallback runs after summarizeHead', async () => {
    const compact = providerCompaction({
      maxTokens: 400,
      targetTokens: 200,
      summarize: async () => 'Goal: keep me forever\nOpen: still open',
    });
    const bigTail = 'x'.repeat(2_000);
    const messages: ModelMessage[] = [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: 'a'.repeat(1_000) },
      { role: 'user', content: 'middle' },
      { role: 'assistant', content: 'b'.repeat(1_000) },
      { role: 'user', content: bigTail },
    ];
    const out = await compact.onConfig?.(
      { phase: 'beforeModel', threadId: 't' } as never,
      { messages, systemPrompts: [], tools: [] } as never,
    );
    const first = out?.providerMessages?.[0];
    expect(typeof first?.content === 'string' && first.content.includes('keep me forever')).toBe(
      true,
    );
  });

  it('invokes onComplete (persisting compactionState) on continuation ceiling abort AND approval interrupt', async () => {
    const onComplete = vi.fn().mockResolvedValue(undefined);
    const persistence = {
      persistence: {
        stores: {
          messages: {
            saveThread: vi.fn().mockResolvedValue(undefined),
            loadThread: vi.fn().mockResolvedValue([]),
          },
          runs: {
            update: vi.fn().mockResolvedValue(undefined),
            createOrResume: vi.fn(),
            get: vi.fn(),
          },
          interrupts: {
            create: vi.fn(),
            resolve: vi.fn(),
            listPending: vi.fn().mockResolvedValue([]),
          },
        },
      },
      assertLive: vi.fn().mockResolvedValue(undefined),
      progress: vi.fn().mockResolvedValue(undefined),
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
    } as unknown as TanStackExecutionPersistence;
    const req = {
      model: { userId: 'u', modelRef: 'm' },
      runId: 'r1',
      threadId: 't1',
      botId: 'b1',
    } as ExecutionRequest;

    // 1. Continuation ceiling stop
    const limits1 = createTurnLimitAccount({ maxSteps: 1, maxTurnTokens: 0, maxTurnMs: 0 });
    limits1.recordRound({ steps: 1, tokens: 0 });
    limits1.check();
    const mw1 = buildPersistenceCommitMiddleware({
      request: req,
      persistence,
      state: new RunExecutionState(req),
      limits: limits1,
      checkpointer: {
        checkpointStep: vi.fn().mockResolvedValue(undefined),
        persistBeforeTools: vi.fn(),
        persistCarriedResumeStep: vi.fn(),
      },
      close: async (_next, op) => op(),
      signal: new AbortController().signal,
      onComplete,
    });
    await mw1.onAbort?.(
      { runId: 'r1', threadId: 't1', messages: [], iteration: 0 } as never,
      { duration: 10 } as never,
    );
    expect(onComplete).toHaveBeenCalledTimes(1);

    // 2. Approval interrupt
    const mw2 = buildPersistenceCommitMiddleware({
      request: req,
      persistence,
      state: new RunExecutionState(req),
      limits: createTurnLimitAccount({ maxSteps: 25, maxTurnTokens: 0, maxTurnMs: 0 }),
      checkpointer: {
        checkpointStep: vi.fn(),
        persistBeforeTools: vi.fn(),
        persistCarriedResumeStep: vi.fn(),
      },
      close: async (_next, op) => op(),
      signal: new AbortController().signal,
      onComplete,
    });
    await mw2.onChunk?.(
      { runId: 'r1', threadId: 't1', messages: [], iteration: 0 } as never,
      {
        type: EventType.RUN_FINISHED,
        runId: 'r1',
        threadId: 't1',
        timestamp: 1,
        outcome: { type: 'interrupt', interrupts: [] },
      } as never,
    );
    expect(onComplete).toHaveBeenCalledTimes(2);
  });

  it('continues without a cap by default and honours an explicit one', () => {
    expect(DEFAULT_MAX_CONTINUATIONS).toBeNull();
    expect(readMaxContinuations(undefined)).toBeNull();
    expect(readMaxContinuations('4')).toBe(4);
    expect(readMaxContinuations('0')).toBe(0);
    expect(readMaxContinuations('unlimited')).toBeNull();
  });
});
