import {
  ReasoningEffortSchema,
  type ModelCapabilities,
  type ReasoningEffort,
} from '@crewaid/shared';
import type { BuiltTextAdapter } from './tanstack/text-adapter.js';

/**
 * How hard a reasoning model thinks, by what the call is for.
 *
 * A conversation turn, a coding task and a background summary want different
 * things from the same model: a summary nobody reads directly is wasted on a
 * long think, and a coding task that edits files is where thinking pays. Each
 * kind of turn has a default; a bot's own setting overrides it.
 */
export type TurnKind = 'standard' | 'coding' | 'utility';

export const DEFAULT_REASONING_EFFORT: Readonly<Record<TurnKind, ReasoningEffort>> = {
  standard: 'medium',
  coding: 'high',
  utility: 'low',
};

/**
 * Claude's thinking budget for each level. The Messages API takes a token
 * budget rather than a level; these are the budgets its documentation pairs
 * with light, moderate and deep thinking.
 */
const ANTHROPIC_THINKING_BUDGET: Readonly<Record<Exclude<ReasoningEffort, 'off'>, number>> = {
  low: 1_024,
  medium: 4_096,
  high: 16_384,
};

/** A stored override, or null when the column holds nothing this build knows. */
export function readReasoningEffort(raw: string | null | undefined): ReasoningEffort | null {
  const parsed = ReasoningEffortSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * The provider options for one call, or `undefined` to send none.
 *
 * Nothing is sent to a model that does not reason — a reasoning parameter is
 * an error on most of them — nor to a `custom` endpoint, whose server may not
 * know the field. `off` is only sent where a provider has a way to say it:
 * OpenRouter takes `enabled: false`; Claude is off unless thinking is
 * enabled; OpenAI models before gpt-5.1 refuse `none`, so OpenAI keeps its own
 * default instead.
 */
export function resolveReasoningOptions(
  model: { readonly kind: BuiltTextAdapter['kind']; readonly capabilities: ModelCapabilities },
  input: { readonly turnKind: TurnKind; readonly override?: ReasoningEffort | null | undefined },
): Record<string, unknown> | undefined {
  if (!model.capabilities.reasoning) return undefined;
  const effort = input.override ?? DEFAULT_REASONING_EFFORT[input.turnKind];
  switch (model.kind) {
    case 'anthropic':
      return effort === 'off'
        ? undefined
        : { thinking: { type: 'enabled', budget_tokens: ANTHROPIC_THINKING_BUDGET[effort] } };
    case 'openai':
      return effort === 'off' ? undefined : { reasoning: { effort } };
    case 'openrouter':
      return effort === 'off' ? { reasoning: { enabled: false } } : { reasoning: { effort } };
    case 'custom':
      return undefined;
  }
}

/**
 * The `chat()` option for one call: `{ modelOptions }` when there is
 * something to send, nothing otherwise, so a model that does not reason is
 * called exactly as before.
 */
export function reasoningModelOptions(
  model: { readonly kind: BuiltTextAdapter['kind']; readonly capabilities: ModelCapabilities },
  turnKind: TurnKind,
  override?: ReasoningEffort | null,
): { readonly modelOptions?: Record<string, unknown> } {
  const options = resolveReasoningOptions(model, { turnKind, override });
  return options === undefined ? {} : { modelOptions: options };
}
