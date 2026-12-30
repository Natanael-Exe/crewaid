import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ExaWebSearchEngine } from './exa-web-search.engine.js';
import { WEB_SEARCH_ENGINE } from './web-search-engine.js';
import { WebSearchService } from './web-search.service.js';

/**
 * Provider-agnostic web search and page reading.
 *
 * Registered in both editions. A user's own `EXA` connection runs unmetered;
 * when absent, the global `HOSTED_WEB_SEARCH` port (provided by `ee/billing/`
 * on Cloud deployments) serves and meters requests against the plan's monthly
 * web-search allowance.
 */
@Module({
  imports: [PrismaModule, CredentialsModule],
  providers: [
    {
      provide: WEB_SEARCH_ENGINE,
      useFactory: () => new ExaWebSearchEngine(),
    },
    WebSearchService,
  ],
  exports: [WebSearchService],
})
export class WebSearchModule {}
