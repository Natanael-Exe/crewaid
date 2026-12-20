import { SANDBOX_JSON_MAX_BYTES, sandboxFetch } from './sandbox-fetch.js';

/**
 * Only the path and query come from Chrome. Build from the provider's URL
 * so even a relay on its default port keeps its own port, TLS and authority.
 * Setting host on Chrome's URL would leave an explicit Chrome port in place.
 */
export async function discoverCdpUrl(
  endpointUrl: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<string> {
  const response = await sandboxFetch(`${endpointUrl}/json/version`, {
    headers,
    signal,
    maxBytes: SANDBOX_JSON_MAX_BYTES,
  });
  if (!response.ok) throw new Error(`/json/version answered ${response.status}`);
  const body = response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('webSocketDebuggerUrl' in body) ||
    typeof body.webSocketDebuggerUrl !== 'string' ||
    body.webSocketDebuggerUrl.length === 0
  ) {
    throw new Error('/json/version named no webSocketDebuggerUrl');
  }
  const reported = new URL(body.webSocketDebuggerUrl);
  if (reported.protocol !== 'ws:' && reported.protocol !== 'wss:') {
    throw new Error(`/json/version named ${reported.protocol} where a WebSocket URL was expected`);
  }
  const target = new URL(endpointUrl);
  target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
  target.pathname = reported.pathname;
  target.search = reported.search;
  return target.href;
}
