import { randomUUID } from 'node:crypto';
import { EventType, type AnyTextAdapter, type ChatMiddleware } from '@tanstack/ai';
import { withChatStream, type AdapterChunk, type ChatStreamOptions } from './model-call-retry.js';
import { dedupeToolHistory } from './tool-history-dedupe.js';

/**
 * Gives a model's new tool call an id of its own when the provider sends one
 * the thread already used.
 *
 * Some OpenAI-compatible servers number the calls of every reply from zero
 * (`call_0`, `call_1`). Everything past this point tells calls apart by id:
 * the engine pairs a result with its call, the policy authorizes one dispatch
 * per call, and the dispatch ledger refuses to run a call twice. Under a
 * repeated id, the second action never runs and is reported as already done.
 *
 * What a model has just streamed is always a new call. A call that must not
 * run again after a crash is taken from stored history instead, under the id
 * it was given here, so renaming never gets one past the ledger.
 */
export class ToolCallIds {
  private readonly used = new Set<string>();

  /** `recorded` finds the calls of a thread whose older messages are no longer loaded. */
  constructor(private readonly recorded?: (id: string) => Promise<boolean>) {}

  /** Learns the ids of the stored history the engine works from. */
  readonly middleware: ChatMiddleware = {
    name: 'crewaid-tool-call-ids',
    onConfig: (ctx, config) => {
      if (ctx.phase !== 'beforeModel') return;
      for (const message of config.messages) {
        if (message.toolCallId !== undefined) this.used.add(message.toolCallId);
        for (const call of message.toolCalls ?? []) this.used.add(call.id);
      }
    },
  };

  wrap<A extends AnyTextAdapter>(adapter: A): A {
    const claim = (id: string) => this.claim(id);
    async function* chatStream(options: ChatStreamOptions): AsyncIterable<AdapterChunk> {
      const renamed = new Map<string, string>();
      // All tool-using runs pass here after compaction and TanStack replay.
      // Replay can add a missing-result marker after a later assistant segment,
      // or before a delayed real result. Check the actual outgoing batch.
      const { messages } = dedupeToolHistory(options.messages);
      for await (const chunk of adapter.chatStream({ ...options, messages })) {
        if (!('toolCallId' in chunk) || typeof chunk.toolCallId !== 'string') {
          yield chunk;
          continue;
        }
        const id = chunk.toolCallId;
        if (chunk.type === EventType.TOOL_CALL_START && !renamed.has(id))
          renamed.set(id, await claim(id));
        const toolCallId = renamed.get(id) ?? id;
        yield toolCallId === id ? chunk : { ...chunk, toolCallId };
      }
    }
    return withChatStream(adapter, chatStream);
  }

  private async claim(id: string): Promise<string> {
    const taken = this.used.has(id) || (await this.recorded?.(id)) === true;
    const own = taken ? `${id}_${randomUUID().slice(0, 8)}` : id;
    this.used.add(own);
    return own;
  }
}
