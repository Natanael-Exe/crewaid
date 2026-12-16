import { BullModule } from '@nestjs/bullmq';
import { Module, type DynamicModule } from '@nestjs/common';
import { ArtifactReapProcessor } from '../attachments/artifact-reap.processor.js';
import { ARTIFACT_REAP_JOB, ARTIFACT_REAP_ON_QUEUE } from '../attachments/artifact-reap.queue.js';
import { ArtifactStoreModule } from '../attachments/artifact-store.module.js';
import { AttachmentReaperService } from '../attachments/reaper.service.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { QueueCoreModule } from '../common/queue-core.module.js';
import { RedisBusModule } from '../common/redis-bus.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { MemoryCoreModule } from '../memory/memory-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SkillsCoreModule } from '../skills/skills-core.module.js';
import { TaskSeriesProcessor } from '../work/task-series.processor.js';
import { TASK_SERIES_JOB } from '../work/task-series.queue.js';
import { WorkCoreModule } from '../work/work-core.module.js';
import { WorkerHealthService } from './worker-health.service.js';

@Module({})
export class WorkerModule {
  static forPolicy(policy: ProcessPolicy): DynamicModule {
    if (policy.role !== 'worker') throw new Error('CREWAID_PROCESS_ROLE=worker is required');
    const artifacts = policy.consumerGroups.has('artifacts');
    const work = policy.consumerGroups.has('work');
    return {
      module: WorkerModule,
      imports: [
        QueueCoreModule.forPolicy(policy),
        RedisBusModule,
        LoggingModule,
        ...(artifacts
          ? [
              PrismaModule,
              ArtifactStoreModule,
              BullModule.registerQueue({ name: ARTIFACT_REAP_JOB }),
            ]
          : []),
        ...(work ? [WorkCoreModule, BullModule.registerQueue({ name: TASK_SERIES_JOB })] : []),
        ...(policy.consumerGroups.has('skills') ? [SkillsCoreModule.forPolicy(policy)] : []),
        ...(policy.consumerGroups.has('memory') ? [MemoryCoreModule.forPolicy(policy)] : []),
      ],
      providers: [
        WorkerHealthService,
        ...(artifacts
          ? [
              { provide: ARTIFACT_REAP_ON_QUEUE, useValue: true },
              AttachmentReaperService,
              ArtifactReapProcessor,
            ]
          : []),
        ...(work ? [TaskSeriesProcessor] : []),
      ],
    };
  }
}
