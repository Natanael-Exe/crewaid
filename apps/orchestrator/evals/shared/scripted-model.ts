import { randomUUID } from 'node:crypto';
import { EventType, type AnyTextAdapter, type StreamChunk, type TextOptions } from '@tanstack/ai';

import type { EvalModelSpec } from './model-env.js';

/** What a scripted model does on one model call. */
export interface ScriptedTurn {
  /** Text messages, each streamed under its own message id. */
  readonly messages?: readonly string[] | undefined;
  readonly calls?:
    | readonly { readonly name: string; readonly args: Readonly<Record<string, unknown>> }[]
    | undefined;
  /** Ends the call with a provider error instead of a finished reply. */
  readonly error?: string | undefined;
  /** Never answers: the call ends only when it is aborted. */
  readonly hangs?: boolean | undefined;
}

export interface ScriptedModel {
  readonly spec: EvalModelSpec;
  /** The options of every provider request, in order. */
  readonly requests: readonly TextOptions<Record<string, unknown>>[];
}

/**
 * An offline stand-in for a provider that plays `turns` in order, one per model
 * call, so the real chat loop and the real services run with no network.
 */
export function scriptedModel(
  turns: readonly ScriptedTurn[],
  model: { readonly kind?: EvalModelSpec['kind']; readonly id?: string } = {},
): ScriptedModel {
  const kind = model.kind ?? 'openai';
  const upstreamModelId = model.id ?? 'scripted-v1';
  const requests: TextOptions<Record<string, unknown>>[] = [];

  async function* chatStream(
    options: TextOptions<Record<string, unknown>>,
  ): AsyncIterable<StreamChunk> {
    await Promise.resolve();
    const turn = turns[requests.length] ?? {};
    requests.push(options);
    const runId = options.runId ?? randomUUID();
    const threadId = options.threadId ?? randomUUID();
    yield { type: EventType.RUN_STARTED, runId, threadId, timestamp: Date.now() };

    if (turn.hangs === true) {
      const signal = options.request?.signal;
      if (signal?.aborted === false) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      }
      return;
    }

    for (const text of turn.messages ?? []) {
      const messageId = randomUUID();
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: 'assistant',
        timestamp: Date.now(),
      };
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: text,
        timestamp: Date.now(),
      };
      yield { type: EventType.TEXT_MESSAGE_END, messageId, timestamp: Date.now() };
    }

    if (turn.error !== undefined) {
      yield { type: EventType.RUN_ERROR, message: turn.error, timestamp: Date.now() };
      return;
    }

    const calls = turn.calls ?? [];
    for (const call of calls) {
      const toolCallId = randomUUID();
      yield {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: call.name,
        timestamp: Date.now(),
      };
      yield {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta: JSON.stringify(call.args),
        timestamp: Date.now(),
      };
      yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp: Date.now() };
    }

    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      finishReason: calls.length > 0 ? 'tool_calls' : 'stop',
      usage: { promptTokens: 1_000, completionTokens: 100, totalTokens: 1_100 },
      timestamp: Date.now(),
    };
  }

  const adapter = {
    kind: 'text' as const,
    name: 'eval-scripted',
    model: upstreamModelId,
    chatStream,
    structuredOutput: () => Promise.reject(new Error('The scripted model only streams text.')),
  } as unknown as AnyTextAdapter;

  return { spec: { key: `${kind}:${upstreamModelId}`, kind, upstreamModelId, adapter }, requests };
}
