// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotWithSandbox, ServerFrame } from '@crewaid/shared';
import type { ConnectionStatus } from '../src/renderer/connection/wsClient';
import type { ChatController } from '../src/renderer/state/useChat';

/**
 * What the shell does about the frames a dropped socket never delivered. The
 * socket and the server are the two things faked: the test says when each one
 * answers.
 */

const socket = vi.hoisted(() => ({
  status: 'disconnected' as string,
  render: () => {},
  onFrame: undefined as undefined | ((frame: unknown) => void),
}));
const server = vi.hoisted(() => ({
  rosters: [] as Array<{ answer: (bots: unknown) => void; fail: (error: Error) => void }>,
}));

vi.mock('../src/renderer/connection/useWsConnection', () => ({
  useWsConnection: ({ onFrame }: { onFrame: (frame: unknown) => void }) => {
    socket.onFrame = onFrame;
    return {
      state: { status: socket.status, attempt: 0, retryDelayMs: null },
      lastError: null,
      send: () => true,
      sendScreenInput: () => true,
      reconnect: () => undefined,
    };
  },
}));
vi.mock('../src/renderer/api', async (importOriginal) => {
  const client = {};
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useApiClient: () => client,
    listGroups: async () => [],
    markBotRead: async () => ({ lastReadAt: null }),
    listBots: () =>
      new Promise((answer, fail) => {
        server.rosters.push({ answer, fail });
      }),
  };
});

const { useChat } = await import('../src/renderer/state/useChat');

const roster = (status: BotWithSandbox['status']) => [
  { id: 'bot_1', name: 'Quill', status, unreadCount: 0, sandbox: null, thread: null },
];

let container: HTMLDivElement;
let root: Root;
let chat: ChatController;

function Probe() {
  chat = useChat(null);
  return null;
}
const render = () => act(async () => root.render(<Probe />));
const connection = async (status: ConnectionStatus) => {
  socket.status = status;
  await render();
};
const answer = (index: number, status: BotWithSandbox['status']) =>
  act(async () => server.rosters[index]!.answer(roster(status)));
const frame = (next: unknown) => act(async () => socket.onFrame?.(next as ServerFrame));

beforeEach(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server.rosters.length = 0;
  socket.status = 'disconnected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await render();
  await connection('connected');
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('useChat after a dropped socket', () => {
  it('reads the roster again, so a bot that finished meanwhile stops looking busy', async () => {
    await answer(0, 'ACTING');
    expect(server.rosters).toHaveLength(1);
    expect(chat.state.bots[0]?.status).toBe('ACTING');

    await connection('reconnecting');
    await connection('connected');

    expect(server.rosters).toHaveLength(2);
    await answer(1, 'IDLE');
    expect(chat.state.bots[0]?.status).toBe('IDLE');
  });

  it('counts each return, and not the first connection', async () => {
    expect(chat.reconnects).toBe(0);
    await connection('reconnecting');
    expect(chat.reconnects).toBe(0);
    await connection('connected');
    expect(chat.reconnects).toBe(1);
  });

  it('refreshes what the lost connector and initiative frames would have', async () => {
    const before = chat.state;
    await connection('reconnecting');
    await connection('connected');
    expect(chat.state.connectorsVersion).toBeGreaterThan(before.connectorsVersion);
    expect(chat.state.proactiveVersion).toBeGreaterThan(before.proactiveVersion);
  });
});

describe('overlapping roster reads', () => {
  it('keeps the newest read when an older one answers last', async () => {
    await frame({ type: 'bots.changed', payload: {}, ts: 1, id: 'f1' });
    expect(server.rosters).toHaveLength(2);
    await answer(1, 'IDLE');
    await answer(0, 'ACTING');
    expect(chat.state.bots[0]?.status).toBe('IDLE');
  });

  it('does not report an older read’s failure over a newer roster', async () => {
    await frame({ type: 'bots.changed', payload: {}, ts: 1, id: 'f1' });
    await answer(1, 'IDLE');
    await act(async () => server.rosters[0]!.fail(new Error('offline')));
    expect(chat.state.botsError).toBeNull();
    expect(chat.state.botsStatus).toBe('ready');
  });
});
