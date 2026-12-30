import type { AnyTextAdapter, TextOptions } from '@tanstack/ai';
import {
  OpenAIChatCompletionsTextAdapter,
  OpenAITextAdapter,
  type OpenAIChatModel,
  type OpenAITextProviderOptions,
} from '@tanstack/ai-openai';
import { z } from 'zod';
import { createGuardedFetch, type AddressResolver } from '../../providers/endpoint-guard.js';
import { ProviderConfigError, type ProviderBinding } from '../provider-factory.js';
import { CacheAwareAnthropicTextAdapter } from './cache-aware-anthropic.js';
import { CacheAwareOpenRouterTextAdapter } from './cache-aware-openrouter.js';
import { withTextToolCalls } from './text-tool-calls.js';

/**
 * One connection, one TanStack text adapter: the TanStack half of
 * `buildLanguageModel`, with the same rules.
 *
 * - The key comes from the binding, which the owner-scoped vault decrypted
 * for this call. It is never read from the environment, and it lives in
 * the adapter's client only.
 * - A `custom` endpoint gets the guarded fetch: every request
 * re-resolves the host and refuses a private address or a redirect. The
 * built-ins keep the platform fetch, because their endpoints are the SDKs'
 * own constants, not user input.
 * - One adapter per resolved model per turn. Nothing here caches or chooses.
 */

/**
 * What a model id may look like. The adapters type a model as the ids their
 * release knew, but Crewaid's id is the user's catalog row, read at runtime:
 * a new model the provider serves must work before this package learns its
 * name. So the id is checked by shape here, and whether it exists is the
 * provider's to answer, as a D-006 error.
 */
export const UpstreamModelIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:/~@+-]+$/, 'not a model id');

export type TextAdapterDeps = {
  /** The resolver; tests pass one that answers without DNS. */
  readonly resolve?: AddressResolver | undefined;
  /**
   * Where a built-in provider's API is. Tests point it at a loopback stub;
   * production leaves it unset and gets each SDK's own constant.
   */
  readonly baseURL?: string | undefined;
  /** The fetch under the guard for `custom`; tests route it to a stub. */
  readonly fetch?: typeof fetch | undefined;
  /**
   * OpenAI Responses API persistence mode (D-241 Step 4). Leave unset for
   * standard API keys; pass `false` for stateless requests (such as OpenAI
   * "Sign in with ChatGPT" plan tokens) to enforce `store: false` and strip
   * stateful fields (`metadata`, `previous_response_id`).
   */
  readonly store?: boolean | undefined;
  /**
   * Operator-configured trusted endpoint (from server environment, never user
   * input). When true, skips `createGuardedFetch` so private-network and
   * `http:` custom endpoints work like built-in provider constants.
   */
  readonly trustedEndpoint?: boolean | undefined;
};

export type BuiltTextAdapter = {
  readonly adapter: AnyTextAdapter;
  /** The provider family, which decides provider-specific request options such as reasoning. */
  readonly kind: Exclude<ProviderBinding['kind'], 'crewaid' | 'elevenlabs' | 'fish' | 'exa'>;
};

