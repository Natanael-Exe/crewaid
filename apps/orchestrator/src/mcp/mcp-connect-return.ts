import { parseCookies } from 'better-auth/cookies';
import { API_PREFIX, AUTH_BASE_PATH } from '@crewaid/shared';

/**
 * How a browser's half-finished connection survives the trip to sign in.
 *
 * A provider redirects the browser here with a one-time code. If that browser
 * is signed in to nobody, the code cannot be used yet, and it must not travel
 * through the sign-in page either: a magic link would put it in an email. So
 * the callback leaves it in a cookie only this server's MCP routes can read,
 * and `GET /mcp/connect/finish` picks it up once there is a session.
 *
 * The cookie grants nothing. It holds what was already in the browser's own
 * address bar, and finishing still needs the owner's session.
 */

const COOKIE_NAME = 'crewaid.connect-return';
/** The life of a connection attempt; a return any later could only find it expired. */
const MAX_AGE_SECONDS = 600;
/** Browsers silently drop a cookie whose name and value pass 4096 bytes. */
const MAX_COOKIE_BYTES = 4096;

/** The sign-in page, told that a browser is finishing a connection. */
export const CONNECT_SIGN_IN_URL = `${AUTH_BASE_PATH}/electron/sign-in?continue=connect`;

/** Which half of the redirect each kind needs again. Nothing else is kept. */
const PARAMETERS = { oauth: ['state', 'code'], composio: ['session_uri'] } as const;

export type ConnectReturnKind = keyof typeof PARAMETERS;
export type ConnectReturn = {
  readonly kind: ConnectReturnKind;
  readonly query: Record<string, unknown>;
};

/** The `Set-Cookie` line that keeps this redirect, or `undefined` when it cannot be kept. */
export function keepConnectReturn({ kind, query }: ConnectReturn): string | undefined {
  const kept = new URLSearchParams({ kind });
  for (const name of PARAMETERS[kind]) {
    const value = query[name];
    if (typeof value === 'string') kept.set(name, value);
  }
  const value = encodeURIComponent(kept.toString());
  if (COOKIE_NAME.length + value.length + 1 > MAX_COOKIE_BYTES) return undefined;
  return cookieLine(value, MAX_AGE_SECONDS);
}

export function readConnectReturn(cookieHeader: string | undefined): ConnectReturn | undefined {
  const kept = new URLSearchParams(parseCookies(cookieHeader ?? '').get(COOKIE_NAME));
  const kind = kept.get('kind');
  if (kind !== 'oauth' && kind !== 'composio') return undefined;
  return { kind, query: Object.fromEntries(kept) };
}

export function clearConnectReturn(): string {
  return cookieLine('', 0);
}

function cookieLine(value: string, maxAge: number): string {
  // Lax, because the page it is read from may be reached by a link in an email.
  const secure = process.env['BETTER_AUTH_URL']?.startsWith('https://') === true ? '; Secure' : '';
  return (
    `${COOKIE_NAME}=${value}; Path=${API_PREFIX}/mcp; HttpOnly; SameSite=Lax; ` +
    `Max-Age=${maxAge}${secure}`
  );
}
