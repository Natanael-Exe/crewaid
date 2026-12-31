import {
  REASONING_EFFORT_ORDER,
  ReasoningEffortSchema,
  type ModelCapabilities,
  type ReasoningEffort,
} from '@crewaid/shared';
import type { BuiltTextAdapter } from './tanstack/text-adapter.js';

/**
 * How hard a reasoning model thinks, by what the call is for.
 *
 * Medium gives everyday chat more room to reason through a request, at the
 * cost of potentially using more tokens and taking longer to start a reply.
 * Coding gets more time to plan edits. Background summaries skip reasoning
 * where possible. A bot's own setting overrides these defaults.
 */
export type TurnKind = 'standard' | 'coding' | 'utility';

export const DEFAULT_REASONING_EFFORT: Readonly<Record<TurnKind, ReasoningEffort>> = {
  standard: 'medium',
  coding: 'high',
  utility: 'off',
};

/**
 * Per-model reasoning bounds supplied from provider metadata or user config.
 * When `supportedEfforts` is empty or omitted, clamping only enforces
 * `mandatory` (preventing `'off'`).
 */
export type ReasoningConstraints = {
  readonly mandatory?: boolean | undefined;
  readonly supportedEfforts?: readonly ReasoningEffort[] | undefined;
};

/**
 * Clamp a requested reasoning effort to what a model accepts.
 *
 * When `'off'` is disallowed, pick the lowest-ranked supported effort.
 * Otherwise pick the nearest lower-ranked supported effort, falling back to
 * the lowest supported effort when nothing lower exists.
 */
export function resolveEffectiveEffort(
  requested: ReasoningEffort,
  constraints?: ReasoningConstraints,
): ReasoningEffort {
  if (constraints === undefined) return requested;

  const mandatory = constraints.mandatory === true;
  const supported = constraints.supportedEfforts;
  if (supported === undefined || supported.length === 0) {
    return mandatory && requested === 'off' ? 'minimal' : requested;
  }

  const supportedSet = new Set<ReasoningEffort>(supported);
  const allowed = REASONING_EFFORT_ORDER.filter(
    (effort) => supportedSet.has(effort) && !(mandatory && effort === 'off'),
  );
  const lowest = allowed[0];
  if (lowest === undefined) {
    return mandatory && requested === 'off' ? 'minimal' : requested;
  }
  if (allowed.includes(requested)) return requested;
  if (requested === 'off') return lowest;

  const requestedIndex = REASONING_EFFORT_ORDER.indexOf(requested);
  let nearestLower: ReasoningEffort | undefined;
  for (const candidate of allowed) {
    if (REASONING_EFFORT_ORDER.indexOf(candidate) < requestedIndex) {
      nearestLower = candidate;
    }
  }
  return nearestLower ?? lowest;
}

/**
 * Claude's thinking budget for each level. The Messages API takes a token
 * budget rather than a level on budget models; `minimal` shares `low`, and
 * `xhigh`/`max` share the expanded top budget.
 */
const ANTHROPIC_THINKING_BUDGET: Readonly<Record<Exclude<ReasoningEffort, 'off'>, number>> = {
  minimal: 1_024,
  low: 1_024,
  medium: 4_096,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
};

/** Maps expanded efforts onto the `low | medium | high` levels sent to Anthropic and OpenAI. */
const STANDARD_REASONING_LEVEL: Readonly<
  Record<Exclude<ReasoningEffort, 'off'>, 'low' | 'medium' | 'high'>
> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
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
    readonly level: 'low' | 'medium' | 'high';
    readonly budgetTokens: number;
    readonly summary: boolean;
  };
};

