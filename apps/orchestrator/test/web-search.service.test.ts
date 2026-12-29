import { describe, expect, it, vi } from 'vitest';
import type { CredentialService } from '../src/credentials/credential.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  WebSearchAllowanceExhaustedError,
  type HostedWebSearch,
} from '../src/web-search/hosted-web-search.port.js';
import {
  WebSearchRequestError,
  type WebFetchResponse,
  type WebSearchEngine,
  type WebSearchResponse,
} from '../src/web-search/web-search-engine.js';
import { WebSearchService } from '../src/web-search/web-search.service.js';

const USER_ID = 'user_test_1';
const BYOK_CONNECTION_ID = 'conn_exa_1';
const BYOK_KEY = 'exa_byok_user_key';
const HOSTED_KEY = 'exa_hosted_cloud_key';

function makeSearchResponse(costMicroUsd = 7_000): WebSearchResponse {
  return {
    query: 'crewaid',
    results: [
      {
        title: 'Crewaid',
        url: 'https://crewaid.io',
        domain: 'crewaid.io',
        highlights: ['AI coworkers'],
      },
    ],
    sources: [
      {
        url: 'https://crewaid.io',
        title: 'Crewaid',
        domain: 'crewaid.io',
      },
    ],
    costMicroUsd,
  };
}

function makeFetchResponse(costMicroUsd = 2_000): WebFetchResponse {
  return {
    pages: [
      {
        url: 'https://crewaid.io/docs',
        title: 'Docs',
        domain: 'crewaid.io',
        text: 'Documentation text',
      },
    ],
    sources: [
      {
        url: 'https://crewaid.io/docs',
        title: 'Docs',
        domain: 'crewaid.io',
      },
    ],
    costMicroUsd,
  };
}

function createHarness(options: {
  readonly byokRow?: { readonly id: string } | null;
  readonly decryptedKey?: string | null;
  readonly hosted?: HostedWebSearch;
  readonly searchResponse?: WebSearchResponse;
  readonly fetchResponse?: WebFetchResponse;
}) {
  const findFirst = vi.fn().mockResolvedValue(options.byokRow ?? null);
  const prisma = {
    providerConnection: {
      findFirst,
    },
  } as unknown as PrismaService;

  const credentialFor = vi.fn().mockResolvedValue(options.decryptedKey ?? null);
  const credentials = {
    credentialFor,
  } as unknown as CredentialService;

  const search = vi.fn().mockResolvedValue(options.searchResponse ?? makeSearchResponse());
  const fetch = vi.fn().mockResolvedValue(options.fetchResponse ?? makeFetchResponse());
  const engine: WebSearchEngine = { search, fetch };

  const service = new WebSearchService(prisma, credentials, engine, options.hosted);

  return { service, findFirst, credentialFor, search, fetch };
}

