export const OUTBOX_DEFAULT_RETRY_MS = 60_000;
export const OUTBOX_MAX_BACKOFF_MS = 3_600_000;
export const OUTBOX_MAX_ATTEMPTS = 10;

export function readOutboxCleanupIntervalMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return OUTBOX_DEFAULT_RETRY_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return OUTBOX_DEFAULT_RETRY_MS;
  return Math.floor(parsed);
}

/**
 * Exponential backoff for durable cleanup queues. Returns `null` once the
 * attempt budget is exhausted so permanently broken remote IDs stop looping.
 */
export function nextOutboxRetryAt(
  attempts: number,
  now = Date.now(),
  baseMs = OUTBOX_DEFAULT_RETRY_MS,
  maxMs = OUTBOX_MAX_BACKOFF_MS,
): Date | null {
  if (attempts + 1 >= OUTBOX_MAX_ATTEMPTS) return null;
  const delay = Math.min(baseMs * 2 ** Math.max(0, attempts), maxMs);
  return new Date(now + delay);
}

/**
 * Coalesces concurrent triggers without dropping work queued mid-pass: if
 * `trigger()` arrives while a drain is running, one follow-up pass executes
 * immediately before the promise settles.
 */
export class OutboxSweeper {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private rerun = false;

  constructor(private readonly drain: () => Promise<void>) {}

  start(intervalMs = readOutboxCleanupIntervalMs(process.env['ACCOUNT_CLEANUP_INTERVAL_MS'])): void {
    this.stop();
    if (intervalMs <= 0) return;
    this.timer = setInterval(() => void this.trigger(), intervalMs).unref();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  trigger(): Promise<void> {
    if (this.running !== null) {
      this.rerun = true;
      return this.running;
    }
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async loop(): Promise<void> {
    do {
      this.rerun = false;
      await this.drain();
    } while (this.rerun);
  }
}
