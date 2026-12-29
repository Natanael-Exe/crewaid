import { Logger } from '@nestjs/common';
import {
  ReasoningEffortSchema,
  UpstreamModelIdSchema,
  type Edition,
  type ReasoningEffort,
} from '@crewaid/shared';
import type { VoiceProviderId } from '../../models/voice/voice-provider.js';
import {
  DEFAULT_INCLUDED_UPSTREAM_MODEL,
  DEFAULT_UTILITY_UPSTREAM_MODEL,
} from './included-models.js';

/** What a billing server needs from its environment. */
export type BillingConfig = {
  readonly secretKey: string;
  readonly webhookSecret: string;
  readonly prices: {
    readonly starter: string;
    readonly pro: string;
  };
  /** Stripe Tax on checkouts. Off until the account's tax registrations are set up in Stripe. */
  readonly automaticTax: boolean;
  /**
   * Where Stripe sends the browser back to after Checkout or the portal: a
   * page that says to return to the app. Not an orchestrator route, because it
   * is opened by a browser with no session and every route here needs one.
   */
  readonly returnUrl: string;
  /**
   * Crewaid's own OpenRouter key, which the included models run on.
   * Optional: without it, plans bill computer time and every account brings
   * its own model keys. Never read anywhere but the included-models service.
   */
  readonly openrouterKey: string | null;
  /** OpenRouter model backing the hidden built-in Crewaid model. */
  readonly includedModel: string;
  /** Optional inline `:<effort>` override parsed from `CREWAID_INCLUDED_MODEL`. */
  readonly includedReasoningEffort: ReasoningEffort | null;
  /** OpenRouter model backing hidden background utility calls (compaction, distillation). */
  readonly utilityModel: string;
  /** Optional inline `:<effort>` override parsed from `CREWAID_UTILITY_MODEL`. */
  readonly utilityReasoningEffort: ReasoningEffort | null;
  /**
   * Crewaid's own ElevenLabs key, which dictation, voice messages and
   * spoken replies run on when speech is on ElevenLabs, metered like the
   * included models. Optional: without it every account brings its own key.
   */
  readonly elevenlabsKey: string | null;
  /**
   * The ElevenLabs agent that is the voice on a call. Calls on ElevenLabs
   * exist only with it and the key above; an agent with no key refuses to boot.
   */
  readonly elevenlabsAgentId: string | null;
  /**
   * Crewaid's own Fish Audio key, which dictation, voice messages and spoken
   * replies run on when speech is on Fish, metered like the included models.
   * Optional: without it every account brings its own key.
   */
  readonly fishKey: string | null;
  /**
   * The Fish Audio agent that is the voice on a call. Calls on Fish exist
   * only with it and the key above; an agent with no key refuses to boot.
   */
  readonly fishAgentId: string | null;
  /**
   * Crewaid's own Exa API key for hosted web search and page reading, metered
   * against each plan's monthly web-search allowance. Optional: without it
   * every account brings its own Exa key under Settings -> Connections.
   */
  readonly exaKey: string | null;
};

export type WorkerBillingConfig = Pick<
  BillingConfig,
  | 'openrouterKey'
  | 'includedModel'
  | 'includedReasoningEffort'
  | 'utilityModel'
  | 'utilityReasoningEffort'
  | 'elevenlabsKey'
  | 'fishKey'
  | 'exaKey'
>;

const DEFAULT_RETURN_URL = 'https://crewaid.io/billing/done';

const PRICE_VARS = {
  starter: 'STRIPE_PRICE_STARTER',
  pro: 'STRIPE_PRICE_PRO',
} as const;

type ConfiguredModel = {
  readonly model: string;
  readonly reasoningEffort: ReasoningEffort | null;
};

function readConfiguredModel(
  value: (name: string) => string,
  envVar: string,
  fallback: string,
): ConfiguredModel {
  const raw = value(envVar);
  if (raw === '') return { model: fallback, reasoningEffort: null };

  let model = raw;
  let reasoningEffort: ReasoningEffort | null = null;
  const lastColon = raw.lastIndexOf(':');
  if (lastColon !== -1) {
    const suffix = raw.slice(lastColon + 1);
    const parsedEffort = ReasoningEffortSchema.safeParse(suffix);
    if (parsedEffort.success) {
      model = raw.slice(0, lastColon);
      reasoningEffort = parsedEffort.data;
    }
  }

  const parsed = UpstreamModelIdSchema.safeParse(model);
  if (!parsed.success) {
    throw new Error(`${envVar} is not a valid model id: ${JSON.stringify(raw)}`);
  }
  return { model: parsed.data, reasoningEffort };
}

