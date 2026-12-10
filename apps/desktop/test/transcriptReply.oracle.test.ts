/**
 * This oracle owns which of a bot's words are its messages, and how a
 * thread's messages fold into transcript rows. It is checked on the
 * rows that `toTranscript` and the projector `ChatThread` keeps
 * (`createTranscriptProjection(botId)`) return, and owns both in
 * `src/renderer/chat/uiMessage.ts`.
 *
 * ```ts
 * toTranscript([you, bot('Checking.', call), result, bot('Done.')], botId, false)
 *   // → 'Done.' is the reply; 'Checking.' waits in the request's receipt
 * toTranscript([you, bot('Checking.', call)], botId, true)
 *   // → no bubble: nothing a run writes while it works is its reply yet
 * createTranscriptProjection(botId)(messages, generating, approvals, { streamingTrigger })
 *   // → the rows a fresh projection returns
 * ```
 *
 * A request is everything from a trigger (a person's message, a peer bot's
 * message, or a hidden `[System Event]` wakeup) to the next one; a limit
 * continuation adds no row, so it stays in the request it continues, and a
 * notice (a SYSTEM row, which the server sends as `role: 'assistant'`)
 * starts none. Each request here is one run.
 *
 * What a bot ends a request with is its reply (D-259): once a run is no
 * longer being read, the reply of a run that finished on its own (its last
 * step calls no tool) is the last of its steps with visible text, and that
 * text alone is a message; every other step's text is held by the request's
 * receipt, and a run still being read has no reply yet. A bubble the person
 * has seen is never taken back. Exactly once: every message except
 * `[System Event]` wakeups and retired continuation and budget notices
 * appears exactly once, in thread order: as its own row, as a tool result in
 * the row of the step that called it, as reasoning in the row of the bot
 * step right after it in its request, or, for a step and what folds into it,
 * in its request's receipt, which stands where the request's first step
 * would; the hidden ones never appear. Reused matches fresh: for every
 * sequence of renders, the reused projector returns what a fresh projection
 * of the same messages returns, on any day and in any language. Unchanged
 * rows are kept: a row a fresh projection draws as it did one render earlier
 * comes back as the same object, and a row with no timestamp shows when the
 * projector first saw it. Only the current step is live: while the bot is
 * generating, the step streaming now (the last row, when it is a step of the
 * request still streaming) is live inside that request's receipt, which is
 * marked live; reasoning streaming last is a live row of its own; `live` is
 * what the working status and a call's progress line read. No throw: for
 * every thread the server can send, projecting returns.
 *
 * A history is a thread of requests, each a trigger and labelled steps: bot
 * steps (text of a known visible length, none, or no content field, padded or behind a
 * reasoning tag, with up to two tool calls whose results arrive at once, at
 * the end, or never), notices, and reasoning. The model reads those labels
 * and never runs the production classifiers (`projectPublicSpeech`,
 * `isHiddenOperatorMessage`, `decideRunDisplay`). The driver builds the
 * messages the way the server sends them and projects them; it also replays
 * the thread as it streams, half of each bot step's text first, through one
 * reused projector beside a fresh one.
 *
 * A history also says which server sends it. Today's server leaves wakeup
 * rows, retired notices and reasoning out of history, live frames and run
 * snapshots (`prisma-message-store`, `turn-event.bus`,
 * `tanstack-execution-backend`), and names on each row a run wrote the
 * message that started its request (`triggerId`); a streamed step has no
 * metadata, so the desktop gives it the trigger and the run its run
 * announced. An older server sends all three hidden kinds and no trigger,
 * and the desktop updates itself ahead of a self-hosted server.
 *
 * Limits. No history carries the server's stored decision
 * (`metadata.crewaid.display`) or a run's ending: every run that is not
 * being read is taken as finished, which is what the desktop assumes when
 * neither is known; how each wins is `uiMessage.test.ts`'s. A step an older
 * server streams with no metadata names no run, so it is decided with the
 * other such steps of its request. Every streamed step of today's server is
 * taken to arrive after its run's trigger event, which the server sends
 * right after the run starts; how the client stamps it is `crewaidChat`'s
 * own test. Until the run being read names its trigger (queued, or just
 * started) the desktop takes the last request it can see as the one
 * streaming; histories leave it unnamed only where the desktop sees that
 * request start, so a wakeup's run in that moment is not checked. A row with
 * no timestamp keeps the time it was first seen, so reused and fresh renders
 * are compared without those rows' times, nor those of a receipt holding
 * one. A bot step's text is one string. Visible text is plain numbered
 * words, with a reasoning tag only in front: what counts as visible is the
 * public-speech oracle's. Tool call ids are unique, tool names are neither
 * output cards nor failures, approvals' bindings are never read, and how
 * reasoning and receipts render is the renderer's.
 */
import fc from 'fast-check';
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from '@tanstack/oracles';
import type { Message } from '@ag-ui/core';
import { vi } from 'vitest';
import { createTranscriptProjection, toTranscript } from '../src/renderer/chat/uiMessage';
import { workReceiptOf } from '../src/renderer/state/transcriptRows';
import * as i18n from '../src/renderer/i18n/i18n';
import type { PendingApproval } from '../src/renderer/state/chatReducer';

const SELF = 'clx1a2b3c4d5e6f7g8h9i0j1';
const PEER = 'clx2b3c4d5e6f7g8h9i0j1k2';
const T0 = Date.parse('2026-12-08T10:00:00.000Z');

const LAW = {
  reply: 'What a bot ends a request with is its reply',
  once: 'Exactly once',
  reused: 'Reused matches fresh',
  kept: 'Unchanged rows are kept',
  live: 'Only the current step is live',
  noThrow: 'No throw',
} as const;

// ── Histories ────────────────────────────────────────────────────────────────
//
// Every kind below is a label the model can read. Visible text is short or
// long; the kinds with nothing visible are empty, blank, and a reasoning tag
// alone.

// `absent` is a step with no content field at all, as the AG-UI client builds a
// step that only calls tools.
const TEXTS = ['none', 'absent', 'blank', 'hiddenOnly', 'short', 'long'] as const;
type TextKind = (typeof TEXTS)[number];
const ARRIVALS = ['next', 'end', 'never'] as const;
type Arrival = (typeof ARRIVALS)[number];
const ODDS = ['badArgs', 'noMeta', 'noStamp'] as const;
type Odd = 'plain' | (typeof ODDS)[number];
const NOTICES = [
  'limit',
  'stall',
  'chain',
  'newTopic',
  'nearRetired',
  'retiredContinuation',
  'retiredBudget',
] as const;
type NoticeKind = (typeof NOTICES)[number];
const TRIGGERS = [
  'you',
  'youParts',
  'youNearMiss',
  'peer',
  'peerSystemEvent',
  'wakeup',
  'wakeupParts',
] as const;
type Trigger = 'none' | (typeof TRIGGERS)[number];
/** `current` leaves hidden rows and reasoning out of what it sends; `older` sends them. */
const SERVERS = ['current', 'older'] as const;
type Server = (typeof SERVERS)[number];

interface BotStep {
  readonly kind: 'bot';
  readonly text: TextKind;
  readonly pad: boolean;
  readonly tagged: boolean;
  readonly calls: number;
  readonly first: Arrival;
  readonly second: Arrival;
  readonly odd: Odd;
}
interface NoticeStep {
  readonly kind: 'notice';
  readonly notice: NoticeKind;
}
interface ReasoningStep {
  readonly kind: 'reasoning';
}
type Step = BotStep | NoticeStep | ReasoningStep;
interface Request {
  readonly trigger: Trigger;
  readonly steps: readonly Step[];
}
/**
 * `first` may start mid-request (a history page that opens on bot steps), so
 * only it may have no trigger. `inPlace`, `drop` and `approve` shape the
 * replay: whether a streamed step's text changes on the same object, which
 * message a later render leaves out, and whether calls left unanswered carry
 * approval prompts.
 */
interface History {
  readonly first: Request;
  readonly rest: readonly Request[];
  readonly generating: boolean;
  readonly inPlace: boolean;
  readonly drop: number;
  readonly approve: boolean;
  readonly server: Server;
  /**
   * The run streaming at the end has not named its trigger yet: it is
   * queued, or has just started. Only where the desktop sees its request
   * start; a wakeup's run in that moment is a limit.
   */
  readonly unnamed: boolean;
  /** The window's language changes before the last render. */
  readonly relocale: boolean;
  /** Midnight passes before the last render: the window stayed open overnight. */
  readonly overnight: boolean;
}

