// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Routine } from '@crewaid/shared';
import { ApiRequestError } from '../src/renderer/api';
import { RoutinesPanel, type RoutineActions } from '../src/renderer/routines/RoutinesPanel';

/** The rail keeps one panel mounted while the person moves between bots. */

const routine = (id: string, botId: string) =>
  ({
    id,
    botId,
    name: `${botId} digest`,
    cron: '0 9 * * *',
    timezone: 'UTC',
    endsOn: null,
    prompt: 'Summarise.',
    skillId: null,
    enabled: true,
    lastRunAt: null,
    lastStatus: null,
    origin: 'OPERATOR',
    goalId: null,
  }) as unknown as Routine;

let container: HTMLDivElement;
let root: Root;
let refuse: () => Promise<void>;
const runNow = vi.fn();
const actions = {
  list: () => Promise.resolve([routine('r-ada', 'ada'), routine('r-ben', 'ben')]),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  runNow,
} as unknown as RoutineActions;

const show = (botId: string) =>
  act(async () => root.render(<RoutinesPanel botId={botId} actions={actions} />));
const alert = () => container.querySelector('[role="alert"]')?.textContent ?? null;
const press = (label: string) =>
  act(async () => {
    const button = [...container.querySelectorAll('button')].find(
      (one) => one.getAttribute('aria-label') === label || one.textContent?.trim() === label,
    );
    if (button === undefined) throw new Error(`no button "${label}"`);
    button.click();
  });

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  runNow.mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        refuse = () =>
          act(async () => reject(new ApiRequestError({ code: 'CONFLICT', message: 'Refused' })));
      }),
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('RoutinesPanel, moving between bots', () => {
  it('offers a refused action again', async () => {
    await show('ada');
    await press('Run ada digest now');
    await refuse();
    expect(alert()).toContain('Refused');
    await press('Try again');
    expect(runNow.mock.calls).toEqual([['r-ada'], ['r-ada']]);
  });

  it('does not show one bot’s refused action over the next bot', async () => {
    await show('ada');
    await press('Run ada digest now');
    await refuse();
    await show('ben');
    expect(alert()).toBeNull();
  });

  it('does not offer an action over the next bot when it is refused after the move', async () => {
    await show('ada');
    await press('Run ada digest now');
    await show('ben');
    await refuse();
    expect(alert()).toBeNull();
  });
});
