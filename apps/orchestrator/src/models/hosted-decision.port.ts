/**
 * The hosted service's own decision model (e.g. `typesafe/jev-1.16`) and
 * OpenRouter key, provided by `BillingModule` / `WorkerBillingModule` only on
 * a cloud server when `CREWAID_DECISION_MODEL` and `CREWAID_OPENROUTER_API_KEY`
 * are configured.
 *
 * Kept unbilled against user allowances because System One decision calls are
 * a platform-level routing layer costing fractions of a cent per thousand
 * turns. Absent in self-hosted builds, where users configure their own decision
 * model and OpenRouter key in Settings.
 */
export interface HostedDecisionModel {
  readonly model: string;
  readonly apiKey: string;
}

export const HOSTED_DECISION_MODEL = Symbol('HOSTED_DECISION_MODEL');
