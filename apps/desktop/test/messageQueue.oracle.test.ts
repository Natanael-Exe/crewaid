// @vitest-environment happy-dom
/**
 * This oracle owns what the message queue does with the messages you queue
 * for a bot: when each one goes to the server, what it says when it gets
 * there, and when it leaves the queue. It is checked on the real
 * `useMessageQueue` hook, rendered beside a stand-in chat thread and server,
 * and owns `src/renderer/hooks/useMessageQueue.ts#useMessageQueue`.
 *
 * ```ts
 * queueMessage(bot, 'second', [])  // while the bot works → waits in the queue
 * // the run ends   → the queue sends 'second'; the row leaves once the server has it
 * // the server refuses it → the row stays, marked, and is not sent again until it changes or you press Retry
 * // you edit or remove a row while it is being sent → refused: the row is locked until the server answers
 * ```
 *
 * The queue holds what you type while a bot works, and posts it one message
 * per turn. Why is that more than "post the next one when the bot is free"?
 * Because the free moment comes from the thread, a send can fail or never
 * get an answer, and you can edit, reorder or remove a row at any point,
 * including while its message is on the wire.
 *
 * Nothing queued is lost: for every history, a row leaves the queue only
 * when the server has its message or you removed it (Remove, or an edit that
 * empties a row with no files). What is sent is what the queue shows: while a
 * queued message is being sent its row is marked as being sent and shows
 * exactly what is being sent; the queue never sends a row while you are
 * editing it; a row that leaves because the server has its message shows
 * what the server has; a file you removed with its row is in no message the
 * server gets afterwards. The queue keeps moving: whenever the bot's thread
 * is open, the bot is idle and nothing is being sent, the first row is on its
 * way, unless you are editing it or the server refused its last send and the
 * row has not changed since (no edit, no Retry, no new send of it); and the
 * queue never sends a refused row again on its own until it changes or you
 * press Retry or Send now. One at a time, in order: the queue sends on its own only its
 * first row, only when the bot is idle and nothing else is being sent, and a
 * row being sent stays first until the server answers. The four laws were
 * approved by Natanael Exe (GitHub Natanael-Exe), 2026-12-08; the wording
 * above is how this file reads "the hold … doesn't block the rest of the
 * queue" beside "in order": the hold covers only the refused message, only
 * until it changes, and a failed Stop and send, a send cut off by leaving
 * the bot, and a thread that is still loading are no refusal.
 *
 * A history is a list of steps: you type (into the queue when the bot works
 * or the queue is not empty, as the composer decides, else straight to the
 * chat), open an editor on a row and commit or cancel it, remove, move, Send
 * now or Stop and send, press the chat's Retry, leave the bot, open it while
 * its thread still loads, open it, or reload the app; the server answers one
 * request (accepted, refused, or stored with the answer lost), ends the run,
 * or starts one on its own. The stand-in thread follows `ChatThread`'s
 * contract with the hook (its sends in the refs, then whether the bot is
 * working and which run), and its chat follows `crewaidChat`'s: a failed
 * send is what Retry sends again, unless the send said who retries it.
 * A message typed straight to the chat that does not arrive becomes the first
 * row, under the same laws as one the queue sent.
 *
 * Limits. One bot's queue; the other bot is only somewhere to go. The stand-in
 * thread knows whether the bot works as soon as it mounts; the real one
 * learns it when its history loads, and a message the queue sends before
 * that reaches a working bot, which the server stores and answers after the
 * run. Rows are on screen only beside their thread, as `App` renders them,
 * and a row being sent offers no controls: acting on one is a race this file
 * runs on purpose (`race`), and no editor opens on it. Refusals are not
 * told apart by code. File uploads and the tray of pending files are not
 * this oracle's (`stageFiles`, `removePending`, `retryPending`, `claimPending`).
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
import { act, createElement, useEffect, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { ApiClient } from '../src/renderer/api/apiClient';
import type { ChatThreadView } from '../src/renderer/chat/ChatThread';
import {
  useMessageQueue,
  type MessageQueueController,
} from '../src/renderer/hooks/useMessageQueue';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT = 'clxq1a2b3c4d5e6f7g8h9i0j1';
const ELSEWHERE = 'clxq2b3c4d5e6f7g8h9i0j1k2';

const LAW = {
  lost: 'Nothing queued is lost',
  shows: 'What is sent is what the queue shows',
  moving: 'The queue keeps moving',
  order: 'One at a time, in order',
} as const;

const STATE = {
  refusedHead: 'the server refuses the message the queue sent',
  retryAfterRefusal: 'Retry after the server refused a queued message',
  changeWhileSending: 'a change to a row while it is being sent',
  idleWhileEditing: 'the bot goes idle while you edit the next message',
  stopAndSendFailed: 'Stop and send fails',
  leftWhileSending: 'leaving the bot while a queued message is being sent',
  openedOnQueue: 'the thread opens on a waiting queue while the bot is idle',
  cameBackMidRun: 'the thread opens on a waiting queue while the bot works',
  editAfterLostReply: 'an edit to a message the server already has',
  reloadWithQueue: 'a reload with messages queued',
  removeWithFile: 'removing a queued message with a file',
} as const;
const ALL_STATES: readonly string[] = Object.values(STATE);

// ---------------------------------------------------------------------------
// Histories

type Outcome = 'accept' | 'refuse' | 'lostReply';
type Step =
  | { readonly kind: 'type'; readonly attach: boolean }
  | {
      readonly kind: 'startEdit';
      readonly at: number;
      /** The editor's text when it closes: new text, nothing, or what the row said. */
      readonly draft: 'new' | 'empty' | 'same';
      readonly race: boolean;
    }
  | { readonly kind: 'commitEdit' }
  | { readonly kind: 'cancelEdit' }
  | { readonly kind: 'remove'; readonly at: number; readonly race: boolean }
  | { readonly kind: 'move'; readonly from: number; readonly to: number; readonly race: boolean }
  | { readonly kind: 'sendNow'; readonly at: number; readonly race: boolean }
  | { readonly kind: 'reply'; readonly which: number; readonly outcome: Outcome }
  | { readonly kind: 'finish' }
  | { readonly kind: 'wakeup' }
  | { readonly kind: 'retry' }
  | {
      readonly kind: 'view';
      readonly to: 'open' | 'away' | 'loading' | 'reload';
      /** Whether requests cut off by leaving reached the server. */
      readonly reached: boolean;
    };
