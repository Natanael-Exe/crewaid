/**
 * The ceilings a chain of inter-bot messages runs under.
 *
 * D-250 amends D-047 to ship safe non-zero defaults (`12` hops, `3` repeats
 * per pair, `500_000` tokens across all participants) so runaway ping-pong
 * loops stop automatically out of the box. Setting any ceiling explicitly to
 * `0` still disables that wall for operators who want unbounded runs.
 *
 * Read once at construction, and a malformed value throws there — a ceiling
 * that silently reads as `NaN` compares false against every measurement, so
 * it looks configured and never fires.
 */

/** Historical §6/M7 reference value. */
export const SPECIFIED_MAX_HOPS = 10;

/** D-250: safe default hop ceiling across a chain; set `CHAIN_MAX_HOPS=0` to disable. */
export const DEFAULT_MAX_HOPS = 12;

/**
 * Shared by every chain ceiling; `0` is a legal value and means "no ceiling".
 */
function readChainCeiling(
  key: string,
  raw: string | undefined,
  unit: string,
  defaultValue: number,
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      `${key} must be a whole number of ${unit} >= 0 (0 means no ceiling), ` +
        `got ${JSON.stringify(raw)}. A ceiling that parses as NaN compares false against ` +
        'every measurement, so it would look configured and never fire.',
    );
  }
  return parsed;
}

/** `CHAIN_MAX_HOPS` — defaults to `DEFAULT_MAX_HOPS` (12); 0 disables the ceiling. */
export function readMaxHops(raw: string | undefined): number {
  return readChainCeiling('CHAIN_MAX_HOPS', raw, 'hops', DEFAULT_MAX_HOPS);
}

/** Historical §6/M7 reference value. */
export const SPECIFIED_MAX_CHAIN_TOKENS = 200_000;

/** D-250: safe default token ceiling across all participants in one chain; 0 disables it. */
export const DEFAULT_MAX_CHAIN_TOKENS = 500_000;

/** `CHAIN_MAX_TOKENS` — every token every participant spent on one chain. */
export function readMaxChainTokens(raw: string | undefined): number {
  return readChainCeiling('CHAIN_MAX_TOKENS', raw, 'tokens', DEFAULT_MAX_CHAIN_TOKENS);
}

/** Historical §6/M7 reference value. */
export const SPECIFIED_MAX_REPEAT_SENDS = 3;

/** D-250: safe default per-pair send ceiling within one chain; 0 disables it. */
export const DEFAULT_MAX_REPEAT_SENDS = 3;

/** `CHAIN_MAX_REPEAT_SENDS` — messages from one bot to one peer, per chain. */
export function readMaxRepeatSends(raw: string | undefined): number {
  return readChainCeiling('CHAIN_MAX_REPEAT_SENDS', raw, 'messages', DEFAULT_MAX_REPEAT_SENDS);
}

/** Every chain ceiling this deployment runs under, resolved once. */
export type ChainLimits = {
  /** 0 means a chain is never stopped for being long. */
  readonly maxHops: number;
  /** 0 means a chain is never stopped for being expensive. */
  readonly maxTokens: number;
  /** 0 means one bot may message another as often as the chain allows. */
  readonly maxRepeatSends: number;
};

export function readChainLimits(env: NodeJS.ProcessEnv = process.env): ChainLimits {
  return {
    maxHops: readMaxHops(env['CHAIN_MAX_HOPS']),
    maxTokens: readMaxChainTokens(env['CHAIN_MAX_TOKENS']),
    maxRepeatSends: readMaxRepeatSends(env['CHAIN_MAX_REPEAT_SENDS']),
  };
}

/**
 * The DI token the resolved limits are provided under.
 *
 * Injected rather than read from `process.env` in each constructor, and the
 * difference is testability in the exact case that matters: D-047 ships every
 * ceiling OFF, so a suite proving that a limit FIRES has to configure one.
 * With an environment read per constructor that means mutating `process.env`
 * before a Nest context is built and hoping nothing else in the run reads it
 * first — which is a shared-state test, and the shared state is global.
 *
 * The factory still runs at module init, so a malformed value still fails at
 * boot rather than at the first delivery.
 */
export const CHAIN_LIMITS = 'CHAIN_LIMITS';
