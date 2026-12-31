// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotThread } from '@crewaid/shared';
import { ApiClient } from '../src/renderer/api/apiClient';
import { ChatThread, type ChatThreadView } from '../src/renderer/chat/ChatThread';
import { ThreadStore } from '../src/renderer/chat/threadStore';
import {
  useMessageQueue,
  type MessageQueueController,
} from '../src/renderer/hooks/useMessageQueue';

/**
 * An answer chosen on a card while the bot works waits in the queue. The run
 * may then pause to ask about a tool, and any message sent at that point
 * declines the tool, which is not what choosing an option meant.
 */

const BOT = 'clxq1a2b3c4d5e6f7g8h9i0j1';
const client = new ApiClient({
  credentialsProvider: async () => ({
    orchestratorToken: 'token',
    orchestratorBaseUrl: 'https://orchestrator.test',
  }),
  fetchFn: async () => new Response(null, { status: 204 }),
});

let container: HTMLDivElement;
let root: Root;
let queue: MessageQueueController;
let sent: string[];
const watch = () => () => undefined;

function Host() {
  queue = useMessageQueue({ client, selectedId: BOT });
  return null;
}

async function mount() {
  root = createRoot(container);
  await act(async () => {
    root.render(<Host />);
  });
  const send = vi.fn<ChatThreadView['sendQueued']>(async ({ text }) => {
    sent.push(text);
    return { kind: 'sent' };
  });
  queue.threadSendQueued.current = send;
}

/** What the open thread reports, in one commit. */
async function thread(state: { generating: boolean; awaitingApproval: boolean }) {
  await act(async () => {
    queue.noteAwaitingApproval(state.awaitingApproval);
    queue.noteGenerating(state.generating);
  });
}

beforeEach(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.sessionStorage.clear();
  sent = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  await mount();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('an answer that waited in the queue', () => {
  it('waits for the approval the run paused on, then goes out', async () => {
    await thread({ generating: true, awaitingApproval: false });
    await act(async () => queue.queueAnswer(BOT, 'Draft 2'));
    await thread({ generating: false, awaitingApproval: true });
    expect(sent).toEqual([]);
    expect(queue.queuedFor(BOT).map((row) => row.text)).toEqual(['Draft 2']);

    await thread({ generating: true, awaitingApproval: false });
    expect(sent).toEqual([]);
    await thread({ generating: false, awaitingApproval: false });
    expect(sent).toEqual(['Draft 2']);
    expect(queue.queuedFor(BOT)).toEqual([]);
  });

  it('goes out as soon as the approval is gone, when no run follows it', async () => {
    await thread({ generating: true, awaitingApproval: false });
    await act(async () => queue.queueAnswer(BOT, 'Draft 2'));
    await thread({ generating: false, awaitingApproval: true });
    await act(async () => queue.noteAwaitingApproval(false));
    expect(sent).toEqual(['Draft 2']);
  });

  it('still waits after the window is reloaded', async () => {
    await thread({ generating: true, awaitingApproval: false });
    await act(async () => queue.queueAnswer(BOT, 'Draft 2'));
    await act(async () => {
      root.unmount();
    });
    await mount();
    await thread({ generating: false, awaitingApproval: true });
    expect(sent).toEqual([]);
    await thread({ generating: false, awaitingApproval: false });
    expect(sent).toEqual(['Draft 2']);
  });

  // Typing while a tool waits is how the person steers instead of deciding.
  it('does not hold back what the person typed', async () => {
    await thread({ generating: true, awaitingApproval: false });
    await act(async () => queue.queueMessage(BOT, 'Leave that, do this', []));
    await thread({ generating: false, awaitingApproval: true });
    expect(sent).toEqual(['Leave that, do this']);
  });
});

/** The same, with the real thread reading a run whose events the test writes. */
describe('an answer queued beside the open thread', () => {
  const thread = { id: 'thread', lastReadAt: null } as unknown as BotThread;
  const endpoint = { url: 'https://fixture.test/chat', headers: {} };
  const store = new ThreadStore();
  let push: (event: Record<string, unknown>) => void;

  function App() {
    queue = useMessageQueue({ client, selectedId: BOT });
    return (
      <ChatThread
        botId={BOT}
        thread={thread}
        endpoint={endpoint}
        threadStore={store}
        botWorking
        onFrames={watch}
        onCancel={() => undefined}
        sendRef={queue.threadSend}
        sendQueuedRef={queue.threadSendQueued}
        onGeneratingChange={queue.noteGenerating}
        onActiveRunChange={queue.noteActiveRun}
        onAwaitingApprovalChange={queue.noteAwaitingApproval}
      >
        {() => null}
      </ChatThread>
    );
  }

  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

  beforeEach(async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
        sent.push(body.messages.at(-1)?.content ?? '');
        return new Response(null, { status: 202 });
      }
      const url = new URL(input instanceof Request ? input.url : input);
      if (!url.searchParams.has('runId'))
        return Response.json({
          messages: [{ id: 'ask', role: 'user', content: 'Tidy up' }],
          activeRun: { runId: 'run' },
          interrupts: null,
          page: { truncated: false },
        });
      let id = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (event) => {
            controller.enqueue(
              encoder.encode(`id: ${(id += 1)}\ndata: ${JSON.stringify(event)}\n\n`),
            );
            // The server closes a run's stream after its last event.
            if (event['type'] === 'RUN_FINISHED') controller.close();
          };
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    await act(async () => root.render(<App />));
    await settle();
    await act(async () => push({ type: 'RUN_STARTED', runId: 'run', threadId: 'thread' }));
    await settle();
    expect(queue.threadGenerating).toBe(true);
    await act(async () => queue.queueAnswer(BOT, 'Draft 2'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const finished = { type: 'RUN_FINISHED', runId: 'run', threadId: 'thread' };

  it('stays when the run pauses on a tool, and exposes the approval lock immediately', async () => {
    expect(queue.threadAwaitingApproval).toBe(false);
    const interrupts = [{ id: 'approve', reason: 'approval' }];
    await act(async () => push({ ...finished, outcome: { type: 'interrupt', interrupts } }));
    await settle();
    expect(queue.threadGenerating).toBe(false);
    expect(queue.threadAwaitingApproval).toBe(true);
    expect(sent).toEqual([]);
    expect(queue.queuedFor(BOT).map((row) => row.text)).toEqual(['Draft 2']);
  });

  it('goes out when the run simply ends', async () => {
    await act(async () => push(finished));
    await settle();
    expect(queue.threadAwaitingApproval).toBe(false);
    expect(sent).toEqual(['Draft 2']);
  });
});
