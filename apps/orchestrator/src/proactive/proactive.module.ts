import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { BotsModule } from '../bots/bots.module.js';
import { redisConnection } from '../common/queue-config.js';
import { InterbotModule } from '../interbot/interbot.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { ModelsModule } from '../models/models.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CrewDigestService } from './crew-digest.service.js';
import { ProactiveController } from './proactive.controller.js';
import { ProactiveGateService } from './proactive-gate.service.js';
import { ProactiveRunnerService } from './proactive-runner.service.js';
import { ProactiveService } from './proactive.service.js';
import {
  PROACTIVE_SWEEP_INTERVAL,
  PROACTIVE_SWEEP_JOB,
  PROACTIVE_SWEEP_ON_QUEUE,
  ProactiveSweepProcessor,
  ProactiveSweepScheduler,
  ProactiveSweepService,
  describeProactiveSweepScheduling,
} from './proactive.queue.js';

const sweep = describeProactiveSweepScheduling();
const sweepOnQueue = sweep.redisUrl !== null;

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
    ...(sweep.redisUrl === null
      ? []
      : [
          BullModule.forRoot({ connection: redisConnection(sweep.redisUrl) }),
          BullModule.registerQueue({ name: PROACTIVE_SWEEP_JOB }),
        ]),
  ],
  controllers: [ProactiveController],
  providers: [
    ProactiveService,
    CrewDigestService,
    ProactiveGateService,
    ProactiveRunnerService,
    ProactiveSweepService,
    { provide: PROACTIVE_SWEEP_ON_QUEUE, useValue: sweepOnQueue },
    { provide: PROACTIVE_SWEEP_INTERVAL, useValue: sweep.intervalMs },
    ...(sweepOnQueue ? [ProactiveSweepScheduler] : []),
    ...(sweepOnQueue && sweep.intervalMs > 0 ? [ProactiveSweepProcessor] : []),
  ],
  exports: [ProactiveService, ProactiveRunnerService],
})
export class ProactiveModule {}
