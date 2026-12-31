import {
  boolean as decideBoolean,
  choice as decideChoice,
  decide,
  type EvaluateAdapter,
  type WireQuestion,
} from '@tanstack/ai';
import {
  createOpenRouterDecider,
  type OpenRouterEvaluateProviderOptions,
} from '@tanstack/ai-openrouter';

/** Seam-owned question types so services outside `models/` stay decoupled from `@tanstack/ai` (D-160). */
export type DecisionChoiceQuestion = {
  readonly kind: 'choice';
  readonly instructions: string;
  readonly options: Readonly<Record<string, string | null>>;
};

export type DecisionBooleanQuestion = {
  readonly kind: 'boolean';
  readonly instructions: string;
  readonly criteria?: { readonly true?: string; readonly false?: string };
};

export type DecisionQuestion = DecisionChoiceQuestion | DecisionBooleanQuestion;

export type DecisionChoiceAnswer<TValue extends string = string> = {
  readonly type: 'choice';
  readonly value: TValue;
  readonly probability: number;
  readonly confidence: number;
  readonly probabilities: Readonly<Record<TValue, number>>;
};

export type DecisionBooleanAnswer = {
  readonly type: 'boolean';
  readonly value: boolean;
  readonly probability: number;
};

export type DecisionAnswer = DecisionChoiceAnswer | DecisionBooleanAnswer;

export type DecisionState = Readonly<Record<string, unknown>>;

export type DecisionCallInput = {
  readonly model: string;
  readonly apiKey: string;
  readonly state: DecisionState;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly timeoutMs: number;
  readonly abortSignal: AbortSignal;
};

type WireNoulQuestion = Extract<WireQuestion, { type: 'noul' }>;

function toWireNoul(q: DecisionBooleanQuestion): WireNoulQuestion {
  const built =
    q.criteria === undefined
      ? decideBoolean({ instructions: q.instructions })
      : decideBoolean({ instructions: q.instructions, criteria: q.criteria });
  return built.criteria === undefined
    ? { type: built.type, instructions: built.instructions }
    : { type: built.type, instructions: built.instructions, criteria: built.criteria };
}

function toWireQuestions(
  questions: Readonly<Record<string, DecisionQuestion>>,
): Record<string, WireQuestion> {
  const wire: Record<string, WireQuestion> = {};
  for (const [key, q] of Object.entries(questions)) {
    if (q.kind === 'choice') {
      wire[key] = decideChoice({
        instructions: q.instructions,
        options: { ...q.options },
      });
    } else {
      wire[key] = toWireNoul(q);
    }
  }
  return wire;
}

/**
 * Adapts `createOpenRouterDecider` so optional `id`/`provider` keys on the
 * returned `EvaluateAdapterResult` are omitted when undefined, satisfying
 * `exactOptionalPropertyTypes: true` without casts.
 */
function createStrictOpenRouterDecider(
  model: string,
  apiKey: string,
): EvaluateAdapter<string, OpenRouterEvaluateProviderOptions> {
  const raw = createOpenRouterDecider(model, apiKey, { xTitle: 'Crewaid' });
  return {
    kind: raw.kind,
    name: raw.name,
    model: raw.model,
    ...(raw.defaultModelOptions === undefined
      ? {}
      : { defaultModelOptions: raw.defaultModelOptions }),
    '~types': raw['~types'],
    evaluate: async (options) => {
      const res = await raw.evaluate(options);
      return {
        model: res.model,
        answers: res.answers,
        usage: res.usage,
        ...(res.id === undefined ? {} : { id: res.id }),
        ...(res.provider === undefined ? {} : { provider: res.provider }),
      };
    },
  };
}

/**
 * Evaluates a parallel set of typed questions against shared state in a single
 * forward pass through OpenRouter's Decisions API via `@tanstack/ai`'s
 * `decide()` and `@tanstack/ai-openrouter`'s `createOpenRouterDecider()`.
 */
export async function askDecisionModel(
  input: DecisionCallInput,
): Promise<Record<string, DecisionAnswer>> {
  const adapter = createStrictOpenRouterDecider(input.model, input.apiKey);
  const raw = await decide({
    adapter,
    debug: false,
    timeout: input.timeoutMs,
    abortSignal: input.abortSignal,
    state: input.state,
    questions: toWireQuestions(input.questions),
  });
  const answers: Record<string, DecisionAnswer> = {};
  for (const key of Object.keys(input.questions)) {
    const answer = (raw as Record<string, unknown>)[key];
    if (
      typeof answer === 'object' &&
      answer !== null &&
      'type' in answer &&
      (answer.type === 'choice' || answer.type === 'boolean')
    ) {
      answers[key] = answer as DecisionAnswer;
    }
  }
  return answers;
}
