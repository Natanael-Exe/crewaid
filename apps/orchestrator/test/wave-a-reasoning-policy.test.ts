import { EventType, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REASONING_EFFORT,
  openRouterRequiresReasoning,
  reasoningChatOptions,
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

  it('maps OpenRouter effort off -> minimal on mandatory-reasoning endpoints and off -> none on toggleable models', () => {
    expect(openRouterRequiresReasoning('meta/muse-ember-1.1:free')).toBe(true);
    expect(openRouterRequiresReasoning('deepseek/deepseek-v4.1-flash-1214')).toBe(false);

    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, upstreamModelId: 'meta/muse-ember-1.1:free' },
        'utility',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'minimal' } } });

    expect(
      reasoningChatOptions(
        {
          kind: 'openrouter',
          capabilities: thinking,
          upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        },
        'utility',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'none' } } });
  });

  it('disables unused Anthropic thinking summaries (summary: false)', () => {
    expect(reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'coding')).toEqual({
      reasoning: { level: 'high', budgetTokens: 16_384, summary: false },
    });
  });

  it('forwards utility reasoning options through askModelText so DeepSeek/Muse do not default to unbounded thinking', async () => {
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

    // A call that needs judgement asks for more than its turn kind's default.
    await askModelText(
      {
        adapter,
        kind: 'openrouter',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        capabilities: thinking,
      },
      { system: 's', prompt: 'p', reasoningEffort: 'low' },
    );
    expect(adapter.calls[1]?.modelOptions).toMatchObject({ reasoning: { effort: 'low' } });
  });
});
