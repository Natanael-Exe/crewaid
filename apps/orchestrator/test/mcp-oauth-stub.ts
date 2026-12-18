import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const RUN_ID = randomUUID().slice(0, 8);

export const MCP_ORIGIN = 'https://mcp.example.test';
export const AS_ORIGIN = 'https://auth.example.test';
export const RESOURCE = `${MCP_ORIGIN}/mcp`;
export const ISSUER = `${AS_ORIGIN}/tenant`;
export const ACCESS_TOKEN = `tok_m6be03_${RUN_ID}`;
export const REFRESH_TOKEN = `ref_m6be03_${RUN_ID}`;

/** What the REFRESH grant mints. Distinct from the code exchange's token, so
 * "the renewed credential was used" cannot pass by accident, and numbered, so
 * two successive renewals are distinguishable. */
export const REFRESHED_ACCESS_TOKEN = `tok_m6be05_${RUN_ID}`;
/** What a rotating token endpoint issues in place of `REFRESH_TOKEN`. */
export const ROTATED_REFRESH_TOKEN = `ref_m6be05_${RUN_ID}`;
/** How the stub behaves for one case. Reset in `beforeEach`. */
type StubBehavior = {
  /** The challenge from the last authorize URL, as the token endpoint checks it. */
  pendingChallenge: string | undefined;
  /** What the MCP server demands as its bearer, once one has been issued. */
  bearer: string | undefined;
  /** Whether the MCP server insists on that bearer (every OAuth case does). */
  requireBearer: boolean;
  /** The `authorization` header of the last MCP request, whatever it was. */
  sawAuthorization: string | undefined;
  /** Force the token endpoint to refuse the CODE EXCHANGE, whatever was sent. */
  refuseTokenWith: number | undefined;
  /** Tools the MCP server lists, replaced per case. */
  tools: readonly unknown[];
  /** Refuse the next `tools/list` with a 502, to exercise `tools-failed`. */
  failListing: boolean;
  registrations: number;
  lastTokenForm: URLSearchParams | undefined;
  lastRegistration: Record<string, unknown> | undefined;
  holdTokenExchange: Promise<void> | undefined;
  onTokenExchangeStarted: (() => void) | undefined;

  // ── The refresh grant ────────────────────────────────────────────────────
  /** Refuse the REFRESH grant (only) with this status. */
  refuseRefreshWith: number | undefined;
  /** How many refresh grants reached the endpoint, answered or refused. */
  refreshRequests: number;
  /** How many requests reached the MCP resource, whatever they were answered. */
  mcpRequests: number;
  /**
   * The grant this endpoint last issued, which is the ONLY one a refresh may
   * present — the way a real server with rotation and reuse-detection behaves,
   * and the reason a rotated token that was not persisted is observable here
   * rather than only in the row.
   */
  expectedRefreshToken: string | undefined;
  /** Whether a refresh response rotates the refresh token (default: it does). */
  rotateRefreshToken: boolean;
  /** `expires_in` a refresh response names; `null` names no lifetime at all. */
  refreshedExpiresIn: number | null;
  /** `scope` a refresh response names; `undefined` names none (RFC 6749 §6). */
  refreshedScope: string | undefined;
  /** `expires_in` the AUTHORIZATION CODE response names. */
  codeExpiresIn: number;
  /**
   * The resource server keeps demanding the bearer it knew BEFORE the refresh:
   * "the authorization server minted a token this resource server will not
   * accept", which is the one case the retry cannot fix.
   */
  resourceStaysOnOldBearer: boolean;
};

export type StubAuthorizationServer = {
  readonly fetch: typeof fetch;
  readonly origin: string;
  close(): Promise<void>;
};

function jsonRpcResult(id: unknown, result: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } };
}

const SEARCH_TOOL = {
  name: 'search_issues',
  description: 'Search issues',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  annotations: { readOnlyHint: true },
};
const FILE_TOOL = {
  name: 'file_issue',
  description: 'File an issue',
  inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
};
const DEFAULT_TOOLS = [SEARCH_TOOL, FILE_TOOL];