const botArb: fc.Arbitrary<BotStep> = fc.record({
  kind: fc.constant('bot' as const),
  text: fc.constantFrom(...TEXTS),
  pad: fc.boolean(),
  tagged: fc.boolean(),
  calls: fc.integer({ min: 0, max: 2 }),
  first: fc.constantFrom(...ARRIVALS),
  second: fc.constantFrom(...ARRIVALS),
  odd: fc.oneof(
    { arbitrary: fc.constant('plain' as const), weight: 8 },
    { arbitrary: fc.constantFrom(...ODDS), weight: 1 },
  ),
});
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: botArb, weight: 6 },
  {
    arbitrary: fc.record({
      kind: fc.constant('notice' as const),
      notice: fc.constantFrom(...NOTICES),
    }),
    weight: 2,
  },
  { arbitrary: fc.record({ kind: fc.constant('reasoning' as const) }), weight: 1 },
);
const requestArb = (triggers: readonly Trigger[]): fc.Arbitrary<Request> =>
  fc.record({
    trigger: fc.constantFrom(...triggers),
    steps: fc.array(stepArb, { maxLength: 5 }),
  });
const historyArb: fc.Arbitrary<History> = fc.record({
  first: requestArb(['none', ...TRIGGERS]),
  rest: fc.array(requestArb(TRIGGERS), { maxLength: 3 }),
  generating: fc.boolean(),
  inPlace: fc.boolean(),
  drop: fc.integer({ min: -1, max: 30 }),
  approve: fc.boolean(),
  server: fc.constantFrom(...SERVERS),
  unnamed: fc.boolean(),
  relocale: fc.boolean(),
  overnight: fc.boolean(),
});

// ── The plan: messages as the server sends them, with their labels ──────────

type Role = 'trigger' | 'bot' | 'notice' | 'reasoning' | 'result';
interface Entry {
  readonly id: string;
  readonly role: Role;
  /** The request the message arrived in. */
  readonly request: number;
  readonly hidden: boolean;
  /** Whether the history's server sends this message to the desktop at all. */
  readonly delivered: boolean;
  readonly message: Message;
  /** A bot step's text as sent, `''` for every other message. */
  readonly content: string;
  /** How many characters of a bot step's text a person sees, trimmed; 0 when none. */
  readonly visible: number;
  readonly calls: readonly string[];
  /** For a result, the call it answers and that call's request. */
  readonly answers: { readonly call: string; readonly request: number } | null;
  readonly stamped: boolean;
  readonly step: BotStep | null;
  readonly trigger: Trigger | null;
  readonly notice: NoticeKind | null;
}
interface Plan {
  readonly server: Server;
  readonly entries: readonly Entry[];
  readonly requests: readonly Request[];
  /** Per request, the trigger its run announces as it starts; none from an older server. */
  readonly runTriggers: ReadonlyArray<string | undefined>;
  readonly relocale: boolean;
  readonly overnight: boolean;
  readonly generating: boolean;
  readonly inPlace: boolean;
  readonly drop: number;
  readonly approvals: readonly PendingApproval[];
  readonly states: readonly string[];
}

const WORDS = [
  'checked',
  'board',
  'found',
  'three',
  'open',
  'items',
  'filed',
  'notes',
  'sent',
  'draft',
];
/** Plain numbered words, exactly `length` characters, never ending in a space. */
function words(length: number, salt: string): string {
  let text = '';
  for (let i = 0; text.length < length; i += 1)
    text += `${text === '' ? '' : ' '}${WORDS[i % WORDS.length] ?? 'word'}${salt}n${i}`;
  text = text.slice(0, length);
  return text.endsWith(' ') ? `${text.slice(0, -1)}x` : text;
}
const VISIBLE: Readonly<Record<TextKind, number>> = {
  none: 0,
  absent: 0,
  blank: 0,
  hiddenOnly: 0,
  short: 40,
  long: 460,
};
function textOf(step: BotStep, salt: string): string {
  if (step.text === 'none' || step.text === 'absent') return '';
  if (step.text === 'blank') return ' \n ';
  const before = step.pad ? '\n  ' : '';
  const after = step.pad ? ' \n' : '';
  if (step.text === 'hiddenOnly') return `${before}<think>weighing the options</think>${after}`;
  return `${step.tagged ? '<think>planning the step</think>' : ''}${before}${words(VISIBLE[step.text], salt)}${after}`;
}

const NOTICE_TEXT: Readonly<Record<NoticeKind, string>> = {
  limit: 'This turn stopped after 25 steps, its AGENT_MAX_STEPS ceiling of 25.',
  stall: 'The model stopped responding, so this turn ended.',
  chain: 'Sam finished “Draft the Q4 note” and reported back.',
  newTopic: 'New topic',
  nearRetired: 'Paused after 3 steps of work.',
  retiredContinuation:
    'Paused after 25 steps of work. Still working — carrying on for up to 3 more rounds.',
  retiredBudget:
    'This workflow used its token budget (1,555,782 of 500,000 tokens), so new delegation is paused. Work already in progress can still finish and report back.',
};
const HIDDEN_NOTICES: ReadonlySet<NoticeKind> = new Set(['retiredContinuation', 'retiredBudget']);
const HIDDEN_TRIGGERS: ReadonlySet<Trigger> = new Set(['wakeup', 'wakeupParts']);

const asMessage = (value: Record<string, unknown>): Message => value as unknown as Message;
function meta(author: string, at: number, extra: Record<string, unknown> = {}) {
  return {
    tanstack: { createdAt: new Date(at).toISOString() },
    crewaid: {
      author,
      fromBotId: author === 'BOT' ? SELF : null,
      runId: null,
      sequence: 0,
      stopReason: null,
      taskId: null,
      routineId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      attachments: [],
      ...extra,
    },
  };
}
/** Each request is one run. */
const runOf = (request: number) => `run-${request}`;
/** What the desktop reads off a step that came with no metadata (`crewaidMetadataIn`). */
const STREAMED_STAMP = {
  author: 'BOT',
  fromBotId: null,
  runId: null,
  sequence: 0,
  stopReason: null,
  taskId: null,
  routineId: null,
  chainId: null,
  hopCount: 0,
  startsTopic: false,
  attachments: [],
} as const;
const text = (value: string) => ({ type: 'text', text: value });
function triggerMessage(
  trigger: Exclude<Trigger, 'none'>,
  id: string,
  at: number,
  extra: Record<string, unknown>,
): Message {
  const user = (content: unknown) =>
    asMessage({ id, role: 'user', content, metadata: meta('USER', at, extra) });
  const peer = (content: string) =>
    asMessage({
      id,
      role: 'user',
      content,
      metadata: meta('BOT', at, { fromBotId: PEER, ...extra }),
    });
  switch (trigger) {
    case 'you':
      return user('Please check the export and tell me.');
    case 'youParts':
      return user([text('Please check '), text('the export.')]);
    case 'youNearMiss':
      return user('Re: [System Event] lines in the log — what are they?');
    case 'peer':
      return peer('Export finished on my side.');
    case 'peerSystemEvent':
      return peer('[System Event] relayed by Sam.');
    case 'wakeup':
      return user('[System Event] Background process export exited with code 0.');
    case 'wakeupParts':
      return user([text('[System Event] Task assigned'), text(' to you: "Draft".')]);
  }
}

const BLANK_ENTRY = {
  delivered: true,
  content: '',
  visible: 0,
  calls: [],
  answers: null,
  stamped: true,
  step: null,
  trigger: null,
  notice: null,
} as const;

