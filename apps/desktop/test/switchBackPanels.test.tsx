// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotWithSandbox, ModelOption } from '@crewaid/shared';
import type { ApiClient } from '../src/renderer/api';
import {
  ModelPicker,
  type Catalog,
  type CatalogMemory,
} from '../src/renderer/components/composer/ModelPicker';
import { ScreenCard } from '../src/renderer/screen/ScreenCard';
import { useScreenStills } from '../src/renderer/screen/useScreenStills';
import { BotDeliverablesSection } from '../src/renderer/work/BotDeliverablesSection';
import { BotTasksSection } from '../src/renderer/work/BotTasksSection';

/**
 * Switching bots reads the panels around the chat again. What was already read
 * for a bot shows at once while that happens, and never under another bot.
 */

vi.mock('@novnc/novnc', () => ({
  default: class {
    viewOnly = false;
    scaleViewport = false;
    resizeSession = false;
    background = '';
    focus() {}
    disconnect() {}
    addEventListener() {}
    removeEventListener() {}
    toDataURL() {
      return `data:image/jpeg;base64,${painted}`;
    }
  },
}));
/** What the desktop on screen shows, as noVNC would export it. */
let painted = '';

let container: HTMLDivElement;
let root: Root;
const render = (node: ReactNode) => act(async () => root.render(node));

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** Requests that answer when the test says so, by the bot they ask about. */
function heldClient() {
  const waiting: Array<{ bot: string; answer: (value: unknown) => void; fail: () => void }> = [];
  const request = vi.fn(
    (_route: unknown, { query }: { query: Record<string, string> }) =>
      new Promise((answer, reject) => {
        waiting.push({
          bot: (query['assigneeBotId'] ?? query['conversationBotId'])!,
          answer,
          fail: () => reject(new Error('offline')),
        });
      }),
  );
  const take = (bot: string) => {
    const at = waiting.findIndex((entry) => entry.bot === bot);
    if (at === -1) throw new Error(`Nothing was asked for ${bot}`);
    return waiting.splice(at, 1)[0]!;
  };
  return {
    client: { request } as unknown as ApiClient,
    answer: (bot: string, value: unknown) => act(async () => take(bot).answer(value)),
    fail: (bot: string) => act(async () => take(bot).fail()),
  };
}

const text = () => container.textContent ?? '';

describe('the tasks and deliverables of a bot', () => {
  const task = (title: string) => [{ id: title, title, status: 'TODO' }];
  const file = (title: string) => ({
    items: [
      {
        id: title,
        title,
        kind: 'LINK',
        botId: 'nathan',
        publisherName: null,
        attachment: null,
        supersededById: null,
        createdAt: new Date('2026-12-16T10:00:00Z'),
      },
    ],
  });
  const sections = [
    {
      name: 'tasks',
      rows: task,
      show: (client: ApiClient, botId: string) => (
        <BotTasksSection
          client={client}
          botId={botId}
          revision={0}
          onOpenTask={() => undefined}
          onSeeAll={() => undefined}
        />
      ),
    },
    {
      name: 'deliverables',
      rows: file,
      show: (client: ApiClient, botId: string) => (
        <BotDeliverablesSection
          client={client}
          botId={botId}
          revision={0}
          onOpenDeliverable={() => undefined}
          onSeeAll={() => undefined}
        />
      ),
    },
  ];

  it.each(sections)('$name show at once on the way back, then update', async ({ show, rows }) => {
    const server = heldClient();
    await render(show(server.client, 'nathan'));
    await server.answer('nathan', rows('Launch post'));
    expect(text()).toContain('Launch post');

    // The other bot's list is not here yet, and Nathan's is not shown as its own.
    await render(show(server.client, 'jhon'));
    expect(text()).not.toContain('Launch post');
    await server.answer('jhon', rows('Send the CV'));
    expect(text()).toContain('Send the CV');

    await render(show(server.client, 'nathan'));
    expect(text()).toContain('Launch post');
    expect(text()).not.toContain('Send the CV');
    await server.answer('nathan', rows('Second post'));
    expect(text()).toContain('Second post');
    expect(text()).not.toContain('Launch post');
  });

  it.each(sections)('$name already read stay when reading again fails', async ({ show, rows }) => {
    const server = heldClient();
    await render(show(server.client, 'nathan'));
    await server.answer('nathan', rows('Launch post'));
    await render(show(server.client, 'jhon'));
    await render(show(server.client, 'nathan'));
    await server.fail('nathan');
    expect(text()).toContain('Launch post');
  });
});

