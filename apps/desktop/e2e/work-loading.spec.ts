import { expect, test } from '@playwright/test';
import { API_PREFIX } from '@crewaid/shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchDesktop } from './launchDesktop';
import { routeChat, routeSocket } from './stubChat';
import { startStubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload';

test('Work views show skeletons until their first results arrive', async () => {
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-work-loading-'));
  const app = await launchDesktop(profile);
  try {
    const page = await app.firstWindow();
    const response = await fetch(`${auth.baseUrl}${API_PREFIX}/onboarding/bootstrap`);
    const { bot } = (await response.json()) as { bot: unknown };
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: [bot] }));
    await page.route('**/api/v1/projects', (route) => route.fulfill({ json: [] }));
    await routeChat(page);
    await routeSocket(page);
    const saved = await page.evaluate(
      (baseUrl) =>
        (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
          orchestratorBaseUrl: baseUrl,
          orchestratorToken: 'work-loading-token',
        }),
      auth.baseUrl,
    );
    expect(saved.status).toBe('saved');
    await page.reload();

    const work = page.getByRole('navigation', { name: 'Work' });
    for (const tab of ['Tasks', 'Goals', 'Deliverables'] as const) {
      const resource = tab.toLowerCase();
      let releaseResults: () => void = () => undefined;
      const results = new Promise<void>((resolve) => {
        releaseResults = resolve;
      });
      const routePattern = `**/api/v1/${resource}*`;
      const empty = tab === 'Deliverables' ? { items: [], nextCursor: null, total: 0 } : [];
      await page.route(routePattern, async (route) => {
        await results;
        await route.fulfill({ json: empty });
      });
      try {
        await work.getByRole('tab', { name: tab, exact: true }).click();
        const view = page.getByRole('region', { name: tab, exact: true });
        const loading = view.getByRole('status', { name: `Loading ${resource}` });
        await expect(loading).toBeVisible();
        await expect(loading.locator('.skeleton').first()).toHaveCSS('animation-name', 'none');
        await expect(view.getByText(`No ${resource} yet`)).toHaveCount(0);
        if (tab === 'Tasks') {
          await expect(loading.locator('[data-slot="kanban"]')).toBeVisible();
          await view.getByRole('radio', { name: 'List', exact: true }).click();
          await expect(loading.locator('[data-slot="kanban"]')).toHaveCount(0);
          await expect(loading.locator('.skeleton').first()).toBeVisible();
        }
        releaseResults();
        await expect(loading).toHaveCount(0);
        await expect(view.getByText(`No ${resource} yet`)).toBeVisible();
      } finally {
        releaseResults();
        await page.unroute(routePattern);
      }
    }
  } finally {
    await app.close();
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});