interface History {
  /** Whether the bot is working when the history starts. */
  readonly running: boolean;
  readonly steps: readonly Step[];
}

const at = fc.nat(3);
const outcomeArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Outcome>('accept') },
  { weight: 1, arbitrary: fc.constant<Outcome>('refuse') },
  { weight: 1, arbitrary: fc.constant<Outcome>('lostReply') },
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('type' as const), attach: fc.boolean() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('startEdit' as const),
      at,
      draft: fc.constantFrom('new' as const, 'empty' as const, 'same' as const),
      race: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('commitEdit' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('cancelEdit' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('remove' as const), at, race: fc.boolean() }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('move' as const),
      from: at,
      to: at,
      race: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('sendNow' as const), at, race: fc.boolean() }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('reply' as const),
      which: fc.nat(2),
      outcome: outcomeArb,
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('finish' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('wakeup' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('retry' as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('view' as const),
      to: fc.constantFrom('open' as const, 'away' as const, 'loading' as const, 'reload' as const),
      reached: fc.boolean(),
    }),
  },
);
const historyArb: fc.Arbitrary<History> = fc.record({
  running: fc.boolean(),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 24 }),
});

const type = (attach = false): Step => ({ kind: 'type', attach });
const startEdit = (row: number, draft: 'new' | 'empty' | 'same' = 'new', race = false): Step => ({
  kind: 'startEdit',
  at: row,
  draft,
  race,
});
const commitEdit: Step = { kind: 'commitEdit' };
const remove = (row: number, race = false): Step => ({ kind: 'remove', at: row, race });
const move = (from: number, to: number, race = false): Step => ({ kind: 'move', from, to, race });
const sendNow = (row: number, race = false): Step => ({ kind: 'sendNow', at: row, race });
const reply = (outcome: Outcome, which = 0): Step => ({ kind: 'reply', which, outcome });
const finish: Step = { kind: 'finish' };
const retry: Step = { kind: 'retry' };
const view = (to: 'open' | 'away' | 'loading' | 'reload', reached = false): Step => ({
  kind: 'view',
  to,
  reached,
});

const CONSTRUCTED: Record<string, History> = {
  [STATE.refusedHead]: { running: true, steps: [type(), type(), finish, reply('refuse')] },
  [STATE.retryAfterRefusal]: {
    running: true,
    steps: [
      type(),
      type(),
      finish,
      reply('refuse'),
      retry,
      reply('accept'),
      finish,
      reply('accept'),
    ],
  },
  [STATE.changeWhileSending]: {
    running: true,
    steps: [
      type(),
      type(),
      finish,
      remove(0, true),
      move(1, 0),
      sendNow(0, true),
      startEdit(0, 'new', true),
      commitEdit,
      reply('accept'),
      finish,
      reply('accept'),
    ],
  },
  [STATE.idleWhileEditing]: {
    running: true,
    steps: [
      type(),
      type(),
      startEdit(0),
      finish,
      commitEdit,
      reply('accept'),
      finish,
      reply('accept'),
    ],
  },
  [STATE.stopAndSendFailed]: {
    running: true,
    steps: [type(), type(), sendNow(0), finish, reply('accept'), reply('accept')],
  },
  [STATE.leftWhileSending]: {
    running: true,
    steps: [type(), type(), finish, view('away'), view('open'), reply('accept')],
  },
  [STATE.openedOnQueue]: {
    running: true,
    steps: [type(), view('loading'), finish, view('open'), reply('accept')],
  },
  [STATE.cameBackMidRun]: {
    running: true,
    steps: [type(), type(), view('away'), view('open'), finish, reply('accept')],
  },
  [STATE.editAfterLostReply]: {
    running: true,
    steps: [type(), finish, reply('lostReply'), startEdit(0), commitEdit, finish, reply('accept')],
  },
  [STATE.reloadWithQueue]: {
    running: true,
    steps: [type(), type(true), view('reload'), finish, reply('accept')],
  },
  [STATE.removeWithFile]: { running: true, steps: [type(true), type(), remove(0)] },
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
  bases: 1,
  states,
  measured: ALL_STATES.filter((state) => !states.includes(state)),
  constructed: constructed(states),
  fixed,
});

// Fixed histories: one decision each, where a draw rarely lands.
const REFUSED = 'the queue sends the next message, and the server refuses it';
const refusedFixed = { name: REFUSED, history: CONSTRUCTED[STATE.refusedHead] as History };
const MOVING_FIXED = [
  {
    name: 'Stop and send that the server refuses',
    history: { running: true, steps: [type(), type(), sendNow(0), reply('refuse'), finish] },
  },
  {
    name: 'leaving while a send is on its way, which the server got',
    history: { running: true, steps: [type(), finish, view('away', true), view('open')] },
  },
  {
    name: 'reopening the bot cuts off a queued send the server never got',
    history: { running: false, steps: [type(), type(), view('open'), view('open')] },
  },
  {
    name: 'Retry after the server stored the message but its answer was lost',
    history: {
      running: true,
      steps: [type(), type(), finish, reply('lostReply'), retry, reply('accept')],
    },
  },
  {
    name: 'an edit committed unchanged leaves a refused message waiting',
    history: {
      running: true,
      steps: [type(), finish, reply('refuse'), startEdit(0, 'same'), commitEdit],
    },
  },
  {
    name: 'a refused message moved down, so the next one goes',
    history: { running: true, steps: [type(), type(), finish, reply('refuse'), move(0, 1)] },
  },
];
const SHOWS_FIXED = [
  refusedFixed,
  {
    name: 'an edit to the message being sent',
    history: { running: true, steps: [type(), finish, startEdit(0), commitEdit, reply('accept')] },
  },
  {
    name: 'send now on a row already being sent, then the first send fails',
    history: {
      running: true,
      steps: [type(), finish, sendNow(0, true), reply('refuse'), reply('accept')],
    },
  },
  {
    name: 'an editor opened on a row being sent, committed while it is still on its way',
    history: {
      running: true,
      steps: [type(), finish, startEdit(0, 'new', true), commitEdit, reply('accept')],
    },
  },
  {
    name: 'a typed message fails and Retry sends it',
    history: { running: false, steps: [type(), reply('refuse'), retry, reply('accept')] },
  },
];

