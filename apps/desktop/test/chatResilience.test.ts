import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@ag-ui/core';
import {
  crewaidChat,
  createRunAnnouncements,
  type CrewaidChat,
} from '../src/renderer/chat/crewaidChat';
import { crewaidMetadataIn } from '../src/renderer/chat/messageMetadata';

/**
 * What a person keeps on screen while a reply streams: their own edits to the
 * thread, and the reply itself when the connection drops.
 *
 * The server here keeps a run's events and replays them from an offset, as the
 * real chat routes do, so a test can drop a connection in the middle of a run.
 */
type Event = Readonly<Record<string, unknown>>;
type Tail = ReadableStreamDefaultController<Uint8Array>;

class ChatServer {
  offline = false;
  readonly history: Message[] = [];
  readonly olderPage: Message[] = [];
  private readonly events: Event[] = [];
  private readonly tails = new Set<Tail>();
  private ended = false;

  /** A run already going when the window opens. */
  constructor() {
    this.push(
      { type: 'RUN_STARTED', runId: 'run', threadId: 'thread' },
      { type: 'TEXT_MESSAGE_START', messageId: 'reply', role: 'assistant' },
      say('reply', 'Hel'),
    );
  }

  push(...events: Event[]): void {
    for (const event of events) {
      this.events.push(event);
      for (const tail of this.tails) tail.enqueue(this.frame(this.events.length - 1));
    }
  }

  finish(outcome: Event = { type: 'success' }): void {
    this.push({ type: 'RUN_FINISHED', runId: 'run', threadId: 'thread', outcome });
    this.ended = true;
    for (const tail of this.tails) tail.close();
    this.tails.clear();
  }

  /** The connections stay open and nothing comes through them any more. */
  silence(): void {
    this.tails.clear();
  }

  drop(): void {
    for (const tail of this.tails) tail.error(new TypeError('network changed'));
    this.tails.clear();
  }

  readonly fetch: typeof globalThis.fetch = (input, init) => {
    if (this.offline) return Promise.reject(new TypeError('Failed to fetch'));
    if (init?.method === 'POST') {
      // Stored before it is accepted, as the real route does.
      this.history.push(...(JSON.parse(String(init.body)) as { messages: Message[] }).messages);
      return Promise.resolve(new Response(null, { status: 202 }));
    }
    const query = new URL(input instanceof Request ? input.url : input).searchParams;
    if (query.has('runId')) return Promise.resolve(this.stream(Number(query.get('offset'))));
    const older = query.has('before');
    return Promise.resolve(
      Response.json({
        messages: older ? this.olderPage : this.history,
        activeRun: older || this.ended ? null : { runId: 'run' },
        interrupts: null,
        page:
          !older && this.olderPage.length > 0
            ? { truncated: true, cursor: 'older' }
            : { truncated: false },
      }),
    );
  };

  private frame(at: number): Uint8Array {
    return new TextEncoder().encode(`id: ${at}\ndata: ${JSON.stringify(this.events[at])}\n\n`);
  }

  private stream(after: number): Response {
    let tail: Tail | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        tail = controller;
        for (let at = after + 1; at < this.events.length; at++) controller.enqueue(this.frame(at));
        if (this.ended) controller.close();
        else this.tails.add(controller);
      },
      cancel: () => {
        if (tail !== undefined) this.tails.delete(tail);
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }
}

const user = (id: string): Message => ({ id, role: 'user', content: id });
const bot = (id: string): Message => ({ id, role: 'assistant', content: id });
const say = (messageId: string, delta: string): Event => ({
  type: 'TEXT_MESSAGE_CONTENT',
  messageId,
  delta,
});

/** Long enough for events on an open stream to reach the screen. */
const shown = () => vi.advanceTimersByTimeAsync(100);
/** Long enough for a dropped stream to be opened again and read. */
const reconnected = () => vi.advanceTimersByTimeAsync(10_000);

const end = (messageId: string): Event => ({ type: 'TEXT_MESSAGE_END', messageId });

const mounted: CrewaidChat[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const chat of mounted.splice(0)) chat.dispose();
  vi.useRealTimers();
});

/** A window open on the thread, with the start of the live reply on screen. */
async function open(server: ChatServer) {
  const chat = crewaidChat({
    endpoint: { url: 'https://fixture.test/chat', headers: {} },
    threadId: 'thread',
    runs: createRunAnnouncements(),
    fetchFn: server.fetch,
  });
  mounted.push(chat);
  chat.start();
  const messages = () => chat.getSnapshot().messages;
  const reply = () => messages().find((message) => message.id === 'reply')?.content;
  await shown();
  expect(reply()).toBe('Hel');
  return {
    chat,
    reply,
    ids: () => messages().map((message) => message.id),
    error: () => chat.getSnapshot().error?.code,
    working: () => chat.getSnapshot().sessionGenerating,
  };
}

