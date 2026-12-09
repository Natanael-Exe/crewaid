/**
 * This oracle owns which of a bot's words the transcript shows as its reply,
 * and how a thread's messages fold into transcript rows. It is checked on the
 * rows that `toTranscript` and the projector `ChatThread` keeps
 * (`createTranscriptProjection(botId)`) return, and owns both in
 * `src/renderer/chat/uiMessage.ts`.
 *
 * ```ts
 * toTranscript([you, bot('Checking.', call), result, bot('Approve the send?', call)], botId, false)
 *   // → 'Approve the send?' shown: nothing later in its request is the bot speaking
 * toTranscript([...thatRequest, notice('This turn stopped after 25 steps…')], botId, false)
 *   // → 'Approve the send?' still shown
 * toTranscript([...thatRequest, wakeup, bot('Export done.')], botId, false)
 *   // → 'Approve the send?' and 'Export done.' both shown
 * toTranscript([you, bot(first line ≤ 300 characters, call), result, bot('Done.')], botId, false)
 *   // → the first line shown
 * createTranscriptProjection(botId)(messages, generating, approvals, streamingTrigger) // → the rows a fresh projection returns
 * ```
 *
 * Text a bot writes beside a tool call is usually narration ("Checking the
 * board…"), folded into the working notes once the bot says something after
 * it. So why is the same text the reply when the next thing on screen is a
 * limit notice, or a run that a wakeup started? Neither is this bot going on
 * with the request the text belongs to: the notice is Crewaid's sentence,
 * written after the run stopped, and the wakeup run answers something else.
 *
 * Three parts decide what is shown. The request: everything from a trigger (a
 * person's message, a peer bot's message, or a hidden `[System Event]`
 * wakeup) to the next one; a limit continuation adds no row, so it stays in
 * the request it continues, and a notice (a SYSTEM row, which the server
 * sends as `role: 'assistant'`) starts none. The reply: the bot's text
 * beside a tool call that nothing later in its request follows with speech.
 * The opening line: the first thing the bot says in a request.
 *
 * The reply stays: for every thread, text the bot writes beside a tool call
 * is folded into the working notes only when the bot itself says something
 * later in the same request, or that request is still streaming; otherwise it
 * is shown. `uiMessage.ts` states it as narration "only when the run goes on
 * to say something after it", and "the run parked on an approval, stopped at
 * a limit … that text IS the reply". Text with no tool call is always shown.
 * The opening line: for every request, the bot's first words, when they are
 * 300 visible characters or fewer, stay shown even beside a tool call, since
 * "that sentence is the acknowledgement, and folding it away would bring the
 * dead air back". Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08:
 * a wakeup starts a request of its own, with its own opening line, and
 * Crewaid's notices are neither the bot speaking nor a new request; today's
 * server marks each bot row with the message that started its request, and
 * the desktop starts a request where that changes.
 * Exactly once: every message except `[System Event]` wakeups and retired
 * continuation and budget notices appears exactly once, in thread order: as
 * its own row, as a tool result in the row of the step that called it, or as
 * reasoning in the row of the bot step right after it in its request; the
 * hidden ones never appear, and nothing else is hidden (`groups`: "Suppress
 * stored rows as well as live ones, without hiding ordinary text").
 * Reused matches fresh: for every sequence of renders, the reused projector
 * returns what a fresh projection of the same messages returns, on any day
 * and in any language. Unchanged rows are kept: a row a fresh projection
 * draws as it did one render earlier comes back as the same object, and a
 * row with no timestamp shows when the projector first saw it. Only the
 * current step is live: while the bot is generating, the last row is live
 * exactly when it is a step or reasoning of the request still streaming;
 * `live` is what the transcript's writing indicator, its working status and
 * a call's progress line read. No throw: for every thread the server can
 * send, projecting returns.
 *
 * A history is a thread of requests, each a trigger and labelled steps: bot
 * steps (text of a known visible length, none, or no content field, padded or behind a
 * reasoning tag, with up to two tool calls whose results arrive at once, at
 * the end, or never), notices, and reasoning. The model reads those labels
 * and never runs the production classifiers (`projectPublicSpeech`,
 * `isHiddenOperatorMessage`). The driver builds the messages the way the
 * server sends them and projects them; it also replays the thread as it
 * streams, half of each bot step's text first, through one reused projector
 * beside a fresh one.
 *
 * A history also says which server sends it. Today's server leaves wakeup
 * rows, retired notices and reasoning out of history, live frames and run
 * snapshots (`prisma-message-store`, `turn-event.bus`,
 * `tanstack-execution-backend`), and names on each row a run wrote the
 * message that started its request (`triggerId`); a streamed step has no
 * metadata, so the desktop gives it the trigger its run announced
 * (`crewaid.run.trigger`). An older server sends all three hidden kinds and
 * no trigger, and the desktop updates itself ahead of a self-hosted server.
 *
 * Limits. Every streamed step of today's server is taken to arrive after its
 * run's trigger event, which the server sends right after the run starts;
 * how the client stamps it is `crewaidChat`'s own test. Until the run being
 * read names its trigger (queued, or just started) the desktop takes the
 * last request it can see as the one streaming; histories leave it unnamed
 * only where the desktop sees that request start, so a wakeup's run in that
 * moment is not checked. A row with no
 * timestamp keeps the time it was first seen, so reused and fresh renders
 * are compared without those rows' times. A bot step's text is one string:
 * between separate text parts the 300-character cutoff counts one space.
 * Visible text is plain numbered words, with a reasoning tag only in front:
 * what counts as visible is the public-speech oracle's. Tool call ids are
 * unique, approvals' bindings are never read, and how notes and reasoning
 * render is the renderer's.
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
import * as i18n from '../src/renderer/i18n/i18n';
import type { PendingApproval } from '../src/renderer/state/chatReducer';

const SELF = 'clx1a2b3c4d5e6f7g8h9i0j1';
const PEER = 'clx2b3c4d5e6f7g8h9i0j1k2';
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
/** The opening line's bound, as the developer approved it. */
const OPENING_LINE = 300;