// ---------------------------------------------------------------------------
// The stand-in server, chat and thread

type Via = 'drain' | 'sendNow' | 'typed' | 'retry';
type Answer =
  | { readonly kind: 'sent' }
  | { readonly kind: 'target-changed'; readonly activeRunId: string | null }
  | { readonly kind: 'failed' };
interface Request {
  readonly seq: number;
  readonly via: Via;
  readonly id: string;
  readonly text: string;
  readonly attachmentIds: readonly string[];
  readonly interrupt: string | null;
  readonly retry: (() => void) | undefined;
  readonly settle: (answer: Answer) => void;
}
interface Started {
  readonly seq: number;
  readonly via: Via;
  readonly id: string;
  readonly text: string;
  readonly attachmentIds: readonly string[];
  readonly interrupt: string | null;
  /** No run was active when it went out. */
  readonly idle: boolean;
  /** Requests of this chat already on their way. */
  readonly others: number;
  /** Its row's editor was open. */
  readonly whileEditing: boolean;
}
interface Replied {
  readonly seq: number;
  readonly via: Via;
  readonly id: string;
  readonly interrupt: string | null;
  readonly answer: Answer['kind'];
  /** Cut off because its thread went away, not answered by the server. */
  readonly dropped: boolean;
}
interface RowView {
  readonly localId: string;
  readonly text: string;
  readonly messageId: string | null;
  readonly attachmentIds: readonly string[];
  readonly notice: string | null;
  readonly sending: boolean;
}
interface StepView {
  readonly step: string;
  readonly view: 'open' | 'away' | 'loading';
  readonly editing: string | null;
  /** Rows your action took out of the queue. */
  readonly removedByYou: readonly string[];
  /** Rows whose text your edit changed. */
  readonly changedByYou: readonly string[];
  /** The message the chat's Retry was for. */
  readonly retryOf: string | null;
  readonly reload: boolean;
  readonly rows: readonly RowView[];
  readonly interrupting: string | null;
  readonly started: readonly Started[];
  readonly replies: readonly Replied[];
  readonly inFlight: ReadonlyArray<Pick<Request, 'seq' | 'via' | 'id' | 'text' | 'interrupt'>>;
  readonly stored: ReadonlyArray<{ id: string; text: string; attachmentIds: readonly string[] }>;
  readonly runActive: boolean;
  readonly deleted: readonly string[];
  readonly errors: readonly string[];
}

/** One bot's server: stores messages once per id, runs one turn at a time. */
class Server {
  readonly stored: Array<{ id: string; text: string; attachmentIds: readonly string[] }> = [];
  run: string | null = null;
  private deferred = 0;
  private runs = 0;

  has(id: string): boolean {
    return this.stored.some((message) => message.id === id);
  }

  private begin(): void {
    this.runs += 1;
    this.run = `run-${this.runs}`;
  }

  receive(request: Pick<Request, 'id' | 'text' | 'attachmentIds' | 'interrupt'>): Answer {
    // A repeat of a stored id joins what the first one started; its content is ignored.
    if (this.has(request.id)) return { kind: 'sent' };
    if (request.interrupt !== null && request.interrupt !== this.run) {
      return { kind: 'target-changed', activeRunId: this.run };
    }
    this.stored.push({
      id: request.id,
      text: request.text,
      attachmentIds: [...request.attachmentIds],
    });
    if (request.interrupt !== null) this.begin();
    else if (this.run !== null) this.deferred += 1;
    else this.begin();
    return { kind: 'sent' };
  }

  finish(): boolean {
    if (this.run === null) return false;
    this.run = null;
    // Messages stored mid-run are answered by the next run.
    if (this.deferred > 0) {
      this.deferred = 0;
      this.begin();
    }
    return true;
  }

  wakeup(): boolean {
    if (this.run !== null) return false;
    this.begin();
    return true;
  }
}

