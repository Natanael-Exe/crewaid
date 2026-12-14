import { Module } from '@nestjs/common';
import { ModelsController } from './models.controller.js';
import { ModelResolutionModule } from './model-resolution.module.js';

@Module({
  imports: [ModelResolutionModule],
  controllers: [ModelsController],
  exports: [ModelResolutionModule],
})
export class ModelsModule {}
