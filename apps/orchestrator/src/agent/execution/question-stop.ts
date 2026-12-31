import type { ModelMessage } from '@tanstack/ai';
import { ASK_USER_ACK } from '@crewaid/shared';

/**
 * Whether the step that just finished put a question on screen.
 *
 * Read from the result, not from the call: a refused question was never shown,
 * so the bot gets the refusal and tries again. A later message of the person or
 * the bot means the question is no longer the end of the work.
 */
export function endedOnQuestion(messages: readonly ModelMessage[]): boolean {
  const last = messages.findLastIndex((message) => message.role !== 'tool');
  const step = messages[last];
  if (step?.role !== 'assistant') return false;
  const asked = new Set(
    (step.toolCalls ?? []).flatMap((call) => (call.function.name === 'ask_user' ? [call.id] : [])),
  );
  return messages
    .slice(last + 1)
    .some(
      (message) =>
        message.toolCallId !== undefined &&
        asked.has(message.toolCallId) &&
        message.content === ASK_USER_ACK,
    );
}
