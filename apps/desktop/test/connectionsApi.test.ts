import { describe, expect, it, vi } from 'vitest';
import { ProviderConnectionWithModelsSchema } from '@crewaid/shared';
import { ApiClient } from '../src/renderer/api/apiClient';
import { listConnections } from '../src/renderer/api/connections';

const CUID = 'clx1a2b3c4d5e6f7g8h9i0j1';
const CUID_2 = 'clx9z8y7x6w5v4u3t2s1r0q9';

const OPENAI_ROW = {
  id: CUID,
  userId: CUID_2,
  kind: 'openai',
  name: 'Work OpenAI',
  endpoint: null,
  authKind: 'api_key',
  state: 'ACTIVE',
  hasCredential: true,
  credentialSetAt: '2026-09-03T10:00:00.000Z',
  createdAt: '2026-09-01T12:00:00.000Z',
  updatedAt: '2026-09-03T10:00:00.000Z',
  models: [],
};

function response(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function client(fetchFn: typeof fetch): ApiClient {
  return new ApiClient({
    credentialsProvider: async () => ({
      orchestratorToken: 'secret-token',
      orchestratorBaseUrl: 'https://orchestrator.example',
    }),
    fetchFn: fetchFn as unknown as ConstructorParameters<typeof ApiClient>[0]['fetchFn'],
  });
}

describe('listConnections — tolerant provider kind parsing', () => {
  it('drops connection rows of a kind this app does not know', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        connections: [
          OPENAI_ROW,
          {
            ...OPENAI_ROW,
            id: 'clx2b3c4d5e6f7g8h9i0j1k2',
            kind: 'deepgram',
            name: 'Deepgram',
          },
        ],
      }),
    );

    const { connections } = await listConnections(client(fetchFn));

    expect(connections).toHaveLength(1);
    expect(connections[0]).toEqual(ProviderConnectionWithModelsSchema.parse(OPENAI_ROW));

    const malformedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        connections: [{ ...OPENAI_ROW, id: '' }],
      }),
    );

    await expect(listConnections(client(malformedFetch))).rejects.toMatchObject({
      failure: { code: 'CONTRACT' },
    });
  });

  it('rejects non-array connection lists and rows missing a string kind', async () => {
    const badEnvelope = vi.fn<typeof fetch>().mockResolvedValue(response({ connections: 'nope' }));
    await expect(listConnections(client(badEnvelope))).rejects.toMatchObject({
      failure: { code: 'CONTRACT' },
    });

    const missingKind = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response({ connections: [{ name: 'Broken' }] }));
    await expect(listConnections(client(missingKind))).rejects.toMatchObject({
      failure: { code: 'CONTRACT' },
    });
  });
});
