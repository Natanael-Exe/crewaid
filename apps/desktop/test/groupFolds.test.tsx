// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroup, ServerFrame, UpdateBotGroupBody } from '@crewaid/shared';
import type { BotMutation } from '../src/renderer/state/useChat';

/**
 * Folding a sidebar group. The server keeps the fold, but the click must not
 * wait for it. The socket and the server are faked: the test says when each
 * request answers.
 */

const socket = vi.hoisted(() => ({
  onFrame: undefined as undefined | ((frame: unknown) => void),
}));
const server = vi.hoisted(() => ({
  rosters: [] as Array<(bots: unknown) => void>,
  groups: [] as unknown[],
  writes: [] as Array<{ body: unknown; answer: (group: unknown) => void; fail: () => void }>,
}));

vi.mock('../src/renderer/connection/useWsConnection', () => ({
  useWsConnection: ({ onFrame }: { onFrame: (frame: unknown) => void }) => {
    socket.onFrame = onFrame;
    return {
      state: { status: 'connected', attempt: 0, retryDelayMs: null },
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
    listBots: () => new Promise((answer) => server.rosters.push(answer)),
    listGroups: async () => server.groups,
    updateGroup: (_client: unknown, _id: string, body: unknown) =>
      new Promise((answer, reject) => {
        server.writes.push({ body, answer, fail: () => reject(new Error('offline')) });
      }),
  };
});

const { useChat } = await import('../src/renderer/state/useChat');
const { useGroupFolds } = await import('../src/renderer/state/useGroupFolds');

const group = (patch: UpdateBotGroupBody = {}): BotGroup => ({
  id: 'group_1',
  userId: 'user_1',
  name: 'Research',
  instructions: '',
  sortOrder: 0,
  collapsed: true,
  createdAt: new Date('2026-10-01T00:00:00Z'),
  updatedAt: new Date('2026-10-01T00:00:00Z'),
  ...patch,
});

let container: HTMLDivElement;
let root: Root;
/** Every fold the sidebar was given to draw, without repeats. */
let drawn: boolean[];
let view: ReturnType<typeof useGroupFolds>;

function Probe() {
  const chat = useChat(null);
  view = useGroupFolds(chat.state.groups, chat.saveGroup);
  const collapsed = view.groups[0]?.collapsed;
  if (collapsed !== undefined && drawn.at(-1) !== collapsed) drawn.push(collapsed);
  return null;
}

/** Resolves once the click is drawn; `saved` is the write, which may still be out. */
const click = async (collapsed: boolean) => {
  let saved!: Promise<BotMutation<unknown>>;
  await act(async () => {
    saved = view.foldGroup('group_1', collapsed);
  });
  return { saved };
};
const settle = (work: () => void) => act(async () => work());
const rosterChanged = () =>
  settle(() =>
    socket.onFrame?.({
      type: 'bots.changed',
      payload: {},
      ts: 1,
      id: 'f1',
    } as unknown as ServerFrame),
  );

beforeEach(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server.rosters.length = 0;
  server.writes.length = 0;
  server.groups = [group()];
  drawn = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Probe />));
  await settle(() => server.rosters.forEach((answer) => answer([])));
  expect(drawn).toEqual([true]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('folding a sidebar group', () => {
  it('opens at the click, before the server answers', async () => {
    await click(false);
    expect(server.writes.map((write) => write.body)).toEqual([{ collapsed: false }]);
    expect(drawn).toEqual([true, false]);

    await settle(() => server.writes[0]!.answer(group({ collapsed: false })));
    expect(drawn).toEqual([true, false]);
  });

  it('follows quick clicks, saves the last one, and never jumps back', async () => {
    await click(false);
    await click(true);
    expect(drawn).toEqual([true, false, true]);

    // One write at a time, so the server cannot settle on the earlier click.
    expect(server.writes).toHaveLength(1);
    await settle(() => server.writes[0]!.answer(group({ collapsed: false })));
    expect(server.writes.map((write) => write.body)).toEqual([
      { collapsed: false },
      { collapsed: true },
    ]);
    await settle(() => server.writes[1]!.answer(group({ collapsed: true })));
    expect(drawn).toEqual([true, false, true]);
  });

  it('goes back and says so when the server refuses', async () => {
    const { saved } = await click(false);
    expect(drawn).toEqual([true, false]);
    await settle(() => server.writes[0]!.fail());
    expect(drawn).toEqual([true, false, true]);
    expect((await saved).ok).toBe(false);
  });

  it('keeps the rest of a group changed while its fold is being saved', async () => {
    await click(false);
    server.groups = [group({ name: 'Field research' })];
    await rosterChanged();
    await settle(() => server.rosters.forEach((answer) => answer([])));
    expect(view.groups[0]).toMatchObject({ name: 'Field research', collapsed: false });
  });

  it('is not undone by a list read before it was saved', async () => {
    // The read takes the old fold with it and is still waiting on the bots.
    await rosterChanged();
    await click(false);
    await settle(() => server.writes[0]!.answer(group({ collapsed: false })));
    await settle(() => server.rosters.forEach((answer) => answer([])));
    expect(drawn).toEqual([true, false]);
  });
});
