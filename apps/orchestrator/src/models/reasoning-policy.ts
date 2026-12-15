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
  standard: 'low',
  coding: 'high',
  utility: 'off',
};

// OpenRouter rejects 'none' on this endpoint. Keep the exception narrow:
// a family prefix cannot establish a model's reasoning requirements.
export function openRouterRequiresReasoning(modelId?: string): boolean {
  return modelId === 'meta/muse-ember-1.1:free';
}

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

/** The `chat()` options that carry one call's reasoning effort. */
export type ReasoningChatOptions = {
  readonly modelOptions?: Record<string, unknown>;
  readonly reasoning?: {
    readonly level: Exclude<ReasoningEffort, 'off'>;
    readonly budgetTokens: number;
    readonly summary: boolean;
  };
};

/**
 * The `chat()` options for one call's reasoning, or none.
 *
 * Nothing is sent to a model that does not reason — a reasoning parameter is
 * an error on most of them — nor to a `custom` endpoint, whose server may not
 * know the field. `off` is only sent where a provider has a way to say it:
 * OpenRouter takes effort `none`; Claude is off unless thinking is enabled;
 * OpenAI models before gpt-5.1 refuse `none`, so OpenAI keeps its own default
 * instead.
 *
 * Claude goes through `chat({ reasoning })`: since TanStack AI 1.x its adapter
 * drops `modelOptions.thinking`. OpenAI and OpenRouter stay in `modelOptions`,
 * which their adapters still send as written. `chat({ reasoning })` would send
 * nothing for a model id missing from the adapter's own reasoning table, and
 * these are ids the user typed and marked as reasoning. OpenRouter's `off` is
 * effort `none` because its SDK strips any other field, `enabled` included.
 */
export function reasoningChatOptions(
  model: {
    readonly kind: BuiltTextAdapter['kind'];
    readonly capabilities: ModelCapabilities;
    readonly upstreamModelId?: string;
  },
  turnKind: TurnKind,
  override?: ReasoningEffort | null,
): ReasoningChatOptions {
  if (!model.capabilities.reasoning) return {};
  const effort = override ?? DEFAULT_REASONING_EFFORT[turnKind];
  switch (model.kind) {
    case 'anthropic':
      return effort === 'off'
        ? {}
        : {
            reasoning: {
              level: effort,
              // The adapter uses the budget on a model that takes one, and
              // adaptive thinking at this level on one that does not.
              budgetTokens: ANTHROPIC_THINKING_BUDGET[effort],
              // The transcript does not expose reasoning summaries.
              summary: false,
            },
          };
    case 'openai':
      return effort === 'off' ? {} : { modelOptions: { reasoning: { effort } } };
    case 'openrouter':
      return {
        modelOptions: {
          reasoning: {
            effort:
              effort !== 'off'
                ? effort
                : openRouterRequiresReasoning(model.upstreamModelId)
                  ? 'minimal'
                  : 'none',
          },
        },
      };
    case 'custom':
      return {};
  }
}
