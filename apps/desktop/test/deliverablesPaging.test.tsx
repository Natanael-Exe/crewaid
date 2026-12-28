// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES, type DeliverableView } from '@crewaid/shared';
import { ApiRequestError, type ApiClient } from '../src/renderer/api';
import type { ProjectFilter } from '../src/renderer/work/FilterMenu';
import { DeliverablesView } from '../src/renderer/work/DeliverablesView';

/**
 * The deliverables list is paged and filtered on the server, so a page can
 * arrive after the list it continues is gone. The test answers each request
 * itself, in the order it chooses.
 */

type Page = {
  readonly query: { readonly before?: string; readonly projectId?: string };
  readonly answer: (ids: readonly string[], nextCursor?: string | null) => Promise<void>;
  readonly fail: () => Promise<void>;
};

const item = (id: string) =>
  ({
    id,
    kind: 'LINK',
    title: `item ${id}`,
    summary: null,
    botId: null,
    taskId: null,
    goalId: null,
    projectId: null,
    createdAt: new Date('2026-09-23T12:00:00Z'),
    attachment: null,
    task: null,
    goal: null,
  }) as unknown as DeliverableView;

let pages: Page[];
let container: HTMLDivElement;
let root: Root;

const client = {
  request: vi.fn((route: unknown, options: { query?: Page['query'] } = {}) => {
    if (route !== API_ROUTES.deliverables.list) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      pages.push({
        query: options.query ?? {},
        answer: (ids, nextCursor = null) =>
          act(async () => resolve({ items: ids.map(item), nextCursor, total: 9 })),
        fail: () =>
          act(async () =>
            reject(new ApiRequestError({ code: 'NETWORK', message: 'No connection' })),
          ),
      });
    });
  }),
} as unknown as ApiClient;

const onHeaderActions = () => undefined;
const onOpen = () => undefined;
const BOTS: never[] = [];
const scoped = (projectId: string | null) =>
  ({
    scope: projectId === null ? { kind: 'all' } : { kind: 'project', projectId },
    projects: [],
    onScopeChange: () => undefined,
  }) as unknown as ProjectFilter;
const show = (projectFilter: ProjectFilter) =>
  act(async () =>
    root.render(
      <DeliverablesView
        client={client}
        projectFilter={projectFilter}
        revision={0}
        bots={BOTS}
        selectedId={null}
        onOpen={onOpen}
        onHeaderActions={onHeaderActions}
      />,
    ),
  );
const shown = () =>
  [...container.querySelectorAll('.crewaid-deliverable-row')].map((row) =>
    row.querySelector('.text-footnote')?.textContent?.replace('item ', ''),
  );
const loadMore = () =>
  act(async () => {
    const button = [...container.querySelectorAll('button')].find(
      (one) => one.textContent?.trim() === 'Load more',
    );
    if (button === undefined) throw new Error('no "Load more" button');
    button.click();
  });

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  pages = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('DeliverablesView paging', () => {
  it('adds the next page to the list it continues', async () => {
    await show(scoped(null));
    await pages[0]!.answer(['a', 'b'], 'b');
    await loadMore();
    expect(pages[1]!.query.before).toBe('b');
    await pages[1]!.answer(['c']);
    expect(shown()).toEqual(['a', 'b', 'c']);
  });

  it('drops a page of the last filter that arrives after the new one', async () => {
    await show(scoped(null));
    await pages[0]!.answer(['a'], 'a');
    await loadMore();
    await show(scoped('project-1'));
    await pages[2]!.answer(['p']);
    await pages[1]!.answer(['b']);
    expect(shown()).toEqual(['p']);
  });

  it('adds a page once when it was asked for twice', async () => {
    await show(scoped(null));
    await pages[0]!.answer(['a'], 'a');
    await loadMore();
    await loadMore();
    for (const page of pages.slice(1)) await page.answer(['b']);
    expect(shown()).toEqual(['a', 'b']);
  });

  it('says when a page, or a new filter, could not be read, and keeps the list', async () => {
    await show(scoped(null));
    await pages[0]!.answer(['a'], 'a');
    await loadMore();
    await pages[1]!.fail();
    expect(shown()).toEqual(['a']);
    expect(container.querySelector('[role="alert"]')?.textContent).not.toBe('');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });
});
