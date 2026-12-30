import { Inject, Injectable, Optional } from '@nestjs/common';
import { CredentialService } from '../credentials/credential.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HOSTED_WEB_SEARCH, type HostedWebSearch } from './hosted-web-search.port.js';
import {
  WEB_SEARCH_ENGINE,
  WEB_SEARCH_FALLBACK_MICRO_USD,
  WebSearchRequestError,
  type WebFetchQuery,
  type WebFetchResponse,
  type WebSearchEngine,
  type WebSearchQuery,
  type WebSearchResponse,
} from './web-search-engine.js';

/**
 * Resolves web-search credentials and metering for a user.
 *
 * Precedence:
 * 1. The user's own `ACTIVE` BYOK `EXA` connection — runs unmetered even on Cloud.
 * 2. The optional `HOSTED_WEB_SEARCH` port (Cloud managed Exa key) — metered
 *    against the user's monthly plan allowance.
 * 3. Unavailable.
 */
@Injectable()
export class WebSearchService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CredentialService) private readonly credentials: CredentialService,
    @Inject(WEB_SEARCH_ENGINE) private readonly engine: WebSearchEngine,
    @Optional() @Inject(HOSTED_WEB_SEARCH) private readonly hosted?: HostedWebSearch,
  ) {}

  async isAvailable(userId: string): Promise<boolean> {
    if ((await this.ownConnectionId(userId)) !== null) {
      return true;
    }
    if (this.hosted !== undefined) {
      return this.hosted.isAvailable(userId);
    }
    return false;
  }

  async search(
    userId: string,
    query: WebSearchQuery,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const byokKey = await this.resolveByokKey(userId);
    if (byokKey !== null) {
      return this.engine.search(byokKey, query, signal);
    }

    const hosted = this.hosted;
    if (hosted !== undefined) {
      const depth = query.depth ?? 'auto';
      const estimateMicroUsd = WEB_SEARCH_FALLBACK_MICRO_USD[depth];
      return hosted.meter(userId, 'search', estimateMicroUsd, async () => {
        const value = await this.engine.search(hosted.apiKey, query, signal);
        return { value, costMicroUsd: value.costMicroUsd };
      });
    }

    throw new WebSearchRequestError(
      'unauthorized',
      'Web search is not configured. Add an Exa API key in Settings → Connections.',
    );
  }

  async fetch(
    userId: string,
    query: WebFetchQuery,
    signal?: AbortSignal,
  ): Promise<WebFetchResponse> {
    const byokKey = await this.resolveByokKey(userId);
    if (byokKey !== null) {
      return this.engine.fetch(byokKey, query, signal);
    }

    const hosted = this.hosted;
    if (hosted !== undefined) {
      const estimateMicroUsd = WEB_SEARCH_FALLBACK_MICRO_USD.fetchPerUrl * query.urls.length;
      return hosted.meter(userId, 'fetch', estimateMicroUsd, async () => {
        const value = await this.engine.fetch(hosted.apiKey, query, signal);
        return { value, costMicroUsd: value.costMicroUsd };
      });
    }

    throw new WebSearchRequestError(
      'unauthorized',
      'Web search is not configured. Add an Exa API key in Settings → Connections.',
    );
  }

  private async resolveByokKey(userId: string): Promise<string | null> {
    const connectionId = await this.ownConnectionId(userId);
    if (connectionId === null) return null;
    const key = await this.credentials.credentialFor(userId, connectionId);
    return key !== null && key.trim() !== '' ? key : null;
  }

  private async ownConnectionId(userId: string): Promise<string | null> {
    const row = await this.prisma.providerConnection.findFirst({
      where: {
        userId,
        kind: 'EXA',
        state: 'ACTIVE',
        credentialCiphertext: { not: null },
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }
}
