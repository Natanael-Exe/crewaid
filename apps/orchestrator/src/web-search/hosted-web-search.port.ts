/**
 * The hosted service's own web-search API key and monthly allowance meter.
 *
 * Provided by `ee/billing/` (`meteringProviders()`) only when
 * `CREWAID_EXA_API_KEY` is configured on a Cloud server. When absent
 * (self-hosted, or Cloud without a hosted key), each user supplies their own
 * Exa key under Settings → Connections and calls run unmetered.
 */

export type WebSearchUsageKind = 'search' | 'fetch';

export type WebSearchAllowanceReason = 'no_plan' | 'exhausted';

export interface HostedWebSearch {
  readonly apiKey: string;
  /**
   * Whether hosted web search is enabled for this user's current plan state
   * (true for active plans with a non-zero or unlimited web-search allowance,
   * including plans at 100% spend so tool calls can return a clear exhaustion
   * recovery message; false for `plan === 'none'` / `past_due`).
   */
  isAvailable(userId: string): Promise<boolean>;
  /**
   * Reserve `estimateMicroUsd` against this user's monthly web-search
   * allowance, execute `run`, then settle to `costMicroUsd` (or `0` if `run`
   * throws). Rejects with `WebSearchAllowanceExhaustedError` before calling
   * `run` when no active plan is in force or the period's allowance is spent.
   */
  meter<T>(
    userId: string,
    kind: WebSearchUsageKind,
    estimateMicroUsd: number,
    run: () => Promise<{ readonly value: T; readonly costMicroUsd: number }>,
  ): Promise<T>;
}

export const HOSTED_WEB_SEARCH = Symbol('HOSTED_WEB_SEARCH');

/** The user has no active plan for hosted search, or this period's allowance is spent. */
export class WebSearchAllowanceExhaustedError extends Error {
  constructor(readonly reason: WebSearchAllowanceReason) {
    super(
      reason === 'no_plan'
        ? 'hosted web search unavailable: no active plan'
        : 'hosted web search allowance exhausted',
    );
    this.name = 'WebSearchAllowanceExhaustedError';
  }
}