/** One mounted thread's chat client, as `crewaidChat` behaves toward the queue. */
class FakeChat {
  inFlight: Request[] = [];
  lastFailed: Omit<Request, 'seq' | 'settle'> | null = null;
  error = false;
  private snap: { readonly generating: boolean; readonly activeRunId: string | null };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly world: World) {
    this.snap = this.compute();
  }

  private compute() {
    return {
      generating: this.world.server.run !== null || this.inFlight.length > 0,
      activeRunId: this.world.server.run,
    };
  }

  refresh(): void {
    const next = this.compute();
    if (next.generating === this.snap.generating && next.activeRunId === this.snap.activeRunId) {
      return;
    }
    this.snap = next;
    for (const listener of this.listeners) listener();
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly snapshot = () => this.snap;

  readonly send: ChatThreadView['send'] = async (text, attachmentIds, _files, keeper) => {
    const id = keeper?.messageId ?? crypto.randomUUID();
    const answer = await this.start('typed', id, text, attachmentIds, null, keeper?.retry);
    return answer.kind === 'sent' ? id : null;
  };

  readonly sendQueued: ChatThreadView['sendQueued'] = async (args) => {
    const id = args.messageId ?? crypto.randomUUID();
    const answer = await this.start(
      this.world.sendingNow ? 'sendNow' : 'drain',
      id,
      args.text,
      args.attachmentIds,
      args.interruptRunId ?? null,
      args.retry,
    );
    return answer.kind === 'sent' ? { kind: 'sent', messageId: id } : answer;
  };

  private start(
    via: Via,
    id: string,
    text: string,
    attachmentIds: readonly string[],
    interrupt: string | null,
    retry: (() => void) | undefined,
  ): Promise<Answer> {
    const world = this.world;
    world.seq += 1;
    const seq = world.seq;
    world.started.push({
      seq,
      via,
      id,
      text,
      attachmentIds: [...attachmentIds],
      interrupt,
      idle: world.server.run === null,
      others: this.inFlight.length,
      whileEditing: world.editing !== null && world.editing.messageId === id,
    });
    return new Promise<Answer>((settle) => {
      this.inFlight.push({
        seq,
        via,
        id,
        text,
        attachmentIds: [...attachmentIds],
        interrupt,
        retry,
        settle,
      });
      this.refresh();
    });
  }

  /** The server answers one request. */
  reply(which: number, outcome: Outcome): Replied | null {
    if (this.inFlight.length === 0) return null;
    const [request] = this.inFlight.splice(which % this.inFlight.length, 1);
    if (request === undefined) return null;
    let answer: Answer;
    if (outcome === 'refuse') answer = { kind: 'failed' };
    else {
      const got = this.world.server.receive(request);
      answer = got.kind === 'target-changed' || outcome === 'accept' ? got : { kind: 'failed' };
    }
    const replied = this.answered(request, answer, false);
    this.refresh();
    request.settle(answer);
    return replied;
  }

  private answered(request: Request, answer: Answer, dropped: boolean): Replied {
    if (!dropped) {
      if (answer.kind === 'failed') {
        const { seq: _seq, settle: _settle, ...failed } = request;
        this.lastFailed = failed;
        this.error = true;
      } else {
        this.lastFailed = null;
        if (answer.kind === 'sent') this.error = false;
      }
    }
    const replied: Replied = {
      seq: request.seq,
      via: request.via,
      id: request.id,
      interrupt: request.interrupt,
      answer: answer.kind,
      dropped,
    };
    this.world.replies.push(replied);
    return replied;
  }

  /** The chat's Retry: hands a send back to whoever said they retry it, or sends it again. */
  retry(): Omit<Request, 'seq' | 'settle'> | null {
    if (!this.error || this.lastFailed === null || this.inFlight.length > 0) return null;
    const failed = this.lastFailed;
    this.lastFailed = null;
    if (failed.retry !== undefined) {
      this.error = false;
      failed.retry();
    } else {
      void this.start(
        'retry',
        failed.id,
        failed.text,
        failed.attachmentIds,
        failed.interrupt,
        undefined,
      ).then((answer) => {
        if (answer.kind === 'sent') this.world.controller?.claimPending(failed.attachmentIds);
      });
    }
    return failed;
  }

  /** The thread went away: what was on its way fails, whether or not the server got it. */
  dispose(reached: boolean): void {
    for (const request of this.inFlight.splice(0)) {
      if (reached) this.world.server.receive(request);
      this.answered(request, { kind: 'failed' }, true);
      request.settle({ kind: 'failed' });
    }
  }
}

class World {
  readonly server = new Server();
  chat: FakeChat | null = null;
  view: 'open' | 'away' | 'loading' = 'open';
  epoch = 0;
  controller: MessageQueueController | null = null;
  sendingNow = false;
  editing: { localId: string; messageId: string | null; draft: string } | null = null;
  seq = 0;
  count = 0;
  started: Started[] = [];
  replies: Replied[] = [];
  readonly deleted: string[] = [];
  readonly errors: string[] = [];
  private readonly listeners = new Set<() => void>();

  readonly client = new ApiClient({
    credentialsProvider: async () => ({
      orchestratorToken: 'token',
      orchestratorBaseUrl: 'https://orchestrator.test',
    }),
    fetchFn: async (url, init) => {
      const file = /\/attachments\/([^/?]+)$/.exec(url)?.[1];
      if (init.method === 'DELETE' && file !== undefined)
        this.deleted.push(decodeURIComponent(file));
      return new Response(null, { status: 204 });
    },
  });

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly snapshot = () => `${this.view}:${this.epoch}`;

  show(next: 'open' | 'away' | 'loading'): void {
    this.view = next;
    this.epoch += 1;
    for (const listener of this.listeners) listener();
  }
}

/** `App`: the hook, and the selected bot's thread once it is ready. */
function Host({ world }: { world: World }) {
  const shown = useSyncExternalStore(world.subscribe, world.snapshot);
  const queue = useMessageQueue({
    client: world.client,
    selectedId: world.view === 'away' ? ELSEWHERE : BOT,
  });
  world.controller = queue;
  const chat = world.chat;
  return world.view === 'open' && chat !== null
    ? createElement(Thread, { key: shown, chat, queue })
    : null;
}

/** `ChatThread`'s side of the contract, in its effect order: sends first, then state. */
function Thread({ chat, queue }: { chat: FakeChat; queue: MessageQueueController }) {
  const { generating, activeRunId } = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const { threadSend, threadSendQueued, noteGenerating, noteActiveRun } = queue;
  useEffect(() => {
    threadSend.current = chat.send;
    return () => {
      threadSend.current = null;
    };
  }, [threadSend, chat]);
  useEffect(() => {
    threadSendQueued.current = chat.sendQueued;
    return () => {
      threadSendQueued.current = null;
    };
  }, [threadSendQueued, chat]);
  useEffect(() => {
    noteGenerating(generating);
    return () => noteGenerating(false);
  }, [generating, noteGenerating]);
  useEffect(() => {
    noteActiveRun(activeRunId);
    return () => noteActiveRun(null);
  }, [activeRunId, noteActiveRun]);
  return null;
}

// ---------------------------------------------------------------------------
// Driver

/** Lets promise chains and the renders they cause finish: no step waits on the clock. */
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

function controllerOf(world: World): MessageQueueController {
  const queue = world.controller;
  if (queue === null) throw new Error('the hook has not rendered');
  return queue;
}

function rowsOf(world: World): RowView[] {
  const queue = world.controller;
  if (queue === null) return [];
  const sending = queue.sendingIds;
  return queue.queuedFor(BOT).map((item) => ({
    localId: item.localId,
    text: item.text,
    messageId: item.messageId ?? null,
    attachmentIds: [...item.attachmentIds],
    notice: item.notice ?? null,
    sending: sending?.has(item.localId) ?? false,
  }));
}

interface Done {
  step: string;
  removedByYou: string[];
  changedByYou: string[];
  retryOf: string | null;
  reload: boolean;
  reach: string[];
}