/** Lays the history out as the server sends it: each request's trigger, then its steps; late results last. */
function resolve(history: History): Plan {
  const requests = [history.first, ...history.rest];
  const older = history.server === 'older';
  const entries: Entry[] = [];
  // Today's server names, on each row a run wrote, the message that started
  // its request; a request the page opens in the middle of started off it.
  const triggerIds: string[] = [];
  const triggerOf = (request: number) => triggerIds[request] ?? 'before-page';
  const tag = (triggerId: string | null) => (older ? {} : { triggerId });
  const { unnamed } = history;
  const late: Array<{ call: string; request: number }> = [];
  const next = () => ({ id: `m${entries.length}`, at: T0 + 1000 * entries.length });
  const result = (call: string, request: number, arrivedIn: number) => {
    const { id, at } = next();
    entries.push({
      ...BLANK_ENTRY,
      id,
      role: 'result',
      request: arrivedIn,
      hidden: false,
      answers: { call, request },
      message: asMessage({
        id,
        role: 'tool',
        toolCallId: call,
        content: 'ok',
        metadata: meta('TOOL', at, tag(triggerOf(request))),
      }),
    });
  };
  requests.forEach((request, r) => {
    if (request.trigger !== 'none') {
      const { id, at } = next();
      triggerIds[r] = id;
      entries.push({
        ...BLANK_ENTRY,
        id,
        role: 'trigger',
        request: r,
        hidden: HIDDEN_TRIGGERS.has(request.trigger),
        delivered: older || !HIDDEN_TRIGGERS.has(request.trigger),
        trigger: request.trigger,
        message: triggerMessage(request.trigger, id, at, tag(null)),
      });
    }
    for (const step of request.steps) {
      const { id, at } = next();
      if (step.kind === 'reasoning') {
        entries.push({
          ...BLANK_ENTRY,
          id,
          role: 'reasoning',
          request: r,
          hidden: false,
          delivered: older,
          // Reasoning comes with no metadata, so a row it stands in alone has no timestamp.
          stamped: false,
          message: asMessage({ id, role: 'reasoning', content: `thinking about ${id}` }),
        });
        continue;
      }
      if (step.kind === 'notice') {
        entries.push({
          ...BLANK_ENTRY,
          id,
          role: 'notice',
          request: r,
          hidden: HIDDEN_NOTICES.has(step.notice),
          delivered: older || !HIDDEN_NOTICES.has(step.notice),
          notice: step.notice,
          message: asMessage({
            id,
            role: 'assistant',
            content: NOTICE_TEXT[step.notice],
            metadata: meta('SYSTEM', at, {
              ...tag(null),
              ...(step.notice === 'newTopic' ? { startsTopic: true } : {}),
            }),
          }),
        });
        continue;
      }
      const calls = Array.from({ length: step.calls }, (_, i) => `${id}c${i}`);
      const content = textOf(step, id);
      const marked = { ...tag(triggerOf(r)), runId: runOf(r) };
      const metadata =
        step.odd === 'noMeta'
          ? older
            ? {}
            : // A streamed step comes with no metadata; the desktop gives it
              // the trigger and the run its run announced, and nothing else.
              { metadata: { crewaid: { ...STREAMED_STAMP, ...marked } } }
          : step.odd === 'noStamp'
            ? { metadata: { crewaid: meta('BOT', at, marked).crewaid } }
            : { metadata: meta('BOT', at, marked) };
      entries.push({
        ...BLANK_ENTRY,
        id,
        role: 'bot',
        request: r,
        hidden: false,
        content,
        visible: VISIBLE[step.text],
        calls,
        stamped: step.odd !== 'noMeta' && step.odd !== 'noStamp',
        step,
        message: asMessage({
          id,
          role: 'assistant',
          ...(step.text === 'absent' ? {} : { content }),
          ...metadata,
          ...(calls.length === 0
            ? {}
            : {
                toolCalls: calls.map((call) => ({
                  id: call,
                  type: 'function',
                  function: {
                    name: `tool_${call}`,
                    arguments: step.odd === 'badArgs' ? '{' : '{"path":"a.md"}',
                  },
                })),
              }),
        }),
      });
      calls.forEach((call, i) => {
        const arrival = i === 0 ? step.first : step.second;
        if (arrival === 'next') result(call, r, r);
        else if (arrival === 'end') late.push({ call, request: r });
      });
    }
  });
  for (const { call, request } of late) result(call, request, requests.length - 1);
  const unanswered = history.approve
    ? entries.flatMap((entry) =>
        entry.calls.filter((call) => !entries.some((other) => other.answers?.call === call)),
      )
    : [];
  const approvals = unanswered.map((call, i): PendingApproval => ({
    toolCallId: call,
    turnId: 'run',
    toolName: `tool_${call}`,
    args: {},
    // The projection never reads the binding; it is opaque here.
    binding: {} as unknown as PendingApproval['binding'],
    ...(i % 3 === 0 ? {} : { answered: i % 3 === 1 ? 'approved' : 'declined' }),
  }));
  const plan = {
    server: history.server,
    entries,
    requests,
    runTriggers: requests.map((request, r) =>
      older || (unnamed && r === requests.length - 1 && !HIDDEN_TRIGGERS.has(request.trigger))
        ? undefined
        : triggerOf(r),
    ),
    generating: history.generating,
    relocale: history.relocale,
    overnight: history.overnight,
    inPlace: history.inPlace,
    drop: history.drop,
    approvals,
    states: [] as string[],
  };
  return { ...plan, states: statesOf(plan, history) };
}

// ── The model ────────────────────────────────────────────────────────────────

interface Expected {
  readonly rows: ReadonlyArray<{ readonly id: string; readonly folded: readonly string[] }>;
  /** The replies, in thread order: the only steps whose text is a message. */
  readonly replies: ReadonlyArray<{ readonly id: string; readonly speech: readonly string[] }>;
  /** Reasoning streaming last: the one row that is live. */
  readonly liveRow: string | null;
  /** The step streaming now, live inside its request's receipt. */
  readonly liveStep: string | null;
  /** The receipt of the request still streaming, which is marked live. */
  readonly liveReceipt: string | null;
}

/** A request's bot steps in thread order, and which of them say something a person sees. */
function botsOf(plan: Pick<Plan, 'entries'>, request: number) {
  const bots = plan.entries.filter((entry) => entry.role === 'bot' && entry.request === request);
  return { bots, speaking: bots.filter((entry) => entry.visible > 0) };
}

/** The request the desktop files a step under: the trigger it names, else the one it follows. */
function keyOf(plan: Pick<Plan, 'entries' | 'server'>, request: number): string {
  const trigger = plan.entries.find(
    (entry) => entry.role === 'trigger' && entry.request === request,
  );
  if (trigger !== undefined) return trigger.id;
  return plan.server === 'older' ? 'request-0' : 'before-page';
}

/**
 * Which steps are replies. The request still streaming has none; every other
 * run is taken as finished, so its reply is its last step with visible text,
 * unless its last step calls a tool. A step an older server streams with no
 * metadata names no run: it is decided with the others of its request that
 * name none.
 */
function repliesOf(
  plan: Pick<Plan, 'entries' | 'server' | 'requests' | 'generating'>,
): Set<string> {
  const streaming = plan.generating ? plan.requests.length - 1 : -1;
  const runs = new Map<string, Entry[]>();
  for (const entry of plan.entries) {
    if (entry.role !== 'bot' || entry.request === streaming) continue;
    const named = !(plan.server === 'older' && entry.step?.odd === 'noMeta');
    const key = `${entry.request}:${named ? 'run' : 'none'}`;
    runs.set(key, [...(runs.get(key) ?? []), entry]);
  }
  const replies = new Set<string>();
  for (const steps of runs.values()) {
    if ((steps.at(-1)?.calls.length ?? 1) > 0) continue;
    const reply = steps.findLast((entry) => entry.visible > 0);
    if (reply !== undefined) replies.add(reply.id);
  }
  return replies;
}

/** Pre-receipt rows: hidden and unsent skipped, tool results and reasoning folded into their steps. */
function preReceiptRows(entries: readonly Entry[]): Array<{ id: string; folded: string[] }> {
  const rows: Array<{ id: string; folded: string[] }> = [];
  const rowOfCall = new Map<string, { id: string; folded: string[] }>();
  let waiting: string[] = [];
  let waitingRequest = -1;
  const flush = () => {
    for (const id of waiting) rows.push({ id, folded: [] });
    waiting = [];
  };
  for (const entry of entries) {
    if (entry.role === 'result') {
      const owner = entry.answers === null ? undefined : rowOfCall.get(entry.answers.call);
      if (owner !== undefined) owner.folded.push(entry.id);
      else {
        flush();
        rows.push({ id: entry.id, folded: [] });
      }
      continue;
    }
    if (entry.request !== waitingRequest) flush();
    if (entry.hidden || !entry.delivered) continue;
    if (entry.role === 'reasoning') {
      waiting.push(entry.id);
      waitingRequest = entry.request;
      continue;
    }
    if (entry.role === 'bot') {
      const row = { id: entry.id, folded: waiting };
      waiting = [];
      rows.push(row);
      for (const call of entry.calls) rowOfCall.set(call, row);
      continue;
    }
    flush();
    rows.push({ id: entry.id, folded: [] });
  }
  flush();
  return rows;
}

/**
 * Rows follow Exactly once: hidden and unsent messages are skipped, a result joins the
 * row of the step that called it wherever it arrives, and reasoning waits
 * for the next bot step of its own request; any other visible message, or a
 * new request, leaves the waiting reasoning as rows of its own. Then every
 * step that is not a reply moves, with what folded into it, into its
 * request's receipt, which takes the place of the request's first such step.
 */
