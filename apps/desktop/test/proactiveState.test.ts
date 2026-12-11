import { describe, expect, it } from 'vitest';
import { initialChatState, chatReducer } from '../src/renderer/state/chatReducer';
import {
  CADENCE_OPTIONS,
  HOUR_OPTIONS,
  MODE_OPTIONS,
  PAUSE_AFTER_OPTIONS,
  WEEKLY_CAP_OPTIONS,
  WEEKDAY_CHIPS,
  describeRunOutcome,
  formatHourLabel,
  isCustomDaysValid,
  toggleCustomDay,
  toggleMutedBotId,
} from '../src/renderer/settings/proactiveState';

describe('proactiveState helpers', () => {
  it('formats 24h hour labels and provides valid bounded selectors', () => {
    expect(formatHourLabel(0)).toBe('00:00');
    expect(formatHourLabel(9)).toBe('09:00');
    expect(formatHourLabel(22)).toBe('22:00');
    expect(HOUR_OPTIONS).toHaveLength(24);
    expect(WEEKDAY_CHIPS.map((d) => d.isoDay)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(WEEKLY_CAP_OPTIONS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(PAUSE_AFTER_OPTIONS).toEqual([0, 1, 2, 3, 5]);
    expect(CADENCE_OPTIONS).toContain('CUSTOM_DAYS');
    expect(MODE_OPTIONS).toEqual(['CHECKIN_ONLY', 'HYBRID']);
  });

  it('toggles custom weekdays cleanly and preserves at least one day on removal', () => {
    expect(toggleCustomDay([1, 3, 5], 2)).toEqual([1, 2, 3, 5]);
    expect(toggleCustomDay([1, 3, 5], 3)).toEqual([1, 5]);
    // Never collapses below one day when unchecking the last remaining chip
    expect(toggleCustomDay([5], 5)).toEqual([5]);
    expect(isCustomDaysValid('CUSTOM_DAYS', [])).toBe(false);
    expect(isCustomDaysValid('CUSTOM_DAYS', [1, 4])).toBe(true);
    expect(isCustomDaysValid('DAILY', [])).toBe(true);
  });

  it('toggles muted specialist IDs cleanly and maps run outcomes', () => {
    expect(toggleMutedBotId(['bot-1'], 'bot-2')).toEqual(['bot-1', 'bot-2']);
    expect(toggleMutedBotId(['bot-1', 'bot-2'], 'bot-1')).toEqual(['bot-2']);
    expect(describeRunOutcome({ outcome: 'delivered' })).toBeTruthy();
    expect(describeRunOutcome({ outcome: 'no_model' })).toBeTruthy();
  });

  it('increments proactiveVersion when proactive.updated WS frame arrives', () => {
    expect(initialChatState.proactiveVersion).toBe(0);
    const next = chatReducer(initialChatState, {
      type: 'ws/frame',
      frame: {
        id: '00000000-0000-4000-8000-000000000002',
        type: 'proactive.updated',
        ts: Date.now(),
        payload: { initiativeId: 'clinit000000000000000001', reason: 'created' },
      },
    });
    expect(next.proactiveVersion).toBe(1);
  });
});
