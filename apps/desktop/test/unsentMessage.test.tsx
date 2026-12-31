// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/renderer/api/apiClient';
import type { ChatThreadView } from '../src/renderer/chat/ChatThread';
import { QueuedMessageList } from '../src/renderer/components/composer/QueuedMessageRow';
import {
  useMessageQueue,
  type MessageQueueController,
} from '../src/renderer/hooks/useMessageQueue';

/** A message that could not be sent keeps its words on screen until the person decides. */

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
let online: boolean;
let arrived: { text: string; id: string | undefined }[];
let retry: (() => void) | undefined;

function Host() {
  queue = useMessageQueue({ client, selectedId: BOT });
  return (
    <QueuedMessageList
      items={queue.queuedFor(BOT)}
      sendingIds={queue.sendingIds}
      onEdit={() => undefined}
      onRemove={() => undefined}
      onSendNow={(localId) => queue.sendQueuedNow(BOT, localId)}
      onMove={() => undefined}
    />
  );
}
const waiting = () => queue.queuedFor(BOT).map((item) => item.text);
const badges = () =>
  [...container.querySelectorAll('[data-queued-badge]')].map((badge) => badge.textContent);

beforeEach(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.sessionStorage.clear();
  online = false;
  arrived = [];
  retry = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Host />));
  queue.threadSend.current = vi.fn<ChatThreadView['send']>(async (text, _ids, _files, keeper) => {
    retry = keeper?.retry;
    if (!online) {
      failedId = keeper?.messageId;
      return null;
    }
    arrived.push({ text, id: keeper?.messageId });
    return 'stored';
  });
  queue.threadSendQueued.current = vi.fn<ChatThreadView['sendQueued']>(async (message) => {
    if (!online) return { kind: 'failed' };
    arrived.push({ text: message.text, id: message.messageId });
    return { kind: 'sent', messageId: message.messageId ?? '' };
  });
});
let failedId: string | undefined;
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('a message that did not arrive', () => {
  it('stays above the composer, marked as not sent, and is not sent again by itself', async () => {
    await act(async () => void (await queue.postMessage('Are you there?', [])));
    expect(waiting()).toEqual(['Are you there?']);
    expect(badges()).toEqual(['Not sent']);
    expect(container.textContent).not.toContain('sends when this turn ends');

    online = true;
    await act(async () => queue.noteGenerating(false));
    expect(arrived).toEqual([]);
  });

  it('goes out on Try again under the id it first had, so the server cannot store it twice', async () => {
    await act(async () => void (await queue.postMessage('Are you there?', [])));
    online = true;
    await act(async () => retry?.());
    expect(arrived).toEqual([{ text: 'Are you there?', id: failedId }]);
    expect(failedId).toBeDefined();
    expect(waiting()).toEqual([]);
  });

  it('keeps its place in front of what is typed next, and both go when it is sent', async () => {
    await act(async () => void (await queue.postMessage('First', [])));
    online = true;
    await act(async () => queue.queueMessage(BOT, 'Second', []));
    expect(arrived).toEqual([]);
    expect(waiting()).toEqual(['First', 'Second']);

    await act(async () => retry?.());
    expect(arrived.map(({ text }) => text)).toEqual(['First', 'Second']);
    expect(waiting()).toEqual([]);
  });

  it('goes out on return when the person left before it failed', async () => {
    let fail = (_id: null) => undefined as void;
    const inFlight = vi.fn<ChatThreadView['send']>(
      () => new Promise((resolve) => (fail = resolve)),
    );
    queue.threadSend.current = inFlight;
    await act(async () => void queue.postMessage('On my way out', []));
    const back = queue.threadSendQueued.current;
    queue.threadSend.current = null;
    queue.threadSendQueued.current = null;
    await act(async () => fail(null));
    expect(waiting()).toEqual(['On my way out']);
    // Nobody saw it fail, so it waits its turn like any other.
    expect(badges()).toEqual(['Queued']);

    online = true;
    queue.threadSendQueued.current = back;
    await act(async () => queue.noteGenerating(false));
    expect(arrived).toEqual([
      { text: 'On my way out', id: inFlight.mock.calls[0]?.[3]?.messageId },
    ]);
    expect(waiting()).toEqual([]);
  });

  it('is marked again when trying again fails too', async () => {
    await act(async () => void (await queue.postMessage('Are you there?', [])));
    await act(async () => retry?.());
    expect(waiting()).toEqual(['Are you there?']);
    expect(badges()).toEqual(['Not sent']);
  });

  it('is left to a caller that handles its own failures', async () => {
    let id: string | null = 'unset';
    await act(async () => {
      id = await queue.postMessageId('spoken on a call', []);
    });
    expect(id).toBeNull();
    expect(waiting()).toEqual([]);
  });
});