function model(plan: Plan): Expected {
  const rows = preReceiptRows(plan.entries);

  const entryOf = new Map(plan.entries.map((entry) => [entry.id, entry]));
  const replies = repliesOf(plan);
  const withReceipts: Array<{ id: string; folded: string[] }> = [];
  const receipts = new Map<string, { id: string; folded: string[] }>();
  for (const row of rows) {
    const entry = entryOf.get(row.id);
    if (entry?.role !== 'bot' || replies.has(entry.id)) {
      withReceipts.push(row);
      continue;
    }
    const key = keyOf(plan, entry.request);
    let receipt = receipts.get(key);
    if (receipt === undefined) {
      receipt = { id: `receipt:${key}`, folded: [] };
      receipts.set(key, receipt);
      withReceipts.push(receipt);
    }
    receipt.folded.push(row.id, ...row.folded);
  }

  const last = plan.requests.length - 1;
  const lastRow = entryOf.get(rows.at(-1)?.id ?? '');
  const live =
    plan.generating && lastRow !== undefined && lastRow.request === last ? lastRow : undefined;
  const streamingSteps =
    plan.generating && plan.entries.some((entry) => entry.role === 'bot' && entry.request === last);
  return {
    rows: withReceipts,
    replies: plan.entries.flatMap((entry) =>
      replies.has(entry.id) ? [{ id: entry.id, speech: [entry.content] }] : [],
    ),
    liveRow: live?.role === 'reasoning' ? live.id : null,
    liveStep: live?.role === 'bot' ? live.id : null,
    liveReceipt: streamingSteps ? `receipt:${keyOf(plan, last)}` : null,
  };
}

// ── Reach: the states the laws turn on, read from the plan ──────────────────

const STATE = {
  replyThenYou: 'reply, then your message',
  replyThenPeer: 'reply, then a peer bot',
  replyThenNotice: 'reply, then a notice',
  replyThenTopic: 'reply, then a new topic',
  replyThenWakeup: 'reply, then a wakeup run speaks',
  stepThenReply: 'a step’s text beside a tool call, then the reply',
  replyBesideCall: 'a reply beside a tool call, then a step with nothing to say',
  quietLast: 'a reply, then a last step with nothing visible',
  cut: 'a request that ends on a tool call',
  streaming: 'a request still streaming says something',
  wakeupSent: 'a wakeup row an older server sends',
  padded: 'a padded reply',
  tagged: 'a reply behind a reasoning tag',
  receiptStampless: 'a receipt whose rows have no timestamp',
  reasoningFolds: 'reasoning folds into its step',
  reasoningAlone: 'reasoning with no step after it',
  reasoningNotice: 'reasoning before a notice',
  reasoningWakeup: 'reasoning before a wakeup request',
  lateResult: 'tool result after a later trigger',
  hidden: 'hidden rows',
  lookalike: 'look-alikes of hidden rows',
  streamed: 'streamed text',
  inPlace: 'text edited in place',
  dropped: 'a message dropped',
  approval: 'approval prompts',
  badArgs: 'bad tool arguments',
  noMeta: 'no metadata',
  noStamp: 'no timestamp',
  stamplessAgain: 'a row with no timestamp drawn again',
  relocale: 'the language changes before the last render',
  overnight: 'midnight passes before the last render',
  liveStep: 'the step still streaming is last',
  liveReasoning: 'reasoning still streaming is last',
  noticeLast: 'a notice is last while generating',
  earlierLast: 'an earlier request is last while generating',
} as const;
const ALL_STATES: readonly string[] = Object.values(STATE);

function statesOf(plan: Omit<Plan, 'states'>, history: History): string[] {
  const states = new Set<string>();
  const { entries, requests } = plan;
  const visibleNotice = (entry: Entry | undefined) => entry?.role === 'notice' && !entry.hidden;
  const replies = repliesOf(plan);
  requests.forEach((request, r) => {
    const { bots, speaking } = botsOf(plan, r);
    if (plan.generating && r === requests.length - 1) {
      if (speaking.length > 0) states.add(STATE.streaming);
      return;
    }
    if (speaking.length > 0 && (bots.at(-1)?.calls.length ?? 0) > 0) states.add(STATE.cut);
    const reply = bots.find((bot) => replies.has(bot.id));
    if (reply === undefined) return;
    if (reply.step?.pad === true) states.add(STATE.padded);
    if (reply.step?.tagged === true) states.add(STATE.tagged);
    if (reply.calls.length > 0) states.add(STATE.replyBesideCall);
    if (bots.at(-1) !== reply) states.add(STATE.quietLast);
    if (speaking.some((bot) => bot.calls.length > 0 && bots.indexOf(bot) < bots.indexOf(reply)))
      states.add(STATE.stepThenReply);
    const following = requests[r + 1];
    const after = entries.slice(entries.indexOf(reply) + 1).filter((e) => e.request === r);
    if (after.some((e) => visibleNotice(e) && e.notice !== 'newTopic'))
      states.add(STATE.replyThenNotice);
    if (after.some((e) => e.notice === 'newTopic')) states.add(STATE.replyThenTopic);
    if (following === undefined) return;
    if (['you', 'youParts', 'youNearMiss'].includes(following.trigger))
      states.add(STATE.replyThenYou);
    if (['peer', 'peerSystemEvent'].includes(following.trigger)) states.add(STATE.replyThenPeer);
    if (HIDDEN_TRIGGERS.has(following.trigger) && botsOf(plan, r + 1).speaking.length > 0)
      states.add(STATE.replyThenWakeup);
  });
  requests.forEach((_, r) => {
    const { bots } = botsOf(plan, r);
    if (bots.some((bot) => !replies.has(bot.id)) && bots.every((bot) => !bot.stamped))
      states.add(STATE.receiptStampless);
  });
  entries.forEach((entry, i) => {
    if (entry.role === 'reasoning' && entry.delivered) {
      const rest = entries.slice(i + 1).filter((e) => e.role !== 'result' && e.delivered);
      const nextShown = rest.find((e) => !e.hidden);
      const nextAny = rest[0];
      if (nextShown?.role === 'bot' && nextShown.request === entry.request)
        states.add(STATE.reasoningFolds);
      else states.add(STATE.reasoningAlone);
      if (visibleNotice(nextShown) && nextShown?.request === entry.request)
        states.add(STATE.reasoningNotice);
      if (
        nextAny?.role === 'trigger' &&
        nextAny.hidden &&
        nextShown?.role === 'bot' &&
        nextShown.request === nextAny.request
      )
        states.add(STATE.reasoningWakeup);
    }
    if (entry.answers !== null && entry.request > entry.answers.request)
      states.add(STATE.lateResult);
    if (entry.hidden && entry.delivered) states.add(STATE.hidden);
    if (entry.role === 'trigger' && entry.hidden && entry.delivered && entry.request > 0)
      states.add(STATE.wakeupSent);
    if (
      entry.trigger === 'youNearMiss' ||
      entry.trigger === 'peerSystemEvent' ||
      entry.notice === 'nearRetired'
    )
      states.add(STATE.lookalike);
    if (entry.role === 'bot' && entry.content.length > 1) {
      states.add(STATE.streamed);
      if (history.inPlace) states.add(STATE.inPlace);
    }
    if (entry.step?.odd === 'badArgs' && entry.calls.length > 0) states.add(STATE.badArgs);
    if (entry.step?.odd === 'noMeta' && entry.message.metadata === undefined)
      states.add(STATE.noMeta);
    if (entry.step?.odd === 'noStamp') states.add(STATE.noStamp);
  });
  if (history.drop >= 0 && entries.length > 1) states.add(STATE.dropped);
  const shown = entries.filter((entry) => entry.delivered && !entry.hidden);
  // A row of its own with no timestamp, before the thread's last row.
  const { rows } = model({ ...plan, states: [] });
  const preRows = preReceiptRows(entries);
  const stampless = new Set(entries.filter((entry) => !entry.stamped).map((entry) => entry.id));
  if (rows.slice(0, -1).some((row) => stampless.has(row.id))) states.add(STATE.stamplessAgain);
  if (shown.length > 0 && history.relocale) states.add(STATE.relocale);
  if (shown.some((entry) => entry.stamped) && history.overnight) states.add(STATE.overnight);
  if (plan.generating) {
    const last = entries.find((entry) => entry.id === preRows.at(-1)?.id);
    const current = last?.request === requests.length - 1;
    if (last?.role === 'bot' && current) states.add(STATE.liveStep);
    if (last?.role === 'reasoning' && current) states.add(STATE.liveReasoning);
    if (last?.role === 'notice') states.add(STATE.noticeLast);
    if ((last?.role === 'bot' || last?.role === 'reasoning') && !current)
      states.add(STATE.earlierLast);
  }
  if (plan.approvals.length > 0) states.add(STATE.approval);
  return [...states];
}

