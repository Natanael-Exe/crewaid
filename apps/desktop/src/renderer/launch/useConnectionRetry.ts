import { useCallback, useEffect, useRef, useState } from 'react';
import { reconnectDelayMs } from '../connection/wsBackoff';

/**
 * Try again until it works: on a backoff, and at once when the computer comes
 * back online. Runs for as long as the component using it is mounted.
 *
 * Scheduled tries are silent. Only one a person asked for reports `retrying`,
 * so the message holds still while the app keeps asking behind it.
 */
export function useConnectionRetry(attempt: () => Promise<void>): {
  readonly retrying: boolean;
  readonly retry: () => void;
} {
  const latest = useRef(attempt);
  latest.current = attempt;
  const inFlight = useRef<Promise<void> | null>(null);
  const [retrying, setRetrying] = useState(false);

  const run = useCallback(
    () =>
      (inFlight.current ??= latest
        .current()
        .catch(() => undefined)
        .finally(() => {
          inFlight.current = null;
        })),
    [],
  );

  useEffect(() => {
    let live = true;
    let tries = 0;
    let waiting = false;
    let retryNow = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(tryAndSchedule, reconnectDelayMs(tries));
      tries += 1;
    };
    const tryAndSchedule = () => {
      clearTimeout(timer);
      if (waiting) return;
      waiting = true;
      void run().then(() => {
        waiting = false;
        if (!live) return;
        if (retryNow) {
          retryNow = false;
          tries = 0;
          tryAndSchedule();
        } else {
          schedule();
        }
      });
    };
    const onOnline = () => {
      tries = 0;
      if (inFlight.current !== null) retryNow = true;
      if (!waiting) tryAndSchedule();
    };
    schedule();
    window.addEventListener('online', onOnline);
    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [run]);

  const retry = useCallback(() => {
    setRetrying(true);
    void run().then(() => setRetrying(false));
  }, [run]);

  return { retrying, retry };
}
