import { currentLocale } from '../i18n/i18n';
import {
  decideRunDisplay,
  isHiddenOperatorMessage,
  isOutputToolCall,
  mergeWebSources,
  messageDisplay,
  projectPublicSpeech,
  toolResultFailed,
  visualAsksPerson,
  type MessageDisplay,
  type RequestReceipt,
  type RunDisplayStatus,
  type RunStep,
  type WebSource,
} from '@crewaid/shared';
import { crewaidMetadataIn } from './messageMetadata';
import { extractWebSourcesFromToolOutput } from './webSources';
export { crewaidMetadataIn } from './messageMetadata';
import type { PendingApproval } from '../state/chatReducer';
import type { Message } from '@ag-ui/core';
import type { AnyPart } from '../components/PartRenderer';
import { groupReasoning } from '../components/ReasoningPart';
import { foldToolParts, groupToolActivity } from '../components/tools/toolParts';
import {
  formatDateLabel,
  formatTimeLabel,
  incompleteReason,
  toAttachmentViews,
  type TranscriptMessage,
} from '../state/viewTypes';
import type { WorkReceiptPart } from '../state/transcriptRows';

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
  display?: MessageDisplay,
): AnyPart[] {
  // An output row is kept for its cards alone (D-215): the text beside them
  // and the other calls of its step are work, which the receipt holds.
  const output = display === 'output';
  const kept =
    output && message.role === 'assistant'
      ? new Set(
          callFacts(message, related, approvals)
            .filter((call) => call.output || call.asks)
            .map((call) => call.id),
        )
      : undefined;
  const result: AnyPart[] = [];
  for (const item of related) {
    if (output) break;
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
  else if (!output) {
    // D-259: a bot's step text never reaches here as a bubble. The projection
    // decides first which rows are its reply, its asks and its outputs, and
    // folds the rest behind the request's receipt, so this text is shown only
    // when it is something the bot said to the person; nothing shown is ever
    // taken back.
    const author = crewaidMetadataIn(message).author;
    result.push(
      ...(author === 'USER'
        ? content(message).map((part) =>
            part.type === 'text' ? { ...part, verbatim: true as const } : part,
          )
        : content(message)),
    );
  }
  if (message.role === 'assistant') {
    const calls = object(object(metadata(message)?.['tanstack'])?.['toolCallMetadata']);
    for (const call of message.toolCalls ?? []) {
      if (kept !== undefined && !kept.has(call.id)) continue;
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
  for (const item of related)
    if (item.role === 'tool' && (kept === undefined || kept.has(item.toolCallId)))
      result.push(toolResult(item));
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
  display?: MessageDisplay,
  webSources?: readonly WebSource[],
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
    parts: parts(message, related, live, approvals, display),
    timeLabel: formatTimeLabel(createdAt),
    dateLabel: formatDateLabel(createdAt),
    createdAt: createdAt.getTime(),
    stopReason: crewaid.stopReason,
    ...(live ? { live: true as const } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(crewaid.taskId !== null ? { taskId: crewaid.taskId } : {}),
    ...(crewaid.routineId !== null ? { routineId: crewaid.routineId } : {}),
    ...(crewaid.initiativeId !== null ? { initiativeId: crewaid.initiativeId } : {}),
    ...(related.length > 0 ? { foldedMessageIds: related.map((item) => item.id) } : {}),
    ...(crewaid.chainId !== null ? { chainId: crewaid.chainId } : {}),
    ...(crewaid.startsTopic ? { startsTopic: true as const } : {}),
    ...(display === undefined ? {} : { display }),
    ...(webSources !== undefined && webSources.length > 0 ? { webSources } : {}),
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
  /** The id of a hidden wakeup row skipped right before this row. */
  hiddenTrigger?: string;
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
  // A hidden wakeup user row skipped before the next visible group (older server).
  let pendingHiddenTrigger: string | undefined;
  const pushRow = (group: Group) => {
    if (pendingHiddenTrigger !== undefined) {
      group.hiddenTrigger = pendingHiddenTrigger;
      pendingHiddenTrigger = undefined;
    }
    rows.push(group);
  };
  const flushReasoning = () => {
    for (const message of reasoning) pushRow({ message, related: [] });
    reasoning = [];
  };
  for (const message of messages) {
    // Internal model-only `[System Event]` wakeups and retired continuation or
    // token-budget notices add no action for the person. Suppress stored rows
    // as well as live ones, without hiding ordinary text.
    if (isHiddenOperatorMessage(crewaidMetadataIn(message).author, rawTextOf(message))) {
      // A wakeup still starts the bot's next request, though it is never
      // shown: the step before it is over, not the one being written.
      if (message.role === 'user') {
        flushReasoning();
        const last = rows.at(-1);
        if (last !== undefined) last.endsRequest = true;
        pendingHiddenTrigger = message.id;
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
    pushRow(group);
    if (message.role === 'assistant')
      for (const call of message.toolCalls ?? []) calls.set(call.id, group);
  }
  flushReasoning();
  // A run that answers another trigger has started but streamed nothing
  // yet (a wakeup's run, whose wakeup row the server never sends): the
  // request before it is over, so its last step is not being written.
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
/** One tool call of a bot step, with what its result and the approvals say. */
interface CallFact {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly resultMessageId: string | null;
  readonly failed: boolean;
  readonly approvalRequested: boolean;
  /** A card the person keeps (D-215). */
  readonly output: boolean;
  /** The person is asked to decide on it. */
  readonly asks: boolean;
}

function callFacts(
  message: Extract<Message, { role: 'assistant' }>,
  related: readonly Message[],
  approvals: readonly PendingApproval[],
): CallFact[] {
  const calls = object(object(metadata(message)?.['tanstack'])?.['toolCallMetadata']);
  return (message.toolCalls ?? []).map((call) => {
    let input: unknown;
    try {
      input = JSON.parse(call.function.arguments) as unknown;
    } catch {
      input = undefined;
    }
    const name = call.function.name;
    const result = related.find(
      (item): item is Extract<Message, { role: 'tool' }> =>
        item.role === 'tool' && item.toolCallId === call.id,
    );
    const part = result === undefined ? undefined : toolResult(result);
    const failed =
      part?.type === 'tool-error' ||
      (part?.type === 'tool-result' && toolResultFailed(name, part['output'], input));
    const approvalRequested =
      approvals.some((approval) => approval.toolCallId === call.id) ||
      object(object(calls?.[call.id])?.['approval'])?.['needsApproval'] === true;
    return {
      id: call.id,
      name,
      input,
      resultMessageId: result?.id ?? null,
      failed,
      approvalRequested,
      output: isOutputToolCall(name, failed, input),
      asks: approvalRequested || (name === 'present_visual' && !failed && visualAsksPerson(input)),
    };
  });
}

/** When the server says a row was written, in epoch ms. */
function stampOf(message: Message): number | undefined {
  const stamp = object(metadata(message)?.['tanstack'])?.['createdAt'];
  if (typeof stamp !== 'string' && typeof stamp !== 'number') return undefined;
  const at = new Date(stamp).getTime();
  return Number.isNaN(at) ? undefined : at;
}

/** The run a row came from: stamped by Crewaid, or tagged by TanStack. */
function runIdOf(message: Message): string | undefined {
  const stamped = crewaidMetadataIn(message).runId;
  if (stamped !== null) return stamped;
  const tagged = object(object(metadata(message)?.['tanstack'])?.['run'])?.['id'];
  return typeof tagged === 'string' ? tagged : undefined;
}

/** A step the thread's own bot wrote: not a notice, and not a teammate's. */
function isOwnStep(
  message: Message,
  botId: string,
): message is Extract<Message, { role: 'assistant' }> {
  if (message.role !== 'assistant') return false;
  const crewaid = crewaidMetadataIn(message);
  return crewaid.author === 'BOT' && (crewaid.fromBotId === null || crewaid.fromBotId === botId);
}

/** What the projection knows beyond the rows: the run being read, and the server's receipts. */
export interface ProjectionContext {
  /** The trigger of the run being read, once it names one. */
  readonly streamingTrigger?: string | undefined;
  /** The run being read, while the bot is generating. */
  readonly liveRunId?: string | undefined;
  /** How each run this window read ended. */
  readonly runStatuses?: ReadonlyMap<string, RunDisplayStatus>;
  /** Measured durations (ms) for runs that finished live in this window. */
  readonly runDurations?: ReadonlyMap<string, number>;
  /** Each request's work, summarised by the server (D-259). */
  readonly receipts?: readonly RequestReceipt[];
  /**
   * True while painting a cached thread copy before live hydrate settles.
   * Rows whose run has no stored display or known terminal status stay folded
   * as running so mid-step text never flashes as a reply bubble on switch-back.
   */
  readonly unverifiedCache?: boolean | undefined;
}

interface Placed extends Group {
  /** The request the row belongs to: the trigger it answers, or its place in the thread. */
  readonly request: string;
  readonly requestNo: number;
  /** Set on the thread's own bot steps. */
  display?: MessageDisplay;
  /** The step's run is still being read. */
  liveRun?: true;
  /** Failed calls of this step, counted for a receipt the server did not send. */
  failed?: number;
  runId?: string | undefined;
}

/**
 * D-259: which of the thread's own bot steps are its reply, its asks, its
 * outputs and its steps. The server's stored answer wins; otherwise the shared
 * rule decides each run over the rows held here: a run still being read has no
 * reply yet, so all its text is step text.
 */
function placeRows(
  grouped: readonly Group[],
  botId: string,
  generating: boolean,
  approvals: readonly PendingApproval[],
  context: ProjectionContext,
): Placed[] {
  let requestNo = 0;
  let visibleTrigger: string | undefined;
  let ended = false;
  const placed: Placed[] = grouped.map((group) => {
    const { message } = group;
    if (message.role === 'user') {
      requestNo += 1;
      visibleTrigger = message.id;
    } else if (group.hiddenTrigger !== undefined) {
      requestNo += 1;
      visibleTrigger = group.hiddenTrigger;
    } else if (ended) {
      requestNo += 1;
      visibleTrigger = undefined;
    }
    ended = group.endsRequest === true;
    const fallback = visibleTrigger ?? `request-${requestNo}`;
    const triggerId = isOwnStep(message, botId) ? crewaidMetadataIn(message).triggerId : undefined;
    return { ...group, request: triggerId ?? fallback, requestNo };
  });
  const streamingRequestNo = requestNo + (ended ? 1 : 0);
  const runs = new Map<string, Array<{ at: Placed; step: RunStep }>>();
  for (const at of placed) {
    const { message, related } = at;
    if (!isOwnStep(message, botId)) continue;
    const facts = callFacts(message, related, approvals);
    at.failed = facts.filter((call) => call.failed).length;
    at.runId = runIdOf(message);
    const stored = crewaidMetadataIn(message).display;
    if (stored !== undefined) {
      at.display = stored;
      continue;
    }
    const status = at.runId === undefined ? undefined : context.runStatuses?.get(at.runId);
    const streaming =
      context.streamingTrigger !== undefined
        ? at.request === context.streamingTrigger
        : at.requestNo === streamingRequestNo;
    if (
      status === undefined &&
      generating &&
      // Which run is being read, when both sides know; else the request streaming.
      (at.runId !== undefined && context.liveRunId !== undefined
        ? at.runId === context.liveRunId
        : streaming)
    ) {
      at.liveRun = true;
      // A card is the person's the moment it is shown (D-215), and the text
      // beside a decision is what the person is asked, so neither waits for
      // the run to end.
      const asks = facts.some((call) => call.asks);
      at.display =
        asks && projectPublicSpeech(rawTextOf(message)).trim() !== ''
          ? 'ask'
          : asks || facts.some((call) => call.output)
            ? 'output'
            : 'step';
      continue;
    }
    // App-written bot rows (welcome lines, standalone voice replies) carry
    // explicit `crewaid` metadata with `runId: null` and no tool calls or
    // folded reasoning/results. Match the server (`runId IS NULL` is always
    // shown) while still classifying older-server `noMeta` rows and tool/work steps.
    const hasCrewaidMeta = object(metadata(message)?.['crewaid']) !== undefined;
    if (at.runId === undefined && hasCrewaidMeta && facts.length === 0 && at.related.length === 0) {
      continue;
    }
    const key = at.runId ?? `request:${at.request}`;
    const steps = runs.get(key) ?? [];
    steps.push({
      at,
      step: {
        id: message.id,
        hasText: projectPublicSpeech(rawTextOf(message)).trim() !== '',
        toolCalls: facts,
      },
    });
    runs.set(key, steps);
  }
  for (const steps of runs.values()) {
    const runId = steps[0]?.at.runId;
    const knownStatus = runId === undefined ? undefined : context.runStatuses?.get(runId);
    const status =
      knownStatus ??
      (context.unverifiedCache === true && runId !== undefined ? 'running' : 'completed');
    const display = decideRunDisplay(
      steps.map(({ step }) => step),
      status,
    );
    for (const { at, step } of steps) at.display = messageDisplay(step.id, display);
  }
  // A file a step attached is the person's, like a card (D-215): its row stays
  // in the thread for the file, without the step's text.
  for (const at of placed)
    if (
      at.display === 'step' &&
      [at.message, ...at.related].some((item) => crewaidMetadataIn(item).attachments.length > 0)
    )
      at.display = 'output';
  return placed;
}

function liveWebSourcesIn(at: Placed): WebSource[] {
  if (at.message.role !== 'assistant') return [];
  const callById = new Map<string, { readonly name: string; readonly input: unknown }>();
  for (const call of at.message.toolCalls ?? []) {
    if (call.function.name !== 'web_search' && call.function.name !== 'web_fetch') continue;
    let input: unknown;
    try {
      input = JSON.parse(call.function.arguments) as unknown;
    } catch {
      input = undefined;
    }
    callById.set(call.id, { name: call.function.name, input });
  }
  if (callById.size === 0) return [];
  let collected: WebSource[] = [];
  for (const item of at.related) {
    if (item.role !== 'tool') continue;
    const call = callById.get(item.toolCallId);
    if (call === undefined) continue;
    const part = toolResult(item);
    if (part.type !== 'tool-result') continue;
    if (toolResultFailed(call.name, part['output'], call.input)) continue;
    const extracted = extractWebSourcesFromToolOutput(call.name, part['output']);
    if (extracted.length > 0) collected = mergeWebSources(collected, extracted);
  }
  return collected;
}

const RECEIPT_PREFIX = 'receipt:';

export function createTranscriptProjection(botId: string) {
  const cached = new Map<string, { signature: string; row: TranscriptMessage }>();
  return (
    messages: readonly Message[],
    generating: boolean,
    approvals: readonly PendingApproval[] = [],
    context: ProjectionContext = {},
  ): TranscriptMessage[] => {
    const grouped = groups(messages, generating ? context.streamingTrigger : undefined);
    const placed = placeRows(grouped, botId, generating, approvals, context);
    // "Today" and "Yesterday" change at midnight, so a cached row is reused
    // only on the day it was drawn.
    const today = new Date().toDateString();
    const locale = currentLocale();
    const kept = new Set<string>();
    const project = (
      { message, related, display }: Placed,
      live: boolean,
      webSources?: readonly WebSource[],
    ): { row: TranscriptMessage; signature: string } => {
      kept.add(message.id);
      const signature = JSON.stringify([
        locale,
        today,
        message,
        related,
        live,
        display ?? null,
        webSources ?? null,
        message.role === 'assistant'
          ? approvals.filter((approval) =>
              message.toolCalls?.some((call) => call.id === approval.toolCallId),
            )
          : [],
      ]);
      const previous = cached.get(message.id);
      if (previous?.signature === signature) return previous;
      const projected = {
        signature,
        row: row(
          message,
          related,
          botId,
          live,
          previous?.row.createdAt ?? Date.now(),
          approvals,
          display,
          webSources,
        ),
      };
      cached.set(message.id, projected);
      return projected;
    };
    // Only the step streaming now is live: not a notice, and not the last
    // step of a request that is over while another run starts.
    const liveAt = (index: number) => {
      const at = placed[index];
      return (
        at !== undefined &&
        generating &&
        index === placed.length - 1 &&
        at.endsRequest !== true &&
        ((at.message.role === 'assistant' && !isNotice(at.message)) ||
          at.message.role === 'reasoning')
      );
    };

    // Each request's receipt: the steps it holds, and where it stands.
    const byTrigger = new Map(
      (context.receipts ?? []).map((receipt) => [receipt.triggerId, receipt]),
    );
    interface Request {
      held: number[];
      own: number[];
      shown: number;
      first?: number;
      trigger?: number;
    }
    const requests = new Map<string, Request>();
    const requestOf = (key: string) => {
      let found = requests.get(key);
      if (found === undefined) {
        found = { held: [], own: [], shown: 0 };
        requests.set(key, found);
      }
      return found;
    };
    placed.forEach((at, index) => {
      if (at.message.role === 'user' && byTrigger.has(at.message.id))
        requestOf(at.message.id).trigger ??= index;
      if (at.display === undefined) return;
      const request = requestOf(at.request);
      request.own.push(index);
      if (at.display === 'step') request.held.push(index);
      else request.shown += 1;
      if (at.display === 'step' || at.display === 'output') request.first ??= index;
    });
    const webSourcesByIndex = new Map<number, readonly WebSource[]>();
    for (const [key, request] of requests) {
      let liveSources: WebSource[] = [];
      for (const index of request.own) {
        const at = placed[index];
        if (at === undefined) continue;
        const stepSources = liveWebSourcesIn(at);
        if (stepSources.length > 0) liveSources = mergeWebSources(liveSources, stepSources);
      }
      const mergedSources = mergeWebSources(liveSources, byTrigger.get(key)?.webSources ?? []);
      if (mergedSources.length === 0) continue;
      let targetIndex: number | undefined;
      for (let i = request.own.length - 1; i >= 0; i -= 1) {
        const idx = request.own[i];
        if (idx !== undefined && placed[idx]?.display === 'reply') {
          targetIndex = idx;
          break;
        }
      }
      if (targetIndex === undefined) {
        for (let idx = placed.length - 1; idx >= 0; idx -= 1) {
          const candidate = placed[idx];
          if (
            candidate !== undefined &&
            candidate.request === key &&
            candidate.display === undefined &&
            isOwnStep(candidate.message, botId)
          ) {
            targetIndex = idx;
            break;
          }
        }
      }
      if (targetIndex !== undefined) webSourcesByIndex.set(targetIndex, mergedSources);
    }
    const receiptBefore = new Map<number, string>();
    const receiptAfter = new Map<number, string>();
    for (const [key, request] of requests) {
      const server = byTrigger.get(key);
      const hidden =
        request.held.length > 0 || (server !== undefined && server.steps > request.shown);
      if (!hidden) continue;
      const at = request.first ?? request.own[0];
      if (at !== undefined) receiptBefore.set(at, key);
      else if (request.trigger !== undefined) receiptAfter.set(request.trigger, key);
    }
    const receipt = (key: string, anchor: TranscriptMessage | undefined): TranscriptMessage => {
      const request = requestOf(key);
      const server = byTrigger.get(key);
      const stepRows = request.held.map((index) => project(placed[index]!, liveAt(index)));
      const own = request.own.map((index) => placed[index]!);
      const live = own.some((at) => at.liveRun === true);
      // From the rows' own times, so a reused and a fresh projection agree.
      const times = request.own.flatMap((index) => {
        const stamp = stampOf(placed[index]!.message);
        return stamp === undefined ? [] : [stamp];
      });
      const createdAt =
        times.length > 0
          ? Math.min(...times)
          : ((stepRows[0]?.row ?? anchor)?.createdAt ?? Date.now());
      const serverRunIds = new Set(server?.runIds ?? []);
      const localRunIds = [
        ...new Set(own.flatMap((at) => (at.runId === undefined ? [] : [at.runId]))),
      ];
      const extraRunIds = localRunIds.filter((id) => !serverRunIds.has(id));
      const runIds = [...(server?.runIds ?? []), ...extraRunIds];
      const extraOwn = own.filter((at) => at.runId === undefined || !serverRunIds.has(at.runId));
      const extraSteps = extraOwn.length;
      const extraFailed = extraOwn.reduce((sum, at) => sum + (at.failed ?? 0), 0);
      const measuredExtraMs = extraRunIds.reduce(
        (sum, id) => sum + (context.runDurations?.get(id) ?? 0),
        0,
      );
      const fallbackSpanMs = times.length > 0 ? Math.max(...times) - Math.min(...times) : 0;
      const workingMs =
        server === undefined
          ? measuredExtraMs > 0
            ? measuredExtraMs
            : fallbackSpanMs
          : server.workingMs + measuredExtraMs;
      const part: WorkReceiptPart = {
        type: 'work-receipt',
        triggerId: key,
        runIds,
        startedAt: server?.startedAt.getTime() ?? createdAt,
        workingMs,
        steps:
          (server?.steps ?? 0) + (server === undefined || extraRunIds.length > 0 ? extraSteps : 0),
        failed:
          (server?.failed ?? 0) +
          (server === undefined || extraRunIds.length > 0 ? extraFailed : 0),
        live,
        stepMessageIds: request.held.map((index) => placed[index]!.message.id),
        stepRows: stepRows.map(({ row: step }) => step),
      };
      const id = `${RECEIPT_PREFIX}${key}`;
      kept.add(id);
      const signature = JSON.stringify([
        locale,
        today,
        { ...part, stepRows: undefined },
        stepRows.map((step) => step.signature),
        createdAt,
      ]);
      const previous = cached.get(id);
      if (previous?.signature === signature) return previous.row;
      const folded = request.held.flatMap((index) => {
        const at = placed[index]!;
        return [at.message.id, ...at.related.map((item) => item.id)];
      });
      // A stopped or failed step is hidden, but how it ended is a failure, and
      // failures are never hidden: its note moves onto the receipt.
      const ending = stepRows.findLast(
        ({ row: step }) => incompleteReason(step.stopReason) !== null,
      )?.row.stopReason;
      const at = new Date(createdAt);
      const drawn: TranscriptMessage = {
        id,
        author: 'BOT',
        parts: [part],
        ...(ending === undefined || ending === null ? {} : { stopReason: ending }),
        timeLabel: formatTimeLabel(at),
        dateLabel: formatDateLabel(at),
        createdAt,
        ...(folded.length > 0 ? { foldedMessageIds: folded } : {}),
      };
      cached.set(id, { signature, row: drawn });
      return drawn;
    };

    const rows: TranscriptMessage[] = [];
    placed.forEach((at, index) => {
      if (at.display === 'step') {
        const key = receiptBefore.get(index);
        if (key !== undefined) rows.push(receipt(key, undefined));
        return;
      }
      const drawn = project(
        at,
        at.display === undefined && liveAt(index),
        webSourcesByIndex.get(index),
      ).row;
      const before = receiptBefore.get(index);
      if (before !== undefined) rows.push(receipt(before, drawn));
      rows.push(drawn);
      const after = receiptAfter.get(index);
      if (after !== undefined) rows.push(receipt(after, drawn));
    });
    for (const id of cached.keys()) if (!kept.has(id)) cached.delete(id);
    return rows;
  };
}
export function toTranscript(
  messages: readonly Message[],
  botId: string,
  generating: boolean,
  context: ProjectionContext = {},
): TranscriptMessage[] {
  return createTranscriptProjection(botId)(messages, generating, [], context);
}

/**
 * Projects wire messages returned by `GET /bots/:id/chat/steps` into ordered
 * step rows for an opened work receipt (D-259). The reply bubble is already in
 * the thread, so it is skipped here; every other step keeps its text and tools.
 */
export function toReceiptSteps(messages: readonly Message[], botId: string): TranscriptMessage[] {
  const fallback = Date.now();
  return groups(messages)
    .filter((group) => crewaidMetadataIn(group.message).display !== 'reply')
    .map((group) => row(group.message, group.related, botId, false, fallback));
}