describe('the model picker', () => {
  const model = (label: string): ModelOption => ({
    id: 'pm_1',
    connectionId: 'conn_1',
    connectionName: 'Work',
    kind: 'anthropic',
    upstreamModelId: 'upstream-1',
    label,
    contextWindow: 200_000,
    capabilities: { tools: true, vision: true, reasoning: false },
    available: true,
    connectionState: 'ACTIVE',
  });
  const catalog = (label: string): Catalog => ({ models: [model(label)], defaultModelId: 'pm_1' });
  const picker = (botId: string, memory: CatalogMemory, loadCatalog: () => Promise<Catalog>) => (
    // Keyed as the chat keys it: every switch mounts a new picker.
    <ModelPicker
      key={botId}
      botId={botId}
      botModelId="default"
      catalogMemory={memory}
      loadCatalog={loadCatalog}
    />
  );
  const state = () =>
    container.querySelector('[data-model-picker]')?.getAttribute('data-model-picker-state');

  it('shows the models already read when another chat opens, then the ones read now', async () => {
    const memory: CatalogMemory = { current: null };
    await render(picker('nathan', memory, () => Promise.resolve(catalog('Sonnet'))));
    expect(state()).toBe('ready');

    let answer!: (value: Catalog) => void;
    const next = new Promise<Catalog>((resolve) => {
      answer = resolve;
    });
    await render(picker('jhon', memory, () => next));
    expect(state()).toBe('ready');
    expect(text()).toContain('Sonnet');
    await act(async () => answer(catalog('Opus')));
    expect(text()).toContain('Opus');
  });

  it('keeps those models when reading again fails, and says so when there are none', async () => {
    const memory: CatalogMemory = { current: catalog('Sonnet') };
    await render(picker('nathan', memory, () => Promise.reject(new Error('offline'))));
    expect(state()).toBe('ready');
    await render(picker('jhon', { current: null }, () => Promise.reject(new Error('offline'))));
    expect(state()).toBe('error');
  });
});

describe('a bot’s screen', () => {
  const FRAME = new Uint8Array([0, 0, 0, 1]);
  const bot = (id: string, state = 'RUNNING') =>
    ({
      id,
      name: id,
      sandbox: { id: `box-${id}`, state, widthPx: 1280, heightPx: 800, lastError: null },
    }) as unknown as BotWithSandbox;
  let deliver: (bytes: Uint8Array) => void;

  function Rail({ selected, bots }: { selected: BotWithSandbox; bots: readonly BotWithSandbox[] }) {
    const stills = useScreenStills(bots);
    return (
      <ScreenCard
        bot={selected}
        stills={stills}
        expanded={false}
        onExpandedChange={() => undefined}
        watchScreen={() => () => undefined}
        sendScreenInput={() => false}
        openScreenStream={(_botId, _quality, handlers) => {
          deliver = handlers.onRfb;
          return { setQuality: () => undefined, close: () => undefined };
        }}
        wake={undefined}
        onWake={() => undefined}
        recording={undefined}
        onTeachTask={() => undefined}
        onStopRecording={() => undefined}
        onDiscardRecording={() => undefined}
        onReviewSkill={() => undefined}
        seatControl={undefined}
        controlScreen={() => undefined}
      />
    );
  }
  const show = (selected: BotWithSandbox, bots = [bot('nathan'), bot('jhon')]) =>
    render(<Rail selected={selected} bots={bots} />);
  const paint = (picture: string) =>
    act(async () => {
      painted = picture;
      deliver(FRAME);
    });
  const still = () => container.querySelector('[data-screen-still]')?.getAttribute('src') ?? null;
  const connecting = () => container.querySelector('[data-screen-loading]') !== null;

  it('shows its last picture while the display connects again, marked as connecting', async () => {
    await show(bot('nathan'));
    expect([still(), connecting()]).toEqual([null, true]);
    await paint('nathan');
    expect([still(), connecting()]).toEqual([null, false]);

    await show(bot('jhon'));
    expect([still(), connecting()]).toEqual([null, true]);

    await show(bot('nathan'));
    expect([still(), connecting()]).toEqual(['data:image/jpeg;base64,nathan', true]);
    await paint('nathan');
    expect([still(), connecting()]).toEqual([null, false]);
  });

  it('keeps no picture of a display that never showed one', async () => {
    painted = 'empty';
    await show(bot('nathan'));
    await show(bot('jhon'));
    await show(bot('nathan'));
    expect(still()).toBeNull();
  });

  it('drops the picture of a computer that stopped, on screen or not', async () => {
    await show(bot('nathan'));
    await paint('nathan');
    await show(bot('jhon'));
    await show(bot('jhon'), [bot('nathan', 'STOPPED'), bot('jhon')]);
    await show(bot('nathan'));
    expect(still()).toBeNull();

    await paint('nathan');
    await show(bot('nathan', 'STOPPED'), [bot('nathan', 'STOPPED'), bot('jhon')]);
    await show(bot('nathan'));
    expect(still()).toBeNull();
  });
});
