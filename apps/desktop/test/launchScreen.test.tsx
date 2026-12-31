// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@heroui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthStatus } from '../src/preload';
import type { AuthPort } from '../src/renderer/bridge';
import { LaunchGate } from '../src/renderer/launch/LaunchGate';
import { LaunchScreen, useLaunchHold } from '../src/renderer/launch/LaunchScreen';
import { shellHasOpened, type ShellProgress } from '../src/renderer/launch/useShellLaunch';

/**
 * Startup asks four questions in a row — who, which plan, which assistant,
 * which conversation — and each used to draw its own loading look. These hold
 * the two promises that replaced them: one screen stays up until the app is
 * worth showing, and a connection that fails is tried again without a click.
 */
let container: HTMLDivElement;
let root: Root;
const render = (node: ReactNode) =>
  act(async () => root.render(<I18nProvider locale="en">{node}</I18nProvider>));
const screen = () => container.querySelector<HTMLElement>('.crewaid-launch')!;
const isOpen = () => screen().dataset['open'] === 'true';
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function Stage({ loading, children }: { loading: boolean; children?: ReactNode }) {
  useLaunchHold(loading);
  return loading ? null : <>{children}</>;
}

describe('one launch screen', () => {
  it('stays the same element, never closing, as one stage hands over to the next', async () => {
    const stages = (first: boolean, second: boolean) => (
      <LaunchScreen>
        <Stage loading={first}>
          <Stage loading={second}>app</Stage>
        </Stage>
      </LaunchScreen>
    );
    await render(stages(true, true));
    const mounted = screen();
    const states: (string | undefined)[] = [];
    const observer = new MutationObserver(() => states.push(mounted.dataset['open']));
    observer.observe(mounted, { attributes: true, attributeFilter: ['data-open'] });

    await render(stages(false, true));
    expect(screen()).toBe(mounted);
    expect(isOpen()).toBe(true);
    expect(states).toEqual([]);

    await render(stages(false, false));
    expect(isOpen()).toBe(false);
    expect(container.textContent).toContain('app');
    observer.disconnect();
  });

  it('closes when nothing is loading, so it cannot trap an app that opens at once', async () => {
    await render(<LaunchScreen>app</LaunchScreen>);
    expect(isOpen()).toBe(false);
  });
});

describe('a connection that fails', () => {
  const user = { id: 'u1', email: 'ada@example.com', name: 'Ada' };
  function gate(...answers: AuthStatus[]) {
    const status = vi.fn(async () => (answers.length > 1 ? answers.shift()! : answers[0]!));
    const auth: AuthPort = {
      status,
      start: vi.fn(async () => ({ status: 'opened' }) as const),
      complete: vi.fn(async () => answers[0]!),
      signOut: vi.fn(async () => ({ status: 'signed-out' }) as const),
      onChanged: vi.fn(() => () => {}),
    };
    return {
      status,
      node: (
        <LaunchScreen>
          <LaunchGate auth={auth} edition="cloud">
            {() => 'THE APP'}
          </LaunchGate>
        </LaunchScreen>
      ),
    };
  }

  it('is retried by itself, without the loading screen flashing over the message', async () => {
    const down = { status: 'error', code: 'SERVER' } as const;
    const { node, status } = gate(down, down, down, { status: 'signed-in', user });
    await render(node);
    expect(container.textContent).toContain('We’re having trouble connecting');
    expect(isOpen()).toBe(false);

    await wait(1_000);
    expect(status).toHaveBeenCalledTimes(2);
    expect(isOpen()).toBe(false);
    expect(container.textContent).toContain('We’re having trouble connecting');

    await wait(2_000 + 4_000);
    expect(container.textContent).toContain('THE APP');
    // And it stops asking once it is through.
    const asked = status.mock.calls.length;
    await wait(60_000);
    expect(status).toHaveBeenCalledTimes(asked);
  });

  it('is retried at once when the computer comes back online', async () => {
    const { node } = gate({ status: 'error', code: 'OFFLINE' }, { status: 'signed-in', user });
    await render(node);
    expect(container.textContent).toContain('You’re offline');
    await act(async () => void window.dispatchEvent(new Event('online')));
    expect(container.textContent).toContain('THE APP');
  });

  it('follows up with a fresh check when online arrives during an in-flight retry', async () => {
    const { node, status } = gate({ status: 'error', code: 'OFFLINE' });
    await render(node);
    let finishStale!: (value: AuthStatus) => void;
    status
      .mockImplementationOnce(() => new Promise((resolve) => (finishStale = resolve)))
      .mockImplementationOnce(async () => ({ status: 'signed-in', user }));
    await wait(1_000);
    expect(status).toHaveBeenCalledTimes(2);
    await act(async () => void window.dispatchEvent(new Event('online')));
    await act(async () => finishStale({ status: 'error', code: 'OFFLINE' }));
    expect(status).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('THE APP');
  });

  it('answers Try again with a busy button, and asks once however often it is pressed', async () => {
    const { node, status } = gate({ status: 'error', code: 'SERVER' });
    await render(node);
    let answer!: (value: AuthStatus) => void;
    status.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const button = () => container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => button().click());
    expect(button().textContent).toContain('Connecting');
    // The scheduled retry comes due while the pressed one is still out.
    await wait(5_000);
    expect(status).toHaveBeenCalledTimes(2);
    await act(async () => answer({ status: 'error', code: 'SERVER' }));
    expect(button().textContent).toContain('Try again');
  });
});

describe('when the shell is worth showing', () => {
  const opened: ShellProgress = {
    botsStatus: 'ready',
    botCount: 2,
    chatVisible: true,
    hasThread: true,
    endpointStatus: 'ready',
    conversationShown: true,
  };
  it.each<[string, Partial<ShellProgress>, boolean]>([
    ['the first conversation is on screen', {}, true],
    ['the roster is still loading', { botsStatus: 'loading' }, false],
    ['the roster has loaded but the conversation has not', { conversationShown: false }, false],
    ['no bot has been picked yet', { hasThread: null, conversationShown: false }, false],
    ['the account has no bots', { botCount: 0, hasThread: null, conversationShown: false }, true],
    ['the roster failed, which the shell explains', { botsStatus: 'error', botCount: 0 }, true],
    ['Work is open instead of a chat', { chatVisible: false, conversationShown: false }, true],
    ['the bot has no thread to load', { hasThread: false, conversationShown: false }, true],
    ['the chat cannot connect', { endpointStatus: 'failed', conversationShown: false }, true],
  ])('%s', (_name, change, expected) => {
    expect(shellHasOpened({ ...opened, ...change })).toBe(expected);
  });
});
