import { Module } from '@nestjs/common';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { BotsModule } from '../bots/bots.module.js';
import { InterbotModule } from '../interbot/interbot.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { ModelsModule } from '../models/models.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { readProactiveSweepIntervalMs } from './proactive.config.js';
import { CrewDigestService } from './crew-digest.service.js';
import { ProactiveController } from './proactive.controller.js';
import { ProactiveGateService } from './proactive-gate.service.js';
import { ProactiveRunnerService } from './proactive-runner.service.js';
import { ProactiveService } from './proactive.service.js';
import {
  PROACTIVE_SWEEP_INTERVAL,
  PROACTIVE_SWEEP_ON_QUEUE,
  ProactiveSweepService,
} from './proactive.queue.js';

/**
 * Proactive Chief of Staff orchestration: cross-crew reflection, bounded
 * background prep, Main Bot delivery, engagement/backoff lifecycle, and
 * periodic sweep scheduling.
 */
@Module({
  imports: [
    PrismaModule,
    LoggingModule,
    TurnEventsModule,
    ModelsModule,
    MemoryModule,
    AttachmentsModule,
    BotsModule,
    InterbotModule,
  ],
  controllers: [ProactiveController],
  providers: [
    ProactiveService,
    CrewDigestService,
    ProactiveGateService,
    ProactiveRunnerService,
    ProactiveSweepService,
    {
      provide: PROACTIVE_SWEEP_ON_QUEUE,
      inject: [PROCESS_POLICY],
      useFactory: (policy: ProcessPolicy) => policy.redisUrl !== null,
    },
    {
      provide: PROACTIVE_SWEEP_INTERVAL,
      useFactory: () => readProactiveSweepIntervalMs(process.env['PROACTIVE_SWEEP_INTERVAL_MS']),
    },
  ],
  exports: [
    ProactiveService,
    ProactiveRunnerService,
    ProactiveSweepService,
    PROACTIVE_SWEEP_INTERVAL,
  ],
})
export class ProactiveModule {}
