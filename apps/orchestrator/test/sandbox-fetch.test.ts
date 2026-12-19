import { describe, expect, it, vi } from 'vitest';

import {
  SANDBOX_JSON_MAX_BYTES,
  SandboxResponseError,
  sandboxFetch,
} from '../src/sandbox/sandbox-fetch.js';

describe('sandboxFetch', () => {
  it('refuses a redirect instead of following it, and never contacts the target', async () => {
    const calls: string[] = [];
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      expect(init?.redirect).toBe('manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/' },
      });
    }) as typeof fetch;

    await expect(
      sandboxFetch(
        'http://box:7070/seats',
        {
          signal: AbortSignal.timeout(1000),
          maxBytes: 10,
          headers: { 'x-relay-auth': 't' },
        },
        impl,
      ),
    ).rejects.toMatchObject({ code: 'REDIRECT_REFUSED' });

    expect(calls).toEqual(['http://box:7070/seats']);
  });

  it('stops reading at the cap, on an error status too, and cancels the stream', async () => {
    const cancel = vi.fn();
    const chunk = new Uint8Array(64 * 1024).fill(0x41);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel,
    });
    const impl = (async () => new Response(stream, { status: 500 })) as typeof fetch;

    const err = await sandboxFetch(
      'http://box:7070/err',
      { signal: AbortSignal.timeout(1000), maxBytes: 128 * 1024 },
      impl,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SandboxResponseError);
    expect((err as SandboxResponseError).code).toBe('BODY_TOO_LARGE');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('reads a body up to exactly the cap', async () => {
    const body = '0123456789';
    const impl = (async () => new Response(body, { status: 200 })) as typeof fetch;

    const res = await sandboxFetch(
      'http://box:7070/exact',
      { signal: AbortSignal.timeout(1000), maxBytes: 10 },
      impl,
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body.byteLength).toBe(10);
    expect(res.text()).toBe(body);
    expect(SANDBOX_JSON_MAX_BYTES).toBe(1024 * 1024);
  });

  it('answers json() as undefined for a non-JSON body', async () => {
    const impl = (async () => new Response('nope', { status: 200 })) as typeof fetch;

    const res = await sandboxFetch(
      'http://box:7070/text',
      { signal: AbortSignal.timeout(1000), maxBytes: 1024 },
      impl,
    );

    expect(res.json()).toBeUndefined();
  });
});
