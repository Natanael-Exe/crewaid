/**
 * The ceilings a chain of inter-bot messages runs under.
 *
 * Why they are on by default again (D-250, amending D-047)
 *
 * D-047 shipped every ceiling off: "the product's job is to make spend and
 * runaway loops visible and bounded by the OPERATOR, not to pick the bound for
 * them." Ten hops is roughly five round trips — a PM delegating to a developer
 * and a reviewer exhausts it before lunch — so the numbers §6/M7 writes down
 * stayed written down here, as values an operator could copy.
 *
 * D-047 also recorded the argument against: "the operator can stop it"
 * assumes the operator is watching, and the premise of an unattended team is
 * that they are not. D-250 takes that side, so a loop between bots stops on
 * its own: 12 hops, above the specified 10 so ordinary delegation does not
 * reach it; 3 sends from one bot to one peer, as specified; 500,000 tokens,
 * above the specified 200,000. An operator who wants no wall sets one to 0.
 * The accounting is unchanged, every stop is logged under its `chainId`, and
 * a chain that ends still says why in both transcripts.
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

/**
 * "A bot may not send more than 3 messages to the same bot within one
 * chain."
 *
 * D-047 turned this off for being "a PM that may speak to its developer three
 * times, ever". The COUNTER is the valuable part — a bot sending the same peer
 * the same thing in a loop is the signal this rule was built to catch — and
 * since D-250 the sender's model is told when it fires, so it can finish the
 * work itself or tell the user instead of trying again.
 */
export const SPECIFIED_MAX_REPEAT_SENDS = 3;

/** D-250: the shipped per-pair send ceiling within one chain; 0 removes it. */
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
