import { EventType, type ModelMessage, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runDelegatedTurn } from '../src/agent/execution/delegated-turn-runner.js';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';
import type { ToolSet } from '../src/agent/tool-contract.js';

describe('Wave A Task 6 — delegated & coding sub-loop hardening', () => {
  it.each([
    { scenario: 'retries a 502 and places the screenshot in a follow-up message', cancel: false },
    { scenario: 'stops during retry backoff without calling the tool', cancel: true },
  ])('$scenario', async ({ cancel }) => {
    const parent = new AbortController();
    const capture = vi.fn(async () => JSON.stringify({ base64: 'AAA' }));
    let attempts = 0;
    const seenMessages: ModelMessage[][] = [];
    class FlakyVisionAdapter extends BaseTextAdapter<
      'flaky',
      Record<string, unknown>,
      readonly ['text'],
      never
    > {
      readonly name = 'flaky';
      constructor() {
        super({}, 'flaky');
      }
      async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        attempts += 1;
        seenMessages.push([...opts.messages]);
        const ts = Date.now();
        yield {
          type: EventType.RUN_STARTED,
          runId: 'r',
          threadId: 't',
          timestamp: ts,
        } as StreamChunk;
        if (attempts === 1) {
          yield {
            type: EventType.RUN_ERROR,
            code: '502',
            message: 'Bad Gateway',
            timestamp: ts,
          } as StreamChunk;
          return;
        }
        if (attempts === 2) {
          yield {
            type: EventType.TOOL_CALL_START,
            toolCallId: 'c1',
            toolCallName: 'capture_screen',
            timestamp: ts,
          } as StreamChunk;
          yield {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: 'c1',
            delta: '{}',
            timestamp: ts,
          } as StreamChunk;
          yield {
            type: EventType.TOOL_CALL_END,
            toolCallId: 'c1',
            toolCallName: 'capture_screen',
            input: {},
            timestamp: ts,
          } as StreamChunk;
          yield {
            type: EventType.RUN_FINISHED,
            runId: 'r',
            threadId: 't',
            timestamp: ts,
            finishReason: 'tool_calls',
          } as StreamChunk;
          return;
        }
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'm1',
          role: 'assistant',
          timestamp: ts,
        } as StreamChunk;
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'm1',
          delta: 'Saw the screen.',
          timestamp: ts,
        } as StreamChunk;
        yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm1', timestamp: ts } as StreamChunk;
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

    const resolved = {
      adapter: new FlakyVisionAdapter(),
      kind: 'openrouter',
      modelId: 'm1',
      upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
      label: 'DeepSeek',
      contextWindow: 128_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      included: true,
      connectionId: 'c1',
      connectionName: 'Included',
    } as ResolvedTextModel;

    const toolSet: ToolSet = {
      capture_screen: {
        description: 'Capture',
        inputSchema: z.object({}),
        execute: capture,
        toModelOutput: async () => ({
          type: 'content',
          value: [{ type: 'file', data: { type: 'data', data: 'AAA' }, mediaType: 'image/png' }],
        }),
      },
    };

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'You are a specialist.',
      userPrompt: 'Check the screen',
      toolSet,
      maxSteps: 5,
      signal: parent.signal,
      logger: {
        warn(event) {
          if (cancel && event === 'turn.child.model.error') queueMicrotask(() => parent.abort());
        },
      },
    });

    if (cancel) {
      expect(res.status).toBe('failed');
      expect(res.error).toContain('cancelled');
      expect(attempts).toBe(1);
      expect(capture).not.toHaveBeenCalled();
      return;
    }
    expect(res.status).toBe('completed');
    expect(attempts).toBe(3);
    expect(capture).toHaveBeenCalledOnce();
    const step2Msgs = seenMessages[2] ?? [];
    const toolMsg = step2Msgs.find((m) => m.role === 'tool');
    expect(typeof toolMsg?.content).toBe('string');
    expect(
      step2Msgs.some(
        (m) =>
          m.role === 'user' &&
          Array.isArray(m.content) &&
          m.content.some((p) => p.type === 'image'),
      ),
    ).toBe(true);
  });

  it('stops a failing tool loop inside runDelegatedTurn via stall guard instead of burning all maxSteps', async () => {
    let calls = 0;
    class LoopingAdapter extends BaseTextAdapter<
      'loop',
      Record<string, unknown>,
      readonly ['text'],
      never
    > {
      readonly name = 'loop';
      constructor() {
        super({}, 'loop');
      }
      async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        calls += 1;
        const ts = Date.now();
        yield {
          type: EventType.RUN_STARTED,
          runId: 'r',
          threadId: 't',
          timestamp: ts,
        } as StreamChunk;
        if (opts.toolChoice === 'none') {
          yield {
            type: EventType.TEXT_MESSAGE_START,
            messageId: 'm',
            role: 'assistant',
            timestamp: ts,
          } as StreamChunk;
          yield {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: 'm',
            delta: 'Stopped due to failures.',
            timestamp: ts,
          } as StreamChunk;
          yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: ts } as StreamChunk;
          yield {
            type: EventType.RUN_FINISHED,
            runId: 'r',
            threadId: 't',
            timestamp: ts,
            finishReason: 'stop',
          } as StreamChunk;
          return;
        }
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallId: `c${calls}`,
          toolCallName: 'shell',
          timestamp: ts,
        } as StreamChunk;
        yield {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: `c${calls}`,
          delta: JSON.stringify({ command: `cmd ${calls}` }),
          timestamp: ts,
        } as StreamChunk;
        yield {
          type: EventType.TOOL_CALL_END,
          toolCallId: `c${calls}`,
          toolCallName: 'shell',
          input: { command: `cmd ${calls}` },
          timestamp: ts,
        } as StreamChunk;
        yield {
          type: EventType.RUN_FINISHED,
          runId: 'r',
          threadId: 't',
          timestamp: ts,
          finishReason: 'tool_calls',
        } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved: {
        adapter: new LoopingAdapter(),
        kind: 'openrouter',
        modelId: 'm1',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        label: 'DeepSeek',
        contextWindow: 128_000,
        capabilities: { tools: true, vision: false, reasoning: true },
        included: true,
        connectionId: 'c1',
        connectionName: 'Included',
      } as ResolvedTextModel,
      systemPrefix: 'Spec',
      userPrompt: 'Run commands',
      toolSet: {
        shell: {
          description: 'shell',
          inputSchema: z.object({ command: z.string() }),
          execute: async () => 'exit 1\ncommand failed',
        },
      },
      maxSteps: 15,
    });

    expect(calls).toBeLessThan(15);
    expect(res.summary).toContain('Stopped');
  });
});