/** Closes the open row editor: a blur commits it, leaving the thread discards it. */
async function closeEditor(world: World, commit: boolean, done: Done): Promise<void> {
  const open = world.editing;
  if (open === null) return;
  world.editing = null;
  const before = rowsOf(world).find((row) => row.localId === open.localId);
  await act(async () => {
    const queue = controllerOf(world);
    if (commit && before !== undefined) queue.editQueuedMessage(BOT, open.localId, open.draft);
    queue.noteEditing?.(open.localId, false);
  });
  if (!commit || before === undefined) return;
  const after = rowsOf(world).find((row) => row.localId === open.localId);
  if (after === undefined) done.removedByYou.push(open.localId);
  else if (after.text !== before.text) done.changedByYou.push(open.localId);
  if (before.text !== open.draft && world.server.has(before.messageId ?? '')) {
    done.reach.push(STATE.editAfterLostReply);
  }
}

const inFlightFor = (world: World, row: RowView | undefined) =>
  row !== undefined &&
  (world.chat?.inFlight.some((request) => request.id === row.messageId) ?? false);

async function apply(
  world: World,
  step: Step,
  host: { root: Root; container: HTMLElement },
): Promise<Done> {
  const done: Done = {
    step: step.kind,
    removedByYou: [],
    changedByYou: [],
    retryOf: null,
    reload: false,
    reach: [],
  };
  const skip = (why: string) => {
    done.step = `${step.kind} skipped: ${why}`;
    return done;
  };
  const open = world.view === 'open' && world.chat !== null;
  switch (step.kind) {
    case 'type': {
      const chat = world.chat;
      if (!open || chat === null) return skip('the thread is not open');
      await closeEditor(world, true, done);
      world.count += 1;
      const text = `message ${world.count}`;
      const files = step.attach ? [`file-${world.count}`] : [];
      // The composer's rule: a busy bot or a waiting queue means queue it.
      const queueing = chat.snapshot().generating || rowsOf(world).length > 0;
      await act(async () => {
        const queue = controllerOf(world);
        if (queueing) queue.queueMessage(BOT, text, files);
        else void queue.postMessage(text, files);
      });
      done.step = `type “${text}”${files.length > 0 ? ' with a file' : ''} (${queueing ? 'queued' : 'sent'})`;
      return done;
    }
    case 'startEdit': {
      if (!open) return skip('the thread is not open');
      await closeEditor(world, true, done);
      const rows = rowsOf(world);
      const row = rows[step.at % Math.max(rows.length, 1)];
      if (row === undefined) return skip('the queue is empty');
      if (row.sending && !step.race) return skip('a row being sent has no editor');
      if (inFlightFor(world, row)) done.reach.push(STATE.changeWhileSending);
      world.count += 1;
      const draft =
        step.draft === 'empty' ? '' : step.draft === 'same' ? row.text : `edit ${world.count}`;
      world.editing = { localId: row.localId, messageId: row.messageId, draft };
      await act(async () => {
        controllerOf(world).noteEditing?.(row.localId, true);
      });
      done.step = `open the editor on “${row.text}”, draft “${draft}”`;
      return done;
    }
    case 'commitEdit':
    case 'cancelEdit': {
      const editing = world.editing;
      if (editing === null) return skip('no editor is open');
      await closeEditor(world, step.kind === 'commitEdit', done);
      done.step = `${step.kind === 'commitEdit' ? 'commit' : 'cancel'} the edit “${editing.draft}”`;
      return done;
    }
    case 'remove':
    case 'sendNow': {
      if (!open) return skip('the thread is not open');
      await closeEditor(world, true, done);
      const rows = rowsOf(world);
      const row = rows[step.at % Math.max(rows.length, 1)];
      if (row === undefined) return skip('the queue is empty');
      if (row.sending && !step.race) return skip('a row being sent has no controls');
      if (inFlightFor(world, row)) done.reach.push(STATE.changeWhileSending);
      if (step.kind === 'remove') {
        if (row.attachmentIds.length > 0) done.reach.push(STATE.removeWithFile);
        await act(async () => {
          controllerOf(world).removeQueuedMessage(BOT, row.localId);
        });
        if (!rowsOf(world).some((candidate) => candidate.localId === row.localId)) {
          done.removedByYou.push(row.localId);
        }
        done.step = `remove “${row.text}”`;
      } else {
        await act(async () => {
          world.sendingNow = true;
          try {
            controllerOf(world).sendQueuedNow(BOT, row.localId);
          } finally {
            world.sendingNow = false;
          }
        });
        done.step = `send now “${row.text}”`;
      }
      return done;
    }
    case 'move': {
      if (!open) return skip('the thread is not open');
      await closeEditor(world, true, done);
      const rows = rowsOf(world);
      if (rows.length < 2) return skip('nothing to reorder');
      const from = step.from % rows.length;
      const to = step.to % rows.length;
      const moved = rows[from];
      if (from === to || moved === undefined) return skip('no move');
      if (moved.sending && !step.race) return skip('a row being sent cannot be dragged');
      const low = Math.min(from, to);
      const high = Math.max(from, to);
      if (rows.some((row, index) => index >= low && index <= high && inFlightFor(world, row))) {
        done.reach.push(STATE.changeWhileSending);
      }
      await act(async () => {
        controllerOf(world).moveQueuedMessage(BOT, from, to);
      });
      done.step = `move “${moved.text}” from ${from} to ${to}`;
      return done;
    }
    case 'reply': {
      const chat = world.chat;
      if (chat === null || chat.inFlight.length === 0) return skip('nothing is on its way');
      let replied: Replied | null = null;
      await act(async () => {
        replied = chat.reply(step.which, step.outcome);
      });
      const answer = replied as Replied | null;
      if (answer === null) return skip('nothing is on its way');
      if (answer.via === 'drain' && answer.answer === 'failed') done.reach.push(STATE.refusedHead);
      if (answer.via === 'sendNow' && answer.interrupt !== null && answer.answer !== 'sent') {
        done.reach.push(STATE.stopAndSendFailed);
      }
      done.step = `the server answers #${answer.seq} (${step.outcome}): ${answer.answer}`;
      if (world.editing !== null && world.server.run === null) {
        if (rowsOf(world)[0]?.localId === world.editing.localId)
          done.reach.push(STATE.idleWhileEditing);
      }
      return done;
    }
    case 'finish':
    case 'wakeup': {
      let changed = false;
      await act(async () => {
        changed = step.kind === 'finish' ? world.server.finish() : world.server.wakeup();
        world.chat?.refresh();
      });
      if (!changed) return skip(step.kind === 'finish' ? 'no run is active' : 'a run is active');
      done.step = step.kind === 'finish' ? 'the run ends' : 'the server starts a run';
      if (step.kind === 'finish' && world.editing !== null && world.server.run === null) {
        if (rowsOf(world)[0]?.localId === world.editing.localId)
          done.reach.push(STATE.idleWhileEditing);
      }
      return done;
    }
    case 'retry': {
      const chat = world.chat;
      if (!open || chat === null) return skip('the thread is not open');
      await closeEditor(world, true, done);
      let failed: Omit<Request, 'seq' | 'settle'> | null = null;
      await act(async () => {
        failed = chat.retry();
      });
      const retried = failed as Omit<Request, 'seq' | 'settle'> | null;
      if (retried === null) return skip('the chat has nothing to retry');
      done.retryOf = retried.id;
      if (retried.via === 'drain' || retried.via === 'sendNow')
        done.reach.push(STATE.retryAfterRefusal);
      done.step = `press Retry (“${retried.text}”)`;
      return done;
    }
    case 'view': {
      const from = world.view;
      if ((step.to === 'away' || step.to === 'loading') && step.to === from) {
        return skip('already there');
      }
      // Leaving the thread unmounts the row editor: nothing blurs, the draft is gone.
      await closeEditor(world, false, done);
      const old = world.chat;
      if (old !== null && old.inFlight.some((request) => request.via !== 'typed')) {
        done.reach.push(STATE.leftWhileSending);
      }
      if (step.to === 'reload') {
        if (rowsOf(world).length > 0) done.reach.push(STATE.reloadWithQueue);
        await act(async () => host.root.unmount());
        world.controller = null;
        world.view = 'open';
        world.epoch += 1;
        world.chat = new FakeChat(world);
        host.root = createRoot(host.container);
        await act(async () => host.root.render(createElement(Host, { world })));
        done.reload = true;
      } else {
        const next = step.to;
        world.chat = next === 'open' ? new FakeChat(world) : null;
        await act(async () => world.show(next));
      }
      if (old !== null && old !== world.chat) {
        await act(async () => {
          old.dispose(step.reached);
          // What reached the server may have started a run the new thread must see.
          world.chat?.refresh();
        });
      }
      if ((step.to === 'open' || step.to === 'reload') && rowsOf(world).length > 0) {
        done.reach.push(world.server.run === null ? STATE.openedOnQueue : STATE.cameBackMidRun);
      }
      done.step =
        step.to === 'reload'
          ? 'reload the app'
          : step.to === 'open'
            ? 'open the bot'
            : step.to === 'away'
              ? 'go to another bot'
              : 'open the bot while its thread loads';
      return done;
    }
  }
}

