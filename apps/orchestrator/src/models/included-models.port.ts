import type { AnyTextAdapter } from '@tanstack/ai';
import type { ReasoningEffort } from '@crewaid/shared';
import type { ReasoningConstraints } from './reasoning-policy.js';
import { ModelSetupError } from './model-setup-error.js';

/**
 * The models a hosted plan includes, as the model layer sees them.
 *
 * Registered under `INCLUDED_MODELS` by the billing module on a cloud server
 * that bills and has Crewaid's own OpenRouter key; absent everywhere else, so
 * the model layer carries no notion of a plan and a self-hosted server never
 * has a model it does not pay for itself.
 */
/** A resolved included model adapter alongside the real upstream model id. */
export type IncludedTextResolution = {
  readonly adapter: AnyTextAdapter;
  readonly upstreamModelId: string;
  readonly kind?: 'openrouter' | 'custom';
  readonly vision?: boolean;
  readonly reasoning?: boolean;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly reasoningConstraints?: ReasoningConstraints;
};

export interface IncludedModels {
  /**
   * Make sure this account has its `crewaid` connection and the current list
   * of included models, and a default if it has no other way to answer. Cheap
   * when nothing is missing; called before anything lists models.
   */
  ensureFor(userId: string): Promise<void>;
  /**
   * A text adapter for one included model, charged to this account's
   * allowance call by call: every chat, structured-output and
   * structured-stream call reserves before it runs and settles once after.
   * Maps logical included model IDs to their configured upstream model and
   * throws `ModelAllowanceExhaustedError` when the allowance is already spent.
   */
  textAdapter(userId: string, modelId: string): Promise<IncludedTextResolution>;
  /**
   * A text adapter for hidden background utility calls (compaction summaries,
   * memory distillation) metered against the same allowance without exposing a
   * second visible model in the user's picker.
   */
  utilityAdapter?(userId: string): Promise<IncludedTextResolution>;
}

export const INCLUDED_MODELS = Symbol('INCLUDED_MODELS');

/**
 * The plan's included model use for this period is spent.
 *
 * Thrown before a call is made, never after one — a call already under way
 * finishes and is charged, so a turn is not cut off mid-sentence, and the next
 * call is the one refused. Normalised to `ALLOWANCE_EXHAUSTED`, whose message
 * names both ways forward: the user's own key, or a larger plan.
 */
export class ModelAllowanceExhaustedError extends Error {
  readonly code = 'ALLOWANCE_EXHAUSTED' as const;
  constructor() {
    super('The included model allowance for this billing period is used up.');
    this.name = 'ModelAllowanceExhaustedError';
  }
}

/** The included models need a server that bills; this one does not, or no longer does. */
export class IncludedModelsUnavailableError extends ModelSetupError {
  readonly code = 'MODEL_NEEDS_CREDENTIAL' as const;
  constructor() {
    super({ key: 'includedModelsUnavailable' });
    this.name = 'IncludedModelsUnavailableError';
  }
}
