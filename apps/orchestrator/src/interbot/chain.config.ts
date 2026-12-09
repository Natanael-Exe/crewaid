/**
 * The ceilings a chain of inter-bot messages runs under.
 *
 * Off by default (D-047): a team working for hours or days should not hit a
 * product-chosen wall mid-task. An identical message to the same teammate is
 * still refused across the chain (D-254), each bot's stall guard still ends
 * stuck loops, and the person can stop or wrap up a workflow at any time.
 *
 * - `CHAIN_MAX_HOPS` bounds cycles made of distinct messages when configured.
 * - `CHAIN_MAX_TOKENS` (input plus output counted once) starts a wrap-up
 *   rather than cutting the chain when configured, so work already running
 *   still reports back (D-254).
 * - `CHAIN_MAX_REPEAT_SENDS` caps distinct messages from one bot to the same
 *   teammate when configured.
 *
 * `0` or unset means no ceiling; any positive integer enables it.
 *
 * Read once at construction, and a malformed value throws there — the
 * `auth.guard.ts` pattern, for the reason `agent-loop.config.ts` gives: a
 * ceiling that silently reads as `NaN` compares false against every
 * measurement, so it looks configured and never fires.
 */

/**
 * "at `MAX_HOPS` (default 10) delivery is dropped".
 *
 * The specified number, kept because an operator who wants exactly the
 * specified behaviour needs something to copy.
 */
export const SPECIFIED_MAX_HOPS = 10;

/** Shipped off (D-047); set `CHAIN_MAX_HOPS` to a positive integer to cap hops. */
export const DEFAULT_MAX_HOPS = 0;

/**
 * Shared by every chain ceiling; `0` is a legal value and means "no ceiling".
 *
 * A separate reader from `agent-loop.config.ts`'s `readOptionalCeiling`
 * despite the identical shape, because the two families bound different
 * things and their messages have to say which: a turn's ceiling stops one
 * bot's work, a chain's stops a conversation between several. Sharing the
 * function would mean sharing the sentence.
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

/** `CHAIN_MAX_HOPS` — defaults to `0` (no ceiling); set a positive integer to enable. */
export function readMaxHops(raw: string | undefined): number {
  return readChainCeiling('CHAIN_MAX_HOPS', raw, 'hops', DEFAULT_MAX_HOPS);
}

/**
 * "Each `chainId` carries a token budget (default 200,000 across all
 * participants)."
 */
export const SPECIFIED_MAX_CHAIN_TOKENS = 200_000;

/** Shipped off (D-047); set `CHAIN_MAX_TOKENS` to a positive integer to cap chain tokens. */
export const DEFAULT_MAX_CHAIN_TOKENS = 0;

/** `CHAIN_MAX_TOKENS` — every token every participant spent on one chain. */
export function readMaxChainTokens(raw: string | undefined): number {
  return readChainCeiling('CHAIN_MAX_TOKENS', raw, 'tokens', DEFAULT_MAX_CHAIN_TOKENS);
}

/** The original per-pair message ceiling remains available as an operator setting. */
export const SPECIFIED_MAX_REPEAT_SENDS = 3;
export const DEFAULT_MAX_REPEAT_SENDS = 0;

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
 * difference is testability in the exact case that matters: a suite proving
 * that a limit FIRES at a given value, or that 0 turns it off, has to
 * configure one.
 * With an environment read per constructor that means mutating `process.env`
 * before a Nest context is built and hoping nothing else in the run reads it
 * first — which is a shared-state test, and the shared state is global.
 *
 * The factory still runs at module init, so a malformed value still fails at
 * boot rather than at the first delivery.
 */
export const CHAIN_LIMITS = 'CHAIN_LIMITS';
