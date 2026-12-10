import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  crewaidChat,
  createRunAnnouncements,
  type CrewaidChat,
} from '../src/renderer/chat/crewaidChat';
import type { Message } from '@ag-ui/core';
import {
  crewaidMetadataIn,
  toTranscript,
  toTranscriptMessage,
} from '../src/renderer/chat/uiMessage';
const clients: CrewaidChat[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});
const endpoint = {
  url: 'https://fixture.test/api/v1/bots/b/chat',
  headers: { Authorization: 'Bearer fixture', 'x-crewaid-wire-version': '2' },
};
const hydrate = (messages: Message[] = [], extra = {}) =>
  Response.json({
    messages,
    activeRun: null,
    interrupts: null,
    page: { truncated: false },
    ...extra,
  });
const events = (runId: string, text = 'Reply') => [
  { type: 'RUN_STARTED', runId, threadId: 'thread' },
  { type: 'TEXT_MESSAGE_START', messageId: 'reply', role: 'assistant' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'reply', delta: text },
  { type: 'TEXT_MESSAGE_END', messageId: 'reply' },
  { type: 'RUN_FINISHED', runId, threadId: 'thread', outcome: { type: 'success' } },
];
const encode = (rows: unknown[], start = 1) =>
  rows.map((row, i) => `id: ${start + i}\ndata: ${JSON.stringify(row)}\n\n`).join('');
const sse = (rows: unknown[]) =>
  new Response(encode(rows), { headers: { 'content-type': 'text/event-stream' } });
