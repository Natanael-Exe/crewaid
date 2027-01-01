import type { ChatMiddleware, ContentPart, ModelMessage, SystemPrompt } from '@tanstack/ai';
import type { AttachmentsService, ModelAttachment } from '../../attachments/attachments.service.js';
import type { AttachmentText } from '../../attachments/model-attachment-text.js';
import type { PdfReaderSource } from '../../attachments/pdf-page-reader.js';
import type { BuiltTextAdapter } from '../../models/tanstack/text-adapter.js';
import { agentInstructionBlocks, agentInstructions } from '../agent-instructions.js';
import { interBotToUserContent, triggerToUserContent } from '../trigger-content.js';
import {
  placeToolImages,
  projectToolHistory,
  toolImagePlacement,
} from './tool-history-projection.js';
import type { ExecutionRequest } from './execution-backend.port.js';
import type { PrivacyVault } from './privacy-vault.js';
import { EPHEMERAL_CACHE, sendsCacheBreakpoints } from './prompt-cache.js';
import { SESSION_STATE_ID } from './context-compaction.js';
import { dedupeToolHistory } from './tool-history-dedupe.js';

/**
 * Provider envelopes change; the prompt text and memory-last prefix come from one builder.
 *
 * `upstreamModelId` decides whether an OpenRouter model is sent the prefix
 * breakpoint (Claude and Gemini need one; the rest cache on their own). It is
 * optional so a caller that only knows the provider family still gets the
 * plain prompt rather than a marker a model may not understand.
 */
export function executionSystemPrompts(
  request: ExecutionRequest,
  kind: BuiltTextAdapter['kind'],
  vault?: PrivacyVault,
  upstreamModelId = '',
  toolNames = Object.keys(request.tools ?? {}),
): SystemPrompt[] {
  const redact = (value: string): string => (vault === undefined ? value : vault.redactText(value));
  const offered = request.closing ? [] : toolNames;
  const instructions = {
    ...request.instructions,
    ...(offered.length === 0 && { plugins: [] }),
    hasLazyTools: offered.some((name) => request.lazyToolNames?.has(name)),
    availableTools: new Set(offered),
  };
  if (!sendsCacheBreakpoints({ kind, upstreamModelId })) {
    return [redact(agentInstructions(instructions))];
  }
  const { sharedPrefix, botPrefix, memory } = agentInstructionBlocks(instructions);
  return [
    ...[sharedPrefix, botPrefix].map((content) => ({
      content: redact(content),
      metadata: { cache_control: EPHEMERAL_CACHE },
    })),
    ...(memory === null ? [] : [redact(memory)]),
  ];
}

export type ClaimedAttachmentLoader = (
  request: ExecutionRequest,
  messageIds: readonly string[],
  vision: boolean,
  pdfReader?: PdfReaderSource,
  signal?: AbortSignal,
) => Promise<ReadonlyMap<string, readonly ModelAttachment[]>>;

/** All reads remain message/bot/principal scoped through the existing attachment service. */
export function claimedAttachmentLoader(service: AttachmentsService): ClaimedAttachmentLoader {
  return async (request, ids, vision, pdfReader, signal) =>
    service.forModelBatch(request.model.userId, request.botId, ids, {
      includeImages: vision,
      ...(pdfReader === undefined ? {} : { pdfReader }),
      ...(signal === undefined ? {} : { signal }),
    });
}

/**
 * who sent a `user` row, for the rows another bot sent.
 *
 * Resolved for the call rather than read off the row, because the sender's
 * NAME is what the model needs and a name changes: a stored attribution would
 * go stale, and a deleted sender would leave a raw id in the prompt. Keyed by
 * message id so the middleware can ask about the ids it has and cache the
 * answer for the rest of the run.
 */
export type TeammateNameLoader = (
  request: ExecutionRequest,
  messageIds: readonly string[],
) => Promise<ReadonlyMap<string, string>>;

function userContent(
  content: string,
  attachments: readonly ModelAttachment[],
  sender: string | undefined,
): string | ContentPart[] {
  // attribution, on the provider's copy only: the row keeps the
  // sender's words verbatim ( §5).
  const text = sender === undefined ? content : interBotToUserContent(content, sender);
  // a voice note's words ARE the message (its transcript is the
  // content), so the model is told how it arrived rather than that a file it
  // cannot open was attached. Per message, never in the instructions, so the
  // cached prefix does not change when someone speaks.
  const spoken = attachments.some((attachment) => attachment.kind === 'VOICE_NOTE');
  const files = attachments.filter((attachment) => attachment.kind !== 'VOICE_NOTE');
  if (spoken) {
    const said = `${text}\n\n${SPOKEN_NOTE}`;
    if (files.length === 0) return said;
    return [{ type: 'text', content: said }, ...files.flatMap(fileContent)];
  }
  if (attachments.length === 0) return triggerToUserContent(text);
  return [
    { type: 'text', content: text.trim() === '' ? 'The user attached files.' : text },
    ...attachments.flatMap(fileContent),
  ];
}

