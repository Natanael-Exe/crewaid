import type { Prisma } from '@prisma/client';
import { z } from 'zod';

/**
 * Per-bot Telegram delivery cursor stored inside `TelegramConnection.botCursors` (D-250).
 *
 * Tracking each bot independently ensures switching `/bots` never wipes unread
 * messages, run outcomes, or pending approval notices from other bots.
 */
export const BotDeliveryCursorSchema = z.object({
  lastMessageSequence: z.number().int().min(0).default(0),
  lastRunSequence: z.number().int().min(0).default(0),
  notifiedInterruptIds: z.array(z.string()).default([]),
  selectedAt: z.string().optional(),
});

export type BotDeliveryCursor = z.infer<typeof BotDeliveryCursorSchema>;
export type BotCursorMap = Record<string, BotDeliveryCursor>;

export interface LegacyCursorFields {
  readonly selectedBotId: string | null;
  readonly selectedAt: Date;
  readonly lastMessageSequence: number;
  readonly lastRunSequence: number;
  readonly notifiedInterruptIds: readonly string[];
  readonly botCursors?: unknown;
}

/** Parses `TelegramConnection.botCursors`, backfilling the legacy selected-bot cursor if absent. */
export function parseBotCursors(connection: LegacyCursorFields): BotCursorMap {
  const result: BotCursorMap = {};
  if (
    typeof connection.botCursors === 'object' &&
    connection.botCursors !== null &&
    !Array.isArray(connection.botCursors)
  ) {
    for (const [botId, entry] of Object.entries(connection.botCursors as Record<string, unknown>)) {
      const parsed = BotDeliveryCursorSchema.safeParse(entry);
      if (parsed.success) {
        result[botId] = parsed.data;
      }
    }
  }
  if (connection.selectedBotId !== null && result[connection.selectedBotId] === undefined) {
    result[connection.selectedBotId] = {
      lastMessageSequence: connection.lastMessageSequence,
      lastRunSequence: connection.lastRunSequence,
      notifiedInterruptIds: [...connection.notifiedInterruptIds],
      selectedAt: connection.selectedAt.toISOString(),
    };
  }
  return result;
}

/**
 * Returns an existing cursor for `botId`, or a fresh one. A zero watermark
 * means nothing was delivered yet, so what counts is bounded by `selectedAt`
 * instead (see `deliverySince`): starting a bot at sequence 0 alone would send
 * its whole history.
 */
export function cursorOrDefault(
  cursors: BotCursorMap,
  botId: string,
  fallbackSince: Date,
): BotDeliveryCursor {
  return (
    cursors[botId] ?? {
      lastMessageSequence: 0,
      lastRunSequence: 0,
      notifiedInterruptIds: [],
      selectedAt: fallbackSince.toISOString(),
    }
  );
}

/** Returns a new cursor map with `patch` applied to `botId`. */
export function updateBotCursor(
  cursors: BotCursorMap,
  botId: string,
  fallbackSince: Date,
  patch: Partial<BotDeliveryCursor>,
): BotCursorMap {
  const current = cursorOrDefault(cursors, botId, fallbackSince);
  return {
    ...cursors,
    [botId]: {
      ...current,
      ...patch,
    },
  };
}

/** Serializes a cursor map to Prisma's `InputJsonObject` cleanly without `as never`. */
export function cursorsToJson(cursors: BotCursorMap): Prisma.InputJsonObject {
  const out: Record<string, Prisma.InputJsonValue> = {};
  for (const [botId, cursor] of Object.entries(cursors)) {
    const entry: Record<string, Prisma.InputJsonValue> = {
      lastMessageSequence: cursor.lastMessageSequence,
      lastRunSequence: cursor.lastRunSequence,
      notifiedInterruptIds: [...cursor.notifiedInterruptIds],
    };
    if (cursor.selectedAt !== undefined) {
      entry['selectedAt'] = cursor.selectedAt;
    }
    out[botId] = entry;
  }
  return out;
}

/** From when a cursor's zero watermarks count: the cursor's own start, else the connection's. */
export function deliverySince(cursor: BotDeliveryCursor, fallbackSince: Date): Date {
  return cursor.selectedAt === undefined ? fallbackSince : new Date(cursor.selectedAt);
}