async function until(check: () => boolean) {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 3000, interval: 10 });
}
async function client(fetchFn: typeof fetch) {
  const runs = createRunAnnouncements();
  let ready = false;
  const chat = crewaidChat({
    endpoint,
    threadId: 'thread',
    runs,
    fetchFn,
    onHydrated: () => {
      ready = true;
    },
  });
  clients.push(chat);
  chat.start();
  await until(() => ready);
  return { chat, runs };
}
describe('chat admission and one-reader delivery', () => {
  it.each([400, 401, 403, 409, 500])(
    'rejects HTTP %s and removes the optimistic turn',
    async (status) => {
      const { chat } = await client(
        vi.fn(async (_url, init) =>
          init?.method === 'POST' ? new Response('', { status }) : hydrate(),
        ),
      );
      await expect(
        chat.sendMessage('Keep my draft', { body: { attachmentIds: ['upload'] } }),
      ).rejects.toThrow();
      expect(chat.getSnapshot().messages).toEqual([]);
      expect(chat.getSnapshot().error).toBeDefined();
    },
  );
  it('does not report acceptance until the POST answers, and does not wait for generation', async () => {
    let accept: ((response: Response) => void) | undefined;
    const stream = new ReadableStream<Uint8Array>();
    const { chat } = await client(
      vi.fn(async (_url, init) =>
        init?.method === 'POST'
          ? new Promise<Response>((resolve) => {
              accept = resolve;
            })
          : hydrate(),
      ),
    );
    let sent = false;
    const sending = chat.sendMessage('hello').then(() => {
      sent = true;
    });
    await Promise.resolve();
    expect(sent).toBe(false);
    accept?.(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
    await sending;
    expect(sent).toBe(true);
    expect(chat.getSnapshot().sessionGenerating).toBe(true);
  });
  it('accepts deferred 202 and reads the later announced run once', async () => {
    const calls: string[] = [];
    const { chat, runs } = await client(
      vi.fn(async (input, init) => {
        const url = new URL(String(input));
        calls.push(init?.method ?? url.searchParams.get('runId') ?? 'hydrate');
        return init?.method === 'POST'
          ? new Response(null, { status: 202 })
          : url.searchParams.has('runId')
            ? sse(events('background'))
            : hydrate();
      }),
    );
    await chat.sendMessage('queued');
    expect(chat.getSnapshot().sessionGenerating).toBe(false);
    runs.announce('background');
    runs.announce('background');
    await until(() => chat.getSnapshot().messages.some((message) => message.content === 'Reply'));
    expect(calls).toEqual(['hydrate', 'POST', 'background']);
  });
  it('sends only the current user message, the owned ids and attachment claims', async () => {
    let body: Record<string, unknown> | undefined;
    const fetchFn = vi.fn(async (_input, init) => {
      if (init?.method !== 'POST')
        return hydrate([{ id: 'old', role: 'assistant', content: 'History' }]);
      body = JSON.parse(String(init.body));
      expect(init.headers).toMatchObject(endpoint.headers);
      return sse(events(String(body?.runId)));
    });
    const { chat, runs } = await client(fetchFn);
    const id = await chat.sendMessage('hello', { body: { attachmentIds: ['upload'] } });
    // D-227: the id the server stores it under, which `run.settled` names.
    expect((body?.messages as Message[] | undefined)?.[0]?.id).toBe(id);
    runs.announce(String(body?.runId));
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(body).toMatchObject({
      threadId: 'thread',
      forwardedProps: { attachmentIds: ['upload'] },
      tools: [],
      state: {},
      context: [],
    });
    expect(body?.messages).toHaveLength(1);
    expect(chat.getSnapshot().messages.map((message) => message.content)).toEqual([
      'History',
      'hello',
      'Reply',
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it('keeps a newly sent voice note in the local row while sending only text and attachment ids to the server', async () => {
    let outgoing: { messages: Message[]; forwardedProps: unknown } | undefined;
    const fetchFn = vi.fn(async (_input, init) => {
      if (init?.method !== 'POST') return hydrate();
      outgoing = JSON.parse(String(init.body));
      return new Response(null, { status: 202 });
    });
    const { chat } = await client(fetchFn);
    const attachment = {
      id: 'voice-upload',
      filename: 'voice.webm',
      mimeType: 'audio/webm',
      sizeBytes: 2000,
      kind: 'VOICE_NOTE' as const,
      durationMs: 1000,
    };
    await chat.sendMessage('Hello by voice', {
      body: { attachmentIds: [attachment.id] },
      attachments: [attachment],
    });
    const displayed = chat.getSnapshot().messages[0];
    if (displayed === undefined) throw new Error('Missing sent voice note');
    expect(toTranscriptMessage(displayed, 'bot').attachments).toEqual([attachment]);
    expect(outgoing?.messages[0]?.metadata).toBeUndefined();
    expect(outgoing?.forwardedProps).toEqual({ attachmentIds: [attachment.id] });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('shows uploaded file attachments on the user bubble immediately while POST is in flight and keeps them through the run', async () => {
    let resolvePost!: (response: Response) => void;
    const fetchFn = vi.fn((_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'POST') return Promise.resolve(hydrate([]));
      return new Promise<Response>((resolve) => {
        resolvePost = resolve;
      });
    });
    const { chat } = await client(fetchFn);
    const pdf = {
      id: 'clx1a2b3c4d5e6f7g8h9i0j1',
      filename: 'Natanael_Exe_Resume.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 57_000,
      kind: 'FILE' as const,
      durationMs: null,
    };

    const sending = chat.sendMessage("Still can't see that?", {
      body: { attachmentIds: [pdf.id] },
      attachments: [pdf],
    });
    // Before the server even answers POST, the optimistic user bubble already shows the PDF card.
    await until(() => chat.getSnapshot().messages.length === 1);
    expect(toTranscriptMessage(chat.getSnapshot().messages[0]!, 'bot').attachments).toEqual([pdf]);

    resolvePost(sse(events('run-pdf', 'Got your resume!')));
    await sending;
    await until(() => !chat.getSnapshot().sessionGenerating);

    const userMessage = chat.getSnapshot().messages.find((m) => m.role === 'user');
    expect(userMessage).toBeDefined();
    expect(toTranscriptMessage(userMessage!, 'bot').attachments).toEqual([pdf]);
  });

  it('reconciles attachments from a stored message row onto an already-rendered user message', async () => {
    const fetchFn = vi.fn(async (_input, init?: RequestInit) => {
      if (init?.method !== 'POST') return hydrate([]);
      return new Response(null, { status: 202 });
    });
    const { chat } = await client(fetchFn);
    const pdf = {
      id: 'clx1a2b3c4d5e6f7g8h9i0j2',
      filename: 'Natanael_Exe_Resume.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 57_000,
      kind: 'FILE' as const,
      durationMs: null,
    };

    // Simulate a send whose optimistic message had no client-side attachment metadata yet.
    const messageId = await chat.sendMessage("Still can't see that?", {
      body: { attachmentIds: [pdf.id] },
    });
    expect(toTranscriptMessage(chat.getSnapshot().messages[0]!, 'bot').attachments).toBeUndefined();

    // When `message.created` arrives from the server with the DB-claimed attachment, merge it in.
    chat.appendStored({
      id: messageId,
      role: 'user',
      content: "Still can't see that?",
      metadata: {
        tanstack: { createdAt: Date.now() },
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
          attachments: [pdf],
        },
      },
    });
    expect(toTranscriptMessage(chat.getSnapshot().messages[0]!, 'bot').attachments).toEqual([pdf]);
  });

  it('replays an active run without duplicating its hydrated partial text', async () => {
    const { chat } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('runId')
          ? sse(events('active', 'Complete'))
          : hydrate(
              [
                {
                  id: 'reply',
                  role: 'assistant',
                  content: 'Partial',
                  metadata: { tanstack: { run: { id: 'active' } } },
                },
              ],
              { activeRun: { runId: 'active' } },
            ),
      ),
    );
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().messages).toMatchObject([{ id: 'reply', content: 'Complete' }]);
  });
  it('keeps the admitted start time across remounts and later recovery openers', async () => {
    const startedAt = Date.now() - 600_000;
    const fetchFn = vi.fn(async (input) => {
      if (!new URL(String(input)).searchParams.has('runId'))
        return hydrate([], { activeRun: { runId: 'active', startedAt } });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                encode([
                  {
                    type: 'RUN_STARTED',
                    runId: 'active',
                    threadId: 'thread',
                    timestamp: Date.now(),
                  },
                  { type: 'TEXT_MESSAGE_START', messageId: 'waiting', role: 'assistant' },
                  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'waiting', delta: 'Still working' },
                ]),
              ),
            );
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const first = await client(fetchFn);
    await until(() =>
      first.chat.getSnapshot().messages.some((message) => message.content === 'Still working'),
    );
    expect(first.chat.getSnapshot().startedAt).toBe(startedAt);
    first.chat.dispose();
    const second = await client(fetchFn);
    await until(() =>
      second.chat.getSnapshot().messages.some((message) => message.content === 'Still working'),
    );
    expect(second.chat.getSnapshot().startedAt).toBe(startedAt);
  });
  it('loads older native messages, keeps cursor order and deduplicates overlapping ids', async () => {
    const { chat } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('before')
          ? hydrate([
              { id: 'old', role: 'user', content: 'older' },
              { id: 'new', role: 'assistant', content: 'overlap' },
            ])
          : hydrate([{ id: 'new', role: 'assistant', content: 'latest' }], {
              page: { truncated: true, cursor: 'new' },
            }),
      ),
    );
    expect(chat.getSnapshot().hasOlderMessages).toBe(true);
    await chat.loadOlderMessages();
    expect(chat.getSnapshot().messages.map((message) => message.content)).toEqual([
      'older',
      'latest',
    ]);
    expect(chat.getSnapshot().hasOlderMessages).toBe(false);
  });
  it('follows an admitted continuation while its parent interrupt is still being consumed', async () => {
    const { chat } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('runId')
          ? sse(events('continuation', 'Approved elsewhere'))
          : hydrate([], {
              activeRun: { runId: 'continuation' },
              interrupts: {
                runId: 'parent',
                pending: [{ id: 'old-question', reason: 'approval' }],
              },
            }),
      ),
    );
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().interrupts).toEqual([]);
    expect(chat.getSnapshot().messages).toMatchObject([{ content: 'Approved elsewhere' }]);
    expect(chat.getSnapshot().error).toBeUndefined();
  });
  it('reads an existing interrupted run without submitting an answer or starting work', async () => {
    const interrupt = { id: 'question', reason: 'approval' };
    const fetchFn = vi.fn(async (input, init?: RequestInit) => {
      expect(init?.method).not.toBe('POST');
      return new URL(String(input)).searchParams.has('runId')
        ? sse([
            events('paused')[0],
            {
              type: 'RUN_FINISHED',
              runId: 'paused',
              threadId: 'thread',
              outcome: { type: 'interrupt', interrupts: [interrupt] },
            },
          ])
        : hydrate([], { interrupts: { runId: 'paused', pending: [interrupt] } });
    });
    const { chat, runs } = await client(fetchFn);
    runs.announce('paused');
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(chat.getSnapshot().interrupts).toHaveLength(1);
    expect(chat.getSnapshot().error).toBeUndefined();
  });
  it('preserves interrupt binding and edited args on resume, and permits retry after refusal', async () => {
    const interrupt = {
      id: 'approval',
      reason: 'approval',
      metadata: {
        'tanstack:interruptBinding': {
          definitionId: 'crewaid.tool-approval',
          interruptedRunId: 'paused',
          generation: 0,
        },
        'tanstack:interruptPayload': { toolCallId: 'call', toolName: 'run_command' },
      },
    };
    const posts: unknown[] = [];
    const { chat } = await client(
      vi.fn(async (_input, init) => {
        if (init?.method !== 'POST')
          return hydrate([], {
            activeRun: { runId: 'paused' },
            interrupts: { runId: 'paused', pending: [interrupt] },
          });
        const body = JSON.parse(String(init.body));
        posts.push(body);
        return posts.length === 1 ? new Response('', { status: 409 }) : sse(events(body.runId));
      }),
    );
    expect(chat.getSnapshot().sessionGenerating).toBe(false);
    chat
      .getSnapshot()
      .interrupts[0]?.resolveInterrupt({ approved: true, editedArgs: { cmd: 'pwd' } });
    await until(() => chat.getSnapshot().interrupts[0]?.status === 'error');
    chat
      .getSnapshot()
      .interrupts[0]?.resolveInterrupt({ approved: true, editedArgs: { cmd: 'ls' } });
    await until(
      () =>
        posts.length === 2 &&
        !chat.getSnapshot().isLoading &&
        !chat.getSnapshot().resuming &&
        !chat.getSnapshot().sessionGenerating,
    );
    expect(posts[1]).toMatchObject({
      messages: [],
      parentRunId: 'paused',
      resume: [
        {
          interruptId: 'approval',
          status: 'resolved',
          payload: { approved: true, editedArgs: { cmd: 'ls' } },
          metadata: interrupt.metadata,
        },
      ],
    });
    expect(chat.getSnapshot().interrupts).toEqual([]);
  });
  it('reconnects from the last delivered SSE id without replaying text twice', async () => {
    let joins = 0;
    const { chat, runs } = await client(
      vi.fn(async (input) => {
        const url = new URL(String(input));
        if (!url.searchParams.has('runId')) return hydrate();
        joins++;
        if (joins === 1)
          return new Response(encode(events('reconnect').slice(0, 3)), {
            headers: { 'content-type': 'text/event-stream' },
          });
        expect(url.searchParams.get('offset')).toBe('3');
        return new Response(encode(events('reconnect').slice(3), 4), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }),
    );
    runs.announce('reconnect');
    await until(() => joins === 2 && !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().messages).toMatchObject([{ content: 'Reply' }]);
  });
  it('disposes the subscription and HTTP reader without posting a cancellation', async () => {
    let signal: AbortSignal | null | undefined;
    const fetchFn = vi.fn(async (_url, init) => {
      signal = init?.signal;
      return hydrate();
    });
    const { chat, runs } = await client(fetchFn);
    chat.dispose();
    runs.announce('late');
    expect(signal?.aborted).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('adds a stored row it did not send once, and never a second copy of its own', async () => {
    const { chat } = await client(
      vi.fn(async (_input, init) =>
        init?.method === 'POST' ? new Response(null, { status: 202 }) : hydrate(),
      ),
    );
    const sent = await chat.sendMessage('typed here');
    chat.appendStored({ id: sent, role: 'user', content: 'typed here' });
    chat.appendStored({ id: 'from-phone', role: 'user', content: 'sent from Telegram' });
    chat.appendStored({ id: 'from-phone', role: 'user', content: 'sent from Telegram' });
    expect(chat.getSnapshot().messages.map((row) => row.content)).toEqual([
      'typed here',
      'sent from Telegram',
    ]);
  });
  it('holds a row announced while a run is read, and adds it when the read ends', async () => {
    let finish = () => {};
    const fetchFn = vi.fn(async (input) => {
      if (!new URL(String(input)).searchParams.has('runId')) return hydrate();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const rows = events('live', 'Partial');
            controller.enqueue(new TextEncoder().encode(encode(rows.slice(0, 3))));
            finish = () => {
              const more = { type: 'TEXT_MESSAGE_CONTENT', messageId: 'reply', delta: ' and more' };
              controller.enqueue(new TextEncoder().encode(encode([more, ...rows.slice(3)], 4)));
              controller.close();
            };
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const { chat, runs } = await client(fetchFn);
    runs.announce('live');
    await until(() => chat.getSnapshot().messages.some((row) => row.content === 'Partial'));
    chat.appendStored({ id: 'mid-reply', role: 'user', content: 'sent while it replied' });
    finish();
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().messages.map((row) => row.content)).toEqual([
      'Partial and more',
      'sent while it replied',
    ]);
  });
  it('keeps a message sent while a run is read on screen through the run and after it', async () => {
    let more = (_delta: string) => {};
    let finish = () => {};
    const fetchFn = vi.fn(async (input, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(null, { status: 202 });
      if (!new URL(String(input)).searchParams.has('runId')) return hydrate();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const rows = events('live', 'Partial');
            let next = 4;
            controller.enqueue(new TextEncoder().encode(encode(rows.slice(0, 3))));
            more = (delta) => {
              const row = { type: 'TEXT_MESSAGE_CONTENT', messageId: 'reply', delta };
              controller.enqueue(new TextEncoder().encode(encode([row], next)));
              next += 1;
            };
            finish = () => {
              controller.enqueue(new TextEncoder().encode(encode(rows.slice(3), next)));
              controller.close();
            };
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const { chat, runs } = await client(fetchFn);
    runs.announce('live');
    await until(() => chat.getSnapshot().messages.some((row) => row.content === 'Partial'));
    const sent = await chat.sendMessage('take the logo from the website');
    const contents = () => chat.getSnapshot().messages.map((row) => row.content);
    expect(contents()).toContain('take the logo from the website');
    // The run's next event is where the SDK writes back the list it copied.
    more(' and more');
    await until(() => contents().includes('Partial and more'));
    expect(contents()).toContain('take the logo from the website');
    finish();
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(contents()).toEqual(['Partial and more', 'take the logo from the website']);
    expect(chat.getSnapshot().messages.find((row) => row.id === sent)?.role).toBe('user');
  });
  it('detaches a live SDK reader while retaining its partial reply without a run error', async () => {
    const fetchFn = vi.fn(async (input, init?: RequestInit) => {
      if (!new URL(String(input)).searchParams.has('runId')) return hydrate();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(encode(events('live', 'Partial').slice(0, 3))),
            );
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('Detached', 'AbortError')),
            );
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const { chat, runs } = await client(fetchFn);
    runs.announce('live');
    await until(() => chat.getSnapshot().messages.some((row) => row.content === 'Partial'));
    chat.stop();
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().messages).toMatchObject([{ content: 'Partial' }]);
    expect(chat.getSnapshot().error).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe('what a person reads when the chat fails (D-228)', () => {
  const failedRun = (runId: string, extra: Record<string, unknown> = {}) => [
    { type: 'RUN_STARTED', runId, threadId: 'thread' },
    {
      type: 'RUN_ERROR',
      runId,
      threadId: 'thread',
      code: 'AUTH_FAILED',
      message: 'The provider would not let the bot use this model.',
      ...extra,
    },
  ];
  async function readRun(rows: unknown[]) {
    const { chat, runs } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('runId') ? sse(rows) : hydrate(),
      ),
    );
    runs.announce('failed');
    await until(() => !chat.getSnapshot().sessionGenerating);
    return chat.getSnapshot().error;
  }

  it('shows the server’s sentence and the provider’s reason, not a stand-in', async () => {
    const explanation = {
      source: 'OpenCode',
      text: "OpenCode's free tier can only be used from within OpenCode.",
    };
    expect(await readRun(failedRun('failed', { metadata: { crewaid: { explanation } } }))).toEqual({
      code: 'AUTH_FAILED',
      message: 'The provider would not let the bot use this model.',
      explanation,
    });
  });

  it('drops an explanation that is not the contract’s shape', async () => {
    const error = await readRun(
      failedRun('failed', { metadata: { crewaid: { explanation: { text: 'no source' } } } }),
    );
    expect(error?.message).toBe('The provider would not let the bot use this model.');
    expect(error?.explanation).toBeUndefined();
  });

  it('shows no failure for a run someone stopped', async () => {
    expect(
      await readRun([
        { type: 'RUN_STARTED', runId: 'failed', threadId: 'thread' },
        {
          type: 'RUN_ERROR',
          runId: 'failed',
          threadId: 'thread',
          code: 'RUN_CANCELLED',
          message: 'The bot was stopped.',
        },
      ]),
    ).toBeUndefined();
  });

  it('names the pending approval when a send is refused for it', async () => {
    const { chat } = await client(
      vi.fn(async (_url, init) =>
        init?.method === 'POST'
          ? Response.json({ code: 'THREAD_AWAITING_APPROVAL' }, { status: 409 })
          : hydrate(),
      ),
    );
    await expect(chat.sendMessage('hello')).rejects.toThrow();
    expect(chat.getSnapshot().error).toEqual({
      code: 'THREAD_AWAITING_APPROVAL',
      message: 'The bot is waiting for your answer above. Answer it first, then send this.',
    });
  });

  it('says the server was not reached when the send never arrives', async () => {
    const { chat } = await client(
      vi.fn(async (_url, init) => {
        if (init?.method === 'POST') throw new TypeError('Failed to fetch');
        return hydrate();
      }),
    );
    await expect(chat.sendMessage('hello')).rejects.toThrow();
    expect(chat.getSnapshot().error?.code).toBe('NETWORK');
    expect(chat.getSnapshot().error?.message).toMatch(/^Could not reach the server/);
    expect(chat.getSnapshot().canRetry).toBe(true);
  });

  it('replays a failed send with its attachments when retry() is called', async () => {
    let attempts = 0;
    const bodies: unknown[] = [];
    const { chat } = await client(
      vi.fn(async (_url, init) => {
        if (init?.method !== 'POST') return hydrate();
        attempts += 1;
        const parsed = JSON.parse(String(init.body));
        bodies.push(parsed);
        return attempts === 1
          ? new Response('', { status: 500 })
          : sse(events(String(parsed.runId), 'Recovered'));
      }),
    );
    await expect(
      chat.sendMessage('Please send this', { body: { attachmentIds: ['att-1'] } }),
    ).rejects.toThrow();
    expect(chat.getSnapshot().canRetry).toBe(true);
    expect(chat.getSnapshot().error?.code).toBe('SEND_FAILED');

    const claimed = await chat.retry();
    expect(claimed).toEqual(['att-1']);
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().error).toBeUndefined();
    expect(chat.getSnapshot().messages.map((row) => row.content)).toEqual([
      'Please send this',
      'Recovered',
    ]);
    expect(bodies[1]).toMatchObject({ forwardedProps: { attachmentIds: ['att-1'] } });
  });

  describe('retry after a failed run', () => {
    const rateLimited = failedRun('failed', {
      code: 'RATE_LIMITED',
      message: 'The model is busy right now.',
    });
    /** A window that read the failed run, answering each continue with `answer`. */
    async function afterFailure(answer: (body: Record<string, unknown>) => Response) {
      const posts: Record<string, unknown>[] = [];
      const { chat, runs } = await client(
        vi.fn(async (input, init) => {
          if (init?.method === 'POST') {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>;
            posts.push(body);
            return answer(body);
          }
          return new URL(String(input)).searchParams.has('runId') ? sse(rateLimited) : hydrate();
        }),
      );
      runs.announce('failed');
      await until(() => !chat.getSnapshot().sessionGenerating);
      expect(chat.getSnapshot().error?.code).toBe('RATE_LIMITED');
      return { chat, posts };
    }

    it('carries on from the failed run without sending a message', async () => {
      const { chat, posts } = await afterFailure((body) =>
        sse(events(String(body['runId']), 'Carried on')),
      );

      await chat.retry();
      await until(() => !chat.getSnapshot().sessionGenerating);

      expect(posts).toEqual([
        expect.objectContaining({ messages: [], forwardedProps: { continueRunId: 'failed' } }),
      ]);
      expect(chat.getSnapshot().error).toBeUndefined();
      expect(chat.getSnapshot().messages.some((row) => row.role === 'user')).toBe(false);
    });

    it('clears the banner when a later run already answered', async () => {
      const { chat } = await afterFailure(() =>
        Response.json({ code: 'RUN_SUPERSEDED' }, { status: 409 }),
      );

      await chat.retry();

      expect(chat.getSnapshot().error).toBeUndefined();
    });

    it('carries on from the same run when the first request never arrived', async () => {
      let attempts = 0;
      const { chat, posts } = await afterFailure((body) => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        return sse(events(String(body['runId']), 'Carried on'));
      });

      await chat.retry();
      expect(chat.getSnapshot().error?.code).toBe('NETWORK');
      await chat.retry();
      await until(() => !chat.getSnapshot().sessionGenerating);

      expect(posts.map((body) => body['forwardedProps'])).toEqual([
        { continueRunId: 'failed' },
        { continueRunId: 'failed' },
      ]);
      expect(chat.getSnapshot().error).toBeUndefined();
    });
  });

  it('hands Retry of a failed queued send back to its queue instead of resending the old text', async () => {
    let posts = 0;
    const { chat } = await client(
      vi.fn(async (_url, init) => {
        if (init?.method !== 'POST') return hydrate();
        posts += 1;
        return new Response('', { status: 500 });
      }),
    );
    const retried = vi.fn();
    await expect(
      chat.sendMessage('queued text', {
        body: { attachmentIds: [] },
        messageId: 'queued-1',
        retry: retried,
      }),
    ).rejects.toThrow();
    expect(chat.getSnapshot().canRetry).toBe(true);

    expect(await chat.retry()).toBeNull();
    expect(retried).toHaveBeenCalledTimes(1);
    expect(posts).toBe(1);
    expect(chat.getSnapshot().error).toBeUndefined();
  });

  it('marks approval-blocked sends as non-retryable until answered', async () => {
    const { chat } = await client(
      vi.fn(async (_url, init) =>
        init?.method === 'POST'
          ? Response.json({ code: 'THREAD_AWAITING_APPROVAL' }, { status: 409 })
          : hydrate(),
      ),
    );
    await expect(chat.sendMessage('hello')).rejects.toThrow();
    expect(chat.getSnapshot().canRetry).toBe(false);
  });

  it('tracks live crewaid.code_task.progress CUSTOM events in the chat snapshot', async () => {
    const { chat, runs } = await client(
      vi.fn(async (input) => {
        const url = new URL(String(input));
        if (!url.searchParams.has('runId')) return hydrate();
        return sse([
          { type: 'RUN_STARTED', runId: 'run-code', threadId: 'thread' },
          {
            type: 'CUSTOM',
            name: 'crewaid.code_task.progress',
            value: {
              toolCallId: 'tc-code-9',
              kind: 'step',
              step: 3,
              maxSteps: 60,
              action: 'Editing src/app.ts',
              file: 'app.ts',
              filesChangedCount: 1,
            },
          },
          { type: 'TEXT_MESSAGE_START', messageId: 'reply-code', role: 'assistant' },
          { type: 'TEXT_MESSAGE_CONTENT', messageId: 'reply-code', delta: 'Done!' },
          { type: 'TEXT_MESSAGE_END', messageId: 'reply-code' },
          {
            type: 'RUN_FINISHED',
            runId: 'run-code',
            threadId: 'thread',
            outcome: { type: 'success' },
          },
        ]);
      }),
    );

    runs.announce('run-code');
    await until(() => chat.getSnapshot().codingProgress.has('tc-code-9'));
    expect(chat.getSnapshot().codingProgress.get('tc-code-9')).toEqual({
      toolCallId: 'tc-code-9',
      kind: 'step',
      step: 3,
      maxSteps: 60,
      action: 'Editing src/app.ts',
      file: 'app.ts',
      filesChangedCount: 1,
    });
  });
});

describe('which request a streamed step answers', () => {
  const at = Date.parse('2026-12-08T10:00:00.000Z');
  const meta = (author: 'USER' | 'BOT' | 'TOOL', triggerId: string | null) => ({
    tanstack: { createdAt: at },
    crewaid: {
      author,
      fromBotId: null,
      runId: author === 'USER' ? null : 'run-ask',
      triggerId,
      sequence: 0,
      stopReason: null,
      taskId: null,
      routineId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      attachments: [],
    },
  });
  const call = (id: string) => ({
    id,
    type: 'function',
    function: { name: 'read', arguments: '{}' },
  });
  // The run parked on an approval: its last words, beside the call, ask the person.
  const parked = [
    { id: 'ask', role: 'user', content: 'Export the board', metadata: meta('USER', null) },
    {
      id: 'ack',
      role: 'assistant',
      content: 'Checking the board.',
      toolCalls: [call('c1')],
      metadata: meta('BOT', 'ask'),
    },
    {
      id: 'c1-result',
      role: 'tool',
      toolCallId: 'c1',
      content: 'ok',
      metadata: meta('TOOL', 'ask'),
    },
    {
      id: 'parked',
      role: 'assistant',
      content: 'Approve the send?',
      toolCalls: [call('c2')],
      // D-259: the server shows the parked run's approval text as an ask.
      metadata: {
        ...meta('BOT', 'ask'),
        crewaid: { ...meta('BOT', 'ask').crewaid, display: 'ask' },
      },
    },
  ] as unknown as Message[];
  const wakeup = (withTrigger: boolean) => [
    { type: 'RUN_STARTED', runId: 'run-wake', threadId: 'thread' },
    ...(withTrigger
      ? [{ type: 'CUSTOM', name: 'crewaid.run.trigger', value: { triggerMessageId: 'wake' } }]
      : []),
    { type: 'TEXT_MESSAGE_START', messageId: 'done', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'done', delta: 'Export done.' },
    { type: 'TEXT_MESSAGE_END', messageId: 'done' },
    { type: 'RUN_FINISHED', runId: 'run-wake', threadId: 'thread', outcome: { type: 'success' } },
  ];
  const read = async (withTrigger: boolean) => {
    const { chat, runs } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('runId')
          ? sse(wakeup(withTrigger))
          : hydrate(parked),
      ),
    );
    runs.announce('run-wake');
    await until(
      () =>
        !chat.getSnapshot().sessionGenerating &&
        chat.getSnapshot().messages.some((m) => m.id === 'done'),
    );
    return chat.getSnapshot().messages;
  };

  it('gives a run’s streamed steps its trigger, so a wakeup leaves the reply before it shown', async () => {
    const messages = await read(true);
    expect(crewaidMetadataIn(messages.find((m) => m.id === 'done')!).triggerId).toBe('wake');
    // Hydrated steps keep the trigger history gave them.
    expect(crewaidMetadataIn(messages.find((m) => m.id === 'parked')!).triggerId).toBe('ask');
    const row = toTranscript(messages, 'bot', false).find((r) => r.id === 'parked')!;
    expect(row.parts.filter((part) => part.type === 'text')).toEqual([
      expect.objectContaining({ text: 'Approve the send?' }),
    ]);
  });

  it('names the run’s trigger before its first step, so the reply before it stays shown', async () => {
    let finish = () => {};
    const rows = wakeup(true);
    const { chat, runs } = await client(
      vi.fn(async (input) => {
        if (!new URL(String(input)).searchParams.has('runId')) return hydrate(parked);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(encode(rows.slice(0, 2))));
              finish = () => {
                controller.enqueue(new TextEncoder().encode(encode(rows.slice(2), 3)));
                controller.close();
              };
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }),
    );
    runs.announce('run-wake');
    await until(() => chat.getSnapshot().streamingTrigger === 'wake');
    const { messages, sessionGenerating, streamingTrigger } = chat.getSnapshot();
    const row = toTranscript(messages, 'bot', sessionGenerating, { streamingTrigger }).find(
      (r) => r.id === 'parked',
    )!;
    expect(row.parts.filter((part) => part.type === 'text')).toEqual([
      expect.objectContaining({ text: 'Approve the send?' }),
    ]);
    finish();
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().streamingTrigger).toBeUndefined();
  });

  it('stamps nothing when the run names no trigger, as an older server sends it', async () => {
    const messages = await read(false);
    expect(crewaidMetadataIn(messages.find((m) => m.id === 'done')!).triggerId).toBeUndefined();
  });
});

