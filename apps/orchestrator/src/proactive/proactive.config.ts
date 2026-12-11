/**
 * Environment-backed tuning knobs for Proactive Chief of Staff.
 *
 * Read synchronously at construction (matching `agent-loop.config.ts` and
 * `attachments.config.ts`) so malformed operator values fail loudly at boot
 * via `environment.ts`.
 */

/** Default background sweep cadence: 15 minutes (`0` disables periodic sweeps). */
export const DEFAULT_PROACTIVE_SWEEP_INTERVAL_MS = 15 * 60_000;

/** Maximum tool-calling steps allowed during Stage 2 background prep. */
export const DEFAULT_PROACTIVE_PREP_MAX_STEPS = 12;

/** Wall-clock ceiling for Stage 2 background prep runs (3 minutes). */
export const DEFAULT_PROACTIVE_PREP_TIMEOUT_MS = 180_000;

/** Minimum interval between manual `POST /proactive/run` triggers per user (5 minutes). */
export const DEFAULT_PROACTIVE_MANUAL_COOLDOWN_MS = 5 * 60_000;

/** `PROACTIVE_SWEEP_INTERVAL_MS` — how often the sweep looks for due accounts (`0` disables). */
export function readProactiveSweepIntervalMs(raw: string | undefined): number {
  const value = readInt('PROACTIVE_SWEEP_INTERVAL_MS', raw, DEFAULT_PROACTIVE_SWEEP_INTERVAL_MS);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `PROACTIVE_SWEEP_INTERVAL_MS must be an integer >= 0, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** `PROACTIVE_PREP_MAX_STEPS` — step ceiling for Stage 2 `runBackgroundPrep`. */
export function readProactivePrepMaxSteps(raw: string | undefined): number {
  const value = readInt('PROACTIVE_PREP_MAX_STEPS', raw, DEFAULT_PROACTIVE_PREP_MAX_STEPS);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `PROACTIVE_PREP_MAX_STEPS must be a whole number >= 1, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** `PROACTIVE_PREP_TIMEOUT_MS` — wall-clock timeout for Stage 2 `runBackgroundPrep`. */
export function readProactivePrepTimeoutMs(raw: string | undefined): number {
  const value = readInt('PROACTIVE_PREP_TIMEOUT_MS', raw, DEFAULT_PROACTIVE_PREP_TIMEOUT_MS);
  if (!Number.isSafeInteger(value) || value < 1_000) {
    throw new Error(
      `PROACTIVE_PREP_TIMEOUT_MS must be an integer >= 1000, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** `PROACTIVE_MANUAL_COOLDOWN_MS` — per-user cooldown for manual check-ins (`0` disables). */
export function readProactiveManualCooldownMs(raw: string | undefined): number {
  const value = readInt('PROACTIVE_MANUAL_COOLDOWN_MS', raw, DEFAULT_PROACTIVE_MANUAL_COOLDOWN_MS);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `PROACTIVE_MANUAL_COOLDOWN_MS must be an integer >= 0, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

function readInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a finite number, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}
