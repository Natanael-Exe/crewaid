import type { ReasoningEffort } from '@crewaid/shared';
import {
  reasoningChatOptions,
  type ReasoningConstraints,
  type TurnKind,
} from './reasoning-policy.js';
import { randomUUID } from 'node:crypto';
import { chat, type ChatMiddleware, type ContentPart, type SystemPrompt } from '@tanstack/ai';
import type { ResolvedTextModel } from './model-resolution.service.js';
import { EPHEMERAL_CACHE, sendsCacheBreakpoints } from '../agent/execution/prompt-cache.js';
import { normalizeUsage, type NormalizedUsage } from './tanstack/usage.js';

/** One image a background call shows the model, as bytes. */
export type TextCallImage = { readonly data: Uint8Array; readonly mimeType: string };

/**
 * The model a background call asks. `kind` and `upstreamModelId` are what
 * decide whether prompt-cache breakpoints are sent and how usage is counted;
 * a caller that wants neither may pass the adapter alone.
 */
export type TextCallModel = Pick<ResolvedTextModel, 'adapter'> &
  Partial<Pick<ResolvedTextModel, 'kind' | 'upstreamModelId' | 'capabilities' | 'included'>> & {
    readonly forcedReasoningEffort?: ReasoningEffort | null | undefined;
    readonly reasoningConstraints?: ReasoningConstraints | undefined;
  };

/**
 * One background model call that answers in text: a skill compile or
 * revision, a memory distillation. No tools, no history, no stream to a
 * client: a system prompt, one user message, and the reply.
 *
 * The adapter is the run engine's own (`resolveText`), so included models are
 * metered exactly as a chat run is. A provider failure is thrown as
 * the engine's run error, `code` included, which `normalizeModelError` reads.
 *
 * Caching a retry (D-252)
 *
 * The skill compiler asks twice when the first answer is unusable, and the
 * second request is the first one plus a correction. With `cache`, the system
 * prompt and the task (its images included) end in a breakpoint and the
 * `followUp` sits after it, so the retry reads the whole trace from cache
 * instead of paying for it again. Providers that take no explicit breakpoints
 * get the same request without them (`sendsCacheBreakpoints`).
 *
 * `onUsage` receives what the provider reported for the call — the caller's
 * telemetry; null when nothing was reported, which is unknown, not zero.
 */
export async function askModelText(
  model: TextCallModel,
  input: {
    readonly turnKind?: TurnKind;
    readonly system: string;
    readonly prompt: string;
    /** Text after the cached task: a corrective retry's defects. */
    readonly followUp?: string;
    readonly images?: readonly TextCallImage[];
    readonly signal?: AbortSignal;
    readonly cache?: boolean;
    readonly onUsage?: (usage: NormalizedUsage | null) => void;
    /** Overrides the turn kind's default effort, for a call that needs more or less thought. */
    readonly reasoningEffort?: ReasoningEffort;
  },
): Promise<string> {
  const images = input.images ?? [];
  const breakpoints =
    input.cache === true &&
    model.kind !== undefined &&
    sendsCacheBreakpoints({ kind: model.kind, upstreamModelId: model.upstreamModelId ?? '' });
  // OpenRouter forwards a breakpoint on text only (`withCacheBreakpoint`'s
  // `textOnly`), so there the task's text carries it and the images ride
  // uncached after it.
  const markImage = breakpoints && model.kind === 'anthropic' && images.length > 0;
  const marked = { metadata: { cache_control: EPHEMERAL_CACHE } };
  const imageParts = images.map((image, index): ContentPart => ({
    type: 'image',
    source: {
      type: 'data',
      mimeType: image.mimeType,
      value: Buffer.from(image.data).toString('base64'),
    },
    ...(markImage && index === images.length - 1 ? marked : {}),
  }));
  const content: string | ContentPart[] =
    images.length === 0 && input.followUp === undefined && !breakpoints
      ? input.prompt
      : [
          {
            type: 'text',
            content: input.prompt,
            ...(breakpoints && !markImage ? marked : {}),
          },
          ...imageParts,
          ...(input.followUp === undefined
            ? []
            : [{ type: 'text', content: input.followUp } satisfies ContentPart]),
        ];
  const systemPrompts: SystemPrompt[] = [
    breakpoints ? { content: input.system, ...marked } : input.system,
  ];
  const middleware: ChatMiddleware[] =
    input.onUsage === undefined
      ? []
      : [
          {
            name: 'crewaid-text-call-usage',
            onUsage: (_ctx, reported) => {
              input.onUsage?.(normalizeUsage(reported));
            },
          },
        ];
  const controller = new AbortController();
  const abort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted === true) abort();
  input.signal?.addEventListener('abort', abort, { once: true });
  try {
    const { text } = await chat({
      adapter: model.adapter,
      ...(model.kind && model.capabilities
        ? reasoningChatOptions(
            {
              kind: model.kind,
              capabilities: model.capabilities,
              ...(model.included === undefined ? {} : { included: model.included }),
              ...(model.forcedReasoningEffort === undefined
                ? {}
                : { forcedReasoningEffort: model.forcedReasoningEffort }),
              ...(model.reasoningConstraints === undefined
                ? {}
                : { reasoningConstraints: model.reasoningConstraints }),
            },
            input.turnKind ?? 'utility',
            input.reasoningEffort,
            { overrideSource: 'internal' },
          )
        : {}),
      // The default library error logger prints unredacted provider transport objects.
      debug: false,
      // One question with no history: a conversation of its own, never stored.
      threadId: `text-call:${randomUUID()}`,
      systemPrompts,
      messages: [{ role: 'user', content }],
      stream: false,
      abortController: controller,
      ...(middleware.length === 0 ? {} : { middleware }),
    });
    // `@tanstack/ai` breaks out of a cancelled non-streaming loop with partial
    // or empty text instead of rejecting; surface caller aborts explicitly so
    // aborted leases and deadlines are never mistaken for malformed replies.
    input.signal?.throwIfAborted();
    return text;
  } finally {
    input.signal?.removeEventListener('abort', abort);
  }
}
