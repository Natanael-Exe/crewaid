/**
 * The ceilings a chain of inter-bot messages runs under.
 *
 * On by default (D-250, amending D-047): the premise of an unattended team is
 * that nobody is watching, so a loop between bots has to stop on its own.
 *
 * - Hops (12) bound cycles made of distinct messages.
 * - Tokens (500,000, input plus output counted once) start a wrap-up rather
 *   than cutting the chain, so work already running still reports back
 *   (D-254).
 * - The per-pair limit ships off (D-254). An identical message to the same
 *   teammate is refused across the chain, which is the loop that limit was
 *   built to catch; counting distinct messages only stopped real delegation.
 *
 * An operator who wants no ceiling sets it to 0; unset restores the default.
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

/** D-250: the shipped hop ceiling across a chain; `CHAIN_MAX_HOPS=0` removes it. */
export const DEFAULT_MAX_HOPS = 12;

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

/** `CHAIN_MAX_HOPS` — defaults to `DEFAULT_MAX_HOPS` (12); 0 disables the ceiling. */
export function readMaxHops(raw: string | undefined): number {
  return readChainCeiling('CHAIN_MAX_HOPS', raw, 'hops', DEFAULT_MAX_HOPS);
}

/**
 * "Each `chainId` carries a token budget (default 200,000 across all
 * participants)."
 */
export const SPECIFIED_MAX_CHAIN_TOKENS = 200_000;

/** D-250: safe default token ceiling across all participants in one chain; 0 disables it. */
export const DEFAULT_MAX_CHAIN_TOKENS = 500_000;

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
