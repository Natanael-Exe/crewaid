/** AG-UI custom event name emitted when live steering messages are folded in at a step boundary (D-248). */
export const TURN_STEERED_EVENT = 'crewaid.turn.steered' as const;

export type TurnSteeredEvent = {
  readonly messageIds: readonly string[];
  readonly count: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a `crewaid.turn.steered` AG-UI CUSTOM event payload defensively. */
export function parseTurnSteered(eventName: unknown, value: unknown): TurnSteeredEvent | undefined {
  if (eventName !== TURN_STEERED_EVENT || !isRecord(value)) return undefined;
  const rawIds = value['messageIds'];
  const rawCount = value['count'];
  if (!Array.isArray(rawIds)) return undefined;
  const messageIds = rawIds.filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
  );
  const count =
    typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount > 0
      ? rawCount
      : messageIds.length;
  if (count <= 0 && messageIds.length === 0) return undefined;
  return { messageIds, count };
}
