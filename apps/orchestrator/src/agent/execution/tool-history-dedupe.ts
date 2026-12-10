import type { ModelMessage } from '@tanstack/ai';

export type ToolHistoryDedupe = {
  readonly messages: ModelMessage[];
  /** Tool calls dropped because an earlier assistant message already made them. */
  readonly droppedCalls: number;
  /** Tool results folded into an earlier result for the same call. */
  readonly droppedResults: number;
};

/**
 * Make every tool call id appear at most once as a call and once as a result
 * in what a provider is sent.
 *
 * Providers refuse a request that answers one call twice (OpenAI's Responses
 * API rejects a second `function_call_output` for a `call_id`; Anthropic a
 * second `tool_result` for a `tool_use_id`), and the refusal repeats on every
 * turn because the history is reloaded the same way. A thread can come to hold
 * such a pair through a compacted head that overlaps the rows loaded after it,
 * or an engine resume that appends a result its loaded history already had.
 * Folding them here is what lets an already affected bot answer again: the
 * stored rows are left as they are.
 *
 * A repeated result keeps the first one's place, right after its call, and
 * takes the last one's content: a later result replaces a placeholder, never
 * the other way round. A repeated call is dropped from the later assistant
 * message, and that message goes when nothing else is left in it.
 */
export function dedupeToolHistory(messages: readonly ModelMessage[]): ToolHistoryDedupe {
  const lastResult = new Map<string, ModelMessage>();
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      lastResult.set(message.toolCallId, message);
    }
  }

  const seenCalls = new Set<string>();
  const seenResults = new Set<string>();
  const out: ModelMessage[] = [];
  let droppedCalls = 0;
  let droppedResults = 0;
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      if (seenResults.has(message.toolCallId)) {
        droppedResults += 1;
        continue;
      }
      seenResults.add(message.toolCallId);
      const latest = lastResult.get(message.toolCallId) ?? message;
      out.push(latest === message ? message : { ...latest });
      continue;
    }
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      const fresh = message.toolCalls.filter((call) => !seenCalls.has(call.id));
      for (const call of fresh) seenCalls.add(call.id);
      if (fresh.length === message.toolCalls.length) {
        out.push(message);
        continue;
      }
      droppedCalls += message.toolCalls.length - fresh.length;
      const { toolCalls: _dropped, ...rest } = message;
      if (fresh.length > 0) {
        out.push({ ...rest, toolCalls: fresh });
      } else if (hasContent(message.content)) {
        out.push(rest);
      }
      continue;
    }
    out.push(message);
  }
  return { messages: out, droppedCalls, droppedResults };
}

function hasContent(content: ModelMessage['content']): boolean {
  if (content === null || content === undefined) return false;
  if (typeof content === 'string') return content.trim() !== '';
  return content.length > 0;
}
