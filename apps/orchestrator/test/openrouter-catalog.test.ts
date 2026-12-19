import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenRouterCatalogModule } from '../src/models/openrouter-catalog.module.js';
import {
  CACHE_TTL_MS,
  ERROR_RETRY_MS,
  OPENROUTER_MODELS_URL,
  OpenRouterCatalogService,
} from '../src/models/openrouter-catalog.service.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_PAYLOAD = {
  data: [
    {
      id: 'meta/muse-ember-1.1',
      context_length: 262_144,
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['reasoning', 'reasoning_effort', 'tools'],
      reasoning: {
        mandatory: true,
        supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal'],
        default_effort: 'max',
      },
      pricing: {
        prompt: '0.00000007',
        completion: '0.00000035',
        input_cache_read: '0.000000002',
      },
    },
    {
      id: 'acme/optional-with-none',
      context_length: 128_000,
      architecture: { input_modalities: ['text'] },
      reasoning: {
        mandatory: false,
        supported_efforts: ['high', 'medium', 'low', 'none'],
        default_effort: 'none',
      },
      pricing: {
        prompt: '0.000001',
        completion: '0.000002',
        input_cache_write: '0.00000125',
      },
    },
    {
      id: 'acme/optional-without-none',
      context_length: 64_000,
      architecture: { input_modalities: ['text'] },
      reasoning: {
        mandatory: false,
        supported_efforts: ['high', 'low'],
        default_effort: 'medium',
      },
      pricing: {
        prompt: '0',
        completion: '0',
      },
    },
    {
      id: 'acme/legacy-reasoning',
      context_length: 32_768,
      supported_parameters: ['reasoning'],
    },
    {
      id: 'acme/text-only',
      context_length: 16_384,
      architecture: { input_modalities: ['text'] },
      supported_parameters: ['temperature'],
      pricing: {
        prompt: '0.0000005',
        completion: '0.0000015',
      },
    },
  ],
};

