import { EventType, type ContentPart, type ModelMessage } from '@tanstack/ai';
import { OpenRouterTextAdapter } from '@tanstack/ai-openrouter';
import { httpStatusInBody } from '../normalize-error.js';
import { withTextToolCalls } from './text-tool-calls.js';

/**
 * Model families behind OpenRouter whose caching is driven by explicit
 * breakpoints. Others (OpenAI, DeepSeek, Grok, …) cache prefixes on their own
 * and are sent exactly what the library would send.
 */
const BREAKPOINT_FAMILIES = ['anthropic/', 'google/'] as const;

/** Whether an OpenRouter model id belongs to a family that takes cache breakpoints. */
export function openRouterTakesBreakpoints(upstreamModelId: string): boolean {
  return BREAKPOINT_FAMILIES.some((family) => upstreamModelId.startsWith(family));
}

type OpenRouterConfig = ConstructorParameters<typeof OpenRouterTextAdapter>[0];
type OpenRouterModel = ConstructorParameters<typeof OpenRouterTextAdapter>[1];
type ChatStreamOptions = Parameters<OpenRouterTextAdapter<OpenRouterModel>['chatStream']>[0];
type AdapterChunk =
  ReturnType<OpenRouterTextAdapter<OpenRouterModel>['chatStream']> extends AsyncIterable<infer C>
    ? C
    : never;

/**
 * How long the SDK keeps retrying a 5xx before the failure reaches the run.
 * Its default is backoff for up to an hour, which a person sees as a bot
 * thinking for an hour. The run's own retry takes over after this, and it
 * logs each attempt.
 */
export const OPENROUTER_SDK_RETRY = {
  strategy: 'backoff',
  backoff: { initialInterval: 500, maxInterval: 4_000, exponent: 2, maxElapsedTime: 15_000 },
  retryConnectionErrors: true,
} as const;

/**
 * A `RUN_ERROR` with the HTTP status as its `code`, read from the body when
 * the adapter left `code` empty.
 *
 * The OpenRouter SDK keeps a failed response's status on `statusCode`, and
 * the adapter's error reader looks only at `code` and `status`, so a 429 from
 * OpenRouter arrives with no code and the message "Provider returned error".
 * The engine passes only `message` and `code` on to the run's error hook; the
 * body, which still says 429, stops at the adapter. Putting the status on
 * `code` here is what lets every later reader classify the failure.
 */
export function withBodyStatus(chunk: AdapterChunk): AdapterChunk {
  if (chunk.type !== EventType.RUN_ERROR || chunk.code !== undefined) return chunk;
  const status = httpStatusInBody(chunk.rawEvent);
  if (status === undefined) return chunk;
  const code = String(status);
  return {
    ...chunk,
    code,
    ...(chunk.error === undefined ? {} : { error: { ...chunk.error, code } }),
  };
}

/**
 * The OpenRouter adapter, carrying cache breakpoints on messages.
 *
 * The library forwards a breakpoint on system prompts only; a user or tool
 * message's part metadata is dropped on the way to the wire. So the rolling
 * history breakpoint never reached Claude or Gemini through OpenRouter, and
 * every step re-paid the whole conversation at full price.
 *
 * For the breakpoint families, user and tool text is always sent as an array
 * of parts — marked or not — because the row that carries the marker this
 * step is unmarked next step, and the two must serialize alike. The library
 * collapses a lone text part into a plain string, which is a different shape.
 * Every other model's messages go through the library untouched.
 *
 * For every model it also bounds the SDK's 5xx retries, names a failed
 * response's status on its `RUN_ERROR` (see `withBodyStatus`), and runs tool
 * calls a model wrote as text (see `recoverTextToolCalls`).
 */
export class CacheAwareOpenRouterTextAdapter extends OpenRouterTextAdapter<OpenRouterModel> {
  private readonly breakpoints: boolean;

  constructor(config: OpenRouterConfig, model: OpenRouterModel) {
    super({ retryConfig: OPENROUTER_SDK_RETRY, ...config }, model);
    this.breakpoints = openRouterTakesBreakpoints(model);
  }

  override async *chatStream(options: ChatStreamOptions): AsyncIterable<AdapterChunk> {
    const stream = withTextToolCalls(super.chatStream(options), options.tools?.length ?? 0);
    for await (const chunk of stream) yield withBodyStatus(chunk);
  }

  protected override convertMessage(
    message: ModelMessage,
  ): ReturnType<OpenRouterTextAdapter<OpenRouterModel>['convertMessage']> {
    if (!this.breakpoints || typeof message.content === 'string' || message.content === null) {
      return super.convertMessage(message);
    }
    const parts = this.normalizeContent(message.content);
    if (parts.length === 0) return super.convertMessage(message);
    if (message.role === 'tool') {
      // A tool row carries text only on this API; anything else is left to the
      // library, which flattens it.
      if (!parts.every((part) => part.type === 'text')) return super.convertMessage(message);
      return {
        role: 'tool' as const,
        content: parts.map(textItem),
        toolCallId: message.toolCallId ?? '',
      };
    }
    if (message.role !== 'user') return super.convertMessage(message);
    const items = [];
    for (const part of parts) {
      if (part.type === 'text') {
        items.push(textItem(part));
        continue;
      }
      const converted = this.convertContentPart(part);
      if (converted === null) return super.convertMessage(message);
      items.push(converted);
    }
    return { role: 'user' as const, content: items };
  }
}

function textItem(part: Extract<ContentPart, { type: 'text' }>) {
  return {
    type: 'text' as const,
    text: part.content,
    ...(isEphemeralMarker(part.metadata) ? { cacheControl: { type: 'ephemeral' as const } } : {}),
  };
}

function isEphemeralMarker(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false;
  const marker = (metadata as { readonly cache_control?: unknown }).cache_control;
  return (
    typeof marker === 'object' &&
    marker !== null &&
    (marker as { readonly type?: unknown }).type === 'ephemeral'
  );
}