describe('WebSearchService', () => {
  it('uses decrypted BYOK EXA key unmetered even when HOSTED_WEB_SEARCH is bound', async () => {
    const hosted: HostedWebSearch = {
      apiKey: HOSTED_KEY,
      isAvailable: vi.fn().mockResolvedValue(true),
      meter: vi.fn(),
    };
    const { service, findFirst, credentialFor, search, fetch } = createHarness({
      byokRow: { id: BYOK_CONNECTION_ID },
      decryptedKey: BYOK_KEY,
      hosted,
    });

    await expect(service.isAvailable(USER_ID)).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        kind: 'EXA',
        state: 'ACTIVE',
        credentialCiphertext: { not: null },
      },
      select: { id: true },
    });
    expect(hosted.isAvailable).not.toHaveBeenCalled();

    const searchRes = await service.search(USER_ID, { query: 'crewaid', depth: 'auto' });
    expect(searchRes.query).toBe('crewaid');
    expect(credentialFor).toHaveBeenCalledWith(USER_ID, BYOK_CONNECTION_ID);
    expect(search).toHaveBeenCalledWith(BYOK_KEY, { query: 'crewaid', depth: 'auto' }, undefined);
    expect(hosted.meter).not.toHaveBeenCalled();

    const fetchRes = await service.fetch(USER_ID, { urls: ['https://crewaid.io/docs'] });
    expect(fetchRes.pages).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith(BYOK_KEY, { urls: ['https://crewaid.io/docs'] }, undefined);
    expect(hosted.meter).not.toHaveBeenCalled();
  });

  it('returns unavailable when user has no ACTIVE EXA connection with credential and no hosted port', async () => {
    // DISABLED or NEEDS_CREDENTIAL rows do not match the ACTIVE + credentialCiphertext query -> null.
    const { service } = createHarness({
      byokRow: null,
    });

    await expect(service.isAvailable(USER_ID)).resolves.toBe(false);
  });

  it('delegates availability and meters search/fetch through HOSTED_WEB_SEARCH when no BYOK key exists', async () => {
    const meterCalls: Array<{
      userId: string;
      kind: 'search' | 'fetch';
      estimateMicroUsd: number;
      settledCostMicroUsd: number;
    }> = [];
    const hosted: HostedWebSearch = {
      apiKey: HOSTED_KEY,
      isAvailable: vi.fn().mockResolvedValue(true),
      meter: vi.fn(async (userId, kind, estimateMicroUsd, run) => {
        const result = await run();
        meterCalls.push({
          userId,
          kind,
          estimateMicroUsd,
          settledCostMicroUsd: result.costMicroUsd,
        });
        return result.value;
      }),
    };

    const { service, search, fetch } = createHarness({
      byokRow: null,
      hosted,
      searchResponse: makeSearchResponse(11_500),
      fetchResponse: makeFetchResponse(2_000),
    });

    await expect(service.isAvailable(USER_ID)).resolves.toBe(true);
    expect(hosted.isAvailable).toHaveBeenCalledWith(USER_ID);

    await service.search(USER_ID, { query: 'deep topic', depth: 'deep' });
    expect(search).toHaveBeenCalledWith(
      HOSTED_KEY,
      { query: 'deep topic', depth: 'deep' },
      undefined,
    );

    await service.fetch(USER_ID, {
      urls: ['https://example.com/1', 'https://example.com/2', 'https://example.com/3'],
    });
    expect(fetch).toHaveBeenCalledWith(
      HOSTED_KEY,
      { urls: ['https://example.com/1', 'https://example.com/2', 'https://example.com/3'] },
      undefined,
    );

    expect(meterCalls).toEqual([
      {
        userId: USER_ID,
        kind: 'search',
        estimateMicroUsd: 12_000,
        settledCostMicroUsd: 11_500,
      },
      {
        userId: USER_ID,
        kind: 'fetch',
        estimateMicroUsd: 3_000,
        settledCostMicroUsd: 2_000,
      },
    ]);
  });

  it('returns false from isAvailable when hosted reports unavailable and propagates allowance errors', async () => {
    const hosted: HostedWebSearch = {
      apiKey: HOSTED_KEY,
      isAvailable: vi.fn().mockResolvedValue(false),
      meter: vi.fn().mockRejectedValue(new WebSearchAllowanceExhaustedError('exhausted')),
    };

    const { service } = createHarness({
      byokRow: null,
      hosted,
    });

    await expect(service.isAvailable(USER_ID)).resolves.toBe(false);
    await expect(service.search(USER_ID, { query: 'news' })).rejects.toBeInstanceOf(
      WebSearchAllowanceExhaustedError,
    );
  });

  it('throws WebSearchRequestError(unauthorized) on search and fetch when neither BYOK nor hosted exists', async () => {
    const { service, search, fetch } = createHarness({
      byokRow: null,
    });

    await expect(service.isAvailable(USER_ID)).resolves.toBe(false);
    await expect(service.search(USER_ID, { query: 'anything' })).rejects.toMatchObject({
      name: 'WebSearchRequestError',
      code: 'unauthorized',
    });
    await expect(service.fetch(USER_ID, { urls: ['https://example.com'] })).rejects.toBeInstanceOf(
      WebSearchRequestError,
    );
    await expect(service.fetch(USER_ID, { urls: ['https://example.com'] })).rejects.toMatchObject({
      code: 'unauthorized',
    });
    expect(search).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