describe('live attachment announcements', () => {
  it.each(['tool result alias', 'future assistant message'])(
    'keeps a file on a %s through SSE write-backs',
    async (target) => {
      let push: (rows: unknown[]) => void = () => {};
      let close: () => void = () => {};
      const { chat, runs } = await client(
        vi.fn(async (input) => {
          if (!new URL(String(input)).searchParams.has('runId')) return hydrate();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                let sequence = 1;
                push = (rows) => {
                  controller.enqueue(new TextEncoder().encode(encode(rows, sequence)));
                  sequence += rows.length;
                };
                close = () => controller.close();
                push(events('live-output', 'Partial').slice(0, 3));
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }),
      );
      runs.announce('live-output');
      await until(() =>
        chat.getSnapshot().messages.some((message) => message.content === 'Partial'),
      );
      const file = {
        id: 'clxfil00000000000000001',
        messageId: 'tr_claimed',
        filename: 'report.md',
        mimeType: 'text/markdown',
        sizeBytes: 9,
        storageKey: '2026-12/report.md',
      };
      const visibleFiles = () =>
        chat
          .getSnapshot()
          .messages.flatMap((message) => toTranscriptMessage(message, 'bot').attachments ?? []);
      if (target === 'tool result alias') {
        push([
          {
            type: 'TOOL_CALL_START',
            toolCallId: 'call_attach',
            toolCallName: 'attach_file',
            parentMessageId: 'reply',
          },
          { type: 'TOOL_CALL_ARGS', toolCallId: 'call_attach', delta: '{"path":"report.md"}' },
        ]);
        await until(() =>
          chat
            .getSnapshot()
            .messages.some(
              (message) =>
                message.role === 'assistant' &&
                message.toolCalls?.some((call) => call.id === 'call_attach') === true,
            ),
        );
        chat.applyAttachments({
          messageId: 'tr_claimed',
          toolCallId: 'call_attach',
          attachments: [file],
        });
        expect(visibleFiles().map((attachment) => attachment.id)).toEqual([file.id]);
        push([{ type: 'TOOL_CALL_END', toolCallId: 'call_attach' }]);
      } else {
        chat.applyAttachments({ messageId: 'final', attachments: [file] });
        expect(visibleFiles()).toEqual([]);
        push([
          { type: 'TEXT_MESSAGE_END', messageId: 'reply' },
          { type: 'TEXT_MESSAGE_START', messageId: 'final', role: 'assistant' },
        ]);
      }
      const replyId = target === 'future assistant message' ? 'final' : 'reply';
      push([{ type: 'TEXT_MESSAGE_CONTENT', messageId: replyId, delta: ' with report' }]);
      await until(() =>
        chat
          .getSnapshot()
          .messages.some(
            (message) => message.id === replyId && String(message.content).includes('with report'),
          ),
      );
      expect(visibleFiles().map((attachment) => attachment.id)).toEqual([file.id]);
      push([
        { type: 'TEXT_MESSAGE_END', messageId: replyId },
        {
          type: 'RUN_FINISHED',
          runId: 'live-output',
          threadId: 'thread',
          outcome: { type: 'success' },
        },
      ]);
      close();
      await until(() => !chat.getSnapshot().sessionGenerating);
      expect(visibleFiles().map((attachment) => attachment.id)).toEqual([file.id]);
    },
  );
});

