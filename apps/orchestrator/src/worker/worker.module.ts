import { Module, type DynamicModule } from '@nestjs/common';
import type { ProcessPolicy } from '../common/process-policy.js';
import { QueueCoreModule } from '../common/queue-core.module.js';
import { RedisBusModule } from '../common/redis-bus.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { SkillsCoreModule } from '../skills/skills-core.module.js';
import { WorkerHealthService } from './worker-health.service.js';

@Module({})
export class WorkerModule {
  static forPolicy(policy: ProcessPolicy): DynamicModule {
    if (policy.role !== 'worker') throw new Error('CREWAID_PROCESS_ROLE=worker is required');
    return {
      module: WorkerModule,
      imports: [
        QueueCoreModule.forPolicy(policy),
        RedisBusModule,
        LoggingModule,
        ...(policy.consumerGroups.has('skills') ? [SkillsCoreModule.forPolicy(policy)] : []),
      ],
      providers: [WorkerHealthService],
    };
  }
}
