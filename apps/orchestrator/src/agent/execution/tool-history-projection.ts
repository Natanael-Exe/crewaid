import type { ContentPart, ModelMessage } from '@tanstack/ai';
import { z } from 'zod';
import { JsonSchema } from '@crewaid/shared';
import type { BuiltTextAdapter } from '../../models/tanstack/text-adapter.js';
import type { ModelToolOutput, ToolSet } from '../tool-contract.js';
import type { PrivacyVault } from './privacy-vault.js';
import { capToolOutput } from '../tool-result-projection.js';

const FileSchema = z.object({
  type: z.literal('file'),
  data: z.object({ type: z.literal('data'), data: z.string() }),
  mediaType: z.string(),
});

function modelContent(projected: ModelToolOutput): string | ContentPart[] {
  switch (projected.type) {
    case 'text':
    case 'error-text':
      return projected.value;
    case 'json':
    case 'error-json':
      return JSON.stringify(projected.value);
    case 'execution-denied':
      return projected.reason ?? 'POLICY_DENIED: no action was dispatched.';
    case 'content':
      return projected.value.map((part) => {
        if (part.type === 'text') return { type: 'text', content: part.text };
        const file = FileSchema.parse(part);
        if (!file.mediaType.startsWith('image/')) throw new Error('Unsupported model tool media.');
        return {
          type: 'image',
          source: { type: 'data', mimeType: file.mediaType, value: file.data.data },
        };
      });
  }
}

export async function projectToolResult(
  content: string,
  toolCallId: string,
  input: unknown,
  project: NonNullable<ToolSet[string]['toModelOutput']>,
): Promise<string | ContentPart[]> {
  let output: unknown = content;
  try {
    output = JsonSchema.parse(JSON.parse(content));
  } catch {
    /* Text tool outputs remain text, including stable dispatch refusals. */
  }
  return modelContent(await project({ toolCallId, input, output }));
}

/** Copy at provider input only. The engine/persistence still hold full tool results. */
export async function projectToolHistory(
  messages: readonly ModelMessage[],
  tools: ToolSet,
  vault?: PrivacyVault,
): Promise<ModelMessage[]> {
  const calls = new Map<string, { name: string; input: unknown }>();
  const projected = await Promise.all(
    messages.map(async (message) => {
      for (const call of message.toolCalls ?? []) {
        try {
          calls.set(call.id, {
            name: call.function.name,
            input: JSON.parse(call.function.arguments),
          });
        } catch {
          /* A malformed historical call cannot supply a valid projection input. */
        }
      }
      if (message.role !== 'tool' || message.toolCallId === undefined) return { ...message };
      const call = calls.get(message.toolCallId);
      const project = call === undefined ? undefined : tools[call.name]?.toModelOutput;
      if (typeof message.content !== 'string') return { ...message };
      if (call === undefined || project === undefined) {
        const capped = capToolOutput({ type: 'text', value: message.content });
        return {
          ...message,
          content: capped.type === 'text' ? capped.value : message.content,
        };
      }
      try {
        return {
          ...message,
          content: await projectToolResult(
            message.content,
            message.toolCallId,
            // The projector validates the original arguments again. The
            // model's history still holds placeholders after dispatch.
            vault ? vault.resolveValue(call.input) : call.input,
            project,
          ),
        };
      } catch {
        // A projection error must not replay an action or send unbounded/raw media to a provider.
        return {
          ...message,
          content: 'TOOL_OUTPUT_UNAVAILABLE: the result cannot be projected for the model.',
        };
      }
    }),
  );
  return projected;
}

/**
 * One screenshot is context; six are most of a computer-use call's cost.
 *
 * A turn that works a screen takes a picture every step, and each later call
 * re-sends every recent one — a run that scrolled through a landing page
 * carried tens of thousands of tokens per step and died to provider timeouts
 * no faster model could have avoided. The newest screenshots stay verbatim (so
 * the model can target the current screen and compare recent before/after
 * states); older ones become a note telling the model how to see the screen
 * again. The canonical rows keep every image; this is the provider's copy only,
 * the same boundary `clearToolResults` works behind.
 */
const SCREENSHOT_STUB =
  '[an earlier screenshot was removed to save context — take a new screenshot if you need to see the screen now]';

export const RETAINED_SCREENSHOTS = 3;

