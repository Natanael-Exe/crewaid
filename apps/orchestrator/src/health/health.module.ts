import { Module } from '@nestjs/common';

import { SandboxModule } from '../sandbox/sandbox.module.js';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';

/**
 * The REST health surface.
 *
 * SandboxModule supplies the provider token — the same instance the lifecycle
 * runs on, not a second Docker client that could disagree with it.
 * PrismaService is global (PrismaModule).
 */
@Module({
  imports: [SandboxModule],
  controllers: [HealthController],
  providers: [HealthService],
})
export class HealthModule {}
