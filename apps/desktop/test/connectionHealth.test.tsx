// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthStatus } from '../src/signIn';
import { ConnectionNotice } from '../src/renderer/connection/ConnectionNotice';
import { useConnectionHealth } from '../src/renderer/connection/useConnectionHealth';
import { useWsConnection } from '../src/renderer/connection/useWsConnection';
import type { ConnectionStatus, WebSocketLike } from '../src/renderer/connection/wsClient';

/** What a person is told when the connection goes while they are working. */

const OFFLINE: AuthStatus = { status: 'error', code: 'OFFLINE' };
const AWAY: AuthStatus = { status: 'error', code: 'NETWORK' };

let container: HTMLDivElement;
let root: Root;
const retry = vi.fn();

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  retry.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('the connection notice', () => {
  let verdict: AuthStatus;
  const ask = vi.fn(async () => verdict);
  function Probe({ status, attempt }: { status: ConnectionStatus; attempt: number }) {
    const health = useConnectionHealth({ status, attempt, retryDelayMs: null }, ask);
    return <ConnectionNotice health={health} onRetry={retry} />;
  }
  const connection = (status: ConnectionStatus, attempt = 0) =>
    act(async () => root.render(<Probe status={status} attempt={attempt} />));
  const later = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const said = () => container.textContent;

  it('says nothing while the connection is up', async () => {
    await connection('connected');
    await later(60_000);
    expect(said()).toBe('');
    expect(ask).not.toHaveBeenCalled();
  });

  it('says the computer is offline at once, and never blames the server for it', async () => {
    verdict = OFFLINE;
    await connection('connected');
    await connection('reconnecting', 1);
    expect(said()).toContain('You’re offline');
    await later(60_000);
    expect(said()).toContain('You’re offline');
    expect(container.querySelector('button')).toBeNull();
  });

  it('keeps a blip to itself, then says it is reconnecting, then offers to try again', async () => {
    verdict = AWAY;
    await connection('connected');
    await connection('reconnecting', 1);
    await later(1_500);
    expect(said()).toBe('');
    await later(1_000);
    expect(said()).toBe('Reconnecting to Crewaid…');
    await later(30_000);
    expect(said()).toContain('We’re having trouble connecting');
    await act(async () => container.querySelector('button')?.click());
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('changes its mind when the internet returns before the server does', async () => {
    verdict = OFFLINE;
    await connection('connected');
    await connection('reconnecting', 1);
    await later(5_000);
    verdict = AWAY;
    await connection('reconnecting', 2);
    expect(said()).toBe('Reconnecting to Crewaid…');
    await connection('connected');
    expect(said()).toBe('');
  });

  it('starts the count again at the next drop', async () => {
    verdict = AWAY;
    await connection('connected');
    await connection('reconnecting', 1);
    await later(40_000);
    await connection('connected');
    await connection('reconnecting', 1);
    expect(said()).toBe('');
  });

  it('re-checks at once if the computer goes offline mid-reconnect', async () => {
    verdict = AWAY;
    await connection('connected');
    await connection('reconnecting', 1);
    await later(3_000);
    expect(said()).toBe('Reconnecting to Crewaid…');
    verdict = OFFLINE;
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(said()).toContain('You’re offline');
  });
});

describe('the computer’s own word on its network', () => {
  type Fake = { [Key in keyof WebSocketLike]: WebSocketLike[Key] };
  const sockets: Fake[] = [];
  let status = '';
  const open = (): WebSocketLike => {
    const socket: Fake = {
      binaryType: 'blob',
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: vi.fn(),
      close: vi.fn(),
    };
    sockets.push(socket);
    return socket;
  };
  const tokenProvider = async () => ({
    orchestratorToken: 'token',
    orchestratorBaseUrl: 'https://orchestrator.test',
  });
  function Socket() {
    status = useWsConnection({ tokenProvider, webSocketFactory: open }).state.status;
    return null;
  }
  const connected = (index: number) =>
    act(async () => {
      Object.assign(sockets[index]!, { readyState: 1 });
      sockets[index]!.onopen?.();
    });
  const network = (event: 'online' | 'offline') =>
    act(async () => {
      window.dispatchEvent(new Event(event));
    });

  beforeEach(async () => {
    sockets.length = 0;
    await act(async () => root.render(<Socket />));
    await connected(0);
  });

  it('notices a lost network within seconds, though the socket still looks open', async () => {
    await network('offline');
    expect(status).toBe('connected');
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(status).toBe('reconnecting');
  });

  it('stays connected to a server that needs no internet', async () => {
    await network('offline');
    await act(async () => {
      sockets[0]!.onmessage?.({ data: '{}' });
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(status).toBe('connected');
  });

  it('reconnects the moment the network is back, without waiting for its next try', async () => {
    await network('offline');
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    const tries = sockets.length;
    await network('online');
    expect(sockets).toHaveLength(tries + 1);
    await connected(tries);
    expect(status).toBe('connected');
  });
});