function stepView(world: World, done: Done): StepView {
  return {
    step: done.step,
    view: world.view,
    editing: world.editing?.localId ?? null,
    removedByYou: done.removedByYou,
    changedByYou: done.changedByYou,
    retryOf: done.retryOf,
    reload: done.reload,
    rows: rowsOf(world),
    interrupting: world.controller?.interruptingId ?? null,
    started: world.started,
    replies: world.replies,
    inFlight: (world.chat?.inFlight ?? []).map(({ seq, via, id, text, interrupt }) => ({
      seq,
      via,
      id,
      text,
      interrupt,
    })),
    stored: world.server.stored.map((message) => ({
      ...message,
      attachmentIds: [...message.attachmentIds],
    })),
    runActive: world.server.run !== null,
    deleted: [...world.deleted],
    errors: [...world.errors],
  };
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  window.sessionStorage.clear();
  const world = new World();
  if (history.running) world.server.wakeup();
  world.chat = new FakeChat(world);
  const container = document.createElement('div');
  const host = { root: createRoot(container), container };
  const consoleError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    world.errors.push(args.map(String).join(' '));
  });
  // Ids from a counter, so a history replays to the same trace.
  let ids = 0;
  const uuid = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
    ids += 1;
    return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`;
  });
  try {
    await act(async () => host.root.render(createElement(Host, { world })));
    await settle();
    observe(
      'step 0',
      stepView(world, {
        step: history.running ? 'start, the bot working' : 'start, the bot idle',
        removedByYou: [],
        changedByYou: [],
        retryOf: null,
        reload: false,
        reach: [],
      }),
    );
    for (const [index, step] of history.steps.entries()) {
      world.started = [];
      world.replies = [];
      const done = await apply(world, step, host);
      await settle();
      for (const state of done.reach) observe('reach', state);
      observe(`step ${index + 1}`, stepView(world, done));
    }
  } finally {
    await act(async () => host.root.unmount());
    consoleError.mockRestore();
    uuid.mockRestore();
  }
}

// ---------------------------------------------------------------------------
// Checks

type Seen = StepView & { readonly at: string };
const stepsIn = (trace: ReadonlyArray<Observation>): Seen[] =>
  trace
    .filter((observation) => observation.checkpoint.startsWith('step '))
    .map((observation) => ({ at: observation.checkpoint, ...(observation.value as StepView) }));

const errorIn = (seen: Seen, law: string): Verdict | undefined =>
  seen.errors.length > 0
    ? violation(seen.at, `${seen.step}: the app logged an error: ${seen.errors[0]}`, law)
    : undefined;

/** Rows of `before` that are gone in `now`. */
const left = (before: Seen | undefined, now: Seen) =>
  (before?.rows ?? []).filter((row) => !now.rows.some((kept) => kept.localId === row.localId));

function checkLost(_plan: History, trace: ReadonlyArray<Observation>): Verdict {
  const steps = stepsIn(trace);
  for (const [index, now] of steps.entries()) {
    const error = errorIn(now, LAW.lost);
    if (error !== undefined) return error;
    for (const row of left(steps[index - 1], now)) {
      if (now.removedByYou.includes(row.localId)) continue;
      if (row.messageId !== null && now.stored.some((message) => message.id === row.messageId)) {
        continue;
      }
      return violation(
        now.at,
        `${now.step}: “${row.text}” left the queue, but the server does not have it and you did not remove it`,
        LAW.lost,
        { actual: now.rows, expected: [row, ...now.rows] },
      );
    }
  }
  return pass;
}

function checkShows(_plan: History, trace: ReadonlyArray<Observation>): Verdict {
  const steps = stepsIn(trace);
  const queued = new Set<string>();
  const deletedAt = new Map<string, number>();
  for (const [index, now] of steps.entries()) {
    const error = errorIn(now, LAW.shows);
    if (error !== undefined) return error;
    for (const row of now.rows) if (row.messageId !== null) queued.add(row.messageId);
    for (const request of now.started) {
      if (request.whileEditing) {
        return violation(
          now.at,
          `${now.step}: the queue sent “${request.text}” while you were editing it`,
          LAW.shows,
        );
      }
    }
    for (const request of now.inFlight) {
      // A repeat of a message the server already has cannot change what it keeps.
      if (!queued.has(request.id) || now.stored.some((message) => message.id === request.id)) {
        continue;
      }
      const row = now.rows.find((candidate) => candidate.messageId === request.id);
      if (row === undefined) {
        return violation(
          now.at,
          `${now.step}: “${request.text}” is being sent, but its row is gone from the queue`,
          LAW.shows,
        );
      }
      const verdict = differs(
        now.at,
        LAW.shows,
        { text: row.text, sending: row.sending },
        { text: request.text, sending: true },
        `${now.step}: a row being sent is not marked as being sent, or shows other text than is being sent`,
      );
      if (verdict !== undefined) return verdict;
    }
    const before = steps[index - 1];
    for (const row of left(before, now)) {
      if (now.removedByYou.includes(row.localId)) continue;
      const message = now.stored.find((candidate) => candidate.id === row.messageId);
      if (message === undefined) continue;
      const verdict = differs(
        now.at,
        LAW.shows,
        { text: message.text, attachmentIds: message.attachmentIds },
        { text: row.text, attachmentIds: row.attachmentIds },
        `${now.step}: “${row.text}” left the queue, but the server has something else under its id`,
      );
      if (verdict !== undefined) return verdict;
    }
    for (const file of now.deleted) if (!deletedAt.has(file)) deletedAt.set(file, index);
    const fresh = now.stored.slice(before?.stored.length ?? 0);
    for (const [file] of deletedAt) {
      if (now.rows.some((row) => row.attachmentIds.includes(file))) {
        return violation(
          now.at,
          `${now.step}: ${file} was deleted while its row is still queued`,
          LAW.shows,
        );
      }
      if (fresh.some((message) => message.attachmentIds.includes(file))) {
        return violation(
          now.at,
          `${now.step}: the server got a message with ${file}, which you removed with its row`,
          LAW.shows,
        );
      }
    }
  }
  return pass;
}

function checkMoving(_plan: History, trace: ReadonlyArray<Observation>): Verdict {
  const steps = stepsIn(trace);
  // Rows the server refused: they may wait, and the queue must not send them
  // again on its own, until they change or you press Retry or Send now.
  const refused = new Set<string>();
  for (const [index, now] of steps.entries()) {
    const error = errorIn(now, LAW.moving);
    if (error !== undefined) return error;
    const before = steps[index - 1];
    const rowOf = (id: string) =>
      now.rows.find((row) => row.messageId === id) ??
      before?.rows.find((row) => row.messageId === id);
    // A reload starts a new queue, which may try again once.
    if (now.reload) refused.clear();
    for (const localId of now.changedByYou) refused.delete(localId);
    if (now.retryOf !== null) {
      const row = rowOf(now.retryOf);
      if (row !== undefined) refused.delete(row.localId);
    }
    // Within a step the server answers first; what the queue sends follows.
    for (const replied of now.replies) {
      if (replied.answer !== 'failed' || replied.dropped || replied.interrupt !== null) continue;
      const row = rowOf(replied.id);
      if (row === undefined) continue;
      refused.add(row.localId);
    }
    for (const request of now.started) {
      const row = rowOf(request.id);
      if (row === undefined) continue;
      if (request.via === 'drain' && refused.has(row.localId)) {
        return violation(
          now.at,
          `${now.step}: the queue sent “${request.text}” again on its own after the server refused it`,
          LAW.moving,
        );
      }
      refused.delete(row.localId);
    }
    if (now.view !== 'open' || now.runActive || now.inFlight.length > 0) continue;
    const head = now.rows[0];
    if (head === undefined || now.editing === head.localId || refused.has(head.localId)) continue;
    return violation(
      now.at,
      `${now.step}: the bot is idle and nothing is being sent, but “${head.text}” did not go out`,
      LAW.moving,
      { actual: { inFlight: now.inFlight }, expected: { inFlight: [{ text: head.text }] } },
    );
  }
  return pass;
}

function checkOrder(_plan: History, trace: ReadonlyArray<Observation>): Verdict {
  for (const now of stepsIn(trace)) {
    const error = errorIn(now, LAW.order);
    if (error !== undefined) return error;
    for (const request of now.started) {
      if (request.via !== 'drain') continue;
      if (!request.idle || request.others > 0) {
        return violation(
          now.at,
          `${now.step}: the queue sent “${request.text}” while the bot was working or another message was on its way`,
          LAW.order,
          {
            actual: { idle: request.idle, others: request.others },
            expected: { idle: true, others: 0 },
          },
        );
      }
    }
    for (const request of [...now.started, ...now.inFlight]) {
      if (request.via !== 'drain') continue;
      const place = now.rows.findIndex((row) => row.messageId === request.id);
      if (place > 0) {
        return violation(
          now.at,
          `${now.step}: “${request.text}” is being sent, but ${place} row(s) stand ahead of it`,
          LAW.order,
          { actual: place, expected: 0 },
        );
      }
    }
  }
  return pass;
}

// ---------------------------------------------------------------------------
// Properties

const APPROVED = 'Approved by Natanael Exe (GitHub Natanael-Exe), 2026-12-08';

/** Replaces the value at the first checkpoint `pick` selects. */
function corruptStep(
  trace: ReadonlyArray<Observation>,
  pick: (seen: StepView) => boolean,
  change: (seen: StepView) => StepView,
): ReadonlyArray<Observation> | undefined {
  const index = trace.findIndex(
    (observation) =>
      observation.checkpoint.startsWith('step ') && pick(observation.value as StepView),
  );
  const target = trace[index];
  if (target === undefined) return undefined;
  return trace.map((observation, i) =>
    i === index ? { ...observation, value: change(target.value as StepView) } : observation,
  );
}
const drainOnItsWay = (seen: StepView) => seen.inFlight.some((request) => request.via === 'drain');

oracleProperty({
  id: 'message-queue/nothing-queued-is-lost',
  law: {
    statement:
      'For every history, a row leaves the queue only when the server has its message or you removed it (Remove, or an edit that empties a row with no files).',
    authority: `The queue's contract (useMessageQueue: "Held outside the chat reducer and persisted in sessionStorage so queued messages … survive bot switches and reconnects"; nextDrain: "A send that failed leaves its message in the queue (losing it would be worse)"). ${APPROVED}.`,
    limits:
      'One bot’s queue; rows are acted on only beside their thread, as App renders them. Uploads and the pending tray are not covered.',
  },
  owns: ['src/renderer/hooks/useMessageQueue.ts#useMessageQueue'],
  histories: histories(
    [
      STATE.reloadWithQueue,
      STATE.removeWithFile,
      STATE.leftWhileSending,
      STATE.refusedHead,
      STATE.editAfterLostReply,
    ],
    40,
  ),
  model: () => ({}),
  driver: drive,
  check: checkLost,
  calibrations: [
    {
      name: 'a refused message vanishes',
      law: LAW.lost,
      history: { constructed: STATE.refusedHead },
      corrupt: (trace) => {
        const last = trace.findLast((observation) => observation.checkpoint.startsWith('step '));
        if (last === undefined) return undefined;
        return trace.map((observation) =>
          observation === last
            ? { ...observation, value: { ...(observation.value as StepView), rows: [] } }
            : observation,
        );
      },
    },
  ],
});

