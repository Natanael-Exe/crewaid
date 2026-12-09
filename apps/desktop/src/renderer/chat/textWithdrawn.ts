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
