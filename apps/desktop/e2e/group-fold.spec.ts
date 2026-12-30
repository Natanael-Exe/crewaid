import { expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchDesktop } from './launchDesktop';
import { routeChat, routeSocket } from './stubChat';
import { startStubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload.js';

test('a folded group opens at the click, without waiting for the server', async () => {
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-group-fold-'));
  let app: ElectronApplication | undefined;
  let release = () => {};
  const saved = new Promise<void>((resolve) => {
    release = resolve;
  });
  const createdAt = '2026-10-01T12:00:00Z';
  const group = {
    id: 'group_research',
    userId: 'usr_crewaid_singleton_v1',
    name: 'Research',
    instructions: '',
    sortOrder: 0,
    collapsed: true,
    createdAt,
    updatedAt: createdAt,
  };
  try {
    app = await launchDesktop(profile);
    const page = await app.firstWindow();
    const bots = ['John', 'Mary'].map((name, index) => ({
      id: `bot_${name}`,
      userId: 'usr_crewaid_singleton_v1',
      name,
      role: 'Writer',
      avatarColor: '#2FA59A',
      avatarShape: null,
      avatarUrl: null,
      systemPrompt: '',
      modelId: 'default',
      status: 'IDLE',
      sortOrder: index,
      pinned: false,
      hiddenFromSidebar: false,
      autoReviewRules: [],
      groupId: name === 'Mary' ? group.id : null,
      sandboxId: null,
      sandbox: null,
      createdAt,
      updatedAt: createdAt,
      thread: { id: `thread_${name}`, preview: null },
    }));
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: bots }));
    for (const endpoint of ['routines', 'goals', 'tasks'])
      await page.route(`**/api/v1/${endpoint}*`, (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/groups', (route) => route.fulfill({ json: [group] }));
    const writes: unknown[] = [];
    await page.route(`**/api/v1/groups/${group.id}`, async (route) => {
      writes.push(route.request().postDataJSON());
      await saved;
      return route.fulfill({ json: { ...group, collapsed: false } });
    });
    await routeSocket(page);
    await routeChat(page);
    await page.evaluate(async (baseUrl) => {
      await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
        orchestratorBaseUrl: baseUrl,
        orchestratorToken: 'group-fold-test-token',
      });
    }, auth.baseUrl);
    await page.reload();

    const header = page.getByRole('button', { name: 'Research', exact: true });
    const member = page.getByRole('option', { name: /Mary/ });
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    await expect(member).toHaveCount(0);

    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await expect(member).toBeVisible();
    await expect.poll(() => writes).toEqual([{ collapsed: false }]);

    const answered = page.waitForResponse(`**/api/v1/groups/${group.id}`);
    release();
    await answered;
    await expect(member).toBeVisible();
  } finally {
    release();
    await app?.close().catch(() => undefined);
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});
