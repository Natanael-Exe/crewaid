import { describe, expect, it } from 'vitest';
import { agentInstructionBlocks, agentInstructions } from '../src/agent/agent-instructions.js';
import { executionSystemPrompts } from '../src/agent/execution/provider-context.js';
import { cacheProviderOptions, EPHEMERAL_CACHE } from '../src/agent/execution/prompt-cache.js';
import { buildStallCloseMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import { buildMemoryBlock, type MemoryReader } from '../src/agent/turn-memory.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import type { RunExecutionState } from '../src/agent/execution/run-execution-state.js';
import type { MemorySearchHit } from '../src/memory/memory.service.js';

describe('Wave A Task 3 — KV prompt-cache preservation', () => {
  it('orders global static instructions BEFORE per-bot identity/prompt so teammates share the leading prefix', () => {
    const botA = agentInstructionBlocks({
      identity: { name: 'Jhon', role: 'Job Hunter' },
      botPrompt: 'Apply to jobs.',
      memory: 'What you already know:\n\n<memory>\n- fact A\n</memory>',
    });
    const botB = agentInstructionBlocks({
      identity: { name: 'Nathan', role: 'Marketer' },
      botPrompt: 'Write posts.',
      memory: 'What you already know:\n\n<memory>\n- fact B\n</memory>',
    });
    expect(botA.sharedPrefix.trim().length).toBeGreaterThan(0);
    expect(botA.sharedPrefix).toBe(botB.sharedPrefix);
    expect(
      agentInstructions({
        identity: { name: 'Jhon', role: 'Job Hunter' },
        botPrompt: 'P',
      }).startsWith(botA.sharedPrefix),
    ).toBe(true);
  });

  it('keeps request.continuation OUT of executionSystemPrompts and places breakpoints on sharedPrefix + botPrefix', () => {
    const req = {
      instructions: {
        identity: { name: 'Quill', role: 'Writer' },
        botPrompt: 'Write clearly.',
        memory: 'What you already know:\n\n<memory>\n- English\n</memory>',
      },
      continuation: 'Your previous turn was cut short. Continue.',
    } as ExecutionRequest;

    const anthropicPrompts = executionSystemPrompts(req, 'anthropic');
    expect(JSON.stringify(anthropicPrompts)).not.toContain('Your previous turn was cut short');
    expect(anthropicPrompts).toHaveLength(3);
    expect(anthropicPrompts[0]).toMatchObject({ metadata: { cache_control: EPHEMERAL_CACHE } });
    expect(anthropicPrompts[1]).toMatchObject({ metadata: { cache_control: EPHEMERAL_CACHE } });
    expect(typeof anthropicPrompts[2]).toBe('string');

    const openrouterAuto = executionSystemPrompts(
      req,
      'openrouter',
      undefined,
      'deepseek/deepseek-v4.1-flash-1214',
    );
    expect(JSON.stringify(openrouterAuto)).not.toContain('Your previous turn was cut short');
  });

  it('sends sessionId for OpenRouter session affinity and truncates to 256 chars', () => {
    const longKey = 'b'.repeat(300);
    expect(
      cacheProviderOptions(
        { kind: 'openrouter', upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214' },
        longKey,
      ),
    ).toEqual({
      sessionId: 'b'.repeat(256),
    });
    expect(cacheProviderOptions({ kind: 'openai', upstreamModelId: 'gpt-5' }, 'bot_1')).toEqual({
      prompt_cache_key: 'bot_1',
    });
    expect(
      cacheProviderOptions({ kind: 'custom', upstreamModelId: 'llama' }, 'bot_1'),
    ).toBeUndefined();
  });

  it('omits volatile droppedCount numbers from standing memory block so adding 1 workspace row does not bust cache', async () => {
    const now = new Date('2026-12-14T12:00:00Z');
    const makeRow = (i: number): MemorySearchHit =>
      ({
        id: `m_${i}`,
        botId: null,
        authorBotId: 'b1',
        kind: 'FACT',
        source: 'TOLD',
        status: 'ACTIVE',
        text: `Workspace fact number ${i}: ${'x'.repeat(180)}`,
        detail: null,
        confirmations: 2,
        createdAt: now,
        lastUsedAt: null,
        expiresAt: null,
        rank: 0,
        similarity: 0,
        sourceRef: null,
      }) as MemorySearchHit;

    const makeReader = (count: number): MemoryReader => ({
      candidatesForInjection: () =>
        Promise.resolve(Array.from({ length: count }, (_, i) => makeRow(i))),
      search: () => Promise.resolve([]),
      namesFor: () => Promise.resolve(new Map([['b1', 'Jhon']])),
      recordUse: () => Promise.resolve(),
    });

    const with15 = await buildMemoryBlock(makeReader(15), 1_000, {
      userId: 'u',
      botId: 'b1',
      triggerContent: '',
    });
    const with16 = await buildMemoryBlock(makeReader(16), 1_000, {
      userId: 'u',
      botId: 'b1',
      triggerContent: '',
    });
    expect(with15?.standing).toBe(with16?.standing);
    expect(with15?.standing).not.toMatch(/\(\d+ more not shown/);
  });

  it('uses toolChoice: "none" instead of wiping tools on stall close to keep tools KV cache warm', () => {
    const state = {
      stall: { tool: 'shell', repeats: 8, why: 'same-tool-failures' },
    } as unknown as RunExecutionState;
    const mw = buildStallCloseMiddleware(state, false);
    expect(mw.onConfig?.({} as never, { tools: [{}] } as never)).toEqual({ toolChoice: 'none' });
  });
});
