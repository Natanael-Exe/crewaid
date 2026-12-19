import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { ModelResolutionService } from './model-resolution.service.js';
import { OpenRouterCatalogModule } from './openrouter-catalog.module.js';

@Module({
  imports: [PrismaModule, CredentialsModule, OpenRouterCatalogModule],
  providers: [ModelResolutionService],
  exports: [ModelResolutionService],
})
export class ModelResolutionModule {}
