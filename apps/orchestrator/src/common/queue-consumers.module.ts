import { BullModule } from '@nestjs/bullmq';
import { Module, type DynamicModule } from '@nestjs/common';

import { ArtifactReapProcessor } from '../attachments/artifact-reap.processor.js';
import {
  ARTIFACT_REAP_JOB,
  ARTIFACT_REAP_INTERVAL,
  ArtifactReapScheduler,
} from '../attachments/artifact-reap.queue.js';
import { readReapIntervalMs } from '../attachments/attachments.config.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { BotMessageProcessor } from '../interbot/bot-message.processor.js';
import { BOT_MESSAGE_JOB } from '../interbot/bot-message.queue.js';
import { InterbotModule } from '../interbot/interbot.module.js';
import { ProactiveModule } from '../proactive/proactive.module.js';
import {
  PROACTIVE_SWEEP_JOB,
  ProactiveSweepProcessor,
  ProactiveSweepScheduler,
} from '../proactive/proactive.queue.js';
import { RoutineProcessor } from '../routines/routine.processor.js';
import { ROUTINE_JOB } from '../routines/routine.queue.js';
import { RoutinesModule } from '../routines/routines.module.js';
import { SkillCompileProcessor } from '../skills/skill-compile.processor.js';
import { SKILL_COMPILE_JOB } from '../skills/skill-compile.queue.js';
import { SkillReviseProcessor } from '../skills/skill-revise.processor.js';
import { SKILL_REVISE_JOB } from '../skills/skill-revise.queue.js';
import { SkillsModule } from '../skills/skills.module.js';
import { TaskSeriesProcessor } from '../work/task-series.processor.js';
import { TASK_SERIES_JOB } from '../work/task-series.queue.js';
import { WorkModule } from '../work/work.module.js';
import type { ProcessPolicy } from './process-policy.js';

const consumers = [
  ['skills', SKILL_COMPILE_JOB, SkillCompileProcessor],
  ['skills', SKILL_REVISE_JOB, SkillReviseProcessor],
  ['artifacts', ARTIFACT_REAP_JOB, ArtifactReapProcessor],
  ['work', TASK_SERIES_JOB, TaskSeriesProcessor],
  ['interbot', BOT_MESSAGE_JOB, BotMessageProcessor],
  ['routines', ROUTINE_JOB, RoutineProcessor],
  ['proactive', PROACTIVE_SWEEP_JOB, ProactiveSweepProcessor],
] as const;

/**
 * Server only. Bind each processor together with its worker queue, leaving the
 * feature modules static so all paths through the HTTP graph share their services.
 */
@Module({
  imports: [
    SkillsModule,
    AttachmentsModule,
    WorkModule,
    InterbotModule,
    RoutinesModule,
    ProactiveModule,
  ],
})
export class QueueConsumersModule {
  static forPolicy(policy: ProcessPolicy): DynamicModule {
    if (policy.redisUrl === null) return { module: QueueConsumersModule };
    const selected = consumers.filter(([group]) => policy.consumerGroups.has(group));
    return {
      module: QueueConsumersModule,
      imports: selected.map(([, name]) => BullModule.registerQueue({ name })),
      providers: [
        ...selected.map(([, , processor]) => processor),
        // An interval of zero explicitly removes a previous schedule. Handing
        // off a consumer never authorizes a worker to clear a server's schedule.
        ...(policy.ownsSchedules
          ? [
              {
                provide: ARTIFACT_REAP_INTERVAL,
                useFactory: () => readReapIntervalMs(process.env['ARTIFACT_REAP_INTERVAL_MS']),
              },
              ArtifactReapScheduler,
              ProactiveSweepScheduler,
            ]
          : []),
      ],
    };
  }
}