const LAW = {
  reply: 'The reply stays',
  opening: 'The opening line',
  once: 'Exactly once',
  reused: 'Reused matches fresh',
  kept: 'Unchanged rows are kept',
  live: 'Only the current step is live',
  noThrow: 'No throw',
} as const;

// ── Histories ────────────────────────────────────────────────────────────────
//
// Every kind below is a label the model can read. Visible text comes in the
// lengths the laws turn on: short, exactly at the opening line's bound, one
// past it, and long; the kinds with nothing visible are empty, blank, and a
// reasoning tag alone.

// `absent` is a step with no content field at all, as the AG-UI client builds a
// step that only calls tools.
const TEXTS = ['none', 'absent', 'blank', 'hiddenOnly', 'short', 'at300', 'at301', 'long'] as const;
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
  at300: OPENING_LINE,
  at301: OPENING_LINE + 1,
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
      runId: 'run',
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
      const marked = tag(triggerOf(r));
      const metadata =
        step.odd === 'noMeta'
          ? older
            ? {}
            : // A streamed step comes with no metadata; the desktop gives it
              // the trigger its run announced, and nothing else.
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

interface ShownExpectation {
  readonly id: string;
  readonly content: string;
  /** `unseen`: the text has nothing visible, so it may be shown, folded, or absent. */
  readonly want: 'speech' | 'note' | 'unseen';
  readonly law: string;
}
interface Expected {
  readonly rows: ReadonlyArray<{ readonly id: string; readonly folded: readonly string[] }>;
  readonly shown: readonly ShownExpectation[];
  /** The one row that is live: the last, while it is a step or reasoning of the request still streaming. */
  readonly live: string | null;
}

/** A request's bot steps in thread order, and which of them say something a person sees. */
function botsOf(plan: Pick<Plan, 'entries'>, request: number) {
  const bots = plan.entries.filter((entry) => entry.role === 'bot' && entry.request === request);
  return { bots, speaking: bots.filter((entry) => entry.visible > 0) };
}

/**
 * Rows follow Exactly once: hidden and unsent messages are skipped, a result joins the
 * row of the step that called it wherever it arrives, and reasoning waits
 * for the next bot step of its own request; any other visible message, or a
 * new request, leaves the waiting reasoning as rows of its own.
 *
 * What is shown follows The reply stays and The opening line, per request:
 * text with no tool call is speech; the request's first speaking step is
 * speech when it is short enough; any other step with a tool call is a note
 * exactly when a later step of its request speaks or the request is the one
 * still streaming.
 */
