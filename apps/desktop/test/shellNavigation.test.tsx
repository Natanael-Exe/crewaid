// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliverableView } from '@crewaid/shared';
import type { ApiClient } from '../src/renderer/api';
import { useShellNavigation } from '../src/renderer/state/useShellNavigation';

/**
 * The right rail shows one Work record at a time, over the record it was
 * opened from. These drive the real hook through the moves that used to leave
 * an earlier record, or an earlier page's filter, behind.
 */

type Navigation = ReturnType<typeof useShellNavigation>;

const deliverable = (id: string) => ({ id, title: id }) as unknown as DeliverableView;
const target = (id: string) =>
  ({ kind: 'deliverable', id, botId: 'bot_1', taskId: null, goalId: null }) as const;

let container: HTMLDivElement;
let root: Root;
let nav: Navigation;
/** The server's answers to `GET /deliverables/:id`, finished by the test. */
let requests: Array<{ readonly id: string; readonly answer: (found: DeliverableView) => void }>;

beforeEach(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  requests = [];
  const client = {
    request: vi.fn((_route: unknown, options: { params?: { id?: string } }) => {
      const id = options.params?.id;
      // The list never holds the record: it is older than one page reaches.
      if (id === undefined) return Promise.resolve({ items: [], nextCursor: null });
      return new Promise((answer) => requests.push({ id, answer }));
    }),
  } as unknown as ApiClient;
  function Probe() {
    nav = useShellNavigation({ userId: 'u1', client, welcoming: false });
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Probe />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const go = (move: () => void) => act(async () => move());
const shown = () => ({
  task: nav.selectedTaskId,
  goal: nav.selectedGoalId,
  deliverable: nav.selectedDeliverable?.id ?? null,
});
const NOTHING = { task: null, goal: null, deliverable: null };

describe('the open Work record', () => {
  it('shows a goal chosen from search, not the deliverable that was open', async () => {
    await go(() => nav.openDeliverable(deliverable('d1')));
    await go(() => nav.goTo({ kind: 'goal', id: 'g1' }));
    expect(shown()).toEqual({ ...NOTHING, goal: 'g1' });
  });

  it('shows a goal chosen on the goals page, not the deliverable that was open', async () => {
    await go(() => nav.openDeliverable(deliverable('d1')));
    await go(() => nav.openGoal('g1'));
    expect(shown()).toEqual({ ...NOTHING, goal: 'g1' });
  });

  it('starts clean when the tasks page is opened from a bot', async () => {
    await go(() => nav.openDeliverable(deliverable('d1')));
    await go(() => nav.seeAllBotTasks('bot_1'));
    expect(shown()).toEqual(NOTHING);
    expect(nav.workDetailOpen).toBe(false);
  });

  it('goes back to the goal or deliverable a task was opened from', async () => {
    await go(() => nav.goTo({ kind: 'goal', id: 'g1' }));
    await go(() => nav.openTask('t1'));
    expect(shown()).toEqual({ ...NOTHING, goal: 'g1', task: 't1' });
    await go(() => nav.selectTask(null));
    expect(shown()).toEqual({ ...NOTHING, goal: 'g1' });

    await go(() => nav.openDeliverable(deliverable('d1')));
    await go(() => nav.openTask('t2'));
    await go(() => nav.selectTask(null));
    expect(shown()).toEqual({ ...NOTHING, goal: 'g1', deliverable: 'd1' });
    await go(() => nav.closeDeliverable());
    expect(shown()).toEqual({ ...NOTHING, goal: 'g1' });
    await go(() => nav.closeGoal());
    expect(shown()).toEqual(NOTHING);
  });
});

describe('a page filtered to one bot', () => {
  it('loses the filter when search goes to a task or a project', async () => {
    for (const next of [
      { kind: 'task', id: 't1' },
      { kind: 'project', id: 'p1' },
    ] as const) {
      await go(() => nav.seeAllBotTasks('bot_1'));
      expect(nav.workView).toBe('tasks');
      expect(nav.tasksBotFilter).toBe('bot_1');
      await go(() => nav.goTo(next));
      expect(nav.workView).toBe('tasks');
      expect(nav.tasksBotFilter).toBeNull();
    }
  });

  it('loses the filter when search goes to a deliverable', async () => {
    await go(() => nav.seeAllBotDeliverables('bot_1'));
    expect(nav.deliverablesBotFilter).toBe('bot_1');
    await go(() => nav.goTo(target('d1')));
    expect(nav.workView).toBe('deliverables');
    expect(nav.deliverablesBotFilter).toBeNull();
  });

  it('keeps the filter when a record is opened on the page itself', async () => {
    await go(() => nav.seeAllBotDeliverables('bot_1'));
    await go(() => nav.openDeliverable(deliverable('d1'), true));
    expect(nav.deliverablesBotFilter).toBe('bot_1');
    expect(nav.selectedDeliverable?.id).toBe('d1');
  });
});

describe('a deliverable chosen from search', () => {
  it('opens however old it is', async () => {
    await go(() => nav.goTo(target('d_old')));
    expect(requests.map(({ id }) => id)).toEqual(['d_old']);
    await go(() => requests[0]!.answer(deliverable('d_old')));
    expect(shown()).toEqual({ ...NOTHING, deliverable: 'd_old' });
  });

  it.each([
    ['opened another record', () => nav.openTask('t1'), { ...NOTHING, task: 't1' }],
    ['closed the rail', () => nav.closeWorkDetail(), NOTHING],
    ['gone to another page', () => nav.openWorkView('tasks'), NOTHING],
    ['gone to a bot', () => nav.selectBot('bot_2'), NOTHING],
  ])('is ignored when it arrives after the user has %s', async (_name, move, expected) => {
    await go(() => nav.goTo(target('d1')));
    await go(move);
    await go(() => requests[0]!.answer(deliverable('d1')));
    expect(shown()).toEqual(expected);
  });

  it('is the last one asked for, whichever answers first', async () => {
    await go(() => nav.goTo(target('d1')));
    await go(() => nav.goTo(target('d2')));
    await go(() => requests[1]!.answer(deliverable('d2')));
    await go(() => requests[0]!.answer(deliverable('d1')));
    expect(nav.selectedDeliverable?.id).toBe('d2');
  });
});
