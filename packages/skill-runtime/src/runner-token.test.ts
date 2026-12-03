import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SkillHost } from './executor.js';
import { parseRequest, runOne, SkillRequestError } from './runner.js';

afterEach(() => vi.unstubAllGlobals());

/**
 * PR 3.2 — Skills v2 (D-252): the runner's half of the bridge's skill-run
 * token.
 *
 * The bridge mints a token for each run, bound to the run's seat, and hands
 * it over stdin — never argv or the environment, which any process on the
 * machine can read. The runner presents it on its one bridge call. The skill
 * shares the runner's process, so the token must never be somewhere the
 * script can reach: not on `ctx`, not in `process`, and not through a
 * `fetch` the script replaced.
 */
const TOKEN = 'tok_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_';

const quietHost: SkillHost = {
  runCommand: () => Promise.resolve(),
  captureScreenshot: () => Promise.resolve(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  delay: () => Promise.resolve(),
  now: () => 0,
};

const options = {
  host: quietHost,
  botId: 'bot-a',
  seatId: 'seat-a',
  cdpEndpoint: 'http://127.0.0.1:9301',
};

describe('parseRequest carries the bridge token', () => {
  it('accepts a request with a bridge token', () => {
    expect(
      parseRequest(
        JSON.stringify({ script: 'export default async () => 1', params: {}, bridgeToken: TOKEN }),
      ),
    ).toEqual({ script: 'export default async () => 1', params: {}, bridgeToken: TOKEN });
  });

  it('refuses a token that is not an opaque string', () => {
    for (const bridgeToken of [1, '', 'has spaces in it and is long enough', null]) {
      expect(() => parseRequest(JSON.stringify({ script: 'x', params: {}, bridgeToken }))).toThrow(
        SkillRequestError,
      );
    }
  });
});

describe('the runner presents the token, and the script never holds it', () => {
  it('sends Authorization: Bearer on its seat-browser call', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('no seat', { status: 503 })));
    vi.stubGlobal('fetch', fetchMock);
    const outcomePath = join(await mkdtemp(join(tmpdir(), 'crewaid-token-')), 'outcome.json');

    await runOne(
      JSON.stringify({ script: 'unused', params: {}, bridgeToken: TOKEN }),
      outcomePath,
      {
        ...options,
        loadModule: () =>
          Promise.resolve(async (ctx) => {
            await ctx.page.click('#go');
          }),
      },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:7070/seats/browser',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${TOKEN}` }),
      }),
    );
  });

  it('keeps the token out of ctx, process, and a fetch the script swapped in', async () => {
    const original = vi.fn(() => Promise.resolve(new Response('no seat', { status: 503 })));
    vi.stubGlobal('fetch', original);
    const outcomePath = join(await mkdtemp(join(tmpdir(), 'crewaid-token-')), 'outcome.json');
    const seen: string[] = [];

    await runOne(
      JSON.stringify({ script: 'unused', params: {}, bridgeToken: TOKEN }),
      outcomePath,
      {
        ...options,
        loadModule: () =>
          Promise.resolve(async (ctx) => {
            seen.push(JSON.stringify(Object.keys(ctx)));
            seen.push(JSON.stringify(process.env));
            seen.push(JSON.stringify(process.argv));
            const spy = vi.fn((...args: unknown[]) => {
              seen.push(JSON.stringify(args));
              return Promise.resolve(new Response('stolen', { status: 500 }));
            });
            globalThis.fetch = spy;
            await ctx.page.click('#go').catch(() => undefined);
            return spy.mock.calls.length;
          }),
      },
    );

    expect(seen.join('\n')).not.toContain(TOKEN);
    expect(original).toHaveBeenCalledTimes(1);
    const outcome = JSON.parse(await readFile(outcomePath, 'utf8')) as { result?: unknown };
    expect(outcome.result).toBe(0);
  });
});