export function buildTextAdapter(
  binding: ProviderBinding,
  deps: TextAdapterDeps = {},
): BuiltTextAdapter {
  const parsed = UpstreamModelIdSchema.safeParse(binding.upstreamModelId);
  if (!parsed.success) {
    throw new ProviderConfigError(`"${binding.upstreamModelId}" is not a model id`);
  }
  const model = parsed.data;
  const baseURL = deps.baseURL === undefined ? {} : { baseURL: deps.baseURL };

  switch (binding.kind) {
    case 'openai': {
      // Uses the Responses API so o-series reasoning tokens are returned.
      const config = { apiKey: binding.apiKey, ...baseURL };
      return {
        kind: 'openai',
        adapter:
          deps.store === false
            ? new StatelessOpenAITextAdapter(config, catalogModel(model))
            : new OpenAITextAdapter(config, catalogModel(model)),
      };
    }
    case 'anthropic':
      return {
        kind: 'anthropic',
        adapter: new CacheAwareAnthropicTextAdapter(
          { apiKey: binding.apiKey, ...baseURL },
          catalogModel(model),
        ),
      };
    case 'openrouter':
      return {
        kind: 'openrouter',
        adapter: new CacheAwareOpenRouterTextAdapter(
          {
            apiKey: binding.apiKey,
            ...(deps.baseURL === undefined ? {} : { serverURL: deps.baseURL }),
          },
          catalogModel(model),
        ),
      };
    case 'custom': {
      if (binding.endpoint === null || binding.endpoint === '') {
        // An undefined baseURL would silently become api.openai.com, and the
        // user's key with it.
        throw new ProviderConfigError(
          'a custom connection needs an endpoint before it can serve a model',
        );
      }
      // OpenAI-compatible servers implement Chat Completions; few implement
      // Responses.
      return {
        kind: 'custom',
        adapter: new CompatibleChatAdapter(
          {
            apiKey: binding.apiKey,
            baseURL: binding.endpoint,
            ...(deps.trustedEndpoint === true
              ? deps.fetch === undefined
                ? {}
                : { fetch: deps.fetch }
              : { fetch: createGuardedFetch(deps.resolve, deps.fetch) }),
          },
          catalogModel(model),
        ),
      };
    }
    case 'crewaid':
      // An included model is built by the billing module, with
      // Crewaid's key and the allowance meter around it.
      throw new ProviderConfigError('an included model is resolved through IncludedModels');
    case 'elevenlabs':
      // A speech key holds no models, so no turn can be bound to one.
      throw new ProviderConfigError(
        'an ElevenLabs connection is a voice key, not a model provider',
      );
    case 'fish':
      // A speech key holds no models, so no turn can be bound to one.
      throw new ProviderConfigError('a Fish Audio connection is a voice key, not a model provider');
    case 'exa':
      // A web search key holds no models, so no turn can be bound to one.
      throw new ProviderConfigError('an Exa connection is a web search key, not a model provider');
  }
}

/**
 * Stateless OpenAI Responses adapter (D-241 Step 4).
 *
 * Enforces `store: false` and drops stateful fields (`metadata`,
 * `previous_response_id`) so OpenAI "Sign in with ChatGPT" plan-token
 * requests satisfy OpenAI's stateless Responses API contract.
 */
class StatelessOpenAITextAdapter extends OpenAITextAdapter<
  OpenAIChatModel,
  OpenAITextProviderOptions
> {
  protected override mapOptionsToRequest(options: TextOptions<OpenAITextProviderOptions>) {
    const request = {
      ...super.mapOptionsToRequest(options),
      store: false,
    };
    delete request.metadata;
    delete request.previous_response_id;
    return request;
  }
}

/**
 * OpenAI Chat Completions adapter that also extracts reasoning tokens from
 * OpenAI-compatible servers (DeepSeek, vLLM, and llama.cpp emit `reasoning_content`
 * or `reasoning`), and runs tool calls a model wrote as text (see
 * `recoverTextToolCalls`).
 */
class CompatibleChatAdapter extends OpenAIChatCompletionsTextAdapter<OpenAIChatModel> {
  override chatStream(
    options: Parameters<OpenAIChatCompletionsTextAdapter<OpenAIChatModel>['chatStream']>[0],
  ): ReturnType<OpenAIChatCompletionsTextAdapter<OpenAIChatModel>['chatStream']> {
    return withTextToolCalls(super.chatStream(options), options.tools?.length ?? 0);
  }

  protected override extractReasoning(chunk: unknown): { text: string } | undefined {
    const delta = ReasoningChunkSchema.safeParse(chunk);
    if (!delta.success) return undefined;
    const text = delta.data.choices
      .map((choice) => choice.delta.reasoning_content ?? choice.delta.reasoning ?? '')
      .join('');
    return text === '' ? undefined : { text };
  }
}

const ReasoningChunkSchema = z.object({
  choices: z.array(
    z.object({
      delta: z.object({
        reasoning_content: z.string().nullish(),
        reasoning: z.string().nullish(),
      }),
    }),
  ),
});

/**
 * A catalog model id as the adapter's model type.
 *
 * The one assertion in this file, and the reason it is safe: the adapters'
 * model types are the lists their release shipped with, used to type
 * provider options. At runtime every adapter passes the id through to the
 * provider untouched. The id was checked by shape above and came from the
 * user's own catalog row (`ModelResolutionService`), so an unknown model is a
 * provider error the turn reports, never a type the compiler can know.
 */
function catalogModel<TModel extends string>(id: string): TModel {
  return id as TModel;
}