describe('what the chat asks for and keeps for D-259', () => {
  it('asks for the slim history by default and the full one when work is shown', async () => {
    const urls: string[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return hydrate();
    }) as unknown as typeof fetch;
    await client(fetchFn);
    expect(new URL(urls[0]!).searchParams.get('view')).toBe('slim');
    const runs = createRunAnnouncements();
    let ready = false;
    const full = crewaidChat({
      endpoint,
      threadId: 'thread',
      runs,
      fetchFn,
      view: 'full',
      onHydrated: () => {
        ready = true;
      },
    });
    clients.push(full);
    full.start();
    await until(() => ready);
    expect(new URL(urls.at(-1)!).searchParams.get('view')).toBe('full');
  });

  it('keeps the receipts the history sends', async () => {
    const receipt = {
      triggerId: 'you',
      runIds: ['run-1'],
      startedAt: '2026-12-08T10:00:00.000Z',
      endedAt: '2026-12-08T12:04:00.000Z',
      workingMs: 7_440_000,
      steps: 40,
      failed: 2,
    };
    const { chat } = await client(vi.fn(async () => hydrate([], { receipts: [receipt] })));
    expect(chat.getSnapshot().receipts).toEqual([
      expect.objectContaining({ triggerId: 'you', steps: 40, failed: 2 }),
    ]);
  });

  it('names each streamed step’s run, and how the run ended', async () => {
    const { chat, runs } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('runId')
          ? sse(events('run-1', 'Done.'))
          : hydrate(),
      ),
    );
    runs.announce('run-1');
    await until(
      () =>
        !chat.getSnapshot().sessionGenerating &&
        chat.getSnapshot().messages.some((m) => m.id === 'reply'),
    );
    const { messages, runStatuses } = chat.getSnapshot();
    expect(crewaidMetadataIn(messages.find((m) => m.id === 'reply')!).runId).toBe('run-1');
    expect(runStatuses.get('run-1')).toBe('completed');
  });

  it('a failed run’s steps are decided as failed', async () => {
    const failing = [
      ...events('run-2', 'Checking.').slice(0, -1),
      { type: 'RUN_ERROR', message: 'boom', code: 'MODEL_ERROR' },
    ];
    const { chat, runs } = await client(
      vi.fn(async (input) =>
        new URL(String(input)).searchParams.has('runId') ? sse(failing) : hydrate(),
      ),
    );
    runs.announce('run-2');
    await until(() => chat.getSnapshot().runStatuses.has('run-2'));
    expect(chat.getSnapshot().runStatuses.get('run-2')).toBe('failed');
  });
});

