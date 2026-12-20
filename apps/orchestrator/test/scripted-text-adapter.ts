import { EventType, type ModelMessage, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';

export type ScriptedStep = {
  /** Assistant text streamed before any tool calls in this step. */
  readonly text?: string;
  readonly toolCalls?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly input: Record<string, unknown>;
  }>;
};

class ScriptedTextAdapter extends BaseTextAdapter<
  'scripted',
  Record<string, unknown>,
  readonly ['text'],
  never
> {
  readonly name = 'scripted';
  private callIndex = 0;

  constructor(
    private readonly steps: readonly ScriptedStep[],
    private readonly seen: ModelMessage[][],
    private readonly offered: Array<{
      readonly tools: readonly string[];
      readonly toolChoice: unknown;
    }>,
    private readonly systemPrompts: unknown[],
  ) {
    super({}, 'scripted');
  }

  async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
    const idx = this.callIndex;
    this.callIndex += 1;
    this.seen.push(structuredClone(opts.messages));
    this.offered.push({
      tools: (opts.tools ?? []).map((t) => t.name),
      toolChoice: opts.toolChoice,
    });
    this.systemPrompts.push(structuredClone(opts.systemPrompts));

    const step = this.steps[Math.min(idx, this.steps.length - 1)] ?? {};
    const ts = Date.now();
    const runId = opts.runId ?? `r-${String(idx + 1)}`;
    const threadId = opts.threadId ?? 't';
    yield {
      type: EventType.RUN_STARTED,
      runId,
      threadId,
      timestamp: ts,
    } as StreamChunk;

    if (step.text !== undefined) {
      const messageId = `m-${String(idx + 1)}`;
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: 'assistant',
        timestamp: ts,
      } as StreamChunk;
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: step.text,
        timestamp: ts,
      } as StreamChunk;
      yield {
        type: EventType.TEXT_MESSAGE_END,
        messageId,
        timestamp: ts,
      } as StreamChunk;
    }

    const toolCalls = step.toolCalls ?? [];
    for (const call of toolCalls) {
      yield {
        type: EventType.TOOL_CALL_START,
        toolCallId: call.id,
        toolCallName: call.name,
        timestamp: ts,
      } as StreamChunk;
      yield {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: call.id,
        delta: JSON.stringify(call.input),
        timestamp: ts,
      } as StreamChunk;
      yield {
        type: EventType.TOOL_CALL_END,
        toolCallId: call.id,
        toolCallName: call.name,
        input: call.input,
        timestamp: ts,
      } as StreamChunk;
    }

    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      timestamp: ts,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    } as StreamChunk;
  }

  structuredOutput(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
}

export function scriptedTextModel(steps: readonly ScriptedStep[]): {
  readonly resolved: ResolvedTextModel;
  /** The messages the model received on each call, in call order. */
  readonly seen: ModelMessage[][];
  /** Tool names offered and `toolChoice` on each call, in call order. */
  readonly offered: Array<{ readonly tools: readonly string[]; readonly toolChoice: unknown }>;
  /** The systemPrompts the model received on each call, in call order. */
  readonly systemPrompts: unknown[];
} {
  const seen: ModelMessage[][] = [];
  const offered: Array<{ readonly tools: readonly string[]; readonly toolChoice: unknown }> = [];
  const systemPrompts: unknown[] = [];
  const resolved = {
    adapter: new ScriptedTextAdapter(steps, seen, offered, systemPrompts),
    kind: 'openrouter',
    modelId: 'm1',
    upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
    label: 'Scripted',
    contextWindow: 128_000,
    capabilities: { tools: true, vision: true, reasoning: true },
    included: true,
    connectionId: 'c1',
    connectionName: 'Included',
  } as ResolvedTextModel;
  return { resolved, seen, offered, systemPrompts };
}
