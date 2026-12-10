import type { ContentPart, ModelMessage } from '@tanstack/ai';
import { z } from 'zod';
import { assignTranscriptIds } from '../persistence/transcript.js';

/**
 * Cross-turn compaction checkpoint persisted on `Conversation.compactionState`.
 *
 * Stored sealed at rest by `messageSealing` under `conversation.compactionState`,
 * holding canonical (unredacted) compacted text so the next turn's fresh
 * `PrivacyVault` re-redacts it in deterministic order and keeps every
 * placeholder inside `<session_state>` or retained messages resolvable.
 */
export const COMPACTION_STATE_VERSION = 1 as const;

const TextPartSchema = z.object({
  type: z.literal('text'),
  content: z.string(),
});

const ToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
});

const CompactedMessageSchema = z.object({
  role: z.enum(['user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(TextPartSchema)]).nullable(),
  id: z.string().optional(),
  name: z.string().optional(),
  toolCallId: z.string().optional(),
  toolCalls: z.array(ToolCallSchema).optional(),
  error: z.string().optional(),
});

export const PersistedCompactionStateSchema = z.object({
  version: z.literal(COMPACTION_STATE_VERSION),
  topicStartSequence: z.number().int().nonnegative(),
  throughSequence: z.number().int().positive(),
  throughMessageId: z.string().min(1),
  compacted: z.array(CompactedMessageSchema).min(1),
});

export type PersistedCompactionState = {
  readonly version: typeof COMPACTION_STATE_VERSION;
  readonly topicStartSequence: number;
  readonly throughSequence: number;
  readonly throughMessageId: string;
  readonly compacted: readonly ModelMessage[];
};

const OMITTED_IMAGE_NOTE = '[earlier image omitted from compacted checkpoint]';

/** Validates a loaded `Conversation.compactionState` JSON value; returns null if missing or malformed. */
export function parsePersistedCompactionState(raw: unknown): PersistedCompactionState | null {
  if (raw === null || raw === undefined) return null;
  const parsed = PersistedCompactionStateSchema.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data as PersistedCompactionState;
}

/**
 * Strips inline image bytes and transient part metadata (`cache_control`) before
 * persisting a compacted prefix, keeping `Conversation.compactionState` compact
 * and text-only.
 */
export function stripImagesForCheckpoint(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    const content = sanitizeContent(message.content);
    return {
      role: message.role,
      content,
      ...(message.id === undefined ? {} : { id: message.id }),
      ...(message.name === undefined ? {} : { name: message.name }),
      ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
      ...(message.toolCalls === undefined
        ? {}
        : {
            toolCalls: message.toolCalls.map((call) => ({
              id: call.id,
              type: call.type,
              function: { name: call.function.name, arguments: call.function.arguments },
            })),
          }),
      ...(message.error === undefined ? {} : { error: message.error }),
    };
  });
}

function sanitizeContent(content: ModelMessage['content']): ModelMessage['content'] {
  if (content === null || typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part: ContentPart): ContentPart =>
    part.type === 'text'
      ? { type: 'text', content: part.content }
      : { type: 'text', content: OMITTED_IMAGE_NOTE },
  );
}

/**
 * Resolves the persisted `Message.id` corresponding to the last covered canonical
 * message by delegating to `assignTranscriptIds`, guaranteeing identical ids to
 * `saveThread` for user, assistant, in-run tool, and resumed-approval tool rows.
 */
export function resolveCoveredMessageId(
  messages: readonly ModelMessage[],
  ctx: { readonly threadId: string; readonly runId: string | null },
): string | undefined {
  if (messages.length === 0) return undefined;
  const named = assignTranscriptIds(messages, ctx);
  if (!named.ok) return undefined;
  const id = named.value.at(-1)?.id;
  return id !== undefined && id !== '' ? id : undefined;
}

/**
 * Every persisted `Message.id` the covered canonical messages map to, named
 * the way `saveThread` names them. The store picks the boundary among these by
 * thread sequence, because the last message in memory is not always the
 * latest row.
 */
export function resolveCoveredMessageIds(
  messages: readonly ModelMessage[],
  ctx: { readonly threadId: string; readonly runId: string | null },
): string[] {
  if (messages.length === 0) return [];
  const named = assignTranscriptIds(messages, ctx);
  if (!named.ok) return [];
  return named.value.flatMap((message) =>
    message.id === undefined || message.id === '' ? [] : [message.id],
  );
}
