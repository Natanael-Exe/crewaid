import { afterEach, describe, expect, it, vi } from 'vitest';
import { environmentProblems } from '../src/config/environment.js';
import { ExaWebSearchEngine, readExaApiBaseUrl } from '../src/web-search/exa-web-search.engine.js';
import { WebSearchRequestError } from '../src/web-search/web-search-engine.js';

const TEST_API_KEY = 'exa_live_secret_key_do_not_leak_987654';
const RAW_SECRET_BODY = 'upstream secret trace: internal_token_xyz_12345';

type FetchCall = {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly body: Record<string, unknown>;
};

function mockFetchReturning(responseFactory: () => Promise<Response> | Response): {
  fetchImpl: typeof globalThis.fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ url, init, body: parsedBody });
      return responseFactory();
    },
  );
  return { fetchImpl, calls };
}

describe('ExaWebSearchEngine', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends a general auto search using 2026 Exa schema and reads costDollars.total', async () => {
    const { fetchImpl, calls } = mockFetchReturning(() =>
      Response.json({
        results: [
          {
            title: 'TypeScript 5.9 Release Notes',
            url: 'https://www.typescriptlang.org/docs/release-notes/',
            publishedDate: '2026-10-01T00:00:00.000Z',
            author: 'TS Team',
            favicon: 'https://www.typescriptlang.org/favicon.ico',
            highlights: ['Strict optional property checks.'],
          },
          {
            title: 'No date article',
            url: 'https://example.com/no-date',
            highlights: ['Plain excerpt.'],
          },
          {
            title: 'Malicious link',
            url: 'javascript:alert(1)',
            highlights: ['Should be dropped.'],
          },
        ],
        costDollars: { total: 0.007 },
      }),
    );

    const engine = new ExaWebSearchEngine({ fetchImpl });
    const result = await engine.search(TEST_API_KEY, {
      query: 'TypeScript 5.9 release',
      topic: undefined,
      depth: 'auto',
      numResults: undefined,
      publishedAfter: undefined,
      publishedBefore: undefined,
      includeDomains: undefined,
      excludeDomains: undefined,
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe('https://api.exa.ai/search');
    expect(call?.init?.method).toBe('POST');
    expect(call?.init?.redirect).toBe('error');
    expect(new Headers(call?.init?.headers).get('x-api-key')).toBe(TEST_API_KEY);
    expect(new Headers(call?.init?.headers).get('content-type')).toBe('application/json');

    expect(call?.body).toEqual({
      query: 'TypeScript 5.9 release',
      type: 'auto',
      numResults: 5,
      contents: {
        highlights: { maxCharacters: 1200 },
      },
    });
    expect('category' in (call?.body ?? {})).toBe(false);
    expect('useAutoprompt' in (call?.body ?? {})).toBe(false);
    expect('livecrawl' in (call?.body ?? {})).toBe(false);
    expect('maxAgeHours' in (call?.body ?? {})).toBe(false);
    expect(
      'maxAgeHours' in ((call?.body['contents'] as Record<string, unknown> | undefined) ?? {}),
    ).toBe(false);

    expect(result.query).toBe('TypeScript 5.9 release');
    expect(result.costMicroUsd).toBe(7_000);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toEqual({
      title: 'TypeScript 5.9 Release Notes',
      url: 'https://www.typescriptlang.org/docs/release-notes/',
      domain: 'typescriptlang.org',
      publishedDate: '2026-10-01T00:00:00.000Z',
      author: 'TS Team',
      favicon: 'https://www.typescriptlang.org/favicon.ico',
      highlights: ['Strict optional property checks.'],
    });
    expect(result.results[1]).toEqual({
      title: 'No date article',
      url: 'https://example.com/no-date',
      domain: 'example.com',
      highlights: ['Plain excerpt.'],
    });
    expect('publishedDate' in (result.results[1] ?? {})).toBe(false);
    expect(result.sources).toEqual([
      {
        url: 'https://www.typescriptlang.org/docs/release-notes/',
        title: 'TypeScript 5.9 Release Notes',
        domain: 'typescriptlang.org',
        publishedDate: '2026-10-01T00:00:00.000Z',
      },
      {
        url: 'https://example.com/no-date',
        title: 'No date article',
        domain: 'example.com',
      },
    ]);
    expect('publishedDate' in (result.sources[1] ?? {})).toBe(false);
  });

  it('sends news category, UTC date bounds, domain filters, and maxAgeHours: 24 for auto news search', async () => {
    const { fetchImpl, calls } = mockFetchReturning(() =>
      Response.json({
        results: [],
        costDollars: { total: 0.008 },
      }),
    );

    const engine = new ExaWebSearchEngine({ fetchImpl });
    const result = await engine.search(TEST_API_KEY, {
      query: 'AI infrastructure funding',
      topic: 'news',
      depth: 'auto',
      numResults: 8,
      publishedAfter: '2026-12-01',
      publishedBefore: '2026-12-28',
      includeDomains: ['reuters.com', 'bloomberg.com'],
      excludeDomains: ['spam.example'],
    });

    expect(calls[0]?.body).toEqual({
      query: 'AI infrastructure funding',
      type: 'auto',
      numResults: 8,
      category: 'news',
      startPublishedDate: '2026-12-01T00:00:00.000Z',
      endPublishedDate: '2026-12-28T23:59:59.999Z',
      includeDomains: ['reuters.com', 'bloomberg.com'],
      excludeDomains: ['spam.example'],
      contents: {
        highlights: { maxCharacters: 1200 },
        maxAgeHours: 24,
      },
    });
    expect(result.costMicroUsd).toBe(8_000);
  });

  it('omits contents.maxAgeHours on fast (lite) news search with date filters and uses fallback cost when costDollars is absent', async () => {
    const { fetchImpl, calls } = mockFetchReturning(() =>
      Response.json({
        results: [
          {
            title: 'Breaking update',
            url: 'https://news.example.com/story',
            publishedDate: '2026-12-20',
            highlights: ['Summary excerpt.'],
          },
        ],
      }),
    );

    const engine = new ExaWebSearchEngine({ fetchImpl });
    const result = await engine.search(TEST_API_KEY, {
      query: 'quarterly earnings',
      topic: 'news',
      depth: 'fast',
      publishedAfter: '2026-12-01',
      publishedBefore: '2026-12-28',
    });

    expect(calls[0]?.body).toEqual({
      query: 'quarterly earnings',
      type: 'lite',
      numResults: 5,
      category: 'news',
      startPublishedDate: '2026-12-01T00:00:00.000Z',
      endPublishedDate: '2026-12-28T23:59:59.999Z',
      contents: {
        highlights: { maxCharacters: 1200 },
      },
    });
    const contents = calls[0]?.body['contents'] as Record<string, unknown>;
    expect('maxAgeHours' in contents).toBe(false);
    expect(result.costMicroUsd).toBe(4_000);
  });

  it('maps deep search and falls back to 12_000 micro-USD when costDollars is omitted', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { fetchImpl, calls } = mockFetchReturning(() => Response.json({ results: [] }));
    const engine = new ExaWebSearchEngine({ fetchImpl });
    const result = await engine.search(TEST_API_KEY, {
      query: 'deep market analysis',
      depth: 'deep',
    });

    expect(calls[0]?.body['type']).toBe('deep');
    expect(timeout).toHaveBeenCalledWith(45_000);
    expect(result.costMicroUsd).toBe(12_000);
  });

  it('handles POST /contents mixed statuses[] on HTTP 200, respects fresh flag, and computes fallback cost from successful URLs', async () => {
    const url1 = 'https://www.docs.example.com/guide';
    const url2 = 'https://blog.example.org/post';
    const url3 = 'https://slow.example.net/timeout';

    const { fetchImpl, calls } = mockFetchReturning(() =>
      Response.json({
        results: [
          {
            id: url1,
            url: url1,
            title: 'Developer Guide',
            publishedDate: '2026-11-15',
            text: 'Full guide text content.',
          },
          {
            id: url2,
            url: url2,
            title: 'Engineering Blog Post',
            text: 'Detailed post content.',
          },
        ],
        statuses: [
          { id: url1, status: 'success' },
          { id: url2, status: 'success' },
          { id: url3, status: 'error', error: { tag: 'CRAWL_TIMEOUT' } },
        ],
      }),
    );

    const engine = new ExaWebSearchEngine({ fetchImpl });
    const response = await engine.fetch(TEST_API_KEY, {
      urls: [url1, url2, url3],
      maxCharacters: 6_000,
      fresh: undefined,
    });

    expect(calls[0]?.url).toBe('https://api.exa.ai/contents');
    expect(calls[0]?.body).toEqual({
      urls: [url1, url2, url3],
      text: { maxCharacters: 6_000 },
      highlights: false,
      livecrawlTimeout: 10_000,
    });
    expect('maxAgeHours' in (calls[0]?.body ?? {})).toBe(false);

    expect(response.pages).toHaveLength(3);
    expect(response.pages[0]).toEqual({
      url: url1,
      title: 'Developer Guide',
      domain: 'docs.example.com',
      publishedDate: '2026-11-15',
      text: 'Full guide text content.',
    });
    expect(response.pages[1]).toEqual({
      url: url2,
      title: 'Engineering Blog Post',
      domain: 'blog.example.org',
      text: 'Detailed post content.',
    });
    expect(response.pages[2]?.url).toBe(url3);
    expect(response.pages[2]?.text).toBeUndefined();
    expect(response.pages[2]?.error).toContain('CRAWL_TIMEOUT');

    expect(response.sources).toEqual([
      {
        url: url1,
        title: 'Developer Guide',
        domain: 'docs.example.com',
        publishedDate: '2026-11-15',
      },
      {
        url: url2,
        title: 'Engineering Blog Post',
        domain: 'blog.example.org',
      },
    ]);
    expect(response.costMicroUsd).toBe(2_000);

    // Verify fresh: true sends maxAgeHours: 0
    await engine.fetch(TEST_API_KEY, {
      urls: [url1],
      maxCharacters: undefined,
      fresh: true,
    });
    expect(calls[1]?.body).toEqual({
      urls: [url1],
      text: { maxCharacters: 8_000 },
      highlights: false,
      livecrawlTimeout: 10_000,
      maxAgeHours: 0,
    });
  });

  it('reports missing pages and empty results, honoring explicit crawl errors over result stubs', async () => {
    const urls = ['ok', 'missing', 'blank', 'stub', 'omitted'].map(
      (id) => `https://test.example/${id}`,
    );
    const { fetchImpl, calls } = mockFetchReturning(() =>
      Response.json({
        results: [
          { url: urls[0], text: 'readable' },
          { url: urls[1], title: 'No text field' },
          { url: urls[2], text: '  ' },
          { url: urls[3], text: 'Provider stub' },
        ],
        statuses: [
          { id: urls[1], status: 'success' },
          { id: urls[3], status: 'error', error: { tag: 'CRAWL_TIMEOUT' } },
        ],
      }),
    );
    const result = await new ExaWebSearchEngine({ fetchImpl }).fetch(TEST_API_KEY, { urls });
    expect(calls[0]?.init?.redirect).toBe('error');
    expect(result.pages).toHaveLength(5);
    for (const url of urls.slice(1)) {
      const page = result.pages.find((entry) => entry.url === url);
      expect(page?.error).toBe(url === urls[3] ? 'CRAWL_TIMEOUT' : 'NO_CONTENT');
      expect(page?.text).toBeUndefined();
    }
    expect(result.sources.map((row) => row.url)).toEqual([urls[0]]);
    expect(result.costMicroUsd).toBe(1_000);
  });

  it('keeps redirects and separates crawl errors for URLs that share a citation key', async () => {
    const url = 'https://test.example/article';
    const www = 'https://www.test.example/article';
    const original = 'https://test.example/old';
    const final = 'https://test.example/new';
    const { fetchImpl } = mockFetchReturning(() =>
      Response.json({
        results: [
          { url: www, text: 'Article' },
          { url: final, id: 'opaque', text: 'Redirected' },
        ],
        statuses: [
          { id: url, status: 'error', error: { tag: 'CRAWL_NOT_FOUND' } },
          { id: www, status: 'success' },
          { id: original, status: 'success' },
        ],
      }),
    );
    const result = await new ExaWebSearchEngine({ fetchImpl }).fetch(TEST_API_KEY, {
      urls: [url, www, original],
    });
    expect(result.pages).toHaveLength(3);
    expect(result.pages.find((page) => page.url === url)?.error).toBe('CRAWL_NOT_FOUND');
    expect(result.sources.map((row) => row.url)).toEqual([www, final]);
    expect(result.costMicroUsd).toBe(2_000);
  });

  it('enforces result, highlight and page limits even if the provider ignores them', async () => {
    const url = 'https://test.example/first';
    const { fetchImpl } = mockFetchReturning(() =>
      Response.json({
        results: [
          { url, highlights: ['a'.repeat(800), 'b'.repeat(800)], text: 'a'.repeat(900) },
          { url: 'https://test.example/second', highlights: ['more'] },
        ],
      }),
    );
    const engine = new ExaWebSearchEngine({ fetchImpl });
    const search = await engine.search(TEST_API_KEY, { query: 'example', numResults: 1 });
    expect(search.results).toHaveLength(1);
    expect(search.results[0]?.highlights.join('')).toHaveLength(1_200);
    expect(search.sources).toHaveLength(1);
    const fetched = await engine.fetch(TEST_API_KEY, { urls: [url], maxCharacters: 500 });
    expect(fetched.pages).toHaveLength(1);
    expect(fetched.pages[0]?.text).toHaveLength(500);
  });

  describe('error sanitization and timeouts', () => {
    it.each([
      [401, 'unauthorized'],
      [402, 'quota_exceeded'],
      [429, 'rate_limited'],
      [400, 'bad_request'],
      [503, 'unreachable'],
    ] as const)(
      'maps HTTP %i to %s without leaking upstream body or API key',
      async (status, expectedCode) => {
        const { fetchImpl } = mockFetchReturning(
          () =>
            new Response(
              JSON.stringify({
                error: `${RAW_SECRET_BODY} key=${TEST_API_KEY}`,
              }),
              {
                status,
                headers: { 'content-type': 'application/json', 'x-api-key': TEST_API_KEY },
              },
            ),
        );

        const engine = new ExaWebSearchEngine({ fetchImpl });
        let caught: unknown;
        try {
          await engine.search(TEST_API_KEY, { query: 'test query' });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(WebSearchRequestError);
        const err = caught as WebSearchRequestError;
        expect(err.code).toBe(expectedCode);
        expect(err.message).not.toContain(RAW_SECRET_BODY);
        expect(err.message).not.toContain(TEST_API_KEY);
      },
    );

    it('maps aborted/timed-out requests to timeout', async () => {
      const { fetchImpl } = mockFetchReturning(() => {
        const abortError = new DOMException(
          'The operation was aborted due to timeout',
          'TimeoutError',
        );
        return Promise.reject(abortError);
      });

      const engine = new ExaWebSearchEngine({ fetchImpl });
      await expect(engine.search(TEST_API_KEY, { query: 'slow' })).rejects.toMatchObject({
        name: 'WebSearchRequestError',
        code: 'timeout',
      });
    });

    it('maps caller AbortSignal cancellations to timeout', async () => {
      const controller = new AbortController();
      controller.abort();
      const fetchImpl: typeof globalThis.fetch = vi.fn((_input, init) => {
        expect(init?.signal?.aborted).toBe(true);
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      });

      const engine = new ExaWebSearchEngine({ fetchImpl });
      await expect(
        engine.search(TEST_API_KEY, { query: 'cancelled' }, controller.signal),
      ).rejects.toMatchObject({
        name: 'WebSearchRequestError',
        code: 'timeout',
      });
    });

    it('maps network errors to unreachable without leaking raw cause details', async () => {
      const { fetchImpl } = mockFetchReturning(() =>
        Promise.reject(new TypeError(`fetch failed: ${RAW_SECRET_BODY} ${TEST_API_KEY}`)),
      );

      const engine = new ExaWebSearchEngine({ fetchImpl });
      let caught: unknown;
      try {
        await engine.search(TEST_API_KEY, { query: 'offline' });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(WebSearchRequestError);
      const err = caught as WebSearchRequestError;
      expect(err.code).toBe('unreachable');
      expect(err.message).not.toContain(RAW_SECRET_BODY);
      expect(err.message).not.toContain(TEST_API_KEY);
    });

    it('maps abort or timeout during response.json() body read to timeout', async () => {
      const { fetchImpl: timeoutFetch } = mockFetchReturning(
        () =>
          ({
            ok: true,
            status: 200,
            json: () =>
              Promise.reject(
                new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
              ),
          }) as unknown as Response,
      );

      const engine1 = new ExaWebSearchEngine({ fetchImpl: timeoutFetch });
      await expect(engine1.search(TEST_API_KEY, { query: 'slow body' })).rejects.toMatchObject({
        name: 'WebSearchRequestError',
        code: 'timeout',
      });

      const controller = new AbortController();
      const { fetchImpl: abortFetch } = mockFetchReturning(
        () =>
          ({
            ok: true,
            status: 200,
            json: () => {
              controller.abort();
              return Promise.reject(new TypeError('terminated'));
            },
          }) as unknown as Response,
      );

      const engine2 = new ExaWebSearchEngine({ fetchImpl: abortFetch });
      await expect(
        engine2.search(TEST_API_KEY, { query: 'aborted body' }, controller.signal),
      ).rejects.toMatchObject({
        name: 'WebSearchRequestError',
        code: 'timeout',
      });
    });

    it('maps invalid JSON responses to malformed without leaking body', async () => {
      const { fetchImpl } = mockFetchReturning(
        () => new Response(`<html>${RAW_SECRET_BODY} ${TEST_API_KEY}</html>`, { status: 200 }),
      );

      const engine = new ExaWebSearchEngine({ fetchImpl });
      let caught: unknown;
      try {
        await engine.search(TEST_API_KEY, { query: 'bad json' });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(WebSearchRequestError);
      const err = caught as WebSearchRequestError;
      expect(err.code).toBe('malformed');
      expect(err.message).not.toContain(RAW_SECRET_BODY);
      expect(err.message).not.toContain(TEST_API_KEY);
    });
  });

  describe('base URL validation', () => {
    it('rejects non-https EXA_API_BASE_URL when NODE_ENV is production', () => {
      expect(() =>
        readExaApiBaseUrl({
          NODE_ENV: 'production',
          EXA_API_BASE_URL: 'http://api.exa.ai',
        }),
      ).toThrow(/EXA_API_BASE_URL/i);

      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('EXA_API_BASE_URL', 'http://api.exa.ai');
      expect(() => new ExaWebSearchEngine()).toThrow(/EXA_API_BASE_URL/i);

      const problems = environmentProblems({
        CREWAID_EDITION: 'selfhosted',
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://crewaid:crewaid@localhost:5432/crewaid',
        BETTER_AUTH_SECRET: 'a-test-secret-that-is-long-enough-000000',
        BETTER_AUTH_URL: 'https://crewaid.example.com',
        EXA_API_BASE_URL: 'http://api.exa.ai',
      });
      expect(problems.join('\n')).toContain('EXA_API_BASE_URL');

      expect(
        readExaApiBaseUrl({
          NODE_ENV: 'production',
          EXA_API_BASE_URL: 'https://api.eu.exa.ai/',
        }),
      ).toBe('https://api.eu.exa.ai');
    });

    it('allows http localhost in development and defaults to https://api.exa.ai when unset', () => {
      expect(readExaApiBaseUrl({})).toBe('https://api.exa.ai');
      expect(
        readExaApiBaseUrl({
          NODE_ENV: 'development',
          EXA_API_BASE_URL: 'http://127.0.0.1:4100/',
        }),
      ).toBe('http://127.0.0.1:4100');
      expect(() =>
        readExaApiBaseUrl({
          NODE_ENV: 'development',
          EXA_API_BASE_URL: 'file:///etc/passwd',
        }),
      ).toThrow(/EXA_API_BASE_URL/i);
    });
  });
});
