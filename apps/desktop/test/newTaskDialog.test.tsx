// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES, type BotWithSandbox } from '@crewaid/shared';
import type { ApiClient } from '../src/renderer/api';
import { NewTaskDialog, type NewTaskDefaults } from '../src/renderer/work/NewTaskDialog';

/** The dialog stays open over a board that keeps re-rendering behind it. */

const BOT = { id: 'bot-ada', name: 'Ada', avatarColor: '#8B6F47' } as unknown as BotWithSandbox;
const ASSIGNED = { projectId: null, assigneeBotId: BOT.id };

let container: HTMLDivElement;
let root: Root;
const request = vi.fn();
const onCreated = vi.fn();
const onOpenChange = vi.fn();
const client = { request } as unknown as ApiClient;

const show = (defaults: NewTaskDefaults, isOpen = true) =>
  act(async () =>
    root.render(
      <NewTaskDialog
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        client={client}
        bots={[BOT]}
        projects={[]}
        goals={[]}
        defaults={defaults}
        onCreated={onCreated}
      />,
    ),
  );
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const type = (id: string, value: string) =>
  act(async () => {
    const input = field(id);
    const proto = id === 'task-brief' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const press = (name: string) =>
  act(async () => {
    const button = [...document.querySelectorAll('button')].find(
      (one) => one.textContent?.trim() === name,
    );
    if (button === undefined) throw new Error(`no button "${name}"`);
    button.click();
  });
const sent = (route: unknown) => request.mock.calls.filter(([one]) => one === route);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('NewTaskDialog', () => {
  it('keeps what was typed when the board behind it renders again', async () => {
    await show({ projectId: null });
    await type('task-title', 'Write the report');
    await show({ projectId: null });
    expect(field('task-title').value).toBe('Write the report');
  });

  it('starts empty, or with its defaults, each time it opens', async () => {
    await show({ projectId: null });
    await type('task-title', 'Abandoned');
    await show({ projectId: null }, false);
    await show({ projectId: null, title: 'From a message', brief: 'All of it' });
    expect(field('task-title').value).toBe('From a message');
    expect(field('task-brief').value).toBe('All of it');
  });

  it('starts the task it already added when the first start fails', async () => {
    const starts = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ started: true });
    request.mockImplementation(async (route: unknown) => {
      if (route === API_ROUTES.tasks.create) return { task: { id: 'task-1' }, series: null };
      if (route === API_ROUTES.tasks.start) return starts();
      return { id: 'task-1' };
    });
    await show(ASSIGNED);
    await type('task-title', 'Write the report');
    await press('Add & start');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();

    // What is changed before the second press still counts.
    await type('task-title', 'Write the short report');
    await press('Add & start');
    expect(sent(API_ROUTES.tasks.create)).toHaveLength(1);
    expect(sent(API_ROUTES.tasks.update)[0]?.[1]).toMatchObject({
      params: { id: 'task-1' },
      body: { title: 'Write the short report' },
    });
    const keys = sent(API_ROUTES.tasks.start).map(([, options]) => options.idempotencyKey);
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('task-1');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
