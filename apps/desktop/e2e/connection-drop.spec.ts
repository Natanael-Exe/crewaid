import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchDesktop } from './launchDesktop';
import { answerCheck, chatMessage, routeChat } from './stubChat';
import { startStubAuthServer, type StubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload.js';

/** Losing the connection in the middle of work, and getting it back. */

/**
 * Never resolves, which is what a computer with no way out sees. A server on
 * this computer would not do: that one needs no internet.
 */
const ADDRESS = 'http://crewaid.invalid';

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

const said = (id: string, text: string) =>
  chatMessage({ id, text, createdAt: '2026-10-07T12:00:00Z', crewaid: { author: 'BOT' } });

/**
 * A server that can be taken away: `silent` leaves its connections open with
 * nothing coming through, as a lost Wi-Fi does, and `away` also closes them.
 */
class Server {
  link: 'up' | 'silent' | 'away' = 'up';
  readonly messages = [said('m1', 'The draft is ready.')];
  /** What reached the server, in order. */
  readonly received: string[] = [];
  private readonly sockets = new Set<{ close: () => Promise<void> }>();

  async route(page: Page): Promise<void> {
    await page.route('**/api/v1/billing', (route) => route.fulfill({ status: 404, json: {} }));
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: [BOT] }));
    for (const endpoint of ['routines', 'bot-groups', 'goals', 'tasks'])
      await page.route(`**/api/v1/${endpoint}*`, (route) => route.fulfill({ json: [] }));
    await routeChat(page);
    await page.route('**/api/v1/bots/*/chat*', async (route) => {
      if (this.link !== 'up') return route.abort('internetdisconnected');
      const request = route.request();
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as { messages: { content: string }[] };
        this.received.push(...body.messages.map((message) => message.content));
        return route.fallback();
      }
      if (new URL(request.url()).searchParams.has('runId')) return route.fallback();
      return route.fulfill({
        json: {
          messages: this.messages,
          activeRun: null,
          interrupts: null,
          page: { truncated: false },
        },
      });
    });
    await page.routeWebSocket('**/ws?*', (ws) => {
      if (this.link !== 'up') return void ws.close();
      this.sockets.add(ws);
      ws.onMessage((data) => {
        if (this.link === 'up') answerCheck(ws, data);
      });
    });
  }

  async goAway(): Promise<void> {
    this.link = 'away';
    for (const socket of this.sockets) await socket.close();
    this.sockets.clear();
  }
}

let app: ElectronApplication;
let auth: StubAuthServer;
let server: Server;
let page: Page;
let profile = '';

test.beforeEach(async () => {
  profile = await mkdtemp(path.join(tmpdir(), 'crewaid-drop-'));
  auth = await startStubAuthServer(0);
  server = new Server();
  app = await launchDesktop(profile, {
    CREWAID_EDITION: 'cloud',
    CREWAID_ORCHESTRATOR_URL: ADDRESS,
  });
  page = await app.firstWindow();
  await server.route(page);
  await network(true);
  await page.evaluate(async (orchestratorBaseUrl) => {
    await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
      orchestratorBaseUrl,
      orchestratorToken: 'drop-test-token',
    });
  }, ADDRESS);
  await page.reload();
  await expect(page.getByText('The draft is ready.', { exact: true })).toBeVisible();
  await expect(health('live')).toHaveCount(1);
  await expect(page.locator('[data-connection-status="connected"]')).toHaveCount(1);
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  await auth.close().catch(() => undefined);
  await rm(profile, { recursive: true, force: true });
});

const health = (state: string) => page.locator(`[data-connection-health="${state}"]`);

/**
 * Takes the computer's network away, or gives it back, for the window and the
 * app's main process alike. With a network, the address leads to the stub.
 */
async function network(on: boolean): Promise<void> {
  await app.evaluate(
    (_electron, { from, to }) => {
      const main = globalThis as typeof globalThis & { lookUp?: typeof fetch };
      const real = (main.lookUp ??= main.fetch);
      main.fetch = (input, init) =>
        real(to !== null && typeof input === 'string' ? input.replace(from, to) : input, init);
    },
    { from: ADDRESS, to: on ? auth.baseUrl : null },
  );
  await page.context().setOffline(!on);
}

async function say(text: string): Promise<void> {
  await page.locator('[contenteditable=true], textarea').last().click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

test('no internet: says so, keeps what was typed, and catches up when it is back', async () => {
  // Nothing closes the connection: the app has to notice by itself.
  server.link = 'silent';
  await network(false);
  await expect(health('offline')).toContainText('You’re offline');

  await say('Are you there?');
  const unsent = page.locator('[data-message-queue]');
  await expect(unsent).toContainText('Are you there?');
  await expect(unsent.locator('[data-unsent="true"]')).toHaveText('Not sent');
  await expect(page.getByPlaceholder(/sends when the turn ends/)).toHaveCount(0);
  await expect(page.getByText(/You were offline, so your message was not sent/)).toBeVisible();
  await expect(page.getByText(/orchestrator/i)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('offline.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath('offline-dark.png') });

  server.messages.push(said('m2', 'Written while you were away.'));
  server.link = 'up';
  await network(true);
  await expect(health('live')).toHaveCount(1, { timeout: 3_000 });
  await expect(page.getByText('Written while you were away.', { exact: true })).toBeVisible();
  // The person may no longer mean it, so it waits for them.
  await expect(unsent).toContainText('Are you there?');
  expect(server.received).toEqual([]);

  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(unsent).toHaveCount(0);
  expect(server.received).toEqual(['Are you there?']);
});

test('a server that is away is reconnected to, and the computer is not blamed', async () => {
  await server.goAway();
  await expect(health('reconnecting')).toContainText('Reconnecting to Crewaid');
  await expect(page.getByText('The draft is ready.', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('reconnecting.png') });

  server.messages.push(said('m2', 'Written while you were away.'));
  server.link = 'up';
  await expect(health('live')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByText('Written while you were away.', { exact: true })).toBeVisible();
});
