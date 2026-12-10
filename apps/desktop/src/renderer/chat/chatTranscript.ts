import type { Message } from '@ag-ui/core';
import { MessageSchema } from '@ag-ui/core/schemas';
import {
  EventType,
  StreamProcessor,
  uiMessagesToWire,
  type StreamChunk,
} from '@tanstack/ai/client';
import type { UIMessage } from '@tanstack/ai-client';
import type { TranscriptAttachment } from '@crewaid/shared';
import { crewaidMetadataIn } from './messageMetadata';
import type { TextWithdrawnEvent } from './textWithdrawn';

export type AttachmentOverlay = {
  readonly messageId: string;
  readonly toolCallId?: string | undefined;
  readonly attachments: readonly TranscriptAttachment[];
};

function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** How the server shows a stored row (D-259); undefined for a streamed one. */
function displayOf(row: Message): unknown {
  return fields(fields(row.metadata)['crewaid'])['display'];
}

const ASSISTANT_SEGMENT_RE = /-segment-[1-9]\d*$/;
const SEGMENT_ALIAS_PREFIX = '\u0000seg:';

/**
 * Parses stored wire rows into `UIMessage`s without letting `StreamProcessor`
 * fold `<id>-segment-<n>` rows back into their base message under the base
 * row's metadata (D-259). Preserves each segment's exact id, display role,
 * attachments, and sequence across slim and full hydration.
 */
function fromRows(rows: readonly Message[]): UIMessage[] {
  const processor = new StreamProcessor();
  processor.processChunk({
    type: EventType.MESSAGES_SNAPSHOT,
    messages: rows.map((row) =>
      row.role === 'assistant' && ASSISTANT_SEGMENT_RE.test(row.id)
        ? { ...row, id: `${SEGMENT_ALIAS_PREFIX}${row.id}` }
        : row,
    ),
  });
  return processor
    .getMessages()
    .map((message) =>
      message.id.startsWith(SEGMENT_ALIAS_PREFIX)
        ? { ...message, id: message.id.slice(SEGMENT_ALIAS_PREFIX.length) }
        : message,
    );
}

/**
 * A stored row with the display the server gave it (D-259). The processor
 * joins a run's `-segment-N` rows into one message under the first row's
 * metadata, and splits them again by those ids, so each row's own display is
 * put back here; otherwise a reply stored as a later segment would take the
 * display of the step it continues.
 */
function shownAs(row: Message, stored: ReadonlyMap<string, unknown>): Message {
  const display = stored.get(row.id);
  if (display === undefined || displayOf(row) === display) return row;
  const metadata = fields(row.metadata);
  return {
    ...row,
    metadata: { ...metadata, crewaid: { ...fields(metadata['crewaid']), display } },
  };
}

function toRows(message: UIMessage, stored: ReadonlyMap<string, unknown>): Message[] {
  const tanstack = fields(fields(message.metadata)['tanstack']);
  // TanStack opens an empty reply to hold a run's error. The banner says it instead.
  if (message.parts.length === 0 && tanstack['stopReason'] === 'error') return [];
  const rows: Message[] = [];
  const wire = uiMessagesToWire([message], {
    includeSnapshotStructuredOutput: true,
    includeActivity: true,
  });
  for (const value of wire) {
    const row = shownAs(MessageSchema.parse(value) as Message, stored);
    const continues = fields(fields(row.metadata)['tanstack'])['continues'];
    const at = rows.findLastIndex((earlier) => earlier.role === 'assistant');
    const anchor = rows[at];
    // One reply goes out as several rows when it writes on after a tool call.
    // The transcript and live attachments know it by its one streamed id. Rows
    // the server shows differently stay apart (D-259): a step merged into the
    // reply would be shown, or the reply folded away with it.
    if (
      typeof continues === 'string' &&
      row.role === 'assistant' &&
      anchor?.role === 'assistant' &&
      displayOf(row) === displayOf(anchor)
    ) {
      rows[at] = {
        ...anchor,
        content: `${anchor.content ?? ''}${row.content ?? ''}`,
        toolCalls: [...(anchor.toolCalls ?? []), ...(row.toolCalls ?? [])],
      };
    } else rows.push(row);
  }
  return rows;
}

/**
 * A thread's messages, as one list.
 *
 * A run's events and this window's own edits (a message sent or deleted, an
 * older page, a published file) all change the same list, at any time. Events
 * find their message by id, so an edit made while a run streams stays, and a
 * row lands where it happened rather than after the run.
 */
export class ChatTranscript {
  private readonly processor: StreamProcessor;
  /** Files announced before the message that holds them. */
  private unplaced: AttachmentOverlay[] = [];
  // Messages are replaced, never changed in place, so a settled one keeps its rows.
  private readonly converted = new WeakMap<UIMessage, Message[]>();
  /** How the server shows each stored row it sent, by id (D-259). */
  private readonly stored = new Map<string, unknown>();

  constructor(onChange: () => void) {
    this.processor = new StreamProcessor({ events: { onMessagesChange: onChange } });
  }

