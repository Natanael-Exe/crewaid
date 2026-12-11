import { describe, expect, it } from 'vitest';
import {
  computeNextDueAt,
  deterministicJitterMinutes,
  effectiveTimezone,
  initialNextDueAt,
  isWithinQuietHours,
  nextQuietEndAt,
} from '../src/proactive/proactive-schedule.js';

function nyHour(date: Date): { hour: number; minute: number; weekday: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: get('weekday'),
  };
}

describe('proactive-schedule', () => {
  describe('effectiveTimezone', () => {
    it('prefers explicit user timezone, falls back to systemTimezone, then UTC', () => {
      expect(effectiveTimezone({ timezone: 'Europe/Paris', systemTimezone: 'America/New_York' })).toBe(
        'Europe/Paris',
      );
      expect(effectiveTimezone({ timezone: null, systemTimezone: 'America/New_York' })).toBe(
        'America/New_York',
      );
      expect(effectiveTimezone({ timezone: 'Not/AZone', systemTimezone: 'Invalid/Zone' })).toBe('UTC');
      expect(effectiveTimezone(null)).toBe('UTC');
    });
  });

  describe('isWithinQuietHours (Review Focus #1)', () => {
    it('handles overnight wrap 22 -> 8 in America/New_York across winter EST and summer EDT', () => {
      // 2026-01-15 EST (UTC-5): 23:30 EST = 04:30 UTC, 07:59 EST = 12:59 UTC, 08:00 EST = 13:00 UTC
      expect(isWithinQuietHours(new Date('2026-01-15T04:30:00Z'), 'America/New_York', 22, 8)).toBe(true);
      expect(isWithinQuietHours(new Date('2026-01-15T12:59:00Z'), 'America/New_York', 22, 8)).toBe(true);
      expect(isWithinQuietHours(new Date('2026-01-15T13:00:00Z'), 'America/New_York', 22, 8)).toBe(
        false,
      );
      expect(isWithinQuietHours(new Date('2026-01-15T20:00:00Z'), 'America/New_York', 22, 8)).toBe(
        false,
      );

      // 2026-07-15 EDT (UTC-4): 23:30 EDT = 03:30 UTC (next day), 08:00 EDT = 12:00 UTC
      expect(isWithinQuietHours(new Date('2026-07-16T03:30:00Z'), 'America/New_York', 22, 8)).toBe(true);
      expect(isWithinQuietHours(new Date('2026-07-15T12:00:00Z'), 'America/New_York', 22, 8)).toBe(
        false,
      );
    });

    it('handles daytime quiet windows without wraparound', () => {
      expect(isWithinQuietHours(new Date('2026-01-15T12:30:00Z'), 'UTC', 12, 14)).toBe(true);
      expect(isWithinQuietHours(new Date('2026-01-15T14:00:00Z'), 'UTC', 12, 14)).toBe(false);
    });

    it('disables quiet hours when quietStartHour equals quietEndHour', () => {
      for (let h = 0; h < 24; h += 1) {
        const d = new Date(`2026-01-15T${String(h).padStart(2, '0')}:30:00Z`);
        expect(isWithinQuietHours(d, 'UTC', 22, 22)).toBe(false);
      }
    });

    it('computes nextQuietEndAt after current overnight quiet time', () => {
      // 23:30 EST -> next 08:00 EST is 13:00Z
      const next = nextQuietEndAt(new Date('2026-01-15T04:30:00Z'), 'America/New_York', 8);
      expect(nyHour(next)).toEqual({ hour: 8, minute: 0, weekday: 'Thu' });
    });
  });

  describe('computeNextDueAt', () => {
    it('schedules DAILY past quiet hours when preferredHour falls inside [quietStartHour, quietEndHour)', () => {
      const next = computeNextDueAt({
        now: new Date('2026-01-15T01:00:00Z'),
        timezone: 'America/New_York',
        cadence: 'DAILY',
        customDays: [1, 3, 5],
        preferredHour: 23,
        quietStartHour: 22,
        quietEndHour: 8,
        jitterMinutes: 12,
      });
      const local = nyHour(next);
      expect(local.hour).toBe(8);
      expect(local.minute).toBe(12);
      expect(isWithinQuietHours(next, 'America/New_York', 22, 8)).toBe(false);
    });

    it('respects CUSTOM_DAYS ISO weekdays 1..7 (Mon/Wed/Fri) and skips other days', () => {
      // Tuesday 2026-01-06 10:00 UTC -> next Mon/Wed/Fri at 09:00 UTC is Wed 2026-01-07
      const fromTue = computeNextDueAt({
        now: new Date('2026-01-06T10:00:00Z'),
        timezone: 'UTC',
        cadence: 'CUSTOM_DAYS',
        customDays: [1, 3, 5],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        jitterMinutes: 0,
      });
      expect(fromTue.toISOString()).toBe('2026-01-07T09:00:00.000Z');

      // Friday 2026-01-09 10:00 UTC -> skips Sat/Sun -> Mon 2026-01-12
      const fromFri = computeNextDueAt({
        now: new Date('2026-01-09T10:00:00Z'),
        timezone: 'UTC',
        cadence: 'CUSTOM_DAYS',
        customDays: [1, 3, 5],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        jitterMinutes: 5,
      });
      expect(fromFri.toISOString()).toBe('2026-01-12T09:05:00.000Z');
    });

    it('spaces EVERY_2_DAYS, EVERY_3_DAYS, and WEEKLY across America/New_York spring-forward DST', () => {
      // 2026-03-07 is Sat (EST UTC-5); 2026-03-08 is DST spring-forward (EDT UTC-4)
      // 2026-03-07T14:30:00Z is 09:30 EST
      const now = new Date('2026-03-07T14:30:00Z');
      const every2 = computeNextDueAt({
        now,
        timezone: 'America/New_York',
        cadence: 'EVERY_2_DAYS',
        customDays: [],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        jitterMinutes: 0,
      });
      expect(nyHour(every2)).toEqual({ hour: 9, minute: 0, weekday: 'Mon' });
      expect(every2.toISOString()).toBe('2026-03-09T13:00:00.000Z');

      const every3 = computeNextDueAt({
        now,
        timezone: 'America/New_York',
        cadence: 'EVERY_3_DAYS',
        customDays: [],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        jitterMinutes: 0,
      });
      expect(nyHour(every3)).toEqual({ hour: 9, minute: 0, weekday: 'Tue' });

      const weekly = computeNextDueAt({
        now,
        timezone: 'America/New_York',
        cadence: 'WEEKLY',
        customDays: [],
        preferredHour: 9,
        quietStartHour: 22,
        quietEndHour: 8,
        jitterMinutes: 0,
      });
      expect(nyHour(weekly)).toEqual({ hour: 9, minute: 0, weekday: 'Sat' });
      expect(weekly.getTime() - now.getTime()).toBeGreaterThanOrEqual(6 * 24 * 60 * 60 * 1000);
    });
  });

  describe('initialNextDueAt (Review Focus #1)', () => {
    it('enforces a 12-hour grace window after createdAt with deterministic [0..29] minute jitter', () => {
      const createdMorning = new Date('2026-01-15T01:00:00Z');
      const dueA = initialNextDueAt('user-alpha', createdMorning, 'UTC');
      const jitterA = deterministicJitterMinutes('user-alpha');

      expect(jitterA).toBeGreaterThanOrEqual(0);
      expect(jitterA).toBeLessThanOrEqual(29);
      expect(dueA.getUTCMinutes()).toBe(jitterA);
      // 01:00 + 12h = 13:00 UTC -> same-day 09:xx has already passed -> 2026-01-16T09:xx
      expect(dueA.getTime() - createdMorning.getTime()).toBeGreaterThanOrEqual(12 * 60 * 60 * 1000);
      expect(dueA.toISOString().startsWith('2026-01-16T09:')).toBe(true);

      // Repeatability for same userId
      expect(initialNextDueAt('user-alpha', createdMorning, 'UTC').toISOString()).toBe(
        dueA.toISOString(),
      );

      // Account created at 18:00Z: +12h is 06:00Z next day, so 09:xx next day qualifies
      const createdEvening = new Date('2026-01-15T18:00:00Z');
      const dueEvening = initialNextDueAt('user-alpha', createdEvening, 'UTC');
      expect(dueEvening.getTime() - createdEvening.getTime()).toBeGreaterThanOrEqual(
        12 * 60 * 60 * 1000,
      );
      expect(dueEvening.toISOString().startsWith('2026-01-16T09:')).toBe(true);
    });
  });
});