function model(plan: Plan): Expected {
  const rows: Array<{ id: string; folded: string[] }> = [];
  const rowOfCall = new Map<string, { id: string; folded: string[] }>();
  let waiting: string[] = [];
  let waitingRequest = -1;
  const flush = () => {
    for (const id of waiting) rows.push({ id, folded: [] });
    waiting = [];
  };
  for (const entry of plan.entries) {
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

  const shown: ShownExpectation[] = [];
  plan.requests.forEach((_, r) => {
    const { bots, speaking } = botsOf(plan, r);
    const streaming = plan.generating && r === plan.requests.length - 1;
    for (const bot of bots) {
      const base = { id: bot.id, content: bot.content };
      if (bot.visible === 0) {
        shown.push({ ...base, want: 'unseen', law: LAW.reply });
        continue;
      }
      if (bot.calls.length === 0) {
        shown.push({ ...base, want: 'speech', law: LAW.reply });
        continue;
      }
      if (bot === speaking[0] && bot.visible <= OPENING_LINE) {
        shown.push({ ...base, want: 'speech', law: LAW.opening });
        continue;
      }
      const saysLater = speaking.some((other) => bots.indexOf(other) > bots.indexOf(bot));
      shown.push({ ...base, want: saysLater || streaming ? 'note' : 'speech', law: LAW.reply });
    }
  });
  const lastRow = plan.entries.find((entry) => entry.id === rows.at(-1)?.id);
  const live =
    plan.generating &&
    lastRow !== undefined &&
    (lastRow.role === 'bot' || lastRow.role === 'reasoning') &&
    lastRow.request === plan.requests.length - 1
      ? lastRow.id
      : null;
  return { rows, shown, live };
}

// ── Reach: the states the laws turn on, read from the plan ──────────────────

const STATE = {
  replyThenYou: 'reply, then your message',
  replyThenPeer: 'reply, then a peer bot',
  replyThenNotice: 'reply, then a notice',
  replyThenTopic: 'reply, then a new topic',
  replyThenWakeup: 'reply, then a wakeup run speaks',
  narration: 'narration, then speech',
  streaming: 'reply still streaming',
  opener300: 'opening line of 300',
  opener301: 'opening line of 301',
  wakeupOpener: 'opening line of a wakeup request',
  wakeupSent: 'a wakeup row an older server sends',
  paddedOpener: 'padded opening line',
  taggedOpener: 'opening line behind a reasoning tag',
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
  requests.forEach((request, r) => {
    const { bots, speaking } = botsOf(plan, r);
    const streaming = plan.generating && r === requests.length - 1;
    const following = requests[r + 1];
    const nextSpeaks = botsOf(plan, r + 1).speaking.length > 0;
    for (const bot of bots) {
      if (bot.calls.length === 0 || bot.visible === 0) continue;
      const opener = bot === speaking[0];
      const saysLater = speaking.some((other) => bots.indexOf(other) > bots.indexOf(bot));
      if (opener && saysLater && bot.step !== null) {
        if (bot.visible === OPENING_LINE) states.add(STATE.opener300);
        if (bot.visible === OPENING_LINE + 1) states.add(STATE.opener301);
        if (bot.visible <= OPENING_LINE) {
          if (request.trigger === 'wakeup' || request.trigger === 'wakeupParts')
            states.add(STATE.wakeupOpener);
          if (bot.step.pad) states.add(STATE.paddedOpener);
          if (bot.step.tagged) states.add(STATE.taggedOpener);
        }
      }
      if (opener && bot.visible <= OPENING_LINE) continue;
      if (saysLater) {
        states.add(STATE.narration);
        continue;
      }
      if (streaming) {
        states.add(STATE.streaming);
        continue;
      }
      const after = entries.slice(entries.indexOf(bot) + 1).filter((e) => e.request === r);
      if (after.some((e) => visibleNotice(e) && e.notice !== 'newTopic'))
        states.add(STATE.replyThenNotice);
      if (after.some((e) => e.notice === 'newTopic')) states.add(STATE.replyThenTopic);
      if (following === undefined) continue;
      if (['you', 'youParts', 'youNearMiss'].includes(following.trigger))
        states.add(STATE.replyThenYou);
      if (['peer', 'peerSystemEvent'].includes(following.trigger)) states.add(STATE.replyThenPeer);
      if (HIDDEN_TRIGGERS.has(following.trigger) && nextSpeaks) states.add(STATE.replyThenWakeup);
    }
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
  if (shown.slice(0, -1).some((entry) => !entry.stamped)) states.add(STATE.stamplessAgain);
  if (shown.length > 0 && history.relocale) states.add(STATE.relocale);
  if (shown.some((entry) => entry.stamped) && history.overnight) states.add(STATE.overnight);
  if (plan.generating) {
    const { rows } = model({ ...plan, states: [] });
    const last = entries.find((entry) => entry.id === rows.at(-1)?.id);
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
  [STATE.replyThenYou]: thread(parked(), [req('you', bot('short'))]),
  [STATE.replyThenPeer]: thread(parked(), [req('peer', bot('short'))]),
  [STATE.replyThenNotice]: thread(req('you', bot('short', 1), bot('short', 1), notice('limit'))),
  [STATE.replyThenTopic]: thread(req('you', bot('short', 1), bot('short', 1), notice('newTopic')), [
    req('you', bot('short')),
  ]),
  [STATE.replyThenWakeup]: thread(parked(), [req('wakeup', bot('short'))]),
  [STATE.narration]: thread(req('you', bot('short', 1), bot('short', 1), bot('short'))),
  [STATE.streaming]: thread(parked(), [], { generating: true }),
  [STATE.opener300]: thread(req('you', bot('at300', 1), bot('short'))),
  [STATE.opener301]: thread(req('you', bot('at301', 1), bot('short'))),
  [STATE.wakeupOpener]: thread(req('you', bot('short')), [
    req('wakeup', bot('short', 1), bot('short')),
  ]),
  [STATE.wakeupSent]: thread(parked(), [req('wakeup', bot('short', 1), bot('short'))], fromOlder),
  [STATE.paddedOpener]: thread(req('you', bot('short', 1, { pad: true }), bot('short'))),
  [STATE.taggedOpener]: thread(req('you', bot('short', 1, { tagged: true }), bot('short'))),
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
  [STATE.stamplessAgain]: thread(req('you', bot('short', 0, { odd: 'noStamp' }), bot('short'))),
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
    name: 'a reply, then a step with nothing visible',
    history: thread(req('you', bot('short'), bot('long', 1), bot('hiddenOnly'))),
  },
  { name: 'narration opens the page', history: thread(req('none', bot('long', 1), bot('short'))) },
  {
    name: 'a reply with no tool call, then more from the bot',
    history: thread(req('you', bot('short'), bot('long'), bot('short'))),
  },
  {
    name: 'a reply before your next message, still generating',
    history: thread(parked(), [req('you', bot('short'))], { generating: true }),
  },
  {
    name: 'a request still streaming, before its run names its trigger',
    history: thread(parked(), [], { generating: true, unnamed: true }),
  },
  {
    name: 'a reply before a wakeup whose run has streamed nothing yet',
    history: thread(parked(), [req('wakeup')], { generating: true }),
  },
  {
    name: 'a reply before a wakeup an older server sends, still generating',
    history: thread(parked(), [req('wakeup', bot('short'))], { generating: true, server: 'older' }),
  },
];
const OPENING_FIXED = [
  {
    name: 'opening line of your second request',
    history: thread(req('you', bot('short')), [req('you', bot('short', 1), bot('short'))]),
  },
  {
    name: 'opening line of a page that opens mid-request',
    history: thread(req('none', bot('short', 1), bot('short'))),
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
// row's id, the messages folded into it, and the text shown as speech and
// as notes. The replay records whole rows, reused beside fresh.

interface RowView {
  readonly id: string;
  readonly author: string;
  readonly folded: readonly string[];
  readonly speech: readonly string[];
  readonly notes: readonly string[];
  readonly live: boolean;
}
type Projected = ReturnType<typeof toTranscript>;
function view(rows: Projected): RowView[] {
  const texts = (row: Projected[number], type: string) =>
    row.parts
      .filter((part) => part.type === type)
      .map((part) => String((part as { text?: unknown }).text));
  return rows.map((row) => ({
    id: row.id,
    author: row.author,
    folded: row.foldedMessageIds ?? [],
    speech: texts(row, 'text'),
    notes: texts(row, 'work-note'),
    live: row.live === true,
  }));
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
      view(toTranscript(copies(plan), SELF, plan.generating, plan.runTriggers.at(-1))),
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
    const timeless = (rows: unknown) =>
      (data(rows) as Array<Record<string, unknown>>).map((row) => {
        if (!stampless.has(String(row['id']))) return row;
        const { createdAt: _at, timeLabel: _time, dateLabel: _date, ...rest } = row;
        return rest;
      });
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
      const reused = project(list, generating, approvals, streaming);
      renders.push({
        reused: timeless(reused),
        fresh: timeless(createTranscriptProjection(SELF)(list, generating, approvals, streaming)),
        clock: clock - T0,
        labels: `${new Date(clock).toDateString()} ${i18n.currentLocale()}`,
        rows: reused.map((row) => ({
          id: row.id,
          kept: previous.get(row.id) === row,
          at: row.createdAt - T0,
        })),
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

/** Compares each bot step's text with what its law owes: shown, folded, or (nothing visible) any. */
function checkShown(law: string) {
  return (_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const rows = rowsIn(trace);
    if (rows === undefined)
      return violation('rows', `the projection threw: ${String(find(trace, 'threw'))}`, law);
    for (const want of expected.shown) {
      if (want.law !== law) continue;
      const row = rows.find((candidate) => candidate.id === want.id);
      const actual = { speech: row?.speech ?? [], notes: row?.notes ?? [] };
      if (want.want === 'unseen') {
        const allowed = [
          { speech: [], notes: [] },
          { speech: [want.content], notes: [] },
          { speech: [], notes: [want.content] },
        ];
        if (allowed.some((option) => differs('', law, actual, option) === undefined)) continue;
        return violation(
          `text of ${want.id}`,
          'text with nothing visible turned into something else',
          law,
          {
            actual,
            expected: allowed,
          },
        );
      }
      const owed =
        want.want === 'speech'
          ? { speech: [want.content], notes: [] }
          : { speech: [], notes: [want.content] };
      const verdict = differs(
        `text of ${want.id}`,
        law,
        actual,
        owed,
        want.want === 'speech'
          ? 'the bot’s text is folded into the notes instead of shown'
          : 'narration is shown as the reply',
      );
      if (verdict !== undefined) return verdict;
    }
    return pass;
  };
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
    for (const row of render.rows) {
      const then = before?.get(row.id);
      if (
        then !== undefined &&
        !row.kept &&
        // Fresh rows say nothing of a timeless row's time labels, which turn
        // at midnight and with the language.
        (sameLabels || !stampless.has(row.id)) &&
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
    shownBefore = new Set(render.rows.map((row) => row.id));
  }
  return pass;
}

function checkLive(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  const rows = rowsIn(trace);
  if (rows === undefined)
    return violation('rows', `the projection threw: ${String(find(trace, 'threw'))}`, LAW.live);
  return (
    differs(
      'live rows',
      LAW.live,
      rows.filter((row) => row.live).map((row) => row.id),
      expected.live === null ? [] : [expected.live],
      'the rows marked live are not the step streaming now',
    ) ?? pass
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
/** Moves one bot row's shown text into its notes. */
function foldRow(
  trace: ReadonlyArray<Observation>,
  pick: (rows: RowView[]) => RowView | undefined,
) {
  const rows = rowsIn(trace);
  const target = rows === undefined ? undefined : pick(rows);
  if (rows === undefined || target === undefined) return undefined;
  return replaced(
    trace,
    'rows',
    rows.map((row) =>
      row === target ? { ...row, speech: [], notes: [...row.notes, ...row.speech] } : row,
    ),
  );
}

const REPLY_STATES = [
  STATE.replyThenYou,
  STATE.replyThenPeer,
  STATE.replyThenNotice,
  STATE.replyThenTopic,
  STATE.replyThenWakeup,
  STATE.wakeupSent,
  STATE.narration,
  STATE.streaming,
  // One character past the opening line's bound, the reply law decides it.
  STATE.opener301,
];
const OPENING_STATES = [
  STATE.opener300,
  STATE.opener301,
  STATE.wakeupOpener,
  STATE.wakeupSent,
  STATE.paddedOpener,
  STATE.taggedOpener,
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
  STATE.streamed,
  STATE.inPlace,
  STATE.dropped,
  STATE.approval,
  STATE.relocale,
  STATE.overnight,
];
const KEPT_STATES = [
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
  'Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08: a wakeup starts a request of its own, with its own opening line, and Crewaid’s notices are neither the bot speaking nor a new request. Today’s server marks each bot row with the message that started its request, and the desktop starts a request where that changes.';

oracleProperty({
  id: 'transcript-reply/the-reply-stays',
  law: {
    statement:
      'For every thread, text the bot writes beside a tool call is folded into the working notes only when the bot itself says something later in the same request, or that request is still streaming; otherwise it is shown, and text with no tool call is always shown.',
    authority: `uiMessage.ts preToolNarration doc ("only when the run goes on to say something after it"; "the run parked on an approval, stopped at a limit … that text IS the reply"). ${DECISION}`,
    limits:
      'Today’s server sends no wakeup row and marks where a request starts with each bot row’s trigger; a streamed step carries the trigger its run announced, as the desktop stamps it. Visible text is plain words with a reasoning tag only in front; what counts as visible is the public-speech oracle’s.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(REPLY_STATES, 100, REPLY_FIXED),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeRows,
  check: checkShown(LAW.reply),
  calibrations: [
    {
      name: 'the reply is folded away',
      law: LAW.reply,
      history: { constructed: STATE.replyThenYou },
      corrupt: (trace) =>
        foldRow(trace, (rows) =>
          rows.findLast((row) => row.speech.length > 0 && row.author === 'BOT'),
        ),
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/the-opening-line',
  law: {
    statement:
      'For every request, the bot’s first words, when they are 300 visible characters or fewer, stay shown even beside a tool call.',
    authority: `uiMessage.ts preToolNarration doc ("that sentence is the acknowledgement, and folding it away would bring the dead air back"; "Only a short first line qualifies"). ${DECISION}`,
    limits:
      'A bot step’s text is one string; between separate text parts the cutoff counts one space. Today’s server sends no wakeup row and marks where a request starts with each bot row’s trigger; a streamed step carries the trigger its run announced, as the desktop stamps it.',
  },
  owns: [
    'src/renderer/chat/uiMessage.ts#createTranscriptProjection',
    'src/renderer/chat/uiMessage.ts#toTranscript',
  ],
  histories: histories(OPENING_STATES, 100, OPENING_FIXED),
  resolve,
  model,
  reached: (plan) => plan.states,
  driver: observeRows,
  check: checkShown(LAW.opening),
  calibrations: [
    {
      name: 'the opening line is folded away',
      law: LAW.opening,
      history: { constructed: STATE.opener300 },
      corrupt: (trace) =>
        foldRow(trace, (rows) => rows.find((row) => row.speech.length > 0 && row.author === 'BOT')),
    },
  ],
});

oracleProperty({
  id: 'transcript-reply/exactly-once',
  law: {
    statement:
      'For every thread, every message except [System Event] wakeups and retired continuation and budget notices appears exactly once, in thread order: as its own row, as a tool result in the row of the step that called it, or as reasoning in the row of the bot step right after it in its request; the hidden ones never appear.',
    authority:
      'uiMessage.ts groups doc ("Fold protocol reasoning/result fan-outs into the canonical assistant anchor"; "Suppress stored rows as well as live ones, without hiding ordinary text"); public-speech.ts isHiddenOperatorMessage doc. ' +
      DECISION,
    limits:
      'Tool call ids are unique within a thread. Rows are compared by id and folded ids; their other fields are other contracts’.',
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
              { id, author: 'BOT', folded: [], speech: [], notes: [], live: false },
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
      'A row with no timestamp keeps the time it was first seen, so such rows are compared without createdAt, timeLabel and dateLabel (Unchanged rows are kept judges that time). Renders run on a controlled clock, one second apart, that may pass midnight before the last render; the language may change before the last render.',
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
      'A message that leaves the renders and comes back may keep its first time or take the clock; what the projector remembers about messages it no longer shows is not judged. Rows are compared as data, so a fresh row equal to the one before means nothing shown changed; a row with no timestamp may be redrawn when the day or the language changes, since its labels come from its first-seen time.',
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
      'For every thread, while the bot is generating, the last row is marked live exactly when it is a bot step, or reasoning, of the request still streaming; no other row is live, and nothing is live when the bot is not generating.',
    authority: `The readers of \`live\` take it for the step streaming now: Transcript.tsx (\`writing\`, \`settled\`), WorkingIndicator.tsx liveWorkPhase, callProgress.ts liveBotProgress ("Only the live reply's narration"); approved by Natanael Exe (GitHub Natanael-Exe), 2026-12-08. ${DECISION}`,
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
              rows.map((row) => ({ ...row, live: false })),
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
