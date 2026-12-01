import type { ChatMiddleware, ContentPart, ModelMessage } from '@tanstack/ai';
import { openRouterTakesBreakpoints } from '../../models/tanstack/cache-aware-openrouter.js';
import type { BuiltTextAdapter } from '../../models/tanstack/text-adapter.js';
import type { PrivacyVault } from './privacy-vault.js';

/**
 * How a request stays cacheable from one model call to the next.
 *
 * A provider caches the bytes of a request up to a breakpoint and reuses them
 * when the next request starts with the same bytes. In an agent loop every
 * step re-sends everything before it, so the history is most of what is paid
 * for — and it is only cheap if nothing above it moved. Three rules follow:
 *
 * 1. Only append. What changes per turn (memory found for what the user just
 * said, a one-shot notice) goes in a TAIL after the history, never above it.
 * 2. Mark the last stable byte. A rolling breakpoint sits on the final message
 * before the tail, so the next step reads everything up to it from cache.
 * 3. Send a message the same way whether or not it carries the marker. A
 * marker moves on every step; the text it sat on must not change shape when it
 * leaves, or the cache entry it wrote is never matched again.
 */

export type CacheTarget = {
  readonly kind: BuiltTextAdapter['kind'];
  readonly upstreamModelId: string;
};

/** Where the marker points: cache this request's bytes up to here. */
export const EPHEMERAL_CACHE = { type: 'ephemeral' } as const;

/** Whether `target` is sent explicit cache breakpoints. */
export function sendsCacheBreakpoints(target: CacheTarget): boolean {
  if (target.kind === 'anthropic') return true;
  return target.kind === 'openrouter' && openRouterTakesBreakpoints(target.upstreamModelId);
}

/**
 * Provider options that keep a provider's automatic prefix cache warm.
 *
 * OpenAI routes a request to a cache shard by a hash of its first bytes plus
 * this key; requests that share a system prompt and tools — one bot's — land
 * on the same shard instead of scattering. Not sent to `custom` endpoints,
 * which may refuse a parameter they do not know.
 */
export function cacheProviderOptions(
  target: CacheTarget,
  cacheKey: string,
): Record<string, unknown> | undefined {
  return target.kind === 'openai' ? { prompt_cache_key: cacheKey } : undefined;
}

/**
 * The same messages with one rolling breakpoint on the last user or tool row.
 *
 * Non-empty string content on user and tool rows becomes one text part on
 * EVERY row, marked or not: the row that carries the marker this step is an
 * unmarked row next step, and it must serialize to the same bytes both times.
 * Empty strings stay strings — providers refuse empty text blocks.
 *
 * An assistant row is never marked: the adapters drop part metadata on an
 * assistant row that carries tool calls, so the marker walks back to the
 * nearest user or tool row instead.
 */
export function withCacheBreakpoint(messages: readonly ModelMessage[]): ModelMessage[] {
  const normalized = messages.map(asParts);
  for (let index = normalized.length - 1; index >= 0; index -= 1) {
    const message = normalized[index];
    if (message === undefined || message.role === 'assistant') continue;
    const marked = markLastPart(message);
    if (marked === undefined) continue;
    normalized[index] = marked;
    break;
  }
  return normalized;
}

function asParts(message: ModelMessage): ModelMessage {
  if (message.role === 'assistant' || typeof message.content !== 'string') return message;
  if (message.content === '') return message;
  return { ...message, content: [{ type: 'text', content: message.content }] };
}

function markLastPart(message: ModelMessage): ModelMessage | undefined {
  if (!Array.isArray(message.content)) return undefined;
  const parts: ContentPart[] = [...message.content];
  const last = parts.at(-1);
  if (last === undefined) return undefined;
  if (last.type !== 'text' && last.type !== 'image') return undefined;
  if (last.type === 'text' && last.content === '') return undefined;
  parts[parts.length - 1] = {
    ...last,
    metadata: { ...(last.metadata ?? {}), cache_control: EPHEMERAL_CACHE },
  };
  return { ...message, content: parts };
}

/**
 * The last middleware of a run: the rolling breakpoint, then the turn tail.
 *
 * Last because it must see the provider copy after compaction has finished
 * with it — a breakpoint placed before compaction can be compacted away, and
 * a tail placed before it can be compacted into the history.
 *
 * `readTail` answers, per model call, what goes after the history: memory
 * found for this turn and any one-shot notices. Each is a `user` row at the
 * very end, redacted after the history so the vault numbers the history's
 * values first and the tail can never renumber them. Nothing here is
 * persisted, so the next turn's history never carries this turn's tail.
 *
 * `cacheKey` names the requests that share a prefix, for a provider that
 * routes its automatic cache by one (see `cacheProviderOptions`).
 */
export function promptCacheTail(input: {
  readonly target: CacheTarget;
  readonly readTail: () => readonly string[];
  readonly vault?: PrivacyVault | undefined;
  readonly cacheKey?: string | undefined;
}): ChatMiddleware {
  const breakpoints = sendsCacheBreakpoints(input.target);
  const options =
    input.cacheKey === undefined ? undefined : cacheProviderOptions(input.target, input.cacheKey);
  return {
    name: 'crewaid-prompt-cache-tail',
    onConfig(ctx, config) {
      if (ctx.phase === 'init') return;
      const history = config.providerMessages ?? config.messages;
      const tail = input.readTail().map((content): ModelMessage => ({
        role: 'user',
        content: input.vault === undefined ? content : input.vault.redactText(content),
      }));
      return {
        providerMessages: [...(breakpoints ? withCacheBreakpoint(history) : history), ...tail],
        ...(options === undefined ? {} : { modelOptions: { ...config.modelOptions, ...options } }),
      };
    },
  };
}
