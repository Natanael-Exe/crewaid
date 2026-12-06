import { describe, expect, it, vi } from 'vitest';
import {
  OUTBOX_MAX_ATTEMPTS,
  OutboxSweeper,
  nextOutboxRetryAt,
  readOutboxCleanupIntervalMs,
} from '../src/common/outbox-sweeper.js';

describe('OutboxSweeper', () => {
  it('runs a follow-up pass when triggered while a sweep is already in flight', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let passes = 0;
    const sweeper = new OutboxSweeper(async () => {
      passes += 1;
      if (passes === 1) await firstBlocked;
    });

    const first = sweeper.trigger();
    const second = sweeper.trigger();
    expect(passes).toBe(1);

    releaseFirst();
    await Promise.all([first, second]);
    expect(passes).toBe(2);
  });

  it('does not schedule an interval when intervalMs is 0', () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn(async () => undefined);
      const sweeper = new OutboxSweeper(fn);
      sweeper.start(0);
      vi.advanceTimersByTime(120_000);
      expect(fn).not.toHaveBeenCalled();
      sweeper.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts and stops periodic sweeps', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn(async () => undefined);
      const sweeper = new OutboxSweeper(fn);
      sweeper.start(1000);
      await vi.advanceTimersByTimeAsync(2500);
      expect(fn).toHaveBeenCalledTimes(2);
      sweeper.stop();
      await vi.advanceTimersByTimeAsync(2500);
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('nextOutboxRetryAt', () => {
  it('applies capped exponential backoff and stops after OUTBOX_MAX_ATTEMPTS', () => {
    const now = 1_000_000;
    expect(nextOutboxRetryAt(0, now, 60_000, 3_600_000)?.getTime()).toBe(now + 60_000);
    expect(nextOutboxRetryAt(1, now, 60_000, 3_600_000)?.getTime()).toBe(now + 120_000);
    expect(nextOutboxRetryAt(2, now, 60_000, 3_600_000)?.getTime()).toBe(now + 240_000);
    expect(nextOutboxRetryAt(8, now, 60_000, 3_600_000)?.getTime()).toBe(now + 3_600_000);
    expect(nextOutboxRetryAt(OUTBOX_MAX_ATTEMPTS - 1, now, 60_000, 3_600_000)).toBeNull();
  });
});

describe('readOutboxCleanupIntervalMs', () => {
  it('defaults to 60_000 and allows 0 to disable periodic timers', () => {
    expect(readOutboxCleanupIntervalMs(undefined)).toBe(60_000);
    expect(readOutboxCleanupIntervalMs('0')).toBe(0);
    expect(readOutboxCleanupIntervalMs('5000')).toBe(5_000);
    expect(readOutboxCleanupIntervalMs('not-a-number')).toBe(60_000);
  });
});