// Constructed histories: one per declared state, each a thread the
// arbitrary could draw, so every campaign enters every state.
const bot = (kind: TextKind, calls = 0, over: Partial<BotStep> = {}): BotStep => ({
  kind: 'bot',
  text: kind,
  pad: false,
  tagged: false,
  calls,
  first: 'next',
  second: 'next',
  odd: 'plain',
  ...over,
});
const notice = (kind: NoticeKind): NoticeStep => ({ kind: 'notice', notice: kind });
const thinking: ReasoningStep = { kind: 'reasoning' };
const req = (trigger: Trigger, ...steps: Step[]): Request => ({ trigger, steps });
const thread = (
  first: Request,
  rest: Request[] = [],
  over: Partial<
    Pick<
      History,
      | 'generating'
      | 'inPlace'
      | 'drop'
      | 'approve'
      | 'server'
      | 'unnamed'
      | 'relocale'
      | 'overnight'
    >
  > = {},
): History => ({
  first,
  rest,
  generating: false,
  inPlace: false,
  drop: -1,
  approve: false,
  server: 'current',
  unnamed: false,
  relocale: false,
  overnight: false,
  ...over,
});
const fromOlder = { server: 'older' } as const;
/** An opening line with a tool call, then a reply beside another: the run parked there. */
const parked = () => req('you', bot('short', 1), bot('short', 1));

const CONSTRUCTED: Readonly<Record<string, History>> = {
  [STATE.replyThenYou]: thread(req('you', bot('short', 1), bot('short')), [
    req('you', bot('short')),
  ]),
  [STATE.replyThenPeer]: thread(req('you', bot('short')), [req('peer', bot('short'))]),
  [STATE.replyThenNotice]: thread(req('you', bot('short', 1), bot('short'), notice('limit'))),
  [STATE.replyThenTopic]: thread(req('you', bot('short'), notice('newTopic')), [
    req('you', bot('short')),
  ]),
  [STATE.replyThenWakeup]: thread(req('you', bot('short')), [req('wakeup', bot('short'))]),
  [STATE.stepThenReply]: thread(req('you', bot('short', 1), bot('short', 1), bot('short'))),
  [STATE.replyBesideCall]: thread(req('you', bot('short', 1), bot('none'))),
  [STATE.quietLast]: thread(req('you', bot('short'), bot('hiddenOnly'))),
  [STATE.cut]: thread(parked(), [req('you', bot('short'))]),
  [STATE.streaming]: thread(req('you', bot('short', 1), bot('short')), [], { generating: true }),
  [STATE.wakeupSent]: thread(parked(), [req('wakeup', bot('short', 1), bot('short'))], fromOlder),
  [STATE.padded]: thread(req('you', bot('short', 1), bot('short', 0, { pad: true }))),
  [STATE.tagged]: thread(req('you', bot('short', 1), bot('short', 0, { tagged: true }))),
  [STATE.receiptStampless]: thread(
    req('you', bot('short', 1, { odd: 'noStamp' }), bot('short', 0, { odd: 'noStamp' })),
  ),
  [STATE.reasoningFolds]: thread(req('you', thinking, bot('short')), [], fromOlder),
  [STATE.reasoningAlone]: thread(req('you', bot('short'), thinking), [], fromOlder),
  [STATE.reasoningNotice]: thread(
    req('you', bot('short', 1), thinking, notice('stall')),
    [],
    fromOlder,
  ),
  [STATE.reasoningWakeup]: thread(
    req('you', bot('short'), thinking),
    [req('wakeup', bot('short'))],
    fromOlder,
  ),
  [STATE.lateResult]: thread(req('you', bot('short', 1, { first: 'end' })), [
    req('you', bot('short')),
  ]),
  [STATE.hidden]: thread(
    req('you', bot('short'), notice('retiredContinuation')),
    [req('wakeupParts', bot('short'))],
    fromOlder,
  ),
  [STATE.lookalike]: thread(req('youNearMiss', bot('short'), notice('nearRetired')), [
    req('peerSystemEvent', bot('short')),
  ]),
  [STATE.streamed]: thread(req('you', bot('long'))),
  [STATE.inPlace]: thread(req('you', bot('short', 1), bot('long')), [], { inPlace: true }),
  [STATE.dropped]: thread(req('you', bot('short', 1), bot('short')), [], { drop: 1 }),
  [STATE.approval]: thread(req('you', bot('short', 2, { first: 'never', second: 'never' })), [], {
    approve: true,
  }),
  [STATE.badArgs]: thread(req('you', bot('short', 1, { odd: 'badArgs' }))),
  [STATE.noMeta]: thread(req('you', bot('short', 1, { odd: 'noMeta' })), [], fromOlder),
  [STATE.noStamp]: thread(req('you', bot('short', 1, { odd: 'noStamp' }))),
  [STATE.stamplessAgain]: thread(req('you', bot('short', 0, { odd: 'noStamp' })), [
    req('you', bot('short')),
  ]),
  [STATE.relocale]: thread(req('you', bot('short')), [], { relocale: true }),
  [STATE.overnight]: thread(req('you', bot('short')), [], { overnight: true }),
  [STATE.liveStep]: thread(req('you', bot('short', 1)), [], { generating: true }),
  [STATE.liveReasoning]: thread(req('you', bot('short'), thinking), [], {
    generating: true,
    server: 'older',
  }),
  [STATE.noticeLast]: thread(req('you', bot('short', 1), notice('chain')), [], {
    generating: true,
  }),
  [STATE.earlierLast]: thread(parked(), [req('wakeup')], { generating: true }),
};
const constructed = (states: readonly string[]) =>
  states.map((state) => ({
    name: state,
    enters: [state],
    build: (): History => {
      const history = CONSTRUCTED[state];
      if (history === undefined) throw new Error(`no constructed history for ${state}`);
      return history;
    },
  }));
const histories = (
  states: readonly string[],
  runs: number,
  fixed: ReadonlyArray<{ name: string; history: History }> = [],
) => ({
  arbitrary: historyArb,
  runs,
  fixedSeeds: [1],
  states,
  measured: ALL_STATES.filter((state) => !states.includes(state)),
  constructed: constructed(states),
  fixed,
});

// Fixed histories: threads that pin one decision each, where a draw rarely lands.
const REPLY_FIXED = [
  {
    name: 'text beside a call, then a step with nothing visible',
    history: thread(req('you', bot('short'), bot('long', 1), bot('hiddenOnly'))),
  },
  {
    name: 'a page that opens mid-request',
    history: thread(req('none', bot('long', 1), bot('short'))),
  },
  {
    name: 'steps with no tool call, then the reply',
    history: thread(req('you', bot('short'), bot('long'), bot('short'))),
  },
  {
    name: 'a cut request before your next message, still generating',
    history: thread(parked(), [req('you', bot('short'))], { generating: true }),
  },
  {
    name: 'a request still streaming, before its run names its trigger',
    history: thread(parked(), [], { generating: true, unnamed: true }),
  },
  {
    name: 'a reply before a wakeup whose run has streamed nothing yet',
    history: thread(req('you', bot('short')), [req('wakeup')], { generating: true }),
  },
  {
    name: 'a reply before a wakeup an older server sends, still generating',
    history: thread(req('you', bot('short')), [req('wakeup', bot('short'))], {
      generating: true,
      server: 'older',
    }),
  },
  {
    name: 'an older server’s step that came with no metadata',
    history: thread(
      req('you', bot('short', 1), bot('short', 0, { odd: 'noMeta' })),
      [req('you', bot('short'))],
      fromOlder,
    ),
  },
];
const KEPT_FIXED = [
  {
    // The notice takes the live flag first, so only the exchange closing changes.
    name: 'a step with only a tool call and a notice, then your next message',
    history: thread(req('you', bot('none', 1), notice('limit')), [req('you')]),
  },
];
const NO_THROW_FIXED = [
  {
    name: 'a step that only calls tools, with no content field',
    history: thread(req('you', bot('absent', 1), bot('short'))),
  },
];

// ── The driver ───────────────────────────────────────────────────────────────
//
// The driver projects copies of the plan's messages, so an in-place edit
// never reaches the plan. It records, per row, what the laws look at: the
// row's id, the messages folded into it, and the text shown as speech. The
// replay records whole rows, reused beside fresh.

