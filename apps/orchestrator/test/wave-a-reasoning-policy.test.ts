import { EventType, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REASONING_EFFORT,
  quickReplyReasoningOptions,
  reasoningChatOptions,
  resolveEffectiveEffort,
} from '../src/models/reasoning-policy.js';
import { askModelText } from '../src/models/text-call.js';

const thinking = { tools: true, vision: false, reasoning: true };

describe('Wave A Task 2 — reasoning policy & askModelText', () => {
  it('uses medium for standard, high for coding, and off for utility by default', () => {
    expect(DEFAULT_REASONING_EFFORT).toEqual({
      standard: 'medium',
      coding: 'high',
      utility: 'off',
    });
  });

  it('offers a quick reply only on a model that can answer without long thinking', () => {
    expect(quickReplyReasoningOptions({ kind: 'openrouter', capabilities: thinking })).toEqual({
      modelOptions: { reasoning: { effort: 'none' } },
    });
    // `off` sends OpenAI nothing, which would leave its own default effort on.
    expect(quickReplyReasoningOptions({ kind: 'openai', capabilities: thinking })).toEqual({
      modelOptions: { reasoning: { effort: 'low' } },
    });
    expect(
      quickReplyReasoningOptions({
        kind: 'openrouter',
        capabilities: thinking,
        included: true,
        forcedReasoningEffort: 'max',
      }),
    ).toBeUndefined();
  });

  it('clamps requested efforts with resolveEffectiveEffort and model constraints', () => {
    const mandatoryAll = {
      mandatory: true,
      supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const,
    };
    expect(resolveEffectiveEffort('off', mandatoryAll)).toBe('minimal');
    expect(resolveEffectiveEffort('max', mandatoryAll)).toBe('max');

    const optionalSubset = {
      mandatory: false,
      supportedEfforts: ['off', 'low', 'medium', 'high'] as const,
    };
    expect(resolveEffectiveEffort('max', optionalSubset)).toBe('high');
    expect(resolveEffectiveEffort('minimal', optionalSubset)).toBe('off');
    expect(resolveEffectiveEffort('off', optionalSubset)).toBe('off');

    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, reasoningConstraints: mandatoryAll },
        'utility',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'minimal' } } });
    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, reasoningConstraints: mandatoryAll },
        'coding',
        'max',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'max' } } });

    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, reasoningConstraints: optionalSubset },
        'coding',
        'max',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'high' } } });
    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, reasoningConstraints: optionalSubset },
        'standard',
        'minimal',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'none' } } });
    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, reasoningConstraints: optionalSubset },
        'utility',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'none' } } });
  });

  it('enforces included-model precedence for user overrides, internal overrides, and forced efforts', () => {
    const mandatoryAll = {
      mandatory: true,
      supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const,
    };
    const optionalSubset = {
      mandatory: false,
      supportedEfforts: ['off', 'low', 'medium', 'high'] as const,
    };

    // included: true with forcedReasoningEffort: null ignores user override (default source).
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

    // included: true with forcedReasoningEffort ignores both user and internal overrides and clamps.
    expect(
      reasoningChatOptions(
        {
          kind: 'openrouter',
          capabilities: thinking,
          included: true,
          forcedReasoningEffort: 'max',
          reasoningConstraints: mandatoryAll,
        },
        'utility',
        'low',
        { overrideSource: 'user' },
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'max' } } });
    expect(
      reasoningChatOptions(
        {
          kind: 'openrouter',
          capabilities: thinking,
          included: true,
          forcedReasoningEffort: 'max',
          reasoningConstraints: optionalSubset,
        },
        'utility',
        'low',
        { overrideSource: 'internal' },
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'high' } } });

    // included: true with forcedReasoningEffort: null honors internal overrides.
    expect(
      reasoningChatOptions(
        {
          kind: 'openrouter',
          capabilities: thinking,
          included: true,
          forcedReasoningEffort: null,
        },
        'utility',
        'low',
        { overrideSource: 'internal' },
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'low' } } });
  });

  it('maps Anthropic minimal/xhigh/max budgets, clamps OpenAI minimal/xhigh/max, and handles custom supportedEfforts', () => {
    expect(reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'coding')).toEqual({
      reasoning: { level: 'high', budgetTokens: 16_384, summary: false },
    });
    expect(
      reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'standard', 'minimal'),
    ).toEqual({
      reasoning: { level: 'low', budgetTokens: 1_024, summary: false },
    });
    expect(
      reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'standard', 'xhigh'),
    ).toEqual({
      reasoning: { level: 'high', budgetTokens: 32_768, summary: false },
    });
    expect(
      reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'standard', 'max'),
    ).toEqual({
      reasoning: { level: 'high', budgetTokens: 32_768, summary: false },
    });

    expect(
      reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'standard', 'minimal'),
    ).toEqual({
      modelOptions: { reasoning: { effort: 'low' } },
    });
    expect(
      reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'coding', 'xhigh'),
    ).toEqual({
      modelOptions: { reasoning: { effort: 'high' } },
    });
    expect(
      reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'coding', 'max'),
    ).toEqual({
      modelOptions: { reasoning: { effort: 'high' } },
    });
    expect(
      reasoningChatOptions({ kind: 'openai', capabilities: thinking }, 'standard', 'off'),
    ).toEqual({});

    expect(reasoningChatOptions({ kind: 'custom', capabilities: thinking }, 'coding')).toEqual({});
    expect(
      reasoningChatOptions(
        {
          kind: 'custom',
          capabilities: thinking,
          reasoningConstraints: { supportedEfforts: ['low', 'medium', 'high'] },
        },
        'utility',
        'off',
      ),
    ).toEqual({ modelOptions: { reasoning_effort: 'low' } });
    expect(
      reasoningChatOptions(
        {
          kind: 'custom',
          capabilities: thinking,
          reasoningConstraints: { supportedEfforts: ['low', 'medium', 'high'] },
        },
        'coding',
        'max',
      ),
    ).toEqual({ modelOptions: { reasoning_effort: 'high' } });
    expect(
      reasoningChatOptions(
        {
          kind: 'custom',
          capabilities: thinking,
          reasoningConstraints: { supportedEfforts: ['off', 'low', 'high'] },
        },
        'standard',
        'off',
      ),
    ).toEqual({ modelOptions: { reasoning_effort: 'none' } });
  });

  it('forwards utility reasoning options and internal override precedence through askModelText', async () => {
    class SpyAdapter extends BaseTextAdapter<
      'spy',
      Record<string, unknown>,
      readonly ['text'],
      never
    > {
      readonly name = 'spy';
      readonly calls: TextOptions<Record<string, unknown>>[] = [];
      constructor(readonly onPartial?: () => void) {
        super({}, 'spy');
      }
      async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        this.calls.push(opts);
        const ts = Date.now();
        yield {
          type: EventType.RUN_STARTED,
          runId: 'r',
          threadId: 't',
          timestamp: ts,
        } as StreamChunk;
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'm',
          role: 'assistant',
          timestamp: ts,
        } as StreamChunk;
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'm',
          delta: 'ok',
          timestamp: ts,
        } as StreamChunk;
        this.onPartial?.();
        yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: ts } as StreamChunk;
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'r',
          threadId: 't',
          timestamp: ts,
          finishReason: 'stop',
        } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const interrupted = new SpyAdapter(() => controller.abort(new Error('lease lost')));
    await expect(
      askModelText(
        { adapter: interrupted, kind: 'openrouter', capabilities: thinking },
        { system: 's', prompt: 'p', signal: controller.signal },
      ),
    ).rejects.toThrow('lease lost');
    expect(interrupted.calls).toHaveLength(1);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));

    const adapter = new SpyAdapter();
    await askModelText(
      {
        adapter,
        kind: 'openrouter',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        capabilities: thinking,
      },
      { system: 's', prompt: 'p' },
    );
    expect(adapter.calls[0]?.modelOptions).toMatchObject({ reasoning: { effort: 'none' } });

    // A call that needs judgement asks for more than its turn kind's default,
    // including on included models without a forced reasoning effort.
    await askModelText(
      {
        adapter,
        kind: 'openrouter',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        capabilities: thinking,
        included: true,
        forcedReasoningEffort: null,
      },
      { system: 's', prompt: 'p', reasoningEffort: 'low' },
    );
    expect(adapter.calls[1]?.modelOptions).toMatchObject({ reasoning: { effort: 'low' } });

    // A forced effort on an included model overrides askModelText's internal override.
    await askModelText(
      {
        adapter,
        kind: 'openrouter',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        capabilities: thinking,
        included: true,
        forcedReasoningEffort: 'high',
      },
      { system: 's', prompt: 'p', reasoningEffort: 'low' },
    );
    expect(adapter.calls[2]?.modelOptions).toMatchObject({ reasoning: { effort: 'high' } });
  });
});
