import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchDesktop } from './launchDesktop';
import { chatMessage, routeChat, routeSocket } from './stubChat';
import { startStubAuthServer, type StubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload.js';

const BOT = {
  id: 'bot_John',
  userId: 'usr_crewaid_singleton_v1',
  name: 'John',
  role: 'Writer',
  avatarColor: '#2FA59A',
  avatarShape: null,
  avatarUrl: null,
  systemPrompt: '',
  modelId: 'default',
  status: 'IDLE',
  sortOrder: 0,
  pinned: false,
  hiddenFromSidebar: false,
  autoReviewRules: [],
  sandboxId: null,
  sandbox: null,
  createdAt: '2026-10-01T12:00:00Z',
  updatedAt: '2026-10-01T12:00:00Z',
  thread: { id: 'thread_John', preview: null },
};

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every answer startup waits for, each slow enough to have shown its own loading state. */
async function routeSlowStartup(page: Page, delayMs: number): Promise<void> {
  // `GET /billing` is 404 on a server that does not bill, which opens the plan gate.
  await page.route('**/api/v1/billing', async (route) => {
    await later(delayMs);
    await route.fulfill({ status: 404, json: {} });
  });
  await page.route('**/api/v1/bots', async (route) => {
    await later(delayMs);
    await route.fulfill({ json: [BOT] });
  });
  for (const endpoint of ['routines', 'bot-groups', 'goals', 'tasks'])
    await page.route(`**/api/v1/${endpoint}*`, (route) => route.fulfill({ json: [] }));
  await routeSocket(page);
  await routeChat(page);
  await page.route('**/api/v1/bots/*/chat*', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET' || url.searchParams.has('runId'))
      return route.fallback();
    await later(delayMs);
    return route.fulfill({
      json: {
        messages: [
          chatMessage({
            id: 'message_John',
            text: 'The draft is ready.',
            createdAt: '2026-10-07T12:00:00Z',
            crewaid: { author: 'BOT' },
          }),
        ],
        activeRun: null,
        interrupts: null,
        page: { truncated: false },
      },
    });
  });
}

/** Note each time the launch screen opens or closes, from before the app's first paint. */
async function recordLaunchScreen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { launchScreenStates: seen });
    new MutationObserver(() => {
      const open = document.querySelector('.crewaid-launch')?.getAttribute('data-open');
      if (typeof open === 'string' && seen.at(-1) !== open) seen.push(open);
    }).observe(document, { attributes: true, childList: true, subtree: true });
  });
}

const launchScreenStates = (page: Page) =>
  page.evaluate(() => (window as unknown as { launchScreenStates: string[] }).launchScreenStates);

async function signIn(page: Page, baseUrl: string): Promise<void> {
  await page.evaluate(async (orchestratorBaseUrl) => {
    await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
      orchestratorBaseUrl,
      orchestratorToken: 'launch-test-token',
    });
  }, baseUrl);
}

let app: ElectronApplication | undefined;
let server: StubAuthServer | undefined;
let profile = '';

test.beforeEach(async () => {
  profile = await mkdtemp(path.join(tmpdir(), 'crewaid-launch-'));
});

test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  await server?.close().catch(() => undefined);
  app = undefined;
  server = undefined;
  await rm(profile, { recursive: true, force: true });
});

test('one screen covers every startup check, and opens on a finished conversation', async () => {
  server = await startStubAuthServer(0);
  app = await launchDesktop(profile, {
    CREWAID_EDITION: 'cloud',
    CREWAID_ORCHESTRATOR_URL: server.baseUrl,
  });
  const page = await app.firstWindow();
  await routeSlowStartup(page, 500);
  await recordLaunchScreen(page);
  await signIn(page, server.baseUrl);
  await page.reload();

  const launch = page.locator('.crewaid-launch');
  await expect(launch).toHaveAttribute('data-open', 'true');
  await page.screenshot({ path: test.info().outputPath('launch-screen.png') });

  await expect(launch).toHaveAttribute('data-open', 'false');
  // Already there when the screen opens: nothing behind it is still loading.
  expect(await page.getByText('Loading conversation…', { exact: true }).count()).toBe(0);
  await expect(page.getByText('The draft is ready.', { exact: true })).toBeVisible();
  await expect(launch).toBeHidden();
  await page.screenshot({ path: test.info().outputPath('shell.png') });
  expect(await launchScreenStates(page)).toEqual(['true', 'false']);
});

test('a server that is away says so, and the app comes back without a click', async () => {
  server = await startStubAuthServer(0);
  const { baseUrl } = server;
  app = await launchDesktop(profile, {
    CREWAID_EDITION: 'cloud',
    CREWAID_ORCHESTRATOR_URL: baseUrl,
  });
  const page = await app.firstWindow();
  await routeSlowStartup(page, 0);
  await signIn(page, baseUrl);
  await server.close();
  await page.reload();

  const problem = page.getByRole('heading', { name: 'We’re having trouble connecting' });
  await expect(problem).toBeVisible();
  await expect(page.getByText(/close and reopen the app/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeEnabled();
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath('trouble.png') });

  server = await startStubAuthServer(Number(new URL(baseUrl).port));
  await expect(page.getByText('The draft is ready.', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(problem).toHaveCount(0);
});

test('a computer that cannot look anything up is told it is offline', async () => {
  // `.invalid` never resolves, which is what a computer with no way out sees.
  const baseUrl = 'http://crewaid.invalid';
  app = await launchDesktop(profile, {
    CREWAID_EDITION: 'cloud',
    CREWAID_ORCHESTRATOR_URL: baseUrl,
  });
  const page = await app.firstWindow();
  await signIn(page, baseUrl);
  await page.reload();

  await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible();
  await expect(page.getByText(/orchestrator/i)).toHaveCount(0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath('offline.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath('offline-dark.png') });
});