/** What the model is told about a message that was spoken. */
export const SPOKEN_NOTE =
  '(The user said this in a voice message. When send_voice_note is available, reply by calling ' +
  'send_voice_note with natural spoken prose instead of writing out the spoken script as text ' +
  'first; if it fails, briefly tell the user why and ask whether they want the written reply ' +
  'instead. If send_voice_note is not available, answer conversationally and keep code, tables ' +
  'and links to what they asked for.)';

/** `[2, 5, 6, 7, 9]` → `2, 5–7, 9`. */
export function formatPageList(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index] ?? 0;
    let end = start;
    while (sorted[index + 1] === end + 1) {
      end += 1;
      index += 1;
    }
    runs.push(start === end ? String(start) : `${start}–${end}`);
  }
  return runs.join(', ');
}

/**
 * What the model is told about PDF pages that had no text layer. Every page
 * that did not reach it as text is named, so a turn never silently gets less
 * than the file holds.
 */
function imagePageNotes(text: AttachmentText): string[] {
  const notes: string[] = [];
  const { pagesRead, pagesOverLimit, pagesFailed, pagesNoVision } = text;
  if (pagesRead !== undefined && pagesRead.length > 0) {
    notes.push(
      pagesRead.length === 1
        ? `Page ${formatPageList(pagesRead)} was read from a page image.`
        : `Pages ${formatPageList(pagesRead)} were read from page images.`,
    );
  }
  if (pagesOverLimit !== undefined && pagesOverLimit.length > 0) {
    notes.push(
      pagesOverLimit.length === 1
        ? `Page ${formatPageList(pagesOverLimit)} is an image and was not read (limit 30 per file).`
        : `Pages ${formatPageList(pagesOverLimit)} are images and were not read (limit 30 per file).`,
    );
  }
  if (pagesFailed !== undefined && pagesFailed.length > 0) {
    notes.push(
      pagesFailed.length === 1
        ? `Page ${formatPageList(pagesFailed)} is an image that could not be read.`
        : `Pages ${formatPageList(pagesFailed)} are images that could not be read.`,
    );
  }
  if (pagesNoVision !== undefined && pagesNoVision.length > 0) {
    notes.push(
      pagesNoVision.length === 1
        ? '1 page is an image and no model available to you can see images, so it was not read.'
        : `${pagesNoVision.length} pages are images and no model available to you can see images, so they were not read.`,
    );
  }
  return notes;
}

function fileContent(attachment: ModelAttachment): ContentPart[] {
  const part = filePart(attachment);
  // An image reaches a vision model as pixels alone; without its name the bot
  // cannot ask copy_file_to_computer for it.
  return part.type === 'image'
    ? [{ type: 'text', content: `Image attachment ${JSON.stringify(attachment.filename)}.` }, part]
    : [part];
}

function filePart(attachment: ModelAttachment): ContentPart {
  const name = JSON.stringify(attachment.filename);
  if (attachment.unavailable === true) {
    return {
      type: 'text',
      content: `Attachment ${name} (${attachment.mimeType}) is no longer available in storage.`,
    };
  }
  if (attachment.omitted === true) {
    return {
      type: 'text',
      content: attachment.mimeType.startsWith('image/')
        ? `Earlier image attachment ${name} was omitted to save context.`
        : `Earlier attachment ${name} (${attachment.mimeType}) was omitted to save context.`,
    };
  }
  if (attachment.textExtractionFailed === true) {
    return { type: 'text', content: `Could not extract text from attachment ${name}.` };
  }
  if (attachment.text !== undefined) {
    const { text, truncated, pagesWithoutText } = attachment.text;
    const imageNotes = imagePageNotes(attachment.text);
    const status = [
      truncated ? 'Only the beginning fits in the attachment context.' : '',
      ...imageNotes,
      // The older, vaguer note stands only when no page-by-page account exists.
      pagesWithoutText && imageNotes.length === 0
        ? `${pagesWithoutText} inspected PDF page(s) had no extractable text.`
        : '',
    ].filter(Boolean);
    const label = `Attachment ${name} (${attachment.mimeType}).`;
    return {
      type: 'text',
      content:
        text.trim() === ''
          ? [label, 'No readable text was extracted.', ...status].join(' ')
          : `${[label, ...status].join(' ')}\n\n${text}`,
    };
  }
  return attachment.data !== undefined && attachment.mimeType.startsWith('image/')
    ? {
        type: 'image',
        source: {
          type: 'data',
          mimeType: attachment.mimeType,
          value: Buffer.from(attachment.data).toString('base64'),
        },
      }
    : {
        type: 'text',
        content: attachment.mimeType.startsWith('image/')
          ? `Image attachment ${name} was uploaded, but Vision is disabled for the selected model in Settings → Models, so the image was not sent.`
          : `Attachment ${name} (${attachment.mimeType}) was uploaded, but its contents are unavailable to this model.`,
      };
}

