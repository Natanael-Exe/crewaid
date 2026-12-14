import { BullModule } from '@nestjs/bullmq';
import { Module, type DynamicModule } from '@nestjs/common';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { ArtifactStoreModule } from '../attachments/artifact-store.module.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { queuePort } from '../common/queue-core.module.js';
import { ModelResolutionModule } from '../models/model-resolution.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AiTelemetryModule } from '../telemetry/ai-telemetry.module.js';
import { SkillCompileProcessor } from './skill-compile.processor.js';
import {
  BullSkillCompileQueue,
  SKILL_COMPILE_JOB,
  SKILL_COMPILE_QUEUE,
  UNCONFIGURED_QUEUE,
} from './skill-compile.queue.js';
import { SkillCompileService } from './skill-compile.service.js';
import { SkillJobReconciler } from './skill-job-reconciler.service.js';
import { SkillReviseProcessor } from './skill-revise.processor.js';
import {
  BullSkillReviseQueue,
  SKILL_REVISE_JOB,
  SKILL_REVISE_QUEUE,
} from './skill-revise.queue.js';
import { SkillReviseService } from './skill-revise.service.js';

// Both the HTTP routes and the policy-selected processors import this static
// module so Nest constructs only one pair of services and producer adapters.
@Module({
  imports: [
    PrismaModule,
    TurnEventsModule,
    ModelResolutionModule,
    ArtifactStoreModule,
    AiTelemetryModule,
  ],
  providers: [
    SkillCompileService,
    SkillReviseService,
    queuePort(SKILL_COMPILE_QUEUE, BullSkillCompileQueue, UNCONFIGURED_QUEUE),
    queuePort(SKILL_REVISE_QUEUE, BullSkillReviseQueue, null),
  ],
  exports: [SkillCompileService, SkillReviseService, SKILL_COMPILE_QUEUE, SKILL_REVISE_QUEUE],
})
export class SkillJobServicesModule {}

@Module({})
export class SkillsCoreModule {
  static forPolicy(policy: ProcessPolicy): DynamicModule {
    const consume = policy.redisUrl !== null && policy.consumerGroups.has('skills');
    return {
      module: SkillsCoreModule,
      imports: [
        SkillJobServicesModule,
        PrismaModule,
        TurnEventsModule,
        ...(consume
          ? [BullModule.registerQueue({ name: SKILL_COMPILE_JOB }, { name: SKILL_REVISE_JOB })]
          : []),
      ],
      providers: [
        ...(consume ? [SkillCompileProcessor, SkillReviseProcessor] : []),
        ...(policy.ownsMaintenance && policy.redisUrl !== null ? [SkillJobReconciler] : []),
      ],
      exports: [SkillJobServicesModule],
    };
  }
}