const SCREENSHOT_PRODUCING_TOOLS = new Set([
  'capture_screen',
  'screenshot',
  'mouse_click',
  'mouse_scroll',
  'mouse_drag',
  'keyboard',
]);

/**
 * Where a tool result's images can go in this provider's request.
 *
 * - `tool-result`: inside the tool result, which Anthropic and OpenAI
 *   Responses accept.
 * - `follow-up`: in a user message after the results. Chat Completions tool
 *   messages are text only. TanStack's adapter `JSON.stringify`s an array
 *   there, so one 1,920×1080 screenshot became ~170k tokens of base64. That
 *   failed every later request in the conversation. OpenRouter's adapter
 *   silently keeps only the text.
 * - `none`: the model takes no images, so they are described instead.
 */
export type ToolImagePlacement = 'tool-result' | 'follow-up' | 'none';

export function toolImagePlacement(
  kind: BuiltTextAdapter['kind'],
  vision: boolean,
): ToolImagePlacement {
  if (!vision) return 'none';
  switch (kind) {
    case 'anthropic':
    case 'openai':
      return 'tool-result';
    case 'openrouter':
    case 'custom':
      return 'follow-up';
  }
}

const NO_VISION_NOTE =
  '[the screenshot is not shown: this model does not accept images — read the screen another way, or ask the user]';
const FOLLOW_UP_NOTE = '[screenshot attached in the next message]';
// Keep provenance off the wire. A matching caption on an upload cannot mark it as a screenshot.
const syntheticScreenshots = new WeakSet<ContentPart>();
export const FOLLOW_UP_LEAD = 'The screenshot from the tool result above:';

export function placeToolImages(
  messages: readonly ModelMessage[],
  placement: ToolImagePlacement,
): ModelMessage[] {
  if (placement === 'tool-result') return [...messages];
  const screenshotCalls = screenshotCallIds(messages);
  const out: ModelMessage[] = [];
  // Chat Completions requires every result of one assistant turn to follow it
  // directly, so the images wait until the run of tool messages ends.
  let pending: ContentPart[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    out.push({ role: 'user', content: [{ type: 'text', content: FOLLOW_UP_LEAD }, ...pending] });
    pending = [];
  };
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    // Any array is flattened, not only one holding images: the stub that
    // replaced an older screenshot is a text part the same adapters mangle.
    if (message.role !== 'tool' || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    const images = message.content.filter((part) => part.type === 'image');
    if (placement === 'follow-up') {
      for (const image of images) {
        const copy = { ...image };
        if (screenshotCalls.has(message.toolCallId ?? '')) syntheticScreenshots.add(copy);
        pending.push(copy);
      }
    }
    const note = placement === 'follow-up' ? FOLLOW_UP_NOTE : NO_VISION_NOTE;
    out.push({
      ...message,
      // A string: the adapters that need this placement keep nothing else.
      content: message.content
        .map((part) => (part.type === 'image' ? note : part.type === 'text' ? part.content : ''))
        .filter((text) => text !== '')
        .join('\n'),
    });
  }
  flush();
  return out;
}

export function screenshotCallIds(messages: readonly ModelMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      if (SCREENSHOT_PRODUCING_TOOLS.has(call.function.name)) {
        ids.add(call.id);
      }
    }
  }
  return ids;
}

function isScreenshot(
  message: ModelMessage,
  part: ContentPart,
  calls?: ReadonlySet<string>,
): boolean {
  if (part.type !== 'image') return false;
  if (message.role === 'user') return syntheticScreenshots.has(part);
  return message.role === 'tool' && (calls === undefined || calls.has(message.toolCallId ?? ''));
}

export function countRetainedScreenshots(
  messages: readonly ModelMessage[],
  calls?: ReadonlySet<string>,
): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) if (isScreenshot(message, part, calls)) count++;
  }
  return count;
}

export function stubOlderScreenshots(
  messages: readonly ModelMessage[],
  screenshotCalls?: ReadonlySet<string>,
  keepCount = RETAINED_SCREENSHOTS,
): ModelMessage[] {
  let remaining = countRetainedScreenshots(messages, screenshotCalls);
  return messages.map((message) => {
    if (remaining <= keepCount || !Array.isArray(message.content)) return message;
    const content = message.content.map((part): ContentPart =>
      isScreenshot(message, part, screenshotCalls) && --remaining >= keepCount
        ? { type: 'text', content: SCREENSHOT_STUB }
        : part,
    );
    return { ...message, content };
  });
}