interface StepView {
  readonly id: string;
  readonly live: boolean;
}
interface RowView {
  readonly id: string;
  readonly author: string;
  readonly folded: readonly string[];
  readonly speech: readonly string[];
  readonly live: boolean;
  /** For a receipt: whether its request is still being read, and the steps it holds. */
  readonly receiptLive?: boolean;
  readonly steps?: readonly StepView[];
}
type Projected = ReturnType<typeof toTranscript>;
function view(rows: Projected): RowView[] {
  const texts = (row: Projected[number], type: string) =>
    row.parts
      .filter((part) => part.type === type)
      .map((part) => String((part as { text?: unknown }).text));
  return rows.map((row) => {
    const receipt = workReceiptOf(row);
    return {
      id: row.id,
      author: row.author,
      folded: row.foldedMessageIds ?? [],
      speech: texts(row, 'text'),
      live: row.live === true,
      ...(receipt === undefined
        ? {}
        : {
            receiptLive: receipt.live,
            steps: receipt.stepRows.map((step) => ({ id: step.id, live: step.live === true })),
          }),
    };
  });
}
const data = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;
/** What the history's server sends, in order. */
const sent = (plan: Plan) => plan.entries.filter((entry) => entry.delivered);
const copies = (plan: Plan): Message[] => sent(plan).map((entry) => structuredClone(entry.message));
const thrown = (error: unknown) => (error instanceof Error ? error.message : String(error));

function observeRows(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
  try {
    observe(
      'rows',
      view(
        toTranscript(copies(plan), SELF, plan.generating, {
          streamingTrigger: plan.runTriggers.at(-1),
        }),
      ),
    );
  } catch (error) {
    observe('threw', thrown(error));
  }
}

/** The rows after each message arrives, the thread still generating until its last. */
function observeArrivals(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
  try {
    const messages = copies(plan);
    const entries = sent(plan);
    observe(
      'arrivals',
      messages.map((_, i) => {
        const more = i < messages.length - 1;
        const request = more ? entries[i]?.request : undefined;
        const streaming =
          request === undefined ? plan.runTriggers.at(-1) : plan.runTriggers[request];
        return view(
          toTranscript(messages.slice(0, i + 1), SELF, more || plan.generating, {
            streamingTrigger: streaming,
          }),
        );
      }),
    );
  } catch (error) {
    observe('threw', thrown(error));
  }
}

/**
 * The app's renders: each message as it arrives, a bot step's text first at
 * half its length (on a new object, or the same one when `inPlace`), the
 * thread still generating until its last message; then one render without a
 * dropped message, and the full thread with its approval prompts.
 */
/** One render: reused and fresh rows, the clock, and per reused row whether it is last render's object and its time. */
interface Render {
  readonly reused: unknown;
  readonly fresh: unknown;
  readonly clock: number;
  /** The clock's local day and the language: a row with no timestamp labels its time by both. */
  readonly labels: string;
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly kept: boolean;
    readonly at: number;
  }>;
  /** Steps held inside receipts: their first-seen time carries over if they promote to a reply. */
  readonly held: ReadonlyArray<{
    readonly id: string;
    readonly at: number;
  }>;
  /** Receipts holding a step with no timestamp: their times, and so their labels, come from when it was first seen. */
  readonly firstSeen: readonly string[];
}
/** Renders begin an hour after the thread's first message, one second apart. */
const CLOCK_START = T0 + 3_600_000;
const DAY = 86_400_000;

function observeReplay(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
  // The clock and the language are the projection's other inputs: the driver
  // sets both, and records times from T0, so a run is repeatable.
  const locale = vi.spyOn(i18n, 'currentLocale');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const messages = copies(plan);
    const entries = sent(plan);
    const project = createTranscriptProjection(SELF);
    const renders: Render[] = [];
    let clock = CLOCK_START;
    let previous = new Map<string, unknown>();
    // A row with no timestamp takes the clock when first seen: record it without its times, so a run is repeatable.
    const stampless = new Set(
      plan.entries.filter((entry) => !entry.stamped).map((entry) => entry.id),
    );
    const untimed = (row: Record<string, unknown>) => {
      const { createdAt: _at, timeLabel: _time, dateLabel: _date, ...rest } = row;
      return rest;
    };
    const firstSeen = (rows: Projected) =>
      rows.flatMap((row) => {
        const receipt = workReceiptOf(row);
        return receipt?.stepRows.some((step) => stampless.has(step.id)) === true ? [row.id] : [];
      });
    const timeless = (rows: Projected) => {
      const seen = new Set(firstSeen(rows));
      return (data(rows) as Array<Record<string, unknown>>).map((row) => {
        const id = String(row['id']);
        if (!id.startsWith('receipt:')) return stampless.has(id) ? untimed(row) : row;
        // A receipt's steps keep their own times; it takes the first's when none has a timestamp.
        const parts = (row['parts'] as Array<Record<string, unknown>>).map((part) => {
          const steps = (part['stepRows'] ?? []) as Array<Record<string, unknown>>;
          const held = steps.map((step) =>
            stampless.has(String(step['id'])) ? untimed(step) : step,
          );
          if (!seen.has(id)) return { ...part, stepRows: held };
          const { startedAt: _started, ...rest } = part;
          return { ...rest, stepRows: held };
        });
        return seen.has(id) ? { ...untimed(row), parts } : { ...row, parts };
      });
    };
    // While a message streams, the run streaming is its request's; at the end, the last request's.
    const last = plan.runTriggers.at(-1);
    const render = (
      list: Message[],
      generating: boolean,
      approvals: readonly PendingApproval[],
      streaming: string | undefined,
      final = false,
    ) => {
      clock += 1000 + (final && plan.overnight ? DAY : 0);
      vi.setSystemTime(clock);
      if (final && plan.relocale) locale.mockReturnValue('fr');
      const reused = project(list, generating, approvals, { streamingTrigger: streaming });
      renders.push({
        reused: timeless(reused),
        fresh: timeless(
          createTranscriptProjection(SELF)(list, generating, approvals, {
            streamingTrigger: streaming,
          }),
        ),
        firstSeen: firstSeen(reused),
        clock: clock - T0,
        labels: `${new Date(clock).toDateString()} ${i18n.currentLocale()}`,
        rows: reused.map((row) => ({
          id: row.id,
          kept: previous.get(row.id) === row,
          at: row.createdAt - T0,
        })),
        held: reused.flatMap((row) =>
          (workReceiptOf(row)?.stepRows ?? []).map((step) => ({
            id: step.id,
            at: step.createdAt - T0,
          })),
        ),
      });
      previous = new Map(reused.map((row) => [row.id, row]));
    };
    messages.forEach((message, i) => {
      const entry = entries[i];
      const shown = messages.slice(0, i + 1);
      const streaming = entry === undefined ? last : plan.runTriggers[entry.request];
      if (entry?.role === 'bot' && entry.content.length > 1) {
        const half = entry.content.slice(0, Math.ceil(entry.content.length / 2));
        if (plan.inPlace) {
          const editable = message as { content?: unknown };
          editable.content = half;
          render(shown, true, [], streaming);
          editable.content = entry.content;
        } else
          render(
            [...shown.slice(0, -1), asMessage({ ...message, content: half })],
            true,
            [],
            streaming,
          );
      }
      const more = i < messages.length - 1;
      render(shown, more || plan.generating, [], more ? streaming : last);
    });
    if (plan.drop >= 0 && messages.length > 1)
      render(
        messages.filter((_, i) => i !== plan.drop % messages.length),
        plan.generating,
        [],
        last,
      );
    render(messages, plan.generating, plan.approvals, last, true);
    observe('renders', renders);
  } catch (error) {
    observe('threw', thrown(error));
  } finally {
    vi.useRealTimers();
    locale.mockRestore();
  }
}

// ── The checks ───────────────────────────────────────────────────────────────

const find = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;
const rowsIn = (trace: ReadonlyArray<Observation>) => find(trace, 'rows') as RowView[] | undefined;

/**
 * The thread's own steps whose text is a message: in the last arrival exactly
 * the replies; and a bubble shown after one message stays, as it was, after
 * every later one.
 */
function checkReply(plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  const arrivals = find(trace, 'arrivals') as RowView[][] | undefined;
  if (arrivals === undefined)
    return violation(
      'arrivals',
      `the projection threw: ${String(find(trace, 'threw'))}`,
      LAW.reply,
    );
  const steps = new Set(plan.entries.filter((entry) => entry.role === 'bot').map((e) => e.id));
  const bubbles = (rows: readonly RowView[]) =>
    rows.flatMap((row) =>
      steps.has(row.id) && row.speech.length > 0 ? [{ id: row.id, speech: row.speech }] : [],
    );
  let before: Array<{ id: string; speech: readonly string[] }> = [];
  for (const [i, rows] of arrivals.entries()) {
    const now = bubbles(rows);
    for (const shown of before) {
      const verdict = differs(
        `text of ${shown.id} after message ${i + 1}`,
        LAW.reply,
        now.find((bubble) => bubble.id === shown.id)?.speech ?? [],
        shown.speech,
        'a bubble the person saw was taken back',
      );
      if (verdict !== undefined) return verdict;
    }
    before = now;
  }
  return (
    differs(
      'bubbles',
      LAW.reply,
      bubbles(arrivals.at(-1) ?? []),
      expected.replies,
      'the bubbles are not the replies',
    ) ?? pass
  );
}