describe('OpenRouterCatalogService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('parses reasoning constraints, vision, context window, and pricing from /api/v1/models', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(SAMPLE_PAYLOAD));
    const service = new OpenRouterCatalogService({ fetch: fetchMock });

    const muse = await service.lookup('meta/muse-ember-1.1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(OPENROUTER_MODELS_URL);
    expect(muse).toEqual({
      id: 'meta/muse-ember-1.1',
      reasoning: {
        mandatory: true,
        supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'max',
      },
      vision: true,
      contextWindow: 262_144,
      pricing: {
        input: 0.07,
        output: 0.35,
        cacheRead: 0.002,
      },
    });

    const withNone = await service.lookup('acme/optional-with-none');
    expect(withNone).toEqual({
      id: 'acme/optional-with-none',
      reasoning: {
        mandatory: false,
        supportedEfforts: ['off', 'low', 'medium', 'high'],
        defaultEffort: 'off',
      },
      vision: false,
      contextWindow: 128_000,
      pricing: {
        input: 1,
        output: 2,
        cacheWrite: 1.25,
      },
    });

    const withoutNone = await service.lookup('acme/optional-without-none');
    expect(withoutNone?.reasoning).toEqual({
      mandatory: false,
      supportedEfforts: ['off', 'low', 'high'],
      defaultEffort: 'medium',
    });

    const legacy = await service.lookup('acme/legacy-reasoning');
    expect(legacy).toEqual({
      id: 'acme/legacy-reasoning',
      reasoning: {
        mandatory: false,
        supportedEfforts: ['off', 'low', 'medium', 'high'],
        defaultEffort: null,
      },
      vision: false,
      contextWindow: 32_768,
      pricing: null,
    });

    const textOnly = await service.lookup('acme/text-only');
    expect(textOnly).toEqual({
      id: 'acme/text-only',
      reasoning: null,
      vision: false,
      contextWindow: 16_384,
      pricing: {
        input: 0.5,
        output: 1.5,
      },
    });
  });

  it('handles malformed entries and fields without crashing the catalog', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: [
          null,
          'not-an-object',
          { id: '' },
          { id: 42 },
          {
            id: 'acme/malformed-fields',
            context_length: -10,
            architecture: { input_modalities: 'image' },
            reasoning: {
              mandatory: true,
              supported_efforts: ['none', 'bogus'],
              default_effort: 'extreme',
            },
            pricing: {
              prompt: '-1',
              completion: '0.000001',
            },
          },
          {
            id: 'acme/bad-cache-rate',
            context_length: 100.5,
            pricing: {
              prompt: '0.000001',
              completion: '0.000002',
              input_cache_read: 'not-a-number',
              input_cache_write: '-0.5',
            },
          },
          {
            id: 'acme/valid',
            context_length: 8_192,
            architecture: { input_modalities: ['text', 'image'] },
            pricing: { prompt: '0.0000001', completion: '0.0000002' },
          },
        ],
      }),
    );
    const service = new OpenRouterCatalogService({ fetch: fetchMock });

    expect(await service.lookup('acme/malformed-fields')).toEqual({
      id: 'acme/malformed-fields',
      reasoning: {
        mandatory: true,
        supportedEfforts: ['minimal', 'low', 'medium', 'high'],
        defaultEffort: null,
      },
      vision: false,
      contextWindow: null,
      pricing: null,
    });
    expect(await service.lookup('acme/bad-cache-rate')).toEqual({
      id: 'acme/bad-cache-rate',
      reasoning: null,
      vision: false,
      contextWindow: null,
      pricing: { input: 1, output: 2 },
    });
    expect(await service.lookup('acme/valid')).toEqual({
      id: 'acme/valid',
      reasoning: null,
      vision: true,
      contextWindow: 8_192,
      pricing: { input: 0.1, output: 0.2 },
    });
  });

  it('falls back across OpenRouter routing suffixes and zeroes pricing for :free', async () => {
    const payload = {
      data: [
        ...SAMPLE_PAYLOAD.data,
        {
          id: 'acme/exact-free:free',
          context_length: 4_096,
          architecture: { input_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0' },
        },
        {
          id: 'acme/exact-free',
          context_length: 128_000,
          architecture: { input_modalities: ['text', 'image'] },
          pricing: { prompt: '0.000001', completion: '0.000002' },
        },
      ],
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(payload));
    const service = new OpenRouterCatalogService({ fetch: fetchMock });

    const freeFallback = await service.lookup('meta/muse-ember-1.1:free');
    expect(freeFallback).toEqual({
      id: 'meta/muse-ember-1.1:free',
      reasoning: {
        mandatory: true,
        supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'max',
      },
      vision: true,
      contextWindow: 262_144,
      pricing: { input: 0, output: 0 },
    });

    for (const suffix of [':online', ':nitro', ':floor', ':exacto', ':extended']) {
      const fallback = await service.lookup(`meta/muse-ember-1.1${suffix}`);
      expect(fallback?.id).toBe(`meta/muse-ember-1.1${suffix}`);
      expect(fallback?.pricing).toEqual({
        input: 0.07,
        output: 0.35,
        cacheRead: 0.002,
      });
    }

    const exactFree = await service.lookup('acme/exact-free:free');
    expect(exactFree?.contextWindow).toBe(4_096);
    expect(exactFree?.vision).toBe(false);

    expect(await service.lookup('meta/muse-ember-1.1:unknown')).toBeNull();
    expect(await service.lookup('nonexistent/model:free')).toBeNull();
  });

  it('deduplicates concurrent lookup calls and serves from cache within TTL', async () => {
    let now = 0;
    const pending = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    const service = new OpenRouterCatalogService({ fetch: fetchMock, now: () => now });

    const p1 = service.lookup('meta/muse-ember-1.1');
    const p2 = service.lookup('acme/text-only');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    pending.resolve(jsonResponse(SAMPLE_PAYLOAD));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.id).toBe('meta/muse-ember-1.1');
    expect(r2?.id).toBe('acme/text-only');

    now = CACHE_TTL_MS - 1;
    expect((await service.lookup('meta/muse-ember-1.1'))?.id).toBe('meta/muse-ember-1.1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = CACHE_TTL_MS;
    fetchMock.mockResolvedValueOnce(jsonResponse(SAMPLE_PAYLOAD));
    expect((await service.lookup('meta/muse-ember-1.1'))?.id).toBe('meta/muse-ember-1.1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves stale cache when refresh after TTL fails and backs off before retrying', async () => {
    let now = 0;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(SAMPLE_PAYLOAD))
      .mockResolvedValueOnce(new Response('upstream error', { status: 500 }))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: 'meta/muse-ember-1.1',
              context_length: 512_000,
              architecture: { input_modalities: ['text', 'image'] },
            },
          ],
        }),
      );
    const service = new OpenRouterCatalogService({ fetch: fetchMock, now: () => now });

    expect((await service.lookup('meta/muse-ember-1.1'))?.contextWindow).toBe(262_144);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = CACHE_TTL_MS;
    expect((await service.lookup('meta/muse-ember-1.1'))?.contextWindow).toBe(262_144);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    now = CACHE_TTL_MS + ERROR_RETRY_MS - 1;
    expect((await service.lookup('meta/muse-ember-1.1'))?.contextWindow).toBe(262_144);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    now = CACHE_TTL_MS + ERROR_RETRY_MS;
    expect((await service.lookup('meta/muse-ember-1.1'))?.contextWindow).toBe(512_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns null without throwing on cold failure or timeout and backs off for ERROR_RETRY_MS', async () => {
    let now = 1_000;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_PAYLOAD));
    const service = new OpenRouterCatalogService({
      fetch: fetchMock,
      now: () => now,
      timeoutMs: 5_000,
    });

    expect(await service.lookup('meta/muse-ember-1.1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    now = 1_000 + ERROR_RETRY_MS - 1;
    expect(await service.lookup('meta/muse-ember-1.1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 1_000 + ERROR_RETRY_MS;
    expect((await service.lookup('meta/muse-ember-1.1'))?.id).toBe('meta/muse-ember-1.1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('peek() returns immediately when cold while warming cache in the background', async () => {
    let now = 0;
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const service = new OpenRouterCatalogService({ fetch: fetchMock, now: () => now });

    expect(service.peek('meta/muse-ember-1.1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Repeated cold peeks reuse the same in-flight fetch.
    expect(service.peek('meta/muse-ember-1.1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    first.resolve(jsonResponse(SAMPLE_PAYLOAD));
    await vi.waitFor(() => {
      expect(service.peek('meta/muse-ember-1.1')?.contextWindow).toBe(262_144);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Stale peek returns stale entry immediately while starting background refresh.
    now = CACHE_TTL_MS;
    expect(service.peek('meta/muse-ember-1.1')?.contextWindow).toBe(262_144);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    second.resolve(
      jsonResponse({
        data: [{ id: 'meta/muse-ember-1.1', context_length: 1_000_000 }],
      }),
    );
    await vi.waitFor(() => {
      expect(service.peek('meta/muse-ember-1.1')?.contextWindow).toBe(1_000_000);
    });
  });

  it('defaults to disabled when NODE_ENV === "test" and no fetch is injected', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    const service = new OpenRouterCatalogService();

    expect(service.peek('meta/muse-ember-1.1')).toBeNull();
    expect(await service.lookup('meta/muse-ember-1.1')).toBeNull();
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('respects explicit disabled: true even when fetch is injected', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(SAMPLE_PAYLOAD));
    const service = new OpenRouterCatalogService({ fetch: fetchMock, disabled: true });

    expect(service.peek('meta/muse-ember-1.1')).toBeNull();
    expect(await service.lookup('meta/muse-ember-1.1')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('instantiates cleanly via OpenRouterCatalogModule with zero extra DI tokens', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [OpenRouterCatalogModule],
    }).compile();

    const service = moduleRef.get(OpenRouterCatalogService);
    expect(service).toBeInstanceOf(OpenRouterCatalogService);
    expect(await service.lookup('meta/muse-ember-1.1')).toBeNull();
    await moduleRef.close();
  });
});