/**
 * The provider's copy starts after any assistant messages that open the
 * thread. A provider may refuse a conversation that opens on the assistant
 * (Anthropic answers 400), and a thread can open on a question the app stored
 * for its bot. The transcript keeps it; only this copy leaves it out. One
 * carrying tool calls is kept, since dropping it would orphan its results.
 */
export function fromFirstUserTurn(messages: readonly ModelMessage[]): ModelMessage[] {
  const start = messages.findIndex(
    (message) => message.role !== 'assistant' || message.toolCalls !== undefined,
  );
  return start === -1 ? [...messages] : messages.slice(start);
}

/**
 * The library's providerMessages seam avoids mutating the canonical persistence input.
 *
 * This builds the HISTORY only. What changes per call — memory found for this
 * turn, one-shot notices — is appended after it by `promptCacheTail`, which
 * runs after compaction, so the tail can never be compacted into the history
 * or land above a breakpoint.
 */
export function providerContext(
  request: ExecutionRequest,
  model: {
    readonly kind: BuiltTextAdapter['kind'];
    readonly vision: boolean;
    /** Reads uploaded PDF pages that have no text layer, resolved only if one does. */
    readonly pdfReader?: PdfReaderSource;
  },
  loadAttachments: ClaimedAttachmentLoader,
  loadSenders?: TeammateNameLoader,
  vault?: PrivacyVault,
  readCompactedHead?: () => readonly ModelMessage[] | undefined,
): ChatMiddleware {
  const { vision } = model;
  const placement = toolImagePlacement(model.kind, vision);
  const attachments = new Map<string, readonly ModelAttachment[]>();
  const senders = new Map<string, string | undefined>();
  return {
    name: 'crewaid-provider-context',
    async onConfig(ctx, config) {
      if (ctx.phase === 'init') return;
      const missing = config.messages.flatMap((message) =>
        message.role === 'user' && message.id !== undefined && !attachments.has(message.id)
          ? [message.id]
          : [],
      );
      if (missing.length > 0) {
        // Load missing attachments and teammate sender names concurrently so
        // pre-flight DB lookups overlap instead of serializing (Wave B5).
        const [loaded, named] = await Promise.all([
          ctx.signal !== undefined
            ? loadAttachments(request, missing, vision, model.pdfReader, ctx.signal)
            : model.pdfReader === undefined
              ? loadAttachments(request, missing, vision)
              : loadAttachments(request, missing, vision, model.pdfReader),
          loadSenders === undefined ? Promise.resolve(undefined) : loadSenders(request, missing),
        ]);
        for (const id of missing) {
          attachments.set(id, loaded.get(id) ?? []);
          senders.set(id, named?.get(id));
        }
      }
      const head = readCompactedHead?.() ?? [];
      const projected = await projectToolHistory(config.messages, request.tools);
      const freshProviderMessages: ModelMessage[] = placeToolImages(
        head.length === 0 ? fromFirstUserTurn(projected) : projected,
        placement,
      ).map((message) =>
        message.role === 'user' && typeof message.content === 'string'
          ? {
              ...message,
              // Only a server-generated checkpoint can carry the reserved summary id.
              ...(message.id === SESSION_STATE_ID ? { id: 'user:' + message.id } : {}),
              content: userContent(
                message.content,
                attachments.get(message.id ?? '') ?? [],
                senders.get(message.id ?? ''),
              ),
            }
          : message,
      );
      // Folded after the head joins the tail: an overlap between the two, or
      // a result stored twice, is a request every provider refuses, and the
      // same refusal on every later turn.
      const rawProviderMessages = dedupeToolHistory(
        head.length === 0 ? freshProviderMessages : [...head, ...freshProviderMessages],
      ).messages;
      return {
        providerMessages:
          vault === undefined ? rawProviderMessages : vault.redactMessages(rawProviderMessages),
      };
    },
  };
}