function checkOnce(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  const rows = rowsIn(trace);
  if (rows === undefined)
    return violation('rows', `the projection threw: ${String(find(trace, 'threw'))}`, LAW.once);
  const actual = rows.map((row) => ({ id: row.id, folded: row.folded }));
  return (
    differs(
      'rows',
      LAW.once,
      actual,
      expected.rows,
      'rows differ from one row per message, in order',
    ) ?? pass
  );
}

/** Each render's reused rows against the fresh ones (the driver already left out the times of rows with no timestamp). */
function checkReused(_plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const renders = find(trace, 'renders') as Array<{ reused: unknown; fresh: unknown }> | undefined;
  if (renders === undefined)
    return violation(
      'renders',
      `the projection threw: ${String(find(trace, 'threw'))}`,
      LAW.reused,
    );
  for (const [i, { reused, fresh }] of renders.entries()) {
    const verdict = differs(`render ${i}`, LAW.reused, reused, fresh);
    if (verdict !== undefined) return verdict;
  }
  return pass;
}

const rendersIn = (trace: ReadonlyArray<Observation>) =>
  find(trace, 'renders') as Render[] | undefined;
const byId = (rows: unknown) =>
  new Map((rows as Array<Record<string, unknown>>).map((row) => [String(row['id']), row]));

/**
 * A row a fresh projection draws as it did one render earlier must be the
 * reused projector's same object; a row with no timestamp keeps the clock of
 * the render that first showed its message, while the message stays shown.
 */
function checkKept(plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const renders = rendersIn(trace);
  if (renders === undefined)
    return violation('renders', `the projection threw: ${String(find(trace, 'threw'))}`, LAW.kept);
  const stampless = new Set(
    plan.entries.filter((entry) => !entry.stamped).map((entry) => entry.id),
  );
  const since = new Map<string, number>();
  let shownBefore = new Set<string>();
  for (const [i, render] of renders.entries()) {
    const before = i === 0 ? undefined : byId(renders[i - 1]?.fresh);
    const sameLabels = renders[i - 1]?.labels === render.labels;
    const fresh = byId(render.fresh);
    const firstSeen = new Set(render.firstSeen);
    for (const row of render.rows) {
      const then = before?.get(row.id);
      if (
        then !== undefined &&
        !row.kept &&
        // Fresh rows say nothing of a timeless row's time labels, which turn
        // at midnight and with the language.
        (sameLabels || (!stampless.has(row.id) && !firstSeen.has(row.id))) &&
        differs('', LAW.kept, fresh.get(row.id), then) === undefined
      )
        return violation(
          `render ${i}`,
          `the row of ${row.id} is a new object though a fresh projection draws it as before`,
          LAW.kept,
          { actual: 'a new row object', expected: 'the row object of the render before' },
        );
      if (!stampless.has(row.id)) continue;
      const first = since.get(row.id);
      // A message that left the renders and came back may keep its time or take the clock.
      const owed = shownBefore.has(row.id) && first !== undefined ? [first] : [first, render.clock];
      if (!owed.includes(row.at))
        return violation(
          `render ${i}`,
          `the row of ${row.id}, which has no timestamp, does not show when it was first seen`,
          LAW.kept,
          { actual: row.at, expected: owed.filter((at) => at !== undefined) },
        );
      since.set(row.id, row.at);
    }
    for (const step of render.held) {
      if (!stampless.has(step.id)) continue;
      const first = since.get(step.id);
      const owed =
        shownBefore.has(step.id) && first !== undefined ? [first] : [first, render.clock];
      if (!owed.includes(step.at))
        return violation(
          `render ${i}`,
          `the row of ${step.id}, which has no timestamp, does not show when it was first seen`,
          LAW.kept,
          { actual: step.at, expected: owed.filter((at) => at !== undefined) },
        );
      since.set(step.id, step.at);
    }
    shownBefore = new Set([
      ...render.rows.map((row) => row.id),
      ...render.held.map((step) => step.id),
    ]);
  }
  return pass;
}

function checkLive(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  const rows = rowsIn(trace);
  if (rows === undefined)
    return violation('rows', `the projection threw: ${String(find(trace, 'threw'))}`, LAW.live);
  const ids = (list: ReadonlyArray<{ id: string }>) => list.map((item) => item.id);
  const one = (id: string | null) => (id === null ? [] : [id]);
  return (
    differs(
      'live rows',
      LAW.live,
      ids(rows.filter((row) => row.live)),
      one(expected.liveRow),
      'the rows marked live are not the reasoning streaming now',
    ) ??
    differs(
      'live steps',
      LAW.live,
      ids(rows.flatMap((row) => (row.steps ?? []).filter((step) => step.live))),
      one(expected.liveStep),
      'the steps marked live in the receipts are not the step streaming now',
    ) ??
    differs(
      'live receipts',
      LAW.live,
      ids(rows.filter((row) => row.receiptLive === true)),
      one(expected.liveReceipt),
      'the receipts marked live are not the request still streaming',
    ) ??
    pass
  );
}

function checkNoThrow(_plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const error = find(trace, 'threw');
  if (error !== undefined)
    return violation('threw', `the projection threw: ${String(error)}`, LAW.noThrow);
  if (find(trace, 'rows') === undefined || find(trace, 'renders') === undefined)
    return violation('rows', 'the projection returned nothing to observe', LAW.noThrow);
  return pass;
}

// ── Calibrations: wrong answers each check must reject ───────────────────────

const replaced = (trace: ReadonlyArray<Observation>, checkpoint: string, value: unknown) =>
  trace.map((observation) =>
    observation.checkpoint === checkpoint ? { checkpoint, value } : observation,
  );
/** Hides the text of the first bot row that shows some, in the thread's last rows. */
function hideLast(trace: ReadonlyArray<Observation>) {
  const arrivals = find(trace, 'arrivals') as RowView[][] | undefined;
  const rows = arrivals?.at(-1);
  const target = rows?.find((row) => row.speech.length > 0 && row.author === 'BOT');
  if (arrivals === undefined || rows === undefined || target === undefined) return undefined;
  return replaced(trace, 'arrivals', [
    ...arrivals.slice(0, -1),
    rows.map((row) => (row === target ? { ...row, speech: [] } : row)),
  ]);
}

/** Shows the text of the first step a receipt holds as a message, in the thread's last rows. */
function showHeld(trace: ReadonlyArray<Observation>) {
  const arrivals = find(trace, 'arrivals') as RowView[][] | undefined;
  const rows = arrivals?.at(-1);
  const held = rows?.flatMap((row) => row.steps ?? [])[0];
  if (arrivals === undefined || rows === undefined || held === undefined) return undefined;
  return replaced(trace, 'arrivals', [
    ...arrivals.slice(0, -1),
    [...rows, { id: held.id, author: 'BOT', folded: [], speech: ['Checking.'], live: false }],
  ]);
}

const REPLY_STATES = [
  STATE.replyThenYou,
  STATE.replyThenPeer,
  STATE.replyThenNotice,
  STATE.replyThenTopic,
  STATE.replyThenWakeup,
  STATE.wakeupSent,
  STATE.stepThenReply,
  STATE.replyBesideCall,
  STATE.quietLast,
  STATE.cut,
  STATE.streaming,
  STATE.padded,
  STATE.tagged,
];
const ONCE_STATES = [
  STATE.reasoningFolds,
  STATE.reasoningAlone,
  STATE.reasoningNotice,
  STATE.reasoningWakeup,
  STATE.lateResult,
  STATE.hidden,
  STATE.lookalike,
];
const REUSED_STATES = [
  STATE.receiptStampless,
  STATE.streamed,
  STATE.inPlace,
  STATE.dropped,
  STATE.approval,
  STATE.relocale,
  STATE.overnight,
];
const KEPT_STATES = [
  STATE.receiptStampless,
  STATE.streamed,
  STATE.inPlace,
  STATE.dropped,
  STATE.stamplessAgain,
  STATE.relocale,
  STATE.overnight,
];
const LIVE_STATES = [STATE.liveStep, STATE.liveReasoning, STATE.noticeLast, STATE.earlierLast];
const NO_THROW_STATES = [STATE.badArgs, STATE.noMeta, STATE.noStamp];
const DECISION =
  'Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08: a wakeup starts a request of its own, and Crewaid’s notices are neither the bot speaking nor a new request. Today’s server marks each bot row with the message that started its request, and the desktop starts a request where that changes.';

