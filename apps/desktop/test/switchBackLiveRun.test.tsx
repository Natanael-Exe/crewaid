// @vitest-environment happy-dom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotThread, ServerFrame } from '@crewaid/shared';
import { ChatThread, type ChatThreadView } from '../src/renderer/chat/ChatThread';
import { ThreadStore } from '../src/renderer/chat/threadStore';
import { liveStepLine } from '../src/renderer/components/WorkingIndicator';

/**
 * Switching to another bot and back while a bot works. The chat reads the run
 * again from its first event, and none of that may show: the steps, their
 * progress and the line under them stay as they were left, then move on.
 *
 * The server keeps the run's events and replays them from the start, as the
 * real chat routes do. `replayLimit` holds the replay part way, which is where
 * a slow one is when a person looks at it.
 */
type Event = Readonly<Record<string, unknown>>;
type Tail = { readonly controller: ReadableStreamDefaultController<Uint8Array>; sent: number };

const TRIGGER = { id: 'ask', role: 'user', content: 'Apply for me' };

class RunServer {
  runId: string | null = 'run';
  replayLimit = Infinity;
  readonly history: unknown[] = [TRIGGER];
  private events: Event[] = [];
  private readonly tails = new Set<Tail>();

  push(...events: Event[]): void {
    this.events.push(...events);
    this.flush();
  }

  flush(): void {
    for (const tail of this.tails) {
      const until = Math.min(this.events.length, this.replayLimit);
      for (; tail.sent < until; tail.sent++)
        tail.controller.enqueue(
          new TextEncoder().encode(
            `id: ${tail.sent + 1}\ndata: ${JSON.stringify(this.events[tail.sent])}\n\n`,
          ),
        );
    }
  }

  /** The run ends while nobody watches it; `next` is the run that follows, if any. */
  replaceRun(next: string | null): void {
    this.runId = next;
    this.events = [];
  }

  readonly fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.method === 'POST') return Promise.resolve(new Response(null, { status: 202 }));
    const query = new URL(input instanceof Request ? input.url : input).searchParams;
    if (!query.has('runId'))
      return Promise.resolve(
        Response.json({
          messages: this.history,
          activeRun: this.runId === null ? null : { runId: this.runId },
          interrupts: null,
          page: { truncated: false },
        }),
      );
    let tail: Tail | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        tail = { controller, sent: Math.max(0, Number(query.get('offset'))) };
        this.tails.add(tail);
        this.flush();
        const opened = tail;
        init?.signal?.addEventListener('abort', () => {
          if (this.tails.delete(opened)) controller.error(new DOMException('', 'AbortError'));
        });
      },
      cancel: () => {
        if (tail !== undefined) this.tails.delete(tail);
      },
    });
    return Promise.resolve(
      new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    );
  };
}

const plan = (...statuses: string[]): Event => ({
  type: 'CUSTOM',
  name: 'crewaid.turn.plan',
  value: { steps: statuses.map((status, index) => ({ title: `Step ${index + 1}`, status })) },
});
const step = (id: string, text: string): Event[] => [
  { type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: text },
  { type: 'TEXT_MESSAGE_END', messageId: id },
  { type: 'TOOL_CALL_START', toolCallId: `c-${id}`, toolCallName: 'shell', parentMessageId: id },
  { type: 'TOOL_CALL_ARGS', toolCallId: `c-${id}`, delta: '{}' },
  { type: 'TOOL_CALL_END', toolCallId: `c-${id}` },
  { type: 'TOOL_CALL_RESULT', messageId: `r-${id}`, toolCallId: `c-${id}`, content: 'ok' },
];
const opening = (runId: string): Event[] => [
  { type: 'RUN_STARTED', runId, threadId: 'thread' },
  { type: 'CUSTOM', name: 'crewaid.run.trigger', value: { triggerMessageId: 'ask' } },
];

/** What a person sees of the live run in one render: the card, and the line under it. */
type Frame = { readonly card: string; readonly line: string | undefined };

/** What was on screen when the person switched away. */
const LEFT: Frame = { card: 'completed,in_progress,pending', line: 'Reading the inbox' };
/** Every different thing shown since the chat was opened, in order. */
const distinct = () =>
  frames.filter(
    (frame, at) => frame.card !== frames[at - 1]?.card || frame.line !== frames[at - 1]?.line,
  );

let container: HTMLDivElement;
let root: Root;
let server: RunServer;
let store: ThreadStore;
let frames: Frame[];
let view: ChatThreadView;

const thread = { id: 'thread', lastReadAt: null } as unknown as BotThread;
const endpoint = { url: 'https://fixture.test/chat', headers: {} };
let deliver: (frame: ServerFrame) => void;
const onFrames = (_botId: string, listener: (frame: ServerFrame) => void) => {
  deliver = listener;
  return () => undefined;
};