export function oauthStubBehavior(): StubBehavior {
  return {
    pendingChallenge: undefined,
    bearer: undefined,
    requireBearer: true,
    sawAuthorization: undefined,
    refuseTokenWith: undefined,
    tools: DEFAULT_TOOLS,
    failListing: false,
    registrations: 0,
    lastTokenForm: undefined,
    lastRegistration: undefined,
    holdTokenExchange: undefined,
    onTokenExchangeStarted: undefined,
    refuseRefreshWith: undefined,
    refreshRequests: 0,
    mcpRequests: 0,
    expectedRefreshToken: undefined,
    rotateRefreshToken: true,
    refreshedExpiresIn: 3600,
    refreshedScope: undefined,
    codeExpiresIn: 3600,
    resourceStaysOnOldBearer: false,
  };
}

async function readBody(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function s256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

/**
 * One loopback server, three roles: the MCP resource, the authorization
 * server, and (at `/token`) the endpoint that decides whether a credential
 * ever exists. Requests reach it through `stubFetch`, which rewrites the two
 * public-looking hostnames onto this socket.
 */
export async function startOAuthStub(behavior: StubBehavior): Promise<StubAuthorizationServer> {
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const url = new URL(incoming.url ?? '/', 'http://stub');
      const body = await readBody(incoming);

      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        sendJson(response, 200, {
          resource: RESOURCE,
          authorization_servers: [ISSUER],
          scopes_supported: ['issues.read'],
        });
        return;
      }

      if (url.pathname === '/.well-known/oauth-authorization-server/tenant') {
        sendJson(response, 200, {
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          registration_endpoint: `${ISSUER}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        });
        return;
      }

      if (url.pathname === '/tenant/register') {
        behavior.registrations += 1;
        const parsed = JSON.parse(body) as Record<string, unknown>;
        behavior.lastRegistration = parsed;
        // A public client: no secret, and the redirect_uri is echoed — which
        // is what the orchestrator insists on, because a code sent anywhere
        // else never arrives.
        sendJson(response, 201, {
          client_id: `client-${behavior.registrations}`,
          redirect_uris: parsed['redirect_uris'],
          token_endpoint_auth_method: 'none',
        });
        return;
      }

      if (url.pathname === '/tenant/token') {
        const form = new URLSearchParams(body);
        behavior.lastTokenForm = form;

        // ── THE SECOND GRANT ──────────────────────────────────────────────
        // Branching on `grant_type` is what the endpoint really does, and it
        // is also what makes the wire shape falsifiable: a client that sent
        // its `code` or its `code_verifier` on a refresh never reaches the
        // PKCE check below, so only this branch can catch it.
        if (form.get('grant_type') === 'refresh_token') {
          behavior.refreshRequests += 1;

          if (behavior.refuseRefreshWith !== undefined) {
            sendJson(response, behavior.refuseRefreshWith, {
              error: 'invalid_grant',
              error_description: 'the stub refused this refresh',
            });
            return;
          }

          // ROTATION IS ENFORCED, the way a real authorization server that
          // rotates does it: anything but the grant this endpoint last issued
          // is refused, so a rotated refresh token that was not PERSISTED
          // fails the next renewal instead of quietly working forever.
          const presented = form.get('refresh_token');
          if (
            behavior.expectedRefreshToken !== undefined &&
            presented !== behavior.expectedRefreshToken
          ) {
            sendJson(response, 400, {
              error: 'invalid_grant',
              error_description: 'the presented refresh token was superseded',
            });
            return;
          }

          const fresh = `${REFRESHED_ACCESS_TOKEN}_${behavior.refreshRequests}`;
          // The resource server accepts what the authorization server last
          // issued — unless this case is about a minted token it will not take.
          if (!behavior.resourceStaysOnOldBearer) behavior.bearer = fresh;
          const rotated = `${ROTATED_REFRESH_TOKEN}_${behavior.refreshRequests}`;
          if (behavior.rotateRefreshToken) behavior.expectedRefreshToken = rotated;
          sendJson(response, 200, {
            access_token: fresh,
            ...(behavior.rotateRefreshToken ? { refresh_token: rotated } : {}),
            token_type: 'Bearer',
            ...(behavior.refreshedExpiresIn === null
              ? {}
              : { expires_in: behavior.refreshedExpiresIn }),
            ...(behavior.refreshedScope === undefined ? {} : { scope: behavior.refreshedScope }),
          });
          return;
        }

        if (behavior.refuseTokenWith !== undefined) {
          sendJson(response, behavior.refuseTokenWith, {
            error: 'invalid_grant',
            error_description: 'the stub refused this code',
          });
          return;
        }
        const challenge = behavior.pendingChallenge;
        const verifier = form.get('code_verifier') ?? '';
        if (challenge === undefined || s256(verifier) !== challenge) {
          // THE PKCE CHECK. A flow that lost its verifier, or sent a
          // challenge for a different one, fails here — as a 400 the
          // orchestrator reports as `exchange-failed`.
          sendJson(response, 400, {
            error: 'invalid_grant',
            error_description: 'PKCE verification failed',
          });
          return;
        }
        behavior.onTokenExchangeStarted?.();
        if (behavior.holdTokenExchange !== undefined) {
          await behavior.holdTokenExchange;
        }
        behavior.bearer = ACCESS_TOKEN;
        behavior.expectedRefreshToken = REFRESH_TOKEN;
        sendJson(response, 200, {
          access_token: ACCESS_TOKEN,
          refresh_token: REFRESH_TOKEN,
          token_type: 'Bearer',
          expires_in: behavior.codeExpiresIn,
          scope: 'issues.read',
        });
        return;
      }

      if (url.pathname === '/mcp') {
        const authorization = incoming.headers.authorization;
        behavior.sawAuthorization = authorization;
        behavior.mcpRequests += 1;
        if (
          behavior.requireBearer &&
          (behavior.bearer === undefined || authorization !== `Bearer ${behavior.bearer}`)
        ) {
          response.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
          });
          response.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        const message = JSON.parse(body) as {
          id?: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        if (message.id === undefined) {
          // A notification — the MCP client's `notifications/initialized`.
          // The protocol gives it no response, and answering one anyway is
          // what makes a client treat the transport as broken.
          response.writeHead(202);
          response.end();
          return;
        }
        if (behavior.failListing && message.method === 'tools/list') {
          response.writeHead(502);
          response.end('listing is broken');
          return;
        }
        if (message.method === 'server/discover') {
          // The version the client announced is the version this server
          // supports. A stub that answered with a version of its own choosing
          // makes the SDK find no overlap and fall back to the legacy
          // `initialize` handshake — which is a real protocol behaviour, and
          // not the subject of this suite.
          const meta = message.params?.['_meta'];
          const announced =
            meta !== null && typeof meta === 'object'
              ? (meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion']
              : undefined;
          if (typeof announced !== 'string') throw new Error('the client announced no version');
          sendJson(
            response,
            200,
            jsonRpcResult(message.id, {
              supportedVersions: [announced],
              capabilities: { tools: { listChanged: false } },
              _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'stub', version: '1.0.0' } },
            }),
          );
          return;
        }
        if (message.method === 'tools/list') {
          // The 2026 spec requires a cacheable result to say how long it may be cached.
          sendJson(
            response,
            200,
            jsonRpcResult(message.id, { tools: behavior.tools, ttlMs: 0, cacheScope: 'private' }),
          );
          return;
        }
        sendJson(response, 200, {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        });
        return;
      }

      response.writeHead(404);
      response.end('no');
    })().catch((error: unknown) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    fetch: (input, init) => stubFetch(`http://127.0.0.1:${port}`, input, init),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Both public hostnames the suite uses, rewritten onto the stub. */
const STUB_HOSTS = new Set(['mcp.example.test', 'auth.example.test']);

function stubFetch(
  origin: string,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const original = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  if (!STUB_HOSTS.has(original.hostname)) throw new Error('Unexpected OAuth stub host');
  return fetch(new URL(`${original.pathname}${original.search}`, origin), init);
}