oracleProperty({
  id: 'message-queue/what-is-sent-is-what-the-queue-shows',
  law: {
    statement:
      'For every history, while a queued message is being sent its row is marked as being sent and shows exactly what is being sent; the queue never sends a row while you are editing it; a row that leaves because the server has its message shows what the server has; and a file you removed with its row is in no message the server gets afterwards.',
    authority: `${APPROVED}: “a row being sent is locked instead of silently ignoring edits”. The server keeps the first content stored under a message id (chat-send.service.ts: "reuse that row rather than … duplicating the message").`,
    limits:
      'A row being sent offers no controls; acting on one anyway is a race the histories run on purpose, and no editor opens on it. The composer and the row editor are stood in for by the driver.',
  },
  owns: ['src/renderer/hooks/useMessageQueue.ts#useMessageQueue'],
  histories: histories(
    [
      STATE.changeWhileSending,
      STATE.idleWhileEditing,
      STATE.editAfterLostReply,
      STATE.retryAfterRefusal,
      STATE.removeWithFile,
    ],
    40,
    SHOWS_FIXED,
  ),
  model: () => ({}),
  driver: drive,
  check: checkShows,
  calibrations: [
    {
      name: 'the queue sends other text than its row shows',
      law: LAW.shows,
      history: { fixed: REFUSED },
      corrupt: (trace) =>
        corruptStep(trace, drainOnItsWay, (seen) => ({
          ...seen,
          inFlight: seen.inFlight.map((request) => ({ ...request, text: `${request.text} (old)` })),
        })),
    },
  ],
});

