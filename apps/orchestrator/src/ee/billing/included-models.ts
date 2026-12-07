/**
 * The models a hosted plan includes, served through Crewaid's own
 * OpenRouter key and charged to the plan's allowance.
 *
 * Launch exposes a single logical entry (`crewaid/default`, labeled "Crewaid")
 * so clients never couple to a vendor model name and the server can swap
 * upstream models via config (`CREWAID_INCLUDED_MODEL` / `CREWAID_UTILITY_MODEL`)
 * without migrating user bots. Default upstream models need rows in
 * `ai-telemetry.ts`'s price table — `included-models.test.ts` fails without one
 * — because that is the charge when a call reports no cost.
 */
export type IncludedModel = {
  readonly upstreamModelId: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly tools: boolean;
  readonly vision: boolean;
  readonly reasoning: boolean;
};

/** The logical DB/wire ID for the single hidden built-in model. */
export const CREWAID_DEFAULT_MODEL_ID = 'crewaid/default';

/** Default OpenRouter model serving the hidden built-in Crewaid model. */
export const DEFAULT_INCLUDED_UPSTREAM_MODEL = 'openai/gpt-6.1-terra';

/** Default OpenRouter model serving hidden background utility calls. */
export const DEFAULT_UTILITY_UPSTREAM_MODEL = 'openai/gpt-6-luna';

export const INCLUDED_MODEL_LIST: readonly IncludedModel[] = [
  {
    upstreamModelId: CREWAID_DEFAULT_MODEL_ID,
    label: 'Crewaid',
    contextWindow: 1_050_000,
    tools: true,
    vision: true,
    reasoning: true,
  },
];

/** What a new account's bots run until its owner chooses otherwise. */
export const DEFAULT_INCLUDED_MODEL = CREWAID_DEFAULT_MODEL_ID;

/** The connection's name in Settings → Models and the picker. */
export const INCLUDED_CONNECTION_NAME = 'Crewaid';