describe('changing the thread while the bot works', () => {
  it('keeps a deleted message deleted', async () => {
    const server = new ChatServer();
    server.history.push(user('question'), bot('answer'));
    const { chat, reply, ids } = await open(server);

    chat.removeMessages(new Set(['question']));
    server.push(say('reply', 'lo'));

    await shown();
    expect(reply()).toBe('Hello');
    expect(ids()).toEqual(['answer', 'reply']);
  });

  it('keeps a cleared chat cleared', async () => {
    const server = new ChatServer();
    server.history.push(user('question'), bot('answer'));
    const { chat, ids, working } = await open(server);

    chat.removeMessages('all');
    server.push(say('reply', 'lo'), end('reply'));
    server.finish();

    await shown();
    expect(working()).toBe(false);
    expect(ids()).not.toContain('question');
    expect(ids()).not.toContain('answer');
  });

  it('keeps an older page that was scrolled to', async () => {
    const server = new ChatServer();
    server.history.push(user('question'));
    server.olderPage.push(user('older question'), bot('older answer'));
    const { chat, ids, working } = await open(server);

    await chat.loadOlderMessages();
    server.push(say('reply', 'lo'), end('reply'));
    server.finish();

    await shown();
    expect(working()).toBe(false);
    expect(ids()).toEqual(['older question', 'older answer', 'question', 'reply']);
  });

  it('puts a correction above the words that answer it', async () => {
    const server = new ChatServer();
    const { chat, ids, working } = await open(server);

    const correction = await chat.sendMessage('Use the other file.');
    server.push(
      end('reply'),
      { type: 'TEXT_MESSAGE_START', messageId: 'switched', role: 'assistant' },
      say('switched', 'Switched.'),
      end('switched'),
    );

    const order = ['reply', correction, 'switched'];
    await shown();
    expect(ids()).toEqual(order);
    server.finish();
    await shown();
    expect(working()).toBe(false);
    expect(ids()).toEqual(order);
  });

  it('lets a message sent just before leaving arrive, and says so to whoever sent it', async () => {
    const server = new ChatServer();
    const { chat } = await open(server);

    const sent = chat.sendMessage('On my way out');
    await Promise.resolve();
    chat.dispose();

    await expect(sent).resolves.toBeTypeOf('string');
    expect(server.history.map((message) => message.content)).toEqual(['On my way out']);
  });

  it('blames the network, not the server, for a message sent with no network', async () => {
    const server = new ChatServer();
    const { chat } = await open(server);
    server.offline = true;
    vi.stubGlobal('navigator', { onLine: false });
    try {
      await expect(chat.sendMessage('Anyone there?')).rejects.toThrow();
      expect(chat.getSnapshot().error?.message).toContain('You were offline');
      vi.stubGlobal('navigator', { onLine: true });
      await expect(chat.sendMessage('Anyone there?')).rejects.toThrow();
      expect(chat.getSnapshot().error?.message).not.toContain('offline');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows a message from another device at once', async () => {
    const { chat, ids } = await open(new ChatServer());

    chat.appendStored(user('from Telegram'));

    expect(ids()).toEqual(['reply', 'from Telegram']);
  });

  it('keeps every row as it is when the bot stops to ask for approval', async () => {
    const server = new ChatServer();
    const file = {
      id: 'file',
      filename: 'plan.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12,
      kind: 'FILE',
      durationMs: null,
    };
    server.history.push(
      {
        ...user('question'),
        metadata: {
          crewaid: {
            author: 'USER',
            fromBotId: null,
            runId: null,
            sequence: 0,
            stopReason: null,
            taskId: null,
            routineId: null,
            chainId: null,
            hopCount: 0,
            startsTopic: false,
            attachments: [file],
          },
        },
      },
      bot('notice'),
    );
    const { chat, ids } = await open(server);

    // The pause carries the model's copy of the thread: no notices, no files,
    // and messages from before the loaded page.
    server.push(end('reply'), {
      type: 'MESSAGES_SNAPSHOT',
      messages: [
        user('from before this page'),
        { ...user('question'), metadata: { tanstack: { createdAt: '2026-12-09T00:00:00.000Z' } } },
        { ...bot('reply'), content: 'Hel' },
      ],
    });
    server.finish({
      type: 'interrupt',
      interrupts: [{ id: 'approval', reason: 'tool_call', metadata: {} }],
    });
    await shown();

    expect(chat.getSnapshot().interrupts).toHaveLength(1);
    expect(ids()).toEqual(['question', 'notice', 'reply']);
    const [question] = chat.getSnapshot().messages;
    expect(question && crewaidMetadataIn(question).attachments).toEqual([file]);
  });

  it('leaves the rows it is not changing as they were', async () => {
    const server = new ChatServer();
    server.history.push(user('question'), bot('answer'));
    const { chat, reply } = await open(server);
    const before = chat.getSnapshot().messages;

    server.push(say('reply', 'lo'));

    await shown();
    expect(reply()).toBe('Hello');
    const after = chat.getSnapshot().messages;
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
  });
});

describe('a dropped connection', () => {
  it('survives any number of drops while the reply moves on between them', async () => {
    const server = new ChatServer();
    const { reply, error } = await open(server);
    let text = 'Hel';

    for (const letter of 'abcdef') {
      server.drop();
      server.push(say('reply', letter));
      text += letter;
      await reconnected();
      expect(reply()).toBe(text);
    }
    expect(error()).toBeUndefined();
  });

  it('brings the reply back by itself after half a minute offline', async () => {
    const server = new ChatServer();
    const { reply, error } = await open(server);

    server.offline = true;
    server.drop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(error()).toBeUndefined();
    server.offline = false;
    server.push(say('reply', 'lo'));

    await reconnected();
    expect(reply()).toBe('Hello');
    expect(error()).toBeUndefined();
  });

  it('picks the reply up by itself after a long outage', async () => {
    const server = new ChatServer();
    const { reply, error } = await open(server);

    server.offline = true;
    server.drop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(error()).toBe('RUN_DISCONNECTED');
    server.offline = false;
    server.push(say('reply', 'lo'));

    await reconnected();
    expect(reply()).toBe('Hello');
    expect(error()).toBeUndefined();
  });

  it('reads on from a new connection when the old one died without saying so', async () => {
    const server = new ChatServer();
    const { chat, reply, error } = await open(server);

    server.silence();
    server.push(say('reply', 'lo'));
    await reconnected();
    expect(reply()).toBe('Hel');
    chat.resync();

    await reconnected();
    expect(reply()).toBe('Hello');
    expect(error()).toBeUndefined();
  });

  it('gives up after a long outage, and Retry reads the same run again', async () => {
    const server = new ChatServer();
    const { chat, reply, error } = await open(server);

    server.offline = true;
    server.drop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(error()).toBe('RUN_DISCONNECTED');
    server.offline = false;
    server.push(say('reply', 'lo'));
    await chat.retry();

    await shown();
    expect(reply()).toBe('Hello');
    expect(error()).toBeUndefined();
  });
});

describe('coming back after a gap', () => {
  /** The reply has ended, and the server holds it with everything before it. */
  async function finished(server = new ChatServer()) {
    const window = await open(server);
    server.history.push(bot('reply'));
    server.push(end('reply'));
    server.finish();
    await shown();
    return { server, ...window };
  }

  it('shows what arrived while nobody was told', async () => {
    const { server, chat, ids } = await finished();
    server.history.push(user('from-telegram'), bot('answer'));
    await shown();
    expect(ids()).toEqual(['reply']);

    chat.resync();
    await shown();
    expect(ids()).toEqual(['reply', 'from-telegram', 'answer']);
  });

  it('takes away what was deleted meanwhile', async () => {
    const { server, chat, ids } = await finished();
    server.history.length = 0;
    chat.resync();
    await shown();
    expect(ids()).toEqual([]);
  });

  it('keeps the older pages that were scrolled to', async () => {
    const server = new ChatServer();
    server.history.push(user('question'));
    server.olderPage.push(user('long-ago'));
    const { chat, ids } = await finished(server);
    await chat.loadOlderMessages();
    server.history.push(bot('answer'));

    chat.resync();
    await shown();
    expect(ids()).toEqual(['long-ago', 'question', 'reply', 'answer']);
    expect(chat.getSnapshot().hasOlderMessages).toBe(false);
  });

  it('waits for a reply that is being written, then reads what else happened', async () => {
    const server = new ChatServer();
    const { chat, reply, ids } = await open(server);
    chat.resync();
    server.history.push(bot('reply'), user('from-telegram'));
    server.push(say('reply', 'lo'));
    await reconnected();
    expect(reply()).toBe('Hello');
    expect(ids()).toEqual(['reply']);

    server.push(end('reply'));
    server.finish();
    await shown();
    expect(ids()).toEqual(['reply', 'from-telegram']);
  });

  it('never drops a message sent while the history was on its way', async () => {
    const { chat, ids } = await finished();
    chat.resync();
    const sent = chat.sendMessage('right away', { body: { attachmentIds: [] }, messageId: 'mine' });
    await shown();
    await sent;
    expect(ids()).toEqual(['reply', 'mine']);
  });

  it('keeps asking until the server answers, without a word about it', async () => {
    const { server, chat, ids, error } = await finished();
    server.history.push(bot('answer'));
    server.offline = true;
    chat.resync();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ids()).toEqual(['reply']);
    expect(error()).toBeUndefined();

    server.offline = false;
    await reconnected();
    expect(ids()).toEqual(['reply', 'answer']);
  });

  it('leaves a failed send failed: reading history does not deliver it', async () => {
    const { server, chat, error } = await finished();
    server.offline = true;
    await expect(chat.sendMessage('hello')).rejects.toThrow();
    server.offline = false;
    chat.resync();
    await shown();
    expect(error()).toBe('NETWORK');
  });
});
