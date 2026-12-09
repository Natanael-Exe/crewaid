import { currentLocale } from '../i18n/i18n';
import { isHiddenOperatorMessage, projectPublicSpeech } from '@crewaid/shared';
import { crewaidMetadataIn } from './messageMetadata';
export { crewaidMetadataIn } from './messageMetadata';
import type { PendingApproval } from '../state/chatReducer';
import type { Message } from '@ag-ui/core';
import type { AnyPart } from '../components/PartRenderer';
import { groupReasoning } from '../components/ReasoningPart';
import { foldToolParts, groupToolActivity } from '../components/tools/toolParts';
import {
  formatDateLabel,
  formatTimeLabel,
  toAttachmentViews,
  type TranscriptMessage,
} from '../state/viewTypes';

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function metadata(message: Message): Record<string, unknown> | undefined {
  const value: unknown = message.metadata;
  return object(value);
}
function content(message: Message): AnyPart[] {
  const body: unknown = message.content;
  if (typeof body === 'string') return body === '' ? [] : [{ type: 'text', text: body }];
  if (!Array.isArray(body)) return [];
  return body.flatMap((part: unknown) => {
    const value = object(part);
    if (value?.['type'] === 'text' && typeof value['text'] === 'string')
      return [{ type: 'text', text: value['text'] }];
    return [{ type: typeof value?.['type'] === 'string' ? value['type'] : 'unknown' }];
  });
}
/** The message inside TanStack's `{"error": "..."}` tool-failure envelope. */
function errorEnvelopeText(result: unknown): string | undefined {
  if (typeof result !== 'string') return undefined;
  try {
    const error = object(JSON.parse(result) as unknown)?.['error'];
    return typeof error === 'string' && error !== '' ? error : undefined;
  } catch {
    return undefined;
  }
}
function toolResult(message: Extract<Message, { role: 'tool' }>): AnyPart {
  const fields = object(metadata(message)?.['tanstack']);
  const outcome: unknown = fields?.['toolResultOutcome'];
  const original = object(fields?.['toolResult']);
  const rich = original?.['content'];
  const result: unknown = Array.isArray(rich)
    ? rich
        .map((part: unknown) => {
          const text = object(part)?.['content'];
          return typeof text === 'string' ? text : '';
        })
        .join('')
    : message.content;
  if (outcome !== undefined) return { type: 'tool-output-denied', toolCallId: message.toolCallId };
  const state = object(fields?.['toolResult']);
  // A live failure carries no `error` field: TanStack marks its TOOL_CALL_RESULT
  // with `metadata.tanstack.state = 'output-error'` and the content is its
  // `{"error": "..."}` envelope. Missing that rendered a refused call as a
  // success with nothing to show (a visual card failed with no reason).
  if (
    message.error !== undefined ||
    state?.['state'] === 'error' ||
    fields?.['state'] === 'output-error'
  )
    return {
      type: 'tool-error',
      toolCallId: message.toolCallId,
      error: message.error ?? state?.['error'] ?? errorEnvelopeText(result) ?? result,
    };
  return { type: 'tool-result', toolCallId: message.toolCallId, output: result };
}
function parts(
  message: Message,
  related: readonly Message[],
  live: boolean,
  approvals: readonly PendingApproval[],
  demotePreTool: boolean,
): AnyPart[] {
  const result: AnyPart[] = [];
  for (const item of related) {
    if (item.role === 'reasoning')
      result.push({
        type: 'reasoning',
        text: typeof item.content === 'string' ? item.content : '',
        ...(live ? { state: 'streaming' } : {}),
      });
  }
  if (message.role === 'reasoning')
    result.push({
      type: 'reasoning',
      text: typeof message.content === 'string' ? message.content : '',
      ...(live ? { state: 'streaming' } : {}),
    });
  else if (message.role === 'tool') result.push(toolResult(message));
  else {
    const author = crewaidMetadataIn(message).author;
    const textParts =
      author === 'USER'
        ? content(message).map((part) =>
            part.type === 'text' ? { ...part, verbatim: true as const } : part,
          )
        : content(message);
    // Assistant text on a tool-calling step is pre-tool working narration, not
    // the settled reply. Keep it out of permanent speech bubbles (folded into
    // the work log when "Show thinking and actions" is enabled) — but only
    // when the run says something after it. `preToolNarration` alone decides
    // which steps those are; it marks only the bot's own tool-calling steps.
    if (demotePreTool) {
      for (const part of textParts) {
        if (part.type === 'text' && typeof part.text === 'string') {
          result.push({ type: 'work-note', text: part.text });
        } else {
          result.push(part);
        }
      }
    } else {
      result.push(...textParts);
    }
  }
  if (message.role === 'assistant') {
    const calls = object(object(metadata(message)?.['tanstack'])?.['toolCallMetadata']);
    for (const call of message.toolCalls ?? []) {
      let input: unknown;
      try {
        input = JSON.parse(call.function.arguments) as unknown;
      } catch {
        input = undefined;
      }
      result.push({ type: 'tool-call', toolCallId: call.id, toolName: call.function.name, input });
      const pending = approvals.find((row) => row.toolCallId === call.id);
      const approval =
        pending === undefined
          ? object(object(calls?.[call.id])?.['approval'])
          : {
              needsApproval: true,
              ...(pending.answered === undefined
                ? {}
                : { approved: pending.answered === 'approved' }),
            };
      if (approval?.['needsApproval'] === true) {
        result.push({ type: 'tool-approval-request', toolCallId: call.id });
        if (typeof approval['approved'] === 'boolean')
          result.push({
            type: 'tool-approval-response',
            toolCallId: call.id,
            approved: approval['approved'],
          });
      }
    }
  }
  for (const item of related) if (item.role === 'tool') result.push(toolResult(item));
  const structured = object(object(metadata(message)?.['tanstack'])?.['structuredOutput']);
  if (structured !== undefined) result.push({ type: 'structured-output', ...structured });
  const resources = object(metadata(message)?.['tanstack'])?.['uiResources'];
  if (Array.isArray(resources))
    for (const resource of resources)
      result.push({
        type:
          typeof object(resource)?.['type'] === 'string'
            ? String(object(resource)?.['type'])
            : 'ui-resource',
      });
  return groupReasoning(groupToolActivity(foldToolParts(result)));
}
function row(
  message: Message,
  related: readonly Message[],
  botId: string,
  live: boolean,
  fallback: number,
  approvals: readonly PendingApproval[] = [],
  demotePreTool = false,
): TranscriptMessage {
  const crewaid = crewaidMetadataIn(message);
  const stamp = object(metadata(message)?.['tanstack'])?.['createdAt'];
  const createdAt = new Date(
    typeof stamp === 'string' || typeof stamp === 'number' ? stamp : fallback,
  );
  const byId = new Map<string, (typeof crewaid.attachments)[number]>();
  for (const item of [message, ...related]) {
    for (const attachment of crewaidMetadataIn(item).attachments) {
      if (!byId.has(attachment.id)) byId.set(attachment.id, attachment);
    }
  }
  const attachments = toAttachmentViews([...byId.values()]);
  return {
    id: message.id,
    author: crewaid.author === 'USER' ? 'USER' : crewaid.author === 'SYSTEM' ? 'SYSTEM' : 'BOT',
    parts: parts(message, related, live, approvals, demotePreTool),
    timeLabel: formatTimeLabel(createdAt),
    dateLabel: formatDateLabel(createdAt),
    createdAt: createdAt.getTime(),
    stopReason: crewaid.stopReason,
    ...(live ? { live: true as const } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(crewaid.taskId !== null ? { taskId: crewaid.taskId } : {}),
    ...(crewaid.routineId !== null ? { routineId: crewaid.routineId } : {}),
    ...(related.length > 0 ? { foldedMessageIds: related.map((item) => item.id) } : {}),
    ...(crewaid.chainId !== null ? { chainId: crewaid.chainId } : {}),
    ...(crewaid.startsTopic ? { startsTopic: true as const } : {}),
    ...(crewaid.author === 'BOT' && crewaid.fromBotId !== null && crewaid.fromBotId !== botId
      ? { fromBotId: crewaid.fromBotId }
      : {}),
  };
}
export function toTranscriptMessage(
  message: Message,
  botId: string,
  live = false,
): TranscriptMessage {
  return row(message, [], botId, live, Date.now());
}

function rawTextOf(message: Message): string {
  const body: unknown = message.content;
  if (typeof body === 'string') return body;
  if (!Array.isArray(body)) return '';
  return body
    .map((part: unknown) => {
      const value = object(part);
      return value?.['type'] === 'text' && typeof value['text'] === 'string' ? value['text'] : '';
    })
    .join('');
}

/**
 * Crewaid's own notices (limits, stalls, chain reports, "New topic") arrive
 * as assistant rows authored by SYSTEM. They are neither the bot speaking nor
 * a step of its run, so they never count as its reply or take its reasoning.
 */
function isNotice(message: Message): boolean {
  return crewaidMetadataIn(message).author === 'SYSTEM';
}

interface Group {
  message: Message;
  related: Message[];
  /**
   * The bot's next request starts after this row, though nothing shown says
   * so: a wakeup follows it, or the next step, or the run still streaming,
   * answers another trigger.
   */
  endsRequest?: true;
}

/**
 * Fold protocol reasoning/result fan-outs into the canonical assistant anchor.
 * `streamingTrigger` is the trigger of the run being read, once it names one.
 */
function groups(messages: readonly Message[], streamingTrigger?: string): Group[] {
  const rows: Group[] = [];
  const calls = new Map<string, Group>();
  let reasoning: Message[] = [];
  // The trigger of the last bot step that named one.
  let trigger: string | undefined;
  const flushReasoning = () => {
    for (const message of reasoning) rows.push({ message, related: [] });
    reasoning = [];
  };
  for (const message of messages) {
    // Internal model-only `[System Event]` wakeups and retired continuation or
    // token-budget notices add no action for the person. Suppress stored rows
    // as well as live ones, without hiding ordinary text.
    if (isHiddenOperatorMessage(crewaidMetadataIn(message).author, rawTextOf(message))) {
      // A wakeup still starts the bot's next request, though it is never shown:
      // the reply before it stays a reply, and the request gets its own opening line.
      if (message.role === 'user') {
        flushReasoning();
        const last = rows.at(-1);
        if (last !== undefined) last.endsRequest = true;
      }
      continue;
    }
    if (message.role === 'reasoning') {
      reasoning.push(message);
      continue;
    }
    if (message.role === 'tool') {
      const owner = calls.get(message.toolCallId);
      if (owner !== undefined) {
        owner.related.push(message);
        continue;
      }
    }
    const step = message.role === 'assistant' && !isNotice(message);
    // A step answering another trigger than the step before it is the bot's
    // next request. Today's server sends no row for a wakeup, so this is the
    // only sign one started; continuations and approval resumes keep the
    // trigger, so they stay the same request.
    const triggerId = step ? crewaidMetadataIn(message).triggerId : undefined;
    if (triggerId !== undefined && triggerId !== null) {
      const last = rows.at(-1);
      if (trigger !== undefined && trigger !== triggerId && last !== undefined)
        last.endsRequest = true;
      trigger = triggerId;
    }
    if (!step) flushReasoning();
    const group: Group = { message, related: step ? reasoning : [] };
    reasoning = [];
    rows.push(group);
    if (message.role === 'assistant')
      for (const call of message.toolCalls ?? []) calls.set(call.id, group);
  }
  flushReasoning();
  // A run that answers another trigger has started but streamed nothing
  // yet (a wakeup's run, whose wakeup row the server never sends): the
  // request before it is over, so its last words are its reply.
  const last = rows.at(-1);
  if (
    streamingTrigger !== undefined &&
    trigger !== undefined &&
    trigger !== streamingTrigger &&
    last !== undefined
  )
    last.endsRequest = true;
  return rows;
}
/** Whether a step of the bot's own carries text a person would see as speech. */
function speaks(message: Message): boolean {
  return (
    message.role === 'assistant' &&
    !isNotice(message) &&
    content(message).some(
      (part) => part.type === 'text' && projectPublicSpeech(String(part.text)).trim() !== '',
    )
  );
}

/**
 * Which tool-calling steps' text is working narration rather than the reply.
 *
 * Text written beside a tool call reads as "let me check…" only when the run
 * goes on to say something after it. When it does not — the run parked on an
 * approval, stopped at a limit, or the model ended on an empty step — that
 * text IS the reply, and hiding it would leave the person nothing to read.
 * While the exchange is still being produced, its steps count as narration;
 * a run that then ends without a later reply shows them again.
 *
 * The one exception is the exchange's opening line. Bots are asked to say in
 * one sentence what they are about to check before their first tool call, so
 * the person hears back within seconds instead of after the whole run; that
 * sentence is the acknowledgement, and folding it away would bring the dead
 * air back. Only a short first line qualifies — a long pre-tool paragraph is
 * still working narration, which older conversations are full of.
 */
const OPENING_LINE_MAX_CHARS = 300;

function preToolNarration(grouped: readonly Group[], generating: boolean): boolean[] {
  const demote = new Array<boolean>(grouped.length).fill(false);
  let saysLater = false;
  let openExchange = true;
  for (let index = grouped.length - 1; index >= 0; index -= 1) {
    const { message, endsRequest } = grouped[index]!;
    if (endsRequest === true) {
      saysLater = false;
      openExchange = false;
    }
    if (message.role === 'user') {
      saysLater = false;
      openExchange = false;
      continue;
    }
    // A step with no text has nothing to fold, and marking it anyway would
    // redraw its row each time the exchange opens or closes.
    if (
      message.role === 'assistant' &&
      (message.toolCalls?.length ?? 0) > 0 &&
      content(message).some((part) => part.type === 'text')
    ) {
      demote[index] = saysLater || (generating && openExchange);
    }
    if (speaks(message)) saysLater = true;
  }
  let awaitingOpener = true;
  for (let index = 0; index < grouped.length; index += 1) {
    const { message, endsRequest } = grouped[index]!;
    if (message.role === 'user') {
      awaitingOpener = true;
      continue;
    }
    if (awaitingOpener && speaks(message)) {
      awaitingOpener = false;
      if (spokenLength(message) <= OPENING_LINE_MAX_CHARS) demote[index] = false;
    }
    if (endsRequest === true) awaitingOpener = true;
  }
  return demote;
}

function spokenLength(message: Message): number {
  return content(message)
    .map((part) => (part.type === 'text' ? projectPublicSpeech(String(part.text)).trim() : ''))
    .join(' ')
    .trim().length;
}

export function createTranscriptProjection(botId: string) {
  const cached = new Map<string, { signature: string; row: TranscriptMessage }>();
  return (
    messages: readonly Message[],
    generating: boolean,
    approvals: readonly PendingApproval[] = [],
    streamingTrigger?: string,
  ): TranscriptMessage[] => {
    const grouped = groups(messages, generating ? streamingTrigger : undefined);
    const narration = preToolNarration(grouped, generating);
    const ids = new Set(grouped.map(({ message }) => message.id));
    for (const id of cached.keys()) if (!ids.has(id)) cached.delete(id);
    // "Today" and "Yesterday" change at midnight, so a cached row is reused
    // only on the day it was drawn.
    const today = new Date().toDateString();
    return grouped.map(({ message, related, endsRequest }, index) => {
      // Only the step streaming now is live: not a notice, and not the last
      // step of a request that is over while another run starts.
      const live =
        generating &&
        index === grouped.length - 1 &&
        endsRequest !== true &&
        ((message.role === 'assistant' && !isNotice(message)) || message.role === 'reasoning');
      const demotePreTool = narration[index] === true;
      const signature = JSON.stringify([
        currentLocale(),
        today,
        message,
        related,
        live,
        demotePreTool,
        message.role === 'assistant'
          ? approvals.filter((approval) =>
              message.toolCalls?.some((call) => call.id === approval.toolCallId),
            )
          : [],
      ]);
      const previous = cached.get(message.id);
      if (previous?.signature === signature) return previous.row;
      const projected = row(
        message,
        related,
        botId,
        live,
        previous?.row.createdAt ?? Date.now(),
        approvals,
        demotePreTool,
      );
      cached.set(message.id, { signature, row: projected });
      return projected;
    });
  };
}
export function toTranscript(
  messages: readonly Message[],
  botId: string,
  generating: boolean,
  streamingTrigger?: string,
): TranscriptMessage[] {
  return createTranscriptProjection(botId)(messages, generating, [], streamingTrigger);
}
