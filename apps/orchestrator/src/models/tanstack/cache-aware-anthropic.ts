import type { ModelMessage } from '@tanstack/ai';
import { AnthropicTextAdapter, type AnthropicTextAdapterConfig } from '@tanstack/ai-anthropic';

type AnthropicModel = ConstructorParameters<typeof AnthropicTextAdapter>[1];

type FormatMessagesFn = (messages: readonly ModelMessage[]) => unknown[];
type AnthropicAdapterInternals = {
  formatMessages?: FormatMessagesFn;
};

/**
 * Hoists `cache_control` off nested sub-blocks inside Anthropic `tool_result.content[]`
 * onto the parent `tool_result` block.
 *
 * `@tanstack/ai-anthropic` maps a `role: 'tool'` message with array content into
 * `{ type: 'tool_result', content: parts.map(convertContentPartToAnthropic) }`,
 * which places `cache_control` on the inner text/image sub-block instead of on
 * `tool_result` itself. Anthropic's `ToolResultBlockParam` schema defines
 * `cache_control` on the outer `tool_result` block, and strict Anthropic-compatible
 * gateways (Bedrock, Vertex, proxies) reject nested `tool_result.content[].cache_control`
 * with HTTP 400 `invalid_request_error`.
 */
export function hoistToolResultCacheControl<T>(messages: readonly T[]): T[] {
  return messages.map((message) => {
    if (!isRecord(message) || !Array.isArray(message['content'])) return message;
    let changed = false;
    const nextContent = message['content'].map((block: unknown) => {
      if (!isRecord(block) || block['type'] !== 'tool_result' || !Array.isArray(block['content'])) {
        return block;
      }
      let hoisted: unknown;
      let innerChanged = false;
      const cleanedInner = block['content'].map((sub: unknown) => {
        if (!isRecord(sub) || sub['cache_control'] === undefined) return sub;
        hoisted = sub['cache_control'];
        innerChanged = true;
        const rest = { ...sub };
        delete rest['cache_control'];
        return rest;
      });
      if (!innerChanged) return block;
      changed = true;
      return {
        ...block,
        content: cleanedInner,
        ...(block['cache_control'] === undefined && hoisted !== undefined
          ? { cache_control: hoisted }
          : {}),
      };
    });
    return changed ? { ...message, content: nextContent } : message;
  });
}

/**
 * The Anthropic adapter, hoisting rolling breakpoints onto `tool_result` blocks.
 *
 * Keeps `tool_result.content` free of nested `cache_control` markers while
 * preserving identical inner block structure across steps so moving the
 * breakpoint never shifts cached bytes.
 */
export class CacheAwareAnthropicTextAdapter extends AnthropicTextAdapter<AnthropicModel> {
  constructor(config: AnthropicTextAdapterConfig, model: AnthropicModel) {
    super(config, model);
    const internals = this as unknown as AnthropicAdapterInternals;
    const baseFormatMessages = internals.formatMessages;
    if (typeof baseFormatMessages !== 'function') {
      throw new Error(
        'AnthropicTextAdapter.formatMessages is unavailable; update CacheAwareAnthropicTextAdapter',
      );
    }
    const bound = baseFormatMessages.bind(this);
    internals.formatMessages = (messages) => hoistToolResultCacheControl(bound(messages));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