oracleProperty({
  id: 'transcript-reply/a-request-ends-with-its-reply',
  law: {
    statement:
      'For every thread, once a run is no longer being read, the text of its reply, the last of its steps with visible text when its last step calls no tool, is a message, and no other text the thread’s own bot wrote is; a run still being read has no message; and a bubble shown at any point while the thread arrives stays, as it was, at every later point.',
    authority:
      'D-259 (docs/DECISIONS.md) and docs/superpowers/specs/2026-12-10-bot-step-text-design.md, “The Rule”; packages/shared run-display.ts decideRunDisplay; uiMessage.ts placeRows.',
    limits:
      'No history carries the server’s stored decision or a run’s ending, so every run not being read is taken as finished; arrivals carry no approvals, so no step asks the person anything. Visible text is plain words with a reasoning tag only in front; what counts as visible is the public-speech oracle’s.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(REPLY_STATES, 100, REPLY_FIXED),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeArrivals,
  check: checkReply,
  calibrations: [
    {
      name: 'a step’s text is shown as a message',
      law: LAW.reply,
      history: { constructed: STATE.stepThenReply },
      corrupt: showHeld,
    },
    {
      name: 'the reply is taken back',
      law: LAW.reply,
      history: { constructed: STATE.stepThenReply },
      corrupt: hideLast,
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/exactly-once',
  law: {
    statement:
      'For every thread, every message except [System Event] wakeups and retired continuation and budget notices appears exactly once, in thread order: as its own row, as a tool result in the row of the step that called it, as reasoning in the row of the bot step right after it in its request, or, for a step that is not its run’s reply and what folds into it, in its request’s receipt, which stands where the request’s first such step would; the hidden ones never appear.',
    authority:
      'uiMessage.ts groups doc ("Fold protocol reasoning/result fan-outs into the canonical assistant anchor"; "Suppress stored rows as well as live ones, without hiding ordinary text"); public-speech.ts isHiddenOperatorMessage doc. ' +
      DECISION,
    limits:
      'Tool call ids are unique within a thread. Rows are compared by id and folded ids; their other fields are other contracts’. The server sends no receipts, so a receipt stands only for steps the desktop holds.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(ONCE_STATES, 100),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeRows,
  check: checkOnce,
  calibrations: [
    {
      name: 'a tool result shows twice',
      law: LAW.once,
      history: { constructed: STATE.lateResult },
      corrupt: (trace) => {
        const rows = rowsIn(trace);
        const folded = rows?.find((row) => row.folded.length > 0);
        const id = folded?.folded[0];
        return rows === undefined || id === undefined
          ? undefined
          : replaced(trace, 'rows', [
              ...rows,
              { id, author: 'BOT', folded: [], speech: [], live: false },
            ]);
      },
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/reused-matches-fresh',
  law: {
    statement:
      'For every sequence of renders, the projector ChatThread keeps returns the same rows as a fresh projection of the same messages, generating flag and approvals.',
    authority:
      'uiMessage.test.ts "refreshes cached dates after a language change without rewriting the message" (a cached row is reused only while nothing it shows has changed); approved by Natanael Exe (GitHub Natanael-Exe), 2026-12-08.',
    limits:
      'A row with no timestamp keeps the time it was first seen, so such rows, and the receipts holding one, are compared without createdAt, timeLabel, dateLabel and the receipt’s startedAt (Unchanged rows are kept judges that time). Renders run on a controlled clock, one second apart, that may pass midnight before the last render; the language may change before the last render.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(REUSED_STATES, 40),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeReplay,
  check: (plan, trace) => checkReused(plan, trace),
  calibrations: [
    {
      name: 'a reused render keeps a stale row',
      law: LAW.reused,
      history: { constructed: STATE.streamed },
      corrupt: (trace) => {
        const renders = find(trace, 'renders') as
          Array<{ reused: unknown; fresh: unknown }> | undefined;
        const last = renders?.at(-1);
        return renders === undefined || last === undefined
          ? undefined
          : replaced(trace, 'renders', [
              ...renders.slice(0, -1),
              { ...last, reused: renders[0]?.reused },
            ]);
      },
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/unchanged-rows-are-kept',
  law: {
    statement:
      'For every sequence of renders through the projector ChatThread keeps, a message whose row a fresh projection draws as it did one render earlier is returned as the very same row object, and the row of a message with no timestamp shows the time the projector first saw that message, for as long as the message stays in the renders.',
    authority:
      'uiMessage.test.ts "refreshes cached dates after a language change without rewriting the message" (`expect(project([original], false)[0]).toBe(french)`; `createdAt` kept); createTranscriptProjection keeps the first-seen time (`previous?.row.createdAt ?? Date.now()`); approved by Natanael Exe (GitHub Natanael-Exe), 2026-12-08.',
    limits:
      'A message that leaves the renders and comes back may keep its first time or take the clock; what the projector remembers about messages it no longer shows is not judged. A receipt is not a message: its time is not judged here, and one holding a step with no timestamp may be redrawn when the day or the language changes. Rows are compared as data, so a fresh row equal to the one before means nothing shown changed; a row with no timestamp may be redrawn when the day or the language changes, since its labels come from its first-seen time.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(KEPT_STATES, 40, KEPT_FIXED),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeReplay,
  check: (plan, trace) => checkKept(plan, trace),
  calibrations: [
    {
      name: 'every row is drawn anew',
      law: LAW.kept,
      history: { constructed: STATE.stamplessAgain },
      corrupt: (trace) => {
        const renders = rendersIn(trace);
        return renders === undefined
          ? undefined
          : replaced(
              trace,
              'renders',
              renders.map((render) => ({
                ...render,
                rows: render.rows.map((row) => ({ ...row, kept: false })),
              })),
            );
      },
    },
    {
      name: 'a row with no timestamp takes the clock at every render',
      law: LAW.kept,
      history: { constructed: STATE.stamplessAgain },
      corrupt: (trace) => {
        const renders = rendersIn(trace);
        return renders === undefined
          ? undefined
          : replaced(
              trace,
              'renders',
              renders.map((render) => ({
                ...render,
                rows: render.rows.map((row) => ({ ...row, at: render.clock })),
              })),
            );
      },
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/only-the-current-step-is-live',
  law: {
    statement:
      'For every thread, while the bot is generating, the last row is marked live exactly when it is reasoning of the request still streaming; the step streaming now, the last row when it is a bot step of that request, is the one step marked live, inside its request’s receipt; that receipt is the one marked live; and nothing is live when the bot is not generating.',
    authority: `The readers of \`live\` take it for the step streaming now: transcriptRows.ts liveStepOf, read by WorkingIndicator.tsx liveWorkPhase and callProgress.ts liveBotProgress; D-259 holds that step in its request's receipt. ${DECISION}`,
    limits:
      'Judged on the last render. The request still streaming is the last one; under today’s server its run has named its trigger unless the desktop can see that request start.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(LIVE_STATES, 100),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeRows,
  check: checkLive,
  calibrations: [
    {
      name: 'the step streaming now is not live',
      law: LAW.live,
      history: { constructed: STATE.liveStep },
      corrupt: (trace) => {
        const rows = rowsIn(trace);
        return rows === undefined
          ? undefined
          : replaced(
              trace,
              'rows',
              rows.map((row) => ({
                ...row,
                live: false,
                ...(row.steps === undefined
                  ? {}
                  : { steps: row.steps.map((step) => ({ ...step, live: false })) }),
              })),
            );
      },
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/no-throw',
  law: {
    statement:
      'For every thread the server can send, projecting it, fresh or through a reused projector, returns.',
    authority:
      'The projection’s contract returns rows (toTranscript, createTranscriptProjection); approved by Natanael Exe (GitHub Natanael-Exe), 2026-12-08.',
    limits:
      'Threads hold the shapes in this file’s grammar: malformed tool arguments, and rows without metadata or without a timestamp.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(NO_THROW_STATES, 40, NO_THROW_FIXED),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: (plan, observe) => {
    observeRows(plan, observe);
    observeReplay(plan, observe);
  },
  check: (plan, trace) => checkNoThrow(plan, trace),
  calibrations: [
    {
      name: 'the projection threw',
      law: LAW.noThrow,
      history: { constructed: STATE.badArgs },
      corrupt: (trace) => [...trace, { checkpoint: 'threw', value: 'TypeError: boom' }],
    },
  ],
});