oracleProperty({
  id: 'message-queue/the-queue-keeps-moving',
  law: {
    statement:
      'For every history, whenever the bot’s thread is open, the bot is idle and nothing is being sent, the first row is on its way, unless you are editing it or the server refused its last send and the row has not changed since (no edit, no Retry, no new send of it); and the queue never sends a refused row again on its own until it changes or you press Retry or Send now.',
    authority: `${APPROVED}: “when the bot is idle, the next message goes out. The hold that stops a refused send from being retried over and over doesn't block the rest of the queue.” nextDrain doc ("Draining a bot that is held is the retry storm").`,
    limits:
      'A failed Stop and send, a send cut off by leaving the bot or reloading, and a thread still loading are no refusal. The stand-in thread knows whether the bot works as soon as it mounts.',
  },
  owns: ['src/renderer/hooks/useMessageQueue.ts#useMessageQueue'],
  histories: histories(
    [
      STATE.refusedHead,
      STATE.retryAfterRefusal,
      STATE.stopAndSendFailed,
      STATE.leftWhileSending,
      STATE.openedOnQueue,
    ],
    40,
    MOVING_FIXED,
  ),
  model: () => ({}),
  driver: drive,
  check: checkMoving,
  calibrations: [
    {
      name: 'the queue stalls with the bot idle',
      law: LAW.moving,
      history: { constructed: STATE.refusedHead },
      corrupt: (trace) =>
        corruptStep(trace, drainOnItsWay, (seen) => ({ ...seen, inFlight: [], started: [] })),
    },
  ],
});

oracleProperty({
  id: 'message-queue/one-at-a-time-in-order',
  law: {
    statement:
      'For every history, the queue sends on its own only its first row, only when the bot is idle and nothing else is being sent, and a row being sent stays first until the server answers.',
    authority: `${APPROVED}: “each message waits for the previous one's run to end”. nextDrain doc ("ONE at a time by construction"; "Draining while the bot is busy defeats the point").`,
    limits:
      'Send now and Stop and send are yours and jump the queue. The real thread learns whether the bot works when its history loads; until then a message the queue sends is stored by the server and answered after the run.',
  },
  owns: ['src/renderer/hooks/useMessageQueue.ts#useMessageQueue'],
  histories: histories([STATE.cameBackMidRun, STATE.changeWhileSending, STATE.openedOnQueue], 40, [
    refusedFixed,
    {
      name: 'reopening the bot while a typed message is on its way waits for it before draining',
      history: { running: false, steps: [type(), type(), view('open', false), reply('accept')] },
    },
  ]),
  model: () => ({}),
  driver: drive,
  check: checkOrder,
  calibrations: [
    {
      name: 'the queue sends while the bot works',
      law: LAW.order,
      history: { fixed: REFUSED },
      corrupt: (trace) =>
        corruptStep(
          trace,
          (seen) => seen.started.some((request) => request.via === 'drain'),
          (seen) => ({
            ...seen,
            started: seen.started.map((request) => ({ ...request, idle: false })),
          }),
        ),
    },
  ],
});