  rows(): Message[] {
    return this.processor.getMessages().flatMap((message) => {
      const known = this.converted.get(message);
      if (known !== undefined) return known;
      const rows = toRows(message, this.stored);
      this.converted.set(message, rows);
      return rows;
    });
  }

  has(id: string): boolean {
    return this.processor.getMessages().some((message) => message.id === id);
  }

  /**
   * Reconcile stored history by message id so unchanged messages keep their
   * exact `UIMessage` and wire `Message` object identity across seed → hydrate
   * (D-259 switching cache).
   */
  load(rows: readonly Message[]): void {
    this.unplaced = [];
    const priorMessages = this.processor.getMessages();
    const priorById = new Map(priorMessages.map((message) => [message.id, message]));
    const priorRowsById = new Map<string, Message[]>();
    for (const message of priorMessages) {
      const known = this.converted.get(message);
      if (known !== undefined) priorRowsById.set(message.id, known);
    }
    const priorStored = new Map(this.stored);
    this.stored.clear();
    this.remember(rows);
    this.processor.prepareAssistantMessage();
    const incoming = fromRows(rows);
    const merged = incoming.map((next) => {
      const previous = priorById.get(next.id);
      if (previous === undefined) return next;
      const prevRows = priorRowsById.get(next.id) ?? toRows(previous, priorStored);
      const nextRows = toRows(next, this.stored);
      if (
        prevRows.length === nextRows.length &&
        prevRows.every((row, index) => JSON.stringify(row) === JSON.stringify(nextRows[index]))
      ) {
        this.converted.set(previous, prevRows);
        return previous;
      }
      this.converted.set(next, nextRows);
      return next;
    });
    this.processor.setMessages(merged);
  }

  /** Seed cached messages before the live hydrate resolves. */
  seed(rows: readonly Message[]): void {
    this.load(rows);
  }

  prepend(rows: readonly Message[]): void {
    this.remember(rows);
    this.processor.prependMessages(fromRows(rows));
  }

  private remember(rows: readonly Message[]): void {
    for (const row of rows) {
      const display = displayOf(row);
      if (display !== undefined) this.stored.set(row.id, display);
    }
  }

  append(row: Message): void {
    this.remember([row]);
    this.processor.setMessages([...this.processor.getMessages(), ...fromRows([row])]);
    this.place();
  }

  remove(ids: ReadonlySet<string> | 'all'): void {
    this.processor.setMessages(
      ids === 'all' ? [] : this.processor.getMessages().filter((message) => !ids.has(message.id)),
    );
  }

  attach(overlay: AttachmentOverlay): void {
    this.unplaced.push(overlay);
    this.place();
  }

  beginRun(): void {
    this.processor.prepareAssistantMessage();
  }

  apply(chunk: StreamChunk): void {
    // A run that stops for an approval sends the model's copy of the thread: no
    // notices or files, and rows older than the loaded page. Everything it
    // streamed is here already, so taking that copy would only lose rows.
    if (chunk.type === EventType.MESSAGES_SNAPSHOT) return;
    this.processor.processChunk(chunk);
    this.place();
  }

  /** Takes back the end of a reply: the server found that text was reasoning. */
  withdraw({ messageId, length }: TextWithdrawnEvent): void {
    const messages = this.processor.getMessages();
    const at = messages.findIndex((message) => message.id === messageId);
    const message = messages[at];
    if (message?.role !== 'assistant') return;
    let left = length;
    const parts = message.parts
      .toReversed()
      .map((part) => {
        if (part.type !== 'text' || left === 0) return part;
        const taken = Math.min(left, part.content.length);
        left -= taken;
        return { ...part, content: part.content.slice(0, part.content.length - taken) };
      })
      .toReversed();
    this.processor.setMessages(messages.with(at, { ...message, parts }));
    // The processor also keeps the text it has streamed so far, and would write
    // it back with the next delta. Without it, the delta continues the message.
    this.processor.prepareAssistantMessage();
  }

  private place(): void {
    if (this.unplaced.length === 0) return;
    const messages = this.processor.getMessages();
    let next = messages;
    this.unplaced = this.unplaced.filter((overlay) => {
      let at = next.findIndex((message) => message.id === overlay.messageId);
      if (at === -1 && overlay.toolCallId !== undefined)
        at = next.findLastIndex((message) =>
          message.parts.some((part) => part.type === 'tool-call' && part.id === overlay.toolCallId),
        );
      const message = next[at];
      if (message === undefined) return true;
      const crewaid = crewaidMetadataIn(message);
      const held = new Set(crewaid.attachments.map((file) => file.id));
      const added = overlay.attachments.filter((file) => !held.has(file.id));
      if (added.length === 0) return false;
      const attachments = [
        ...crewaid.attachments,
        ...added.map(({ id, filename, mimeType, sizeBytes, kind, durationMs }) => ({
          id,
          filename,
          mimeType,
          sizeBytes,
          kind,
          durationMs,
        })),
      ];
      next = next.with(at, {
        ...message,
        metadata: { ...message.metadata, crewaid: { ...crewaid, attachments } },
      });
      return false;
    });
    if (next !== messages) this.processor.setMessages(next);
  }
}
