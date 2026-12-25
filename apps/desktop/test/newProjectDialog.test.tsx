// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectWithCounts } from '@crewaid/shared';
import type { ApiClient } from '../src/renderer/api';
import { NewProjectDialog } from '../src/renderer/work/ProjectDialogs';
import { PROJECT_COLORS } from '../src/renderer/work/workState';

let container: HTMLDivElement;
let root: Root;

const project = (index: number) =>
  ({ id: `p${index}`, name: `P${index}`, color: PROJECT_COLORS[index] }) as ProjectWithCounts;
const show = (projects: readonly ProjectWithCounts[], isOpen = true) =>
  act(async () =>
    root.render(
      <NewProjectDialog
        isOpen={isOpen}
        onOpenChange={vi.fn()}
        client={{} as ApiClient}
        projects={projects}
        onCreated={vi.fn()}
      />,
    ),
  );
const name = () => document.getElementById('project-name') as HTMLInputElement;
const color = () => document.querySelector('[aria-checked="true"]')?.getAttribute('aria-label');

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

it('keeps the name being typed when the projects are fetched again', async () => {
  await show([project(0)], false);
  await show([project(0)]);
  const offered = color();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      name(),
      'Launch',
    );
    name().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await show([project(0), project(1)]);
  expect(name().value).toBe('Launch');
  expect(color()).toBe(offered);

  // The next opening starts over, with a colour no project has yet.
  await show([project(0), project(1)], false);
  await show([project(0), project(1)]);
  expect(name().value).toBe('');
  expect(color()).toBe(PROJECT_COLORS[2]);
});