/**
 * The `chat()` options for one call's reasoning, or none.
 *
 * Nothing is sent to a model that does not reason — a reasoning parameter is
 * an error on most of them — nor to a `custom` endpoint without declared
 * `supportedEfforts`, whose server may not know the field. `off` is only sent
 * where a provider has a way to say it: OpenRouter takes `reasoning.effort:
 * 'none'`, and custom endpoints with declared `supportedEfforts` take
 * `reasoning_effort: 'none'` when `'off'` is allowed; Claude is off unless
 * thinking is enabled; OpenAI models before gpt-5.1 refuse `none`, so OpenAI
 * keeps its own default instead and clamps `minimal` to `low` and `xhigh`/`max`
 * to `high`.
 *
 * On included models, `forcedReasoningEffort` overrides both user and
 * internal overrides; without one, user overrides (`overrideSource: 'user'`,
 * the default) fall back to `DEFAULT_REASONING_EFFORT[turnKind]`, while
 * internal overrides (`overrideSource: 'internal'`) are honored. The resulting
 * effort is clamped with `resolveEffectiveEffort`.
 *
 * Claude goes through `chat({ reasoning })`: since TanStack AI 1.x its adapter
 * drops `modelOptions.thinking`. OpenAI, OpenRouter, and custom endpoints stay
 * in `modelOptions`, which their adapters send as written. OpenRouter's `off`
 * is effort `none` because its SDK strips any other field, `enabled` included.
 */
export function reasoningChatOptions(
  model: {
    readonly kind: BuiltTextAdapter['kind'];
    readonly capabilities: ModelCapabilities;
    readonly included?: boolean | undefined;
    readonly forcedReasoningEffort?: ReasoningEffort | null | undefined;
    readonly reasoningConstraints?: ReasoningConstraints | undefined;
  },
  turnKind: TurnKind,
  override?: ReasoningEffort | null,
  options?: { readonly overrideSource?: 'user' | 'internal' | undefined },
): ReasoningChatOptions {
  if (!model.capabilities.reasoning) return {};

  const overrideSource = options?.overrideSource ?? 'user';
  const requested: ReasoningEffort =
    model.included === true
      ? model.forcedReasoningEffort !== undefined && model.forcedReasoningEffort !== null
        ? model.forcedReasoningEffort
        : overrideSource === 'internal'
          ? (override ?? DEFAULT_REASONING_EFFORT[turnKind])
          : DEFAULT_REASONING_EFFORT[turnKind]
      : (override ?? DEFAULT_REASONING_EFFORT[turnKind]);

  const effective = resolveEffectiveEffort(requested, model.reasoningConstraints);

  switch (model.kind) {
    case 'anthropic':
      return effective === 'off'
        ? {}
        : {
            reasoning: {
              level: STANDARD_REASONING_LEVEL[effective],
              // The adapter uses the budget on a model that takes one, and
              // adaptive thinking at this level on one that does not.
              budgetTokens: ANTHROPIC_THINKING_BUDGET[effective],
              // The transcript does not expose reasoning summaries.
              summary: false,
            },
          };
    case 'openai': {
      if (effective === 'off') return {};
      return { modelOptions: { reasoning: { effort: STANDARD_REASONING_LEVEL[effective] } } };
    }
    case 'openrouter':
      return {
        modelOptions: {
          reasoning: {
            effort: effective === 'off' ? 'none' : effective,
          },
        },
      };
    case 'custom': {
      const supportedEfforts = model.reasoningConstraints?.supportedEfforts;
      if (supportedEfforts === undefined || supportedEfforts.length === 0) return {};
      return {
        modelOptions: {
          reasoning_effort: effective === 'off' ? 'none' : effective,
        },
      };
    }
  }
}

const QUICK_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(['off', 'minimal', 'low']);

/**
 * The `chat()` options for a short reply that must start within seconds, or
 * undefined when this model cannot answer without long thinking: an operator
 * pinned a higher effort, or the model supports nothing lower. OpenAI is asked
 * for its lowest level because `off` there sends nothing, which leaves the
 * model at its own default.
 */
export function quickReplyReasoningOptions(
  model: Parameters<typeof reasoningChatOptions>[0],
): ReasoningChatOptions | undefined {
  if (!model.capabilities.reasoning) return {};
  const requested: ReasoningEffort = model.kind === 'openai' ? 'minimal' : 'off';
  const pinned = model.included === true ? model.forcedReasoningEffort : undefined;
  const effective = resolveEffectiveEffort(pinned ?? requested, model.reasoningConstraints);
  if (!QUICK_EFFORTS.has(effective)) return undefined;
  return reasoningChatOptions(model, 'utility', requested, { overrideSource: 'internal' });
}
