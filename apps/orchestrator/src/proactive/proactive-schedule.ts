import { createHash } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import type { ProactiveCadence } from '@crewaid/shared';

const WEEKDAY_TO_ISO: Readonly<Record<string, number>> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const NEW_ACCOUNT_GRACE_MS = 12 * HOUR_MS;
export const DISMISSED_OR_SKIPPED_COOLDOWN_MS = 14 * DAY_MS;
export const IMPLICIT_IGNORE_AGE_MS = 24 * HOUR_MS;

export interface LocalZoneParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly isoWeekday: number;
}

function isKnownTimezone(timezone: string): boolean {
  if (timezone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the user's effective IANA timezone, falling back safely to `'UTC'`.
 */
export function effectiveTimezone(
  settings?: { readonly timezone?: string | null; readonly systemTimezone?: string | null } | null,
): string {
  const preferred = settings?.timezone?.trim();
  if (preferred !== undefined && preferred !== '' && isKnownTimezone(preferred)) {
    return preferred;
  }
  const detected = settings?.systemTimezone?.trim();
  if (detected !== undefined && detected !== '' && isKnownTimezone(detected)) {
    return detected;
  }
  return 'UTC';
}

export function localPartsInZone(date: Date, timezone: string): LocalZoneParts {
  const tz = isKnownTimezone(timezone) ? timezone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);
  const read = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  const isoWeekday = WEEKDAY_TO_ISO[read('weekday')] ?? 1;
  return {
    year: Number(read('year')),
    month: Number(read('month')),
    day: Number(read('day')),
    hour: Number(read('hour')) % 24,
    minute: Number(read('minute')),
    isoWeekday,
  };
}

export function isHourWithinQuietHours(hour: number, startHour: number, endHour: number): boolean {
  // Equal bounds explicitly turn quiet hours off.
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

/**
 * Returns whether `now` falls inside `[startHour, endHour)` in the user's timezone.
 * Overnight windows (e.g. `22 -> 8`) wrap cleanly across midnight.
 */
export function isWithinQuietHours(
  now: Date,
  timezone: string,
  startHour: number,
  endHour: number,
): boolean {
  const { hour } = localPartsInZone(now, timezone);
  return isHourWithinQuietHours(hour, startHour, endHour);
}

/** Returns the next instant when local hour reaches `endHour` strictly after `now`. */
export function nextQuietEndAt(now: Date, timezone: string, endHour: number): Date {
  const tz = isKnownTimezone(timezone) ? timezone : 'UTC';
  const expression = CronExpressionParser.parse(`0 ${clampHour(endHour)} * * *`, {
    tz,
    currentDate: now,
  });
  return expression.next().toDate();
}

/** Deterministic per-account jitter `[0..29]` minutes to stagger sweeps at boot. */
export function deterministicJitterMinutes(userId: string): number {
  return createHash('sha256').update(userId).digest().readUInt32BE(0) % 30;
}

function clampHour(hour: number): number {
  if (!Number.isFinite(hour)) return 9;
  return Math.max(0, Math.min(23, Math.trunc(hour)));
}

function calendarDaySerial(parts: Pick<LocalZoneParts, 'year' | 'month' | 'day'>): number {
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / DAY_MS);
}

function cadenceDayStep(cadence: ProactiveCadence): number {
  switch (cadence) {
    case 'DAILY':
      return 1;
    case 'EVERY_2_DAYS':
      return 2;
    case 'EVERY_3_DAYS':
      return 3;
    case 'WEEKLY':
      return 7;
    case 'CUSTOM_DAYS':
      return 1;
  }
}

export interface ComputeNextDueInput {
  readonly now: Date;
  readonly timezone: string;
  readonly cadence: ProactiveCadence;
  readonly customDays: readonly number[];
  readonly preferredHour: number;
  readonly quietStartHour: number;
  readonly quietEndHour: number;
  readonly minAt?: Date | undefined;
  readonly jitterMinutes?: number | undefined;
}

/**
 * Computes the next eligible UTC evaluation instant strictly after `now` (and
 * `>= minAt` when given), honoring IANA DST rules, quiet windows, and
 * `CUSTOM_DAYS` ISO weekdays `1..7`.
 */
export function computeNextDueAt(input: ComputeNextDueInput): Date {
  const tz = isKnownTimezone(input.timezone) ? input.timezone : 'UTC';
  const minute = ((Math.trunc(input.jitterMinutes ?? 0) % 60) + 60) % 60;
  const startQuiet = clampHour(input.quietStartHour);
  const endQuiet = clampHour(input.quietEndHour);
  const prefHour = clampHour(input.preferredHour);

  // Quiet hours are a contiguous modular arc: if preferredHour falls inside,
  // the earliest allowed hour afterwards is always `endQuiet`.
  const targetHour = isHourWithinQuietHours(prefHour, startQuiet, endQuiet) ? endQuiet : prefHour;

  const customSet = new Set(input.customDays.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7));
  if (input.cadence === 'CUSTOM_DAYS' && customSet.size === 0) {
    throw new Error('CUSTOM_DAYS cadence requires at least one ISO weekday (1..7)');
  }

  const floorMs = Math.max(input.now.getTime() + 1, input.minAt?.getTime() ?? 0);
  const nowDaySerial = calendarDaySerial(localPartsInZone(input.now, tz));
  const stepDays = cadenceDayStep(input.cadence);

  const expression = CronExpressionParser.parse(`${minute} ${targetHour} * * *`, {
    tz,
    currentDate: new Date(floorMs - 1),
  });

  // 40 days comfortably spans a month plus any multi-day gap or DST shift.
  for (let i = 0; i < 40; i += 1) {
    const candidate = expression.next().toDate();
    if (candidate.getTime() < floorMs) continue;
    const local = localPartsInZone(candidate, tz);
    if (isHourWithinQuietHours(local.hour, startQuiet, endQuiet)) continue;

    if (input.cadence === 'CUSTOM_DAYS') {
      if (!customSet.has(local.isoWeekday)) continue;
      return candidate;
    }

    // For multi-day cadences with no explicit minAt override, enforce exact
    // local calendar-day separation so DST transitions never shorten 2/3/7d steps.
    if (input.minAt === undefined && stepDays > 1) {
      const candidateDaySerial = calendarDaySerial(local);
      if (candidateDaySerial - nowDaySerial < stepDays) continue;
    }

    return candidate;
  }

  throw new Error('Could not resolve next proactive due timestamp within 40 days');
}

/**
 * Schedules a user's initial proactive evaluation after a 12-hour grace window
 * following account creation, staggered by deterministic per-user jitter.
 */
export function initialNextDueAt(userId: string, createdAt: Date, timezone: string): Date {
  const graceEnd = new Date(createdAt.getTime() + NEW_ACCOUNT_GRACE_MS);
  return computeNextDueAt({
    now: graceEnd,
    minAt: graceEnd,
    timezone,
    cadence: 'DAILY',
    customDays: [1, 3, 5],
    preferredHour: 9,
    quietStartHour: 22,
    quietEndHour: 8,
    jitterMinutes: deterministicJitterMinutes(userId),
  });
}
