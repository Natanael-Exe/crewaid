import {
  ProactiveCadenceSchema,
  ProactiveModeSchema,
  type InitiativeStatus,
  type ProactiveCadence,
  type ProactiveMode,
  type ProactiveRunOutcome,
  type ProactiveRunResponse,
} from '@crewaid/shared';
import { t } from '../i18n/i18n';

export const CADENCE_OPTIONS: readonly ProactiveCadence[] = ProactiveCadenceSchema.options;
export const MODE_OPTIONS: readonly ProactiveMode[] = ProactiveModeSchema.options;
export const HOUR_OPTIONS: readonly number[] = Array.from({ length: 24 }, (_, hour) => hour);
export const WEEKLY_CAP_OPTIONS: readonly number[] = Array.from({ length: 14 }, (_, idx) => idx + 1);
export const PAUSE_AFTER_OPTIONS: readonly number[] = [0, 1, 2, 3, 5];

export interface WeekdayChip {
  readonly isoDay: number;
  readonly shortLabelKey:
    | 'settings.proactive.day.mon'
    | 'settings.proactive.day.tue'
    | 'settings.proactive.day.wed'
    | 'settings.proactive.day.thu'
    | 'settings.proactive.day.fri'
    | 'settings.proactive.day.sat'
    | 'settings.proactive.day.sun';
}

export const WEEKDAY_CHIPS: readonly WeekdayChip[] = [
  { isoDay: 1, shortLabelKey: 'settings.proactive.day.mon' },
  { isoDay: 2, shortLabelKey: 'settings.proactive.day.tue' },
  { isoDay: 3, shortLabelKey: 'settings.proactive.day.wed' },
  { isoDay: 4, shortLabelKey: 'settings.proactive.day.thu' },
  { isoDay: 5, shortLabelKey: 'settings.proactive.day.fri' },
  { isoDay: 6, shortLabelKey: 'settings.proactive.day.sat' },
  { isoDay: 7, shortLabelKey: 'settings.proactive.day.sun' },
];

export function formatHourLabel(hour: number): string {
  const safe = Math.max(0, Math.min(23, Math.trunc(hour)));
  return `${String(safe).padStart(2, '0')}:00`;
}

export function toggleCustomDay(current: readonly number[], isoDay: number): number[] {
  const set = new Set(current.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7));
  if (set.has(isoDay)) {
    if (set.size <= 1) return [...set].sort((a, b) => a - b);
    set.delete(isoDay);
  } else {
    set.add(isoDay);
  }
  return [...set].sort((a, b) => a - b);
}

export function isCustomDaysValid(cadence: ProactiveCadence, days: readonly number[]): boolean {
  if (cadence !== 'CUSTOM_DAYS') return true;
  return days.some((d) => Number.isInteger(d) && d >= 1 && d <= 7);
}

export function toggleMutedBotId(mutedBotIds: readonly string[], botId: string): string[] {
  if (mutedBotIds.includes(botId)) {
    return mutedBotIds.filter((id) => id !== botId);
  }
  return [...mutedBotIds, botId];
}

export function cadenceLabel(cadence: ProactiveCadence): string {
  switch (cadence) {
    case 'DAILY':
      return t('settings.proactive.cadence.daily');
    case 'EVERY_2_DAYS':
      return t('settings.proactive.cadence.every2Days');
    case 'EVERY_3_DAYS':
      return t('settings.proactive.cadence.every3Days');
    case 'WEEKLY':
      return t('settings.proactive.cadence.weekly');
    case 'CUSTOM_DAYS':
      return t('settings.proactive.cadence.customDays');
  }
}

export function modeLabel(mode: ProactiveMode): string {
  switch (mode) {
    case 'CHECKIN_ONLY':
      return t('settings.proactive.mode.checkinOnly');
    case 'HYBRID':
      return t('settings.proactive.mode.hybrid');
  }
}

export function initiativeStatusLabel(status: InitiativeStatus): string {
  switch (status) {
    case 'PROPOSED':
      return t('settings.proactive.status.proposed');
    case 'ACCEPTED':
      return t('settings.proactive.status.accepted');
    case 'ENGAGED':
      return t('settings.proactive.status.engaged');
    case 'SKIPPED':
      return t('settings.proactive.status.skipped');
    case 'DISMISSED_ANGLE':
      return t('settings.proactive.status.dismissedAngle');
    case 'IGNORED':
      return t('settings.proactive.status.ignored');
  }
}

const OUTCOME_KEY: Readonly<Record<ProactiveRunOutcome,
  | 'settings.proactive.outcome.delivered'
  | 'settings.proactive.outcome.silent'
  | 'settings.proactive.outcome.suppressed'
  | 'settings.proactive.outcome.busy'
  | 'settings.proactive.outcome.noModel'
  | 'settings.proactive.outcome.prepEmpty'
>> = {
  delivered: 'settings.proactive.outcome.delivered',
  silent: 'settings.proactive.outcome.silent',
  suppressed: 'settings.proactive.outcome.suppressed',
  busy: 'settings.proactive.outcome.busy',
  no_model: 'settings.proactive.outcome.noModel',
  prep_empty: 'settings.proactive.outcome.prepEmpty',
};

export function describeRunOutcome(result: ProactiveRunResponse): string {
  return t(OUTCOME_KEY[result.outcome]);
}
