import type { ModelErrorCode } from '@crewaid/shared';

/**
 * Carrying a run across a TRANSIENT provider failure.
 *
 * The saved thread carries completed tool results into the next attempt.
 * The model and the operator need different explanations of the handoff.
 */

/** The model's half: why the previous attempt died, and that nothing was lost. */
export function retryContinuationInstruction(code: ModelErrorCode): string {
  return (
    `Your previous attempt failed partway with a transient model-provider error (${code}). ` +
    'The work above is saved. Continue from where it stopped and finish the task — do not start ' +
    'over and do not repeat what is already done above.'
  );
}

/**
 * The model's half when the person asks the bot to carry on after a failed
 * run. Unlike the automatic retry, the failure may not have been the
 * provider's, so it is not called transient.
 */
export function failedRunContinuationInstruction(code: string | null): string {
  // Run error codes are the server's own SCREAMING_SNAKE names; anything else stays out.
  const named = code !== null && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (${code})` : '';
  return (
    `Your previous attempt stopped partway with an error${named}, and the person asked you ` +
    'to continue. The work above is saved. Continue from where it stopped and finish the ' +
    'task — do not start over and do not repeat what is already done above.'
  );
}

/** The operator's half: what happened, and that the bot is retrying without requiring an action. */
export function retryOperatorCopy(): string {
  return 'The connection to the model was interrupted. Retrying automatically.';
}

/**
 * Waits before the run calls the model again after a transient failure, one
 * per retry, so each model call gets two retries. They happen inside the run,
 * so the person sees the bot still thinking, not an error: a burst of 429s or
 * a dropped connection is usually over in seconds.
 */
export const MODEL_CALL_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000];

/**
 * The longest wait a provider's own `retry-after` may ask for inside the run.
 * A longer one ends the run. The retry between runs keeps its own schedule
 * and does not read the provider's ask, so it may come sooner than asked.
 */
export const MODEL_CALL_MAX_RETRY_AFTER_MS = 30_000;

/**
 * Waits between whole-run retries, one per retry. These start only after the
 * retries inside a run have failed too, so the provider has been failing for
 * a while: waiting longer gives a real outage time to clear. A person who
 * does not want to wait can send a message, which takes over.
 */
export const RUN_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000, 120_000];

/**
 * The default whole-run retries in a row before a message's work stops as
 * failed: one per wait above, about four minutes of outage in all.
 * `AGENT_MAX_RUN_RETRIES` overrides it; retries past the last wait reuse it.
 *
 * Counted in a row, not over the message's lifetime, and apart from the
 * continuations past a step ceiling. A bot working for days meets the odd
 * dropped connection many times; what should stop it is a provider that
 * stays down, not the total it has seen since the person last wrote.
 */
export const MAX_RUN_RETRIES = RUN_RETRY_DELAYS_MS.length;

/** ±20%, so bots that failed together do not all retry in the same second. */
function jittered(ms: number, random: () => number): number {
  return Math.round(ms * (0.8 + random() * 0.4));
}

/**
 * How long to wait before calling the model again inside the run (`attempt`
 * counts from 1), or undefined when the run should stop retrying.
 *
 * A provider's `retry-after` is the least wait, never the whole schedule. The
 * OpenRouter adapter puts its SDK's first backoff step (500 ms) on every 5xx
 * that arrives in the stream; taken as the wait, both retries would land
 * within a second of the failure, in step with every other bot that failed.
 */
export function modelCallRetryDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
): number | undefined {
  const base = MODEL_CALL_RETRY_DELAYS_MS[attempt - 1];
  if (base === undefined) return undefined;
  const backoff = jittered(base, random);
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) return backoff;
  if (retryAfterMs > MODEL_CALL_MAX_RETRY_AFTER_MS) return undefined;
  return Math.max(backoff, retryAfterMs);
}

/** How long to wait before whole-run retry number `attempt` (from 1). */
export function runRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const index = Math.min(Math.max(attempt, 1), RUN_RETRY_DELAYS_MS.length) - 1;
  return jittered(RUN_RETRY_DELAYS_MS[index] ?? 0, random);
}

/** Resolves true after `ms`, or false as soon as `signal` aborts. */
export function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
