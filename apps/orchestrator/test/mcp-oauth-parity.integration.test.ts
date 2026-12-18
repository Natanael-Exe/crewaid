import { createHash } from 'node:crypto';
import {
  createMCPClientWithOAuthRedirect,
  finishMCPOAuthRedirect,
  type McpOAuthPending,
  type McpTokenSet,
  type McpTokenStore,
} from '@tanstack/ai-mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configuredOAuth, operatorClientOf } from '../src/mcp/mcp-oauth-flow.js';
import { createGuardedFetch } from '../src/providers/endpoint-guard.js';
import {
  ACCESS_TOKEN,
  ISSUER,
  RESOURCE,
  ROTATED_REFRESH_TOKEN,
  oauthStubBehavior,
  startOAuthStub,
  type StubAuthorizationServer,
} from './mcp-oauth-stub.js';

const callbackUrl = 'https://app.example.test/api/v1/mcp/oauth/callback';
const resourcePath = '/.well-known/oauth-protected-resource/mcp';
const metadataPath = '/.well-known/oauth-authorization-server/tenant';
const registrationPath = '/tenant/register';
const tokenPath = '/tenant/token';

// See docs/reviews/evidence/mcp-oauth-parity.md. Re-run on SDK upgrades.
describe.skipIf(process.env['RUN_MCP_OAUTH_PARITY'] !== '1')('OAuth redirect helper parity', () => {
  let stub: StubAuthorizationServer;
  let behavior: ReturnType<typeof oauthStubBehavior>;
  beforeEach(async () => {
    behavior = oauthStubBehavior();
    stub = await startOAuthStub(behavior);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await stub.close();
  });

  function flow(replace?: { path: string; fields: Record<string, unknown> }) {
    let tokens: McpTokenSet | undefined;
    let pending: McpOAuthPending | undefined;
    const paths: string[] = [];
    let tokenAuthorization: string | null = null;
    const tokenStore: McpTokenStore = {
      load: async () => tokens,
      save: async (value) => {
        tokens = value;
      },
      clear: async () => {
        tokens = undefined;
      },
      loadPending: async () => pending,
      savePending: async (value) => {
        pending = value;
      },
      clearPending: async () => {
        pending = undefined;
      },
    };
    const resolve = vi.fn(async (host: string) => [
      host === 'private.example.test' ? '127.0.0.1' : '93.184.216.34',
    ]);
    const fetch = createGuardedFetch(resolve, async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      paths.push(url.pathname);
      if (url.pathname === tokenPath)
        tokenAuthorization = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        ).get('authorization');
      const res = await stub.fetch(input, init);
      if (!res.ok || url.pathname !== replace?.path) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return Response.json({ ...body, ...replace.fields }, { status: res.status });
    });
    const options = { url: RESOURCE, callbackUrl, tokenStore, fetch };
    async function start() {
      const result = await createMCPClientWithOAuthRedirect(options);
      if (result.status === 'connected') {
        await result.client.close();
        throw new Error('Unexpected connection without consent');
      }
      const url = new URL(result.authorizationUrl);
      behavior.pendingChallenge = url.searchParams.get('code_challenge') ?? undefined;
      return url.searchParams;
    }
    async function finish(state: string) {
      const client = await finishMCPOAuthRedirect({
        ...options,
        callbackParams: new URLSearchParams({ code: 'stub-code', state, iss: ISSUER }),
      });
      await client.close();
    }
    async function refresh() {
      const params = await start();
      await finish(params.get('state') ?? '');
      expect(tokens?.accessToken).toBe(ACCESS_TOKEN);
      paths.length = 0;
      behavior.bearer = 'expired';
      const result = await createMCPClientWithOAuthRedirect(options);
      if (result.status === 'connected') await result.client.close();
      expect(result.status).toBe('connected');
      expect(behavior.refreshRequests).toBe(1);
    }
    return {
      start,
      finish,
      refresh,
      paths,
      resolve,
      tokenStore,
      get tokenAuthorization() {
        return tokenAuthorization;
      },
      get tokens() {
        return tokens;
      },
      get pending() {
        return pending;
      },
    };
  }

  it.each([
    [
      'resource mismatch',
      resourcePath,
      { resource: 'https://other.example.test/mcp' },
      /does not match expected/i,
    ],
    [
      'issuer mismatch',
      metadataPath,
      { issuer: 'https://other.example.test/tenant' },
      /issuer mismatch/i,
    ],
    [
      'no S256',
      metadataPath,
      { code_challenge_methods_supported: ['plain'] },
      /does not support code challenge method S256/i,
    ],
    [
      'plaintext token endpoint',
      metadataPath,
      { token_endpoint: 'http://auth.example.test/tenant/token' },
      /https|secure/i,
    ],
    [
      'public client issued a secret',
      registrationPath,
      { client_secret: 'unsolicited' },
      /secret/i,
    ],
    [
      'changed callback',
      registrationPath,
      { redirect_uris: ['https://other.example.test/callback'] },
      /redirect|callback/i,
    ],
  ] as const)('refuses %s', async (_name, path, fields, reason) => {
    const f = flow({ path, fields });
    await expect(f.start()).rejects.toMatchObject({
      cause: { message: expect.stringMatching(reason) },
    });
    expect(f.paths).toContain(path);
    expect(f.pending).toBeUndefined();
    expect(f.tokens).toBeUndefined();
  });

  it('binds consent to PKCE, state and the resource', async () => {
    const f = flow();
    const params = await f.start();
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).toBe(
      createHash('sha256').update(f.pending!.codeVerifier).digest('base64url'),
    );
    expect.soft(params.get('resource')).toBe(RESOURCE);
    expect(params.get('state')).toBeTruthy();
  });

  it('rejects a forged state before exchanging or persisting credentials', async () => {
    const f = flow();
    await f.start();
    await expect.soft(f.finish('forged')).rejects.toThrow();
    expect.soft(f.paths).not.toContain(tokenPath);
    expect(f.tokens).toBeUndefined();
  });

  it('rejects a token response without an access token', async () => {
    const f = flow({ path: tokenPath, fields: { access_token: undefined } });
    const params = await f.start();
    await expect(f.finish(params.get('state') ?? '')).rejects.toThrow(/access_token/);
    expect(f.paths).toContain(tokenPath);
    expect(f.tokens).toBeUndefined();
  });

  it('persists the rotated refresh token', async () => {
    const f = flow();
    await f.refresh();
    expect(f.tokens?.refreshToken).toBe(`${ROTATED_REFRESH_TOKEN}_1`);
    expect(f.tokens?.accessToken).toBe(behavior.bearer);
  });

  it('refreshes using stored endpoints without discovery', async () => {
    const f = flow();
    await f.refresh();
    expect(f.paths.filter((path) => path.startsWith('/.well-known/'))).toEqual([]);
  });

  it('uses the operator client instead of registering a new one', async () => {
    vi.stubEnv('GITHUB_CLIENT_ID', 'configured-id');
    vi.stubEnv('GITHUB_CLIENT_SECRET', 'configured-secret');
    const config = configuredOAuth({ slug: 'github', isPrivate: false })!;
    const client = operatorClientOf(config)!;
    const f = flow();
    // Supply an existing registration via the public pending-client store.
    await f.tokenStore.savePending?.({ codeVerifier: '', client: { ...client, issuer: ISSUER } });
    const params = await f.start();
    expect(behavior.registrations).toBe(0);
    expect(params.get('client_id')).toBe('configured-id');
    await f.finish(params.get('state') ?? '');
    const basic = 'Basic ' + Buffer.from('configured-id:configured-secret').toString('base64');
    expect(
      f.tokenAuthorization === basic ||
        (behavior.lastTokenForm?.get('client_id') === 'configured-id' &&
          behavior.lastTokenForm.get('client_secret') === 'configured-secret'),
    ).toBe(true);
  });

  it('blocks a private address reached through discovery before transport', async () => {
    const f = flow({
      path: metadataPath,
      fields: { registration_endpoint: 'https://private.example.test/register' },
    });
    await expect(f.start()).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/resolves to loopback/) },
    });
    expect(f.resolve).toHaveBeenCalledWith('private.example.test');
    expect(f.paths).not.toContain('/register');
    expect(behavior.registrations).toBe(0);
  });
});