describe('a reply written on after a tool call (D-259)', () => {
  it('a continued run never merges a step into the reply', async () => {
    const meta = (display: string) => ({
      tanstack: { createdAt: '2026-12-08T10:00:00.000Z' },
      crewaid: {
        author: 'BOT',
        fromBotId: null,
        runId: 'run-1',
        triggerId: 'you',
        sequence: 0,
        stopReason: null,
        taskId: null,
        routineId: null,
        chainId: null,
        hopCount: 0,
        startsTopic: false,
        attachments: [],
        display,
      },
    });
    const stored = [
      {
        id: 'a1',
        role: 'assistant',
        content: 'Checking.',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }],
        metadata: meta('step'),
      },
      { id: 'c1-result', role: 'tool', toolCallId: 'c1', content: 'ok', metadata: meta('step') },
      // The server stores a run streamed as one message as `<id>-segment-N` rows.
      { id: 'a1-segment-1', role: 'assistant', content: 'Done.', metadata: meta('reply') },
    ] as unknown as Message[];
    const { chat } = await client(vi.fn(async () => hydrate(stored)));
    const rows = toTranscript(chat.getSnapshot().messages, 'bot', false);
    const said = rows.flatMap((row) =>
      row.parts.flatMap((part) => (part.type === 'text' ? [(part as { text: string }).text] : [])),
    );
    expect(said).toEqual(['Done.']);
  });
});

