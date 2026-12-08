import { fromSpecTokenUsage, type SpecTokenUsage, type TokenUsage } from '@tanstack/ai';

/**
 * A TanStack adapter's usage in the counters Crewaid bills and
 * reports: input is ALL input, with the cached read and the cache
 * write as parts of it, never instead of it.
 *
 * Since TanStack AI 1.x every adapter already reports `promptTokens` that way.
 * OpenAI-compatible APIs count a cached read inside `prompt_tokens`, and the
 * Anthropic adapter adds the cache read and write to Anthropic's
 * `input_tokens`, which counts only the fresh part. Adding them again here
 * would bill a cached Anthropic conversation's cache twice: a call with 100
 * fresh, 200 written and 300 read is 600 input tokens, not 1,100.
 */
export type NormalizedUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
};

/**
 * `null` when the provider reported no usage at all. Unknown is not zero: a
 * zero would price the call as free, and the reservation it settles
 * would release money that was spent.
 */
export function normalizeUsage(
  reported: TokenUsage | ReadonlyArray<SpecTokenUsage> | undefined,
): NormalizedUsage | null {
  // A run event carries the library's figure on the server, or the AG-UI
  // spec's `usage[]` once it has crossed a wire; both read the same way.
  const usage =
    reported !== undefined && isSpecUsage(reported) ? fromSpecTokenUsage(reported) : reported;
  if (usage === undefined) return null;
  const cached = usage.promptTokensDetails?.cachedTokens ?? 0;
  const written = usage.promptTokensDetails?.cacheWriteTokens ?? 0;
  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    cachedInputTokens: cached,
    cacheCreationTokens: written,
  };
}

export function isSpecUsage(
  usage: TokenUsage | ReadonlyArray<SpecTokenUsage>,
): usage is ReadonlyArray<SpecTokenUsage> {
  return Array.isArray(usage);
}
