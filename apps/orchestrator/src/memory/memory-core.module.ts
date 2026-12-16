import { BullModule } from '@nestjs/bullmq';
import { Module, type DynamicModule } from '@nestjs/common';
import type { ProcessPolicy } from '../common/process-policy.js';
import { queuePort } from '../common/queue-core.module.js';
import { ModelResolutionModule } from '../models/model-resolution.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AiTelemetryModule } from '../telemetry/ai-telemetry.module.js';
import { MemoryDistillService } from './memory-distill.service.js';
import { MemoryDreamService } from './memory-dream.service.js';
import { MemoryJobReconciler } from './memory-job-reconciler.service.js';
import {
  MemoryCaptureProcessor,
  MemoryDreamProcessor,
  MemoryReflectProcessor,
} from './memory-job.processor.js';
import {
  BullMemoryJobQueue,
  MEMORY_CAPTURE_JOB,
  MEMORY_DREAM_JOB,
  MEMORY_JOB_QUEUE,
  MEMORY_ON_QUEUE,
  MEMORY_REFLECT_JOB,
} from './memory-job.queue.js';
import { MemoryJobService } from './memory-job.service.js';
import { MemoryReflectService } from './memory-reflect.service.js';
import { MemoryService } from './memory.service.js';

/**
 * Static singleton services shared by both the HTTP server (`MemoryModule`)
 * and standalone memory workers (`WorkerModule`), mirroring `SkillJobServicesModule`.
 */
@Module({
  imports: [PrismaModule, ModelResolutionModule, AiTelemetryModule],
  providers: [
    MemoryService,
    MemoryDistillService,
    MemoryJobService,
    MemoryDreamService,
    MemoryReflectService,
    queuePort(MEMORY_JOB_QUEUE, BullMemoryJobQueue, null),
  ],
  exports: [
    MemoryService,
    MemoryDistillService,
    MemoryJobService,
    MemoryDreamService,
    MemoryReflectService,
    MEMORY_JOB_QUEUE,
  ],
})
export class MemoryJobServicesModule {}

@Module({})
export class MemoryCoreModule {
  static forPolicy(policy: ProcessPolicy): DynamicModule {
    const consume = policy.redisUrl !== null && policy.consumerGroups.has('memory');
    return {
      module: MemoryCoreModule,
      imports: [
        MemoryJobServicesModule,
        PrismaModule,
        ...(consume
          ? [
              BullModule.registerQueue(
                { name: MEMORY_CAPTURE_JOB },
                { name: MEMORY_DREAM_JOB },
                { name: MEMORY_REFLECT_JOB },
              ),
            ]
          : []),
      ],
      providers: [
        { provide: MEMORY_ON_QUEUE, useValue: policy.redisUrl !== null },
        ...(consume ? [MemoryCaptureProcessor, MemoryDreamProcessor, MemoryReflectProcessor] : []),
        ...(policy.ownsMaintenance && policy.redisUrl !== null ? [MemoryJobReconciler] : []),
      ],
      exports: [MemoryJobServicesModule],
    };
  }
}
