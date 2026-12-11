import { expect, test, type ElectronApplication } from '@playwright/test';
import type { McpServerSummary } from '@crewaid/shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CrewaidBridge } from '../src/preload.js';
import { launchDesktop } from './launchDesktop';
import { startStubAuthServer } from './stubAuthServer';

test('adds a custom OAuth server, opens the browser, and loads its tools after consent', async () => {
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-mcp-oauth-'));
  let app: ElectronApplication | undefined;
  try {
    const desktop = (app = await launchDesktop(profile));
    await desktop.evaluate(({ shell }) => {
      const state = globalThis as typeof globalThis & { mcpOpenedUrls: string[] };
      state.mcpOpenedUrls = [];
      shell.openExternal = (url) => {
        state.mcpOpenedUrls.push(url);
        return Promise.resolve();
      };
    });

    const page = await desktop.firstWindow();
    const install = {
      name: 'Acme',
      url: 'https://mcp.example.test/mcp',
      transport: 'HTTP',
      authType: 'OAUTH2',
    } as const;
    const server: McpServerSummary = {
      ...install,
      id: 'mcp_acme_e2e',
      slug: 'acme',
      category: null,
      iconUrl: null,
      access: { mode: 'SELECTED', selectedBotIds: [] },
      backend: 'DIRECT',
      isPrivate: true,
      status: 'DISCONNECTED',
      lastError: null,
      toolCount: 0,
    };
    const authorizeUrl = 'https://auth.example.test/authorize?state=mcp-state';
    const installs: unknown[] = [];
    let listed: McpServerSummary | undefined;
    let listings = 0;
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/mcp/directory', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/mcp/servers', async (route) => {
      if (route.request().method() === 'POST') {
        installs.push(route.request().postDataJSON());
        listed = server;
        await route.fulfill({ status: 201, json: server });
        return;
      }
      listings += 1;
      await route.fulfill({ json: listed === undefined ? [] : [listed] });
    });
    await page.route(`**/api/v1/mcp/servers/${server.id}/connect`, async (route) => {
      listed = { ...server, status: 'CONNECTING' };
      await route.fulfill({ json: { authorizeUrl } });
    });

    await page.evaluate(async (baseUrl) => {
      await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
        orchestratorBaseUrl: baseUrl,
        orchestratorToken: 'mcp-oauth-e2e-session',
      });
    }, auth.baseUrl);
    await page.reload();
    await page.getByRole('button', { name: 'Plugins', exact: true }).click();
    const plugins = page.getByRole('dialog', { name: 'Plugins', exact: true });
    await plugins.getByRole('button', { name: 'Add a server' }).click();
    await plugins.getByLabel('Name', { exact: true }).fill(install.name);
    await plugins.getByLabel('URL', { exact: true }).fill(install.url);
    await plugins.getByRole('radio', { name: 'Bearer token', exact: true }).click();
    const token = plugins.getByLabel('Token', { exact: true });
    await expect(token).toHaveAttribute('type', 'password');
    await token.fill('unused-token');
    await plugins.getByRole('radio', { name: 'OAuth', exact: true }).click();
    await expect(token).toHaveCount(0);
    await plugins.getByRole('button', { name: 'Add and sign in' }).click();

    await expect(plugins.getByText('Waiting for your browser…')).toBeVisible();
    expect(installs).toEqual([install]);
    expect(
      await desktop.evaluate(
        () => (globalThis as typeof globalThis & { mcpOpenedUrls: string[] }).mcpOpenedUrls,
      ),
    ).toEqual([authorizeUrl]);

    // Token exchange and tool discovery keep the server in CONNECTING until complete.
    const previousListings = listings;
    await expect.poll(() => listings).toBeGreaterThan(previousListings);
    await expect(plugins.getByText('Connecting', { exact: true })).toBeVisible();
    await expect(plugins.getByText('Waiting for your browser…')).toBeVisible();

    listed = { ...server, status: 'CONNECTED', toolCount: 2 };
    await expect(plugins.getByText(/2 tools available/)).toBeVisible();
    await expect(plugins.getByText('Waiting for your browser…')).toHaveCount(0);
  } finally {
    await app?.close();
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('clears waiting state and returns to Connect when an OAuth flow expires without completing', async () => {
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-mcp-oauth-expired-'));
  let app: ElectronApplication | undefined;
  try {
    const desktop = (app = await launchDesktop(profile));
    await desktop.evaluate(({ shell }) => {
      shell.openExternal = () => Promise.resolve();
    });

    const page = await desktop.firstWindow();
    const server: McpServerSummary = {
      id: 'mcp_acme_expired_e2e',
      name: 'Acme',
      slug: 'acme',
      category: null,
      iconUrl: null,
      access: { mode: 'SELECTED', selectedBotIds: [] },
      backend: 'DIRECT',
      transport: 'HTTP',
      url: 'https://mcp.example.test/mcp',
      isPrivate: true,
      authType: 'OAUTH2',
      status: 'DISCONNECTED',
      lastError: null,
      toolCount: 0,
    };
    const authorizeUrl = 'https://auth.example.test/authorize?state=mcp-expired';
    let listed: McpServerSummary | undefined = server;
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/mcp/directory', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/mcp/servers', (route) =>
      route.fulfill({ json: listed === undefined ? [] : [listed] }),
    );
    await page.route(`**/api/v1/mcp/servers/${server.id}/connect`, async (route) => {
      listed = { ...server, status: 'CONNECTING' };
      await route.fulfill({ json: { authorizeUrl } });
    });

    await page.evaluate(async (baseUrl) => {
      await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
        orchestratorBaseUrl: baseUrl,
        orchestratorToken: 'mcp-oauth-expired-e2e-session',
      });
    }, auth.baseUrl);
    await page.reload();
    await page.getByRole('button', { name: 'Plugins', exact: true }).click();
    const plugins = page.getByRole('dialog', { name: 'Plugins', exact: true });
    await plugins.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(plugins.getByText('Waiting for your browser…')).toBeVisible();

    listed = server;
    await expect(plugins.getByText('Waiting for your browser…')).toHaveCount(0);
    await expect(plugins.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  } finally {
    await app?.close();
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});
