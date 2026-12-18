import { randomUUID } from 'node:crypto';
import { EventType, type StreamChunk, type TextOptions, type Tool } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';

export type Step =
  { readonly call: string; readonly args: Record<string, unknown> } | { readonly text: string };
type Sent = {
  readonly tools: readonly string[];
  readonly prompt: string;
  readonly schemas: ReadonlyMap<string, unknown>;
  readonly descriptions: ReadonlyMap<string, string>;
};

/** A model that follows a script, one step per call, and records what it was sent. */
export class PluginPlanAdapter extends BaseTextAdapter<
  'plan',
  Record<string, never>,
  readonly ['text'],
  never
> {
  readonly name = 'plan';
  readonly sent: Sent[] = [];
  plan: Step[] = [];

  constructor() {
    super({}, 'plan');
  }

  async *chatStream(options: TextOptions<Record<string, never>>): AsyncIterable<StreamChunk> {
    const tools: readonly Tool[] = options.tools ?? [];
    this.sent.push({
      tools: tools.map((tool) => tool.name),
      prompt: JSON.stringify([options.systemPrompts, options.messages]),
      schemas: new Map(tools.map((tool) => [tool.name, tool.inputSchema])),
      descriptions: new Map(tools.map((tool) => [tool.name, tool.description])),
    });
    const runId = options.runId ?? randomUUID();
    const threadId = options.threadId ?? randomUUID();
    const messageId = `asst-${randomUUID()}`;
    const now = Date.now();
    const step = this.plan.shift() ?? { text: 'done' };
    yield { type: EventType.RUN_STARTED, runId, threadId, timestamp: now } as StreamChunk;
    if ('text' in step) {
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: 'assistant',
        timestamp: now,
      } as StreamChunk;
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: step.text,
        timestamp: now,
      } as StreamChunk;
      yield { type: EventType.TEXT_MESSAGE_END, messageId, timestamp: now } as StreamChunk;
      yield {
        type: EventType.RUN_FINISHED,
        runId,
        threadId,
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
        timestamp: now,
      } as StreamChunk;
      return;
    }
    const toolCallId = `call-${randomUUID()}`;
    yield {
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName: step.call,
      parentMessageId: messageId,
      index: 0,
      timestamp: now,
    } as StreamChunk;
    yield {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId,
      delta: JSON.stringify(step.args),
      timestamp: now,
    } as StreamChunk;
    yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp: now } as StreamChunk;
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      finishReason: 'tool_calls',
      usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
      timestamp: now,
    } as StreamChunk;
  }

  structuredOutput(): Promise<never> {
    return Promise.reject(new Error('the plan adapter has no structured output'));
  }
}