function meteringConfig(value: (name: string) => string): WorkerBillingConfig {
  const included = readConfiguredModel(
    value,
    'CREWAID_INCLUDED_MODEL',
    DEFAULT_INCLUDED_UPSTREAM_MODEL,
  );
  const utility = readConfiguredModel(
    value,
    'CREWAID_UTILITY_MODEL',
    DEFAULT_UTILITY_UPSTREAM_MODEL,
  );
  return {
    openrouterKey: value('CREWAID_OPENROUTER_API_KEY') || null,
    includedModel: included.model,
    includedReasoningEffort: included.reasoningEffort,
    utilityModel: utility.model,
    utilityReasoningEffort: utility.reasoningEffort,
    elevenlabsKey: value('CREWAID_ELEVENLABS_API_KEY') || null,
    fishKey: value('CREWAID_FISH_API_KEY') || null,
    exaKey: value('CREWAID_EXA_API_KEY') || null,
  };
}

/** Workers enforce persisted entitlements without reading payment or call-agent credentials. */
export function readWorkerBillingConfig(
  edition: Edition,
  env: Readonly<Record<string, string | undefined>>,
): WorkerBillingConfig | null {
  if (edition !== 'cloud') return null;
  return meteringConfig((name) => (env[name] ?? '').trim());
}

function readAgentId(
  key: string | null,
  value: (name: string) => string,
  keyVar: string,
  agentIdVar: string,
): string | null {
  const agentId = value(agentIdVar) || null;
  if (agentId !== null && key === null) {
    throw new Error(
      `${agentIdVar} is set, so calls are on and ${keyVar} is required (see infra/compose/.env.example)`,
    );
  }
  return agentId;
}

/**
 * Whether this server bills, read once at boot.
 *
 * Production cloud requires Stripe. Cloud development can run with billing
 * disabled and unlimited accounts. Self-hosted instances have no billing.
 *
 * Once the key is present the rest is required: a billing server that cannot
 * verify a webhook or name a price would take money it cannot account for, so
 * a half-configured one refuses to boot rather than failing at first checkout.
 */
export function readBillingConfig(
  edition: Edition,
  env: Readonly<Record<string, string | undefined>>,
): BillingConfig | null {
  const value = (name: string): string => (env[name] ?? '').trim();
  if (edition !== 'cloud') return null;

  const secretKey = value('STRIPE_SECRET_KEY');
  if (secretKey === '') {
    if (value('NODE_ENV') === 'production') {
      throw new Error('STRIPE_SECRET_KEY is required for a production cloud server');
    }
    new Logger('Billing').warn(
      'STRIPE_SECRET_KEY is not set: billing is off and every account is unlimited',
    );
    return null;
  }

  const missing = ['STRIPE_WEBHOOK_SECRET', ...Object.values(PRICE_VARS)].filter(
    (name) => value(name) === '',
  );
  if (missing.length > 0) {
    throw new Error(
      `STRIPE_SECRET_KEY is set, so billing is on and ${missing.join(', ')} ` +
        `${missing.length === 1 ? 'is' : 'are'} required (see infra/compose/.env.example)`,
    );
  }

  const metering = meteringConfig(value);
  return {
    secretKey,
    webhookSecret: value('STRIPE_WEBHOOK_SECRET'),
    prices: {
      starter: value(PRICE_VARS.starter),
      pro: value(PRICE_VARS.pro),
    },
    automaticTax: value('STRIPE_AUTOMATIC_TAX') === 'true',
    returnUrl: value('BILLING_RETURN_URL') || DEFAULT_RETURN_URL,
    ...metering,
    elevenlabsAgentId: readAgentId(
      metering.elevenlabsKey,
      value,
      'CREWAID_ELEVENLABS_API_KEY',
      'CREWAID_ELEVENLABS_AGENT_ID',
    ),
    fishAgentId: readAgentId(
      metering.fishKey,
      value,
      'CREWAID_FISH_API_KEY',
      'CREWAID_FISH_AGENT_ID',
    ),
  };
}

/** Crewaid's own key for the active speech provider, or null when unconfigured. */
export function hostedSpeechKey(
  config: WorkerBillingConfig,
  speech: VoiceProviderId,
): string | null {
  return { elevenlabs: config.elevenlabsKey, fish: config.fishKey }[speech];
}

/** Crewaid's own key and agent for the active call provider, or null when either is absent. */
export function hostedCallAgent(
  config: BillingConfig,
  calls: VoiceProviderId,
): { key: string; agentId: string } | null {
  const key = hostedSpeechKey(config, calls);
  const agentId = { elevenlabs: config.elevenlabsAgentId, fish: config.fishAgentId }[calls];
  return key !== null && agentId !== null ? { key, agentId } : null;
}

let processConfig: { readonly value: BillingConfig | null } | undefined;

/**
 * This process's billing config, read from its environment once.
 *
 * The auth instance and `CloudAppModule` both need the answer at import time, and
 * reading twice would say "billing is off" twice at every boot.
 */
export function processBillingConfig(edition: Edition): BillingConfig | null {
  processConfig ??= { value: readBillingConfig(edition, process.env) };
  return processConfig.value;
}