function Capture({ value }: { value: ChatThreadView }): ReactNode {
  view = value;
  frames.push({
    card: value.turnPlan.map((entry) => entry.status).join(','),
    line: liveStepLine(value.messages, value.activeRunId ?? undefined),
  });
  return null;
}

const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });

/** Opens the chat and records each render from the first one on. */
async function openChat({ strict = false } = {}): Promise<void> {
  frames = [];
  root = createRoot(container);
  const chat = (
    <ChatThread
      botId="bot"
      thread={thread}
      endpoint={endpoint}
      threadStore={store}
      botWorking
      onFrames={onFrames}
      onCancel={() => undefined}
    >
      {(value) => <Capture value={value} />}
    </ChatThread>
  );
  await act(async () => {
    root.render(strict ? <StrictMode>{chat}</StrictMode> : chat);
  });
  await settle();
}

const switchAway = () => act(async () => root.unmount());

beforeEach(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  container = document.createElement('div');
  server = new RunServer();
  store = new ThreadStore();
  vi.stubGlobal('fetch', server.fetch);
  server.push(
    ...opening('run'),
    plan('in_progress', 'pending', 'pending'),
    ...step('s1', 'Clearing the old drafts'),
    plan('completed', 'in_progress', 'pending'),
    ...step('s2', 'Reading the inbox'),
  );
  await openChat();
  expect(frames.at(-1)).toEqual(LEFT);
  await switchAway();
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('switching back to a bot that is still working', () => {
  // Strict mode starts, disposes and starts the same client, which is how `pnpm dev` runs it.
  it.each([false, true])(
    'shows the steps from the first render, and never goes back through old ones (strict: %s)',
    async (strict) => {
      await openChat({ strict });
      expect(distinct()).toEqual([LEFT]);
    },
  );

  it('holds what was on screen while a slow replay is part way, then follows the run', async () => {
    server.replayLimit = 5;
    await openChat();
    expect(distinct()).toEqual([LEFT]);

    server.push(
      plan('completed', 'completed', 'in_progress'),
      ...step('s3', 'Writing the strategy'),
    );
    server.replayLimit = Infinity;
    server.flush();
    await settle();
    expect(frames.at(-1)).toEqual({
      card: 'completed,completed,in_progress',
      line: 'Writing the strategy',
    });
    // The replayed run stands in for the cached copy of it, rather than beside it.
    const receipt = view.messages.filter((message) => message.id === 'receipt:ask');
    expect(receipt).toHaveLength(1);
    expect(receipt[0]?.parts[0]).toMatchObject({ stepMessageIds: ['s1', 's2', 's3'] });
  });

  it('keeps the full copy when the person leaves again before the replay catches up', async () => {
    server.replayLimit = 5;
    await openChat();
    await switchAway();
    await openChat();
    expect(distinct()).toEqual([LEFT]);
  });

  it('shows a message sent, and one deleted, while the replay is still behind', async () => {
    const asked = () => view.messages.filter((message) => message.author === 'USER').length;
    server.replayLimit = 5;
    await openChat();
    let sent: string | null = null;
    await act(async () => {
      sent = await view.send('Skip the agencies', []);
    });
    expect(asked()).toBe(2);
    await act(async () => {
      await view.send('And the recruiters', []);
      deliver({
        type: 'message.deleted',
        payload: { messageIds: [sent] },
      } as unknown as ServerFrame);
    });
    expect(asked()).toBe(2);

    server.replayLimit = Infinity;
    server.flush();
    await settle();
    expect(asked()).toBe(2);
    expect(view.messages.some((message) => message.id === sent)).toBe(false);
    expect(distinct()).toEqual([LEFT]);
  });

  it('keeps every step it showed when the run is stopped before the replay catches up', async () => {
    server.replayLimit = 5;
    await openChat();
    await act(async () => view.stop());
    await settle();
    const receipt = view.messages.find((message) => message.id === 'receipt:ask');
    expect(receipt?.parts[0]).toMatchObject({ stepMessageIds: ['s1', 's2'] });
    expect(view.generating).toBe(false);
    expect(view.turnPlan).toEqual([]);
  });

  it('drops the steps of a run that ended while the person was away', async () => {
    server.replaceRun(null);
    await openChat();
    expect(frames.at(-1)?.card).toBe('');
  });

  it('shows the steps of the run going now, not of the one that was left', async () => {
    server.replaceRun('next');
    server.push(...opening('next'), plan('in_progress'), ...step('n1', 'Starting over'));
    await openChat();
    expect(frames.at(-1)).toEqual({ card: 'in_progress', line: 'Starting over' });
  });
});