describe('D-259 — switching cache seed and hydrate merge', () => {
  it('seed then hydrate merges by id without replacing unchanged messages', async () => {
    const meta = (author: string, display?: string) => ({
      tanstack: { createdAt: '2026-12-08T10:00:00.000Z' },
      crewaid: {
        author,
        fromBotId: author === 'BOT' ? 'bot' : null,
        runId: author === 'BOT' ? 'run-1' : null,
        triggerId: author === 'BOT' ? 'u1' : null,
        sequence: 0,
        stopReason: null,
        taskId: null,
        routineId: null,
        chainId: null,
        hopCount: 0,
        startsTopic: false,
        attachments: [],
        ...(display === undefined ? {} : { display }),
      },
    });
    const initial = [
      { id: 'u1', role: 'user', content: 'Hello', metadata: meta('USER') },
      { id: 'a1', role: 'assistant', content: 'Hi there!', metadata: meta('BOT', 'reply') },
    ] as unknown as Message[];
    const later = [
      ...initial,
      { id: 'u2', role: 'user', content: 'Another question', metadata: meta('USER') },
    ] as unknown as Message[];

    let resolveHydrate!: (res: Response) => void;
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveHydrate = resolve;
        }),
    );
    const chat = crewaidChat({
      endpoint: endpoint,
      threadId: 'thread',
      runs: createRunAnnouncements(),
      fetchFn,
      seed: { messages: initial },
    });
    // Painted immediately from seed before hydrate resolves.
    const seeded = chat.getSnapshot().messages;
    expect(seeded.map((m) => m.id)).toEqual(['u1', 'a1']);

    chat.start();
    resolveHydrate(hydrate(later));
    await until(() => chat.getSnapshot().messages.length === 3);

    const merged = chat.getSnapshot().messages;
    expect(merged.map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
    // Unchanged messages keep exact object identity (`===`).
    expect(merged[0]).toBe(seeded[0]);
    expect(merged[1]).toBe(seeded[1]);
    chat.dispose();
  });

  it('switching away mid-run and back paints the cached copy, then joins without a duplicate reply or a step bubble', async () => {
    const userMeta = {
      tanstack: { createdAt: '2026-12-08T10:00:00.000Z' },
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
        attachments: [],
      },
    };
    const liveStepMeta = {
      tanstack: { createdAt: '2026-12-08T10:00:01.000Z' },
      crewaid: {
        author: 'BOT',
        fromBotId: 'bot',
        runId: 'run-live',
        triggerId: 'u1',
        sequence: 1,
        stopReason: null,
        taskId: null,
        routineId: null,
        chainId: null,
        hopCount: 0,
        startsTopic: false,
        attachments: [],
      },
    };
    const cached = [
      { id: 'u1', role: 'user', content: 'Keep applying', metadata: userMeta },
      {
        id: 'step-1',
        role: 'assistant',
        content: 'Opening the first form…',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'browser_click', arguments: '{}' } },
        ],
        metadata: liveStepMeta,
      },
    ] as unknown as Message[];
    const streamEvents = [
      { type: 'RUN_STARTED', runId: 'run-live', threadId: 'thread' },
      { type: 'CUSTOM', name: 'crewaid.run.trigger', value: { triggerMessageId: 'u1' } },
      { type: 'TEXT_MESSAGE_START', messageId: 'step-1', role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'step-1', delta: 'Opening the first form…' },
      { type: 'TEXT_MESSAGE_END', messageId: 'step-1' },
      {
        type: 'TOOL_CALL_START',
        toolCallId: 'c1',
        toolCallName: 'browser_click',
        parentMessageId: 'step-1',
      },
      { type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: '{}' },
      { type: 'TOOL_CALL_END', toolCallId: 'c1' },
      { type: 'TOOL_CALL_RESULT', messageId: 'tr-1', toolCallId: 'c1', content: 'ok' },
      { type: 'TEXT_MESSAGE_START', messageId: 'final-reply', role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'final-reply', delta: 'Submitted 28 of 100.' },
      { type: 'TEXT_MESSAGE_END', messageId: 'final-reply' },
      { type: 'RUN_FINISHED', runId: 'run-live', threadId: 'thread', outcome: { type: 'success' } },
    ];
    let hydrated = false;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.has('runId')) return sse(streamEvents);
      return hydrate([cached[0]!], { activeRun: { runId: 'run-live' } });
    });
    const chat = crewaidChat({
      endpoint: endpoint,
      threadId: 'thread',
      runs: createRunAnnouncements(),
      fetchFn,
      seed: { messages: cached },
      onHydrated: () => {
        hydrated = true;
      },
    });
    // Cached copy paints immediately with zero step bubbles.
    const beforeRows = toTranscript(chat.getSnapshot().messages, 'bot', true, {
      liveRunId: 'run-live',
    });
    const botBubblesBefore = beforeRows.filter(
      (row) => row.author === 'BOT' && row.parts.some((p) => p.type === 'text'),
    );
    expect(botBubblesBefore).toHaveLength(0);

    chat.start();
    await until(
      () =>
        hydrated &&
        !chat.getSnapshot().sessionGenerating &&
        chat.getSnapshot().runStatuses.has('run-live'),
    );

    const snap = chat.getSnapshot();
    const afterRows = toTranscript(snap.messages, 'bot', snap.sessionGenerating, {
      streamingTrigger: snap.streamingTrigger,
      liveRunId: snap.activeRunId ?? undefined,
      runStatuses: snap.runStatuses,
      receipts: snap.receipts,
    });
    const botBubbles = afterRows
      .filter((row) => row.author === 'BOT')
      .flatMap((row) =>
        row.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text),
      );
    expect(botBubbles).toEqual(['Submitted 28 of 100.']);
    expect(afterRows.some((row) => row.id === 'receipt:u1')).toBe(true);
    chat.dispose();
  });

  it('cached mid-step text without tool calls stays folded until live hydrate confirms status', () => {
    const stepOnlyCached = [
      {
        id: 'u1',
        role: 'user',
        content: 'Do the work',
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
            attachments: [],
          },
        },
      },
      {
        id: 'step-text-only',
        role: 'assistant',
        content: 'Opening the dropdown…',
        metadata: {
          crewaid: {
            author: 'BOT',
            fromBotId: 'bot',
            runId: 'run-live',
            triggerId: 'u1',
            sequence: 1,
            stopReason: null,
            taskId: null,
            routineId: null,
            chainId: null,
            hopCount: 0,
            startsTopic: false,
            attachments: [],
          },
        },
      },
    ] as unknown as Message[];
    // Even when botWorking flipped false off-screen (`generating: false`, `liveRunId: undefined`),
    // `unverifiedCache: true` keeps the unconfirmed cached step folded inside the receipt.
    const rows = toTranscript(stepOnlyCached, 'bot', false, { unverifiedCache: true });
    const botTextBubbles = rows.filter(
      (row) => row.author === 'BOT' && row.parts.some((p) => p.type === 'text'),
    );
    expect(botTextBubbles).toHaveLength(0);
    expect(rows.some((row) => row.id === 'receipt:u1')).toBe(true);
  });

  it('RUN_DISCONNECTED mid-step keeps half-streamed step text folded instead of promoting it to a bubble', async () => {
    let joinAttempt = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.has('runId')) {
        joinAttempt += 1;
        if (joinAttempt === 1) {
          // First stream emits a partial text delta then ends without RUN_FINISHED.
          return sse([
            { type: 'RUN_STARTED', runId: 'run-drop', threadId: 'thread' },
            { type: 'CUSTOM', name: 'crewaid.run.trigger', value: { triggerMessageId: 'u1' } },
            { type: 'TEXT_MESSAGE_START', messageId: 'step-drop', role: 'assistant' },
            {
              type: 'TEXT_MESSAGE_CONTENT',
              messageId: 'step-drop',
              delta: 'Halfway through checking…',
            },
          ]);
        }
        // Reconnect hits a non-temporary error -> RUN_DISCONNECTED.
        return new Response('', { status: 500 });
      }
      return hydrate([{ id: 'u1', role: 'user', content: 'Check it' }], {
        activeRun: { runId: 'run-drop' },
      });
    });
    const chat = crewaidChat({
      endpoint,
      threadId: 'thread',
      runs: createRunAnnouncements(),
      fetchFn,
    });
    chat.start();
    await until(() => chat.getSnapshot().error?.code === 'RUN_DISCONNECTED');

    const snap = chat.getSnapshot();
    expect(snap.runStatuses.get('run-drop')).toBe('running');
    const rows = toTranscript(snap.messages, 'bot', snap.sessionGenerating, {
      streamingTrigger: snap.streamingTrigger,
      liveRunId: snap.activeRunId ?? undefined,
      runStatuses: snap.runStatuses,
      receipts: snap.receipts,
    });
    const botTextBubbles = rows.filter(
      (row) => row.author === 'BOT' && row.parts.some((p) => p.type === 'text'),
    );
    expect(botTextBubbles).toHaveLength(0);
    chat.dispose();
  });

  it('preserves -segment-N ids, display, and attachments when slim history omits an intermediate segment', async () => {
    const meta = (author: 'USER' | 'BOT' | 'TOOL', extra: Record<string, unknown> = {}) => ({
      tanstack: { createdAt: '2026-12-08T10:00:00.000Z' },
      crewaid: {
        author,
        fromBotId: author === 'USER' ? null : 'bot',
        runId: author === 'USER' ? null : 'run-seg',
        triggerId: author === 'USER' ? null : 'u1',
        sequence: 1,
        stopReason: null,
        taskId: null,
        routineId: null,
        chainId: null,
        hopCount: 0,
        startsTopic: false,
        attachments: [],
        ...extra,
      },
    });
    const slimMessages = [
      {
        id: 'u1',
        role: 'user',
        content: 'Draft and send',
        metadata: meta('USER', { sequence: 0 }),
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Drafting preview…',
        toolCalls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'preview_email', arguments: '{"to":"a@b.com"}' },
          },
        ],
        metadata: meta('BOT', { display: 'output', sequence: 1 }),
      },
      {
        id: 'tr1',
        role: 'tool',
        toolCallId: 'c1',
        content: 'previewed',
        metadata: meta('TOOL', { sequence: 2 }),
      },
      // a1-segment-1 (display: 'step') omitted by slim view; a1-segment-2 is the final reply.
      {
        id: 'a1-segment-2',
        role: 'assistant',
        content: 'Email sent!',
        metadata: meta('BOT', {
          display: 'reply',
          sequence: 5,
          attachments: [
            {
              id: 'voice-1',
              filename: 'spoken-reply.mp3',
              mimeType: 'audio/mpeg',
              sizeBytes: 512,
              kind: 'VOICE_NOTE',
              durationMs: 2000,
            },
          ],
        }),
      },
    ];
    let hydrated = false;
    const chat = crewaidChat({
      endpoint,
      threadId: 'thread',
      runs: createRunAnnouncements(),
      fetchFn: vi.fn(async () => hydrate(slimMessages)),
      onHydrated: () => {
        hydrated = true;
      },
    });
    chat.start();
    await until(() => hydrated);

    const wire = chat.getSnapshot().messages;
    expect(wire.map((m) => m.id)).toEqual(['u1', 'a1', 'tr1', 'a1-segment-2']);
    const rows = toTranscript(wire, 'bot', false);
    const reply = rows.find((row) => row.id === 'a1-segment-2');
    expect(reply?.display).toBe('reply');
    expect(reply?.parts).toEqual([{ type: 'text', text: 'Email sent!' }]);
    expect(reply?.attachments?.map((a) => a.id)).toEqual(['voice-1']);
    chat.dispose();
  });
});
