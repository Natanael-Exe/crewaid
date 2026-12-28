// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES } from '@crewaid/shared';
import { ApiRequestError, type ApiClient } from '../src/renderer/api';
import { useBotWorkflows } from '../src/renderer/state/useBotWorkflows';

/**
 * The workflows over the open conversation, and the two buttons on them. The
 * person can move to another bot while a request is out, so every answer is
 * finished by the test, in the order it chooses.
 */

type Pending = {
  readonly route: unknown;
  readonly botId: string | undefined;
  readonly answer: (value: unknown) => Promise<void>;
  readonly fail: (error: Error) => Promise<void>;
};

const chain = (chainId: string) => ({ chainId });
let sent: Pending[];
let container: HTMLDivElement;
let root: Root;
let workflows: ReturnType<typeof useBotWorkflows>;

const client = {
  request: vi.fn(
    (route: unknown, options: { params?: { id?: string } }) =>
      new Promise((resolve, reject) => {
        sent.push({
          route,
          botId: options.params?.id,
          answer: (value) => act(async () => resolve(value)),
          fail: (error) => act(async () => reject(error)),
        });
      }),
  ),
} as unknown as ApiClient;

function Probe({ botId }: { readonly botId: string | null }) {
  workflows = useBotWorkflows(client, botId, '');
  return null;
}
const show = (botId: string | null) => act(async () => root.render(<Probe botId={botId} />));
const lists = (botId: string) =>
  sent.filter((one) => one.route === API_ROUTES.bots.workflows && one.botId === botId);
const shown = () => workflows.chains.map(({ chainId }) => chainId);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sent = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('useBotWorkflows', () => {
  it('shows nothing of the last bot while the next one’s workflows load', async () => {
    await show('ada');
    await lists('ada')[0]!.answer({ chains: [chain('a')] });
    expect(shown()).toEqual(['a']);
    await show('ben');
    expect(shown()).toEqual([]);
    await lists('ben')[0]!.answer({ chains: [chain('b')] });
    expect(shown()).toEqual(['b']);
    await show(null);
    expect(shown()).toEqual([]);
  });

  it('keeps a stopped workflow’s refresh with the bot it was for', async () => {
    await show('ada');
    await lists('ada')[0]!.answer({ chains: [chain('a')] });
    let stopping!: ReturnType<typeof workflows.stop>;
    await act(async () => {
      stopping = workflows.stop('a');
    });
    expect(workflows.busyChainId).toBe('a');

    await show('ben');
    await lists('ben')[0]!.answer({ chains: [chain('b')] });
    await sent.find((one) => one.route === API_ROUTES.bots.stopWorkflow)!.answer({});
    expect(await stopping).toMatchObject({ ok: true });
    await lists('ada')
      .at(-1)!
      .answer({ chains: [chain('late')] });

    expect(shown()).toEqual(['b']);
    expect(workflows.busyChainId).toBeNull();
  });

  it('says why a workflow could not be stopped, and lets it be tried again', async () => {
    await show('ada');
    await lists('ada')[0]!.answer({ chains: [chain('a')] });
    let stopping!: ReturnType<typeof workflows.stop>;
    await act(async () => {
      stopping = workflows.stop('a');
    });
    const failure = { code: 'NETWORK', message: 'offline', retryable: true } as const;
    await sent
      .find((one) => one.route === API_ROUTES.bots.stopWorkflow)!
      .fail(new ApiRequestError(failure as never));

    expect(await stopping).toMatchObject({ ok: false, failure: { code: 'NETWORK' } });
    expect(workflows.busyChainId).toBeNull();
    expect(shown()).toEqual(['a']);
  });
});
