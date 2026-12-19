/**
 * Bounded, redirect-refusing HTTP client for requests sent to a sandbox
 * container (bridge control endpoints, CDP discovery, and screenshots).
 *
 * The sandbox is the untrusted side of these connections: following a 3xx
 * would let a compromised sandbox pivot the orchestrator toward cloud
 * metadata or internal services and replay relay credentials, and reading a
 * response with `.text()` / `.json()` / `.arrayBuffer()` without a byte cap
 * would let it exhaust orchestrator memory before the caller inspects the
 * status.
 */

export const SANDBOX_JSON_MAX_BYTES = 1024 * 1024;

export type SandboxResponseErrorCode = 'REDIRECT_REFUSED' | 'BODY_TOO_LARGE';

export class SandboxResponseError extends Error {
  readonly code: SandboxResponseErrorCode;

  constructor(code: SandboxResponseErrorCode, message: string) {
    super(message);
    this.name = 'SandboxResponseError';
    this.code = code;
  }
}

export interface SandboxFetchOptions {
  readonly method?: 'GET' | 'POST' | 'DELETE';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
}

export interface SandboxResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly body: Buffer;
  text(): string;
  /** `undefined` when the body is not JSON. */
  json(): unknown;
}

export async function sandboxFetch(
  url: string | URL,
  options: SandboxFetchOptions,
  fetchImpl?: typeof fetch,
): Promise<SandboxResponse> {
  // Looked up at call time so test suites that stub global `fetch` intercept
  // sandbox requests without needing a separate injection seam.
  const impl = fetchImpl ?? fetch;

  const init: RequestInit = {
    redirect: 'manual',
    signal: options.signal,
  };
  if (options.method !== undefined) init.method = options.method;
  if (options.headers !== undefined) init.headers = { ...options.headers };
  if (options.body !== undefined) init.body = options.body;

  const response = await impl(url, init);

  if (
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new SandboxResponseError(
      'REDIRECT_REFUSED',
      `sandbox refused redirect (HTTP ${response.status})`,
    );
  }

  const body = await readCappedBody(response, options.maxBytes);

  return {
    status: response.status,
    ok: response.ok,
    body,
    text(): string {
      return body.toString('utf8');
    },
    json(): unknown {
      try {
        return JSON.parse(body.toString('utf8')) as unknown;
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Streams a response body up to `maxBytes` and cancels the underlying stream
 * as soon as one byte past the cap arrives. `content-length` is a claim from
 * the sandbox, not a bound on what it sends, so the running byte total is what
 * enforces the limit.
 */
async function readCappedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const stream = response.body;
  if (stream === null) return Buffer.alloc(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  // Annotated because `Response['body']` reaches here untyped under
  // @types/node, and an `any` chunk would silently defeat the size accounting.
  const reader: ReadableStreamDefaultReader<Uint8Array> = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new SandboxResponseError(
          'BODY_TOO_LARGE',
          `sandbox response exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}
