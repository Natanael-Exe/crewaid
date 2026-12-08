import type { Message } from '@ag-ui/core';
import { TEXT_WITHDRAWN_EVENT } from '@crewaid/shared';

export type TextWithdrawnEvent = {
  readonly messageId: string;
  readonly length: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a `crewaid.text.withdrawn` AG-UI CUSTOM event payload defensively. */
export function parseTextWithdrawn(
  eventName: unknown,
  value: unknown,
): TextWithdrawnEvent | undefined {
  if (eventName !== TEXT_WITHDRAWN_EVENT || !isRecord(value)) return undefined;
  const messageId = value['messageId'];
  const length = value['length'];
  if (typeof messageId !== 'string' || messageId === '') return undefined;
  if (typeof length !== 'number' || !Number.isInteger(length) || length <= 0) return undefined;
  return { messageId, length };
}

/**
 * Takes back the end of one streamed assistant reply: the server found that
 * text was reasoning (a stray reasoning close), and a reload would not show
 * it. Returns undefined when no message changes.
 */
export function withdrawText(
  messages: readonly Message[],
  event: TextWithdrawnEvent,
): Message[] | undefined {
  const index = messages.findIndex((message) => message.id === event.messageId);
  const message = messages[index];
  if (message === undefined || message.role !== 'assistant') return undefined;
  if (typeof message.content !== 'string' || message.content === '') return undefined;
  const content = message.content.slice(0, Math.max(0, message.content.length - event.length));
  const next = [...messages];
  next[index] = { ...message, content };
  return next;
}
