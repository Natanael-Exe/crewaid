import { Module } from '@nestjs/common';
import { OpenRouterCatalogService } from './openrouter-catalog.service.js';

@Module({
  providers: [OpenRouterCatalogService],
  exports: [OpenRouterCatalogService],
})
export class OpenRouterCatalogModule {}
