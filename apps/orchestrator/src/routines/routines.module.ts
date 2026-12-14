import { Module } from '@nestjs/common';
import { PROCESS_POLICY, queuePort } from '../common/queue-core.module.js';
import type { ProcessPolicy } from '../common/process-policy.js';

import { BotsModule } from '../bots/bots.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { ModelsModule } from '../models/models.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SkillsModule } from '../skills/skills.module.js';
import { FollowupsService } from './followups.service.js';
import {
  BullRoutineScheduler,
  ROUTINE_SCHEDULER,
  UNCONFIGURED_SCHEDULER,
} from './routine.queue.js';
import { RoutineRunnerService } from './routine-runner.service.js';
import { RoutinesController } from './routines.controller.js';
import { RoutinesService } from './routines.service.js';
import { RoutineToolsRegistrar } from './routine-tools.registrar.js';
import {
  ROUTINE_SCHEDULES_ENABLED,
  RoutineScheduleReconciler,
} from './routine-schedule.reconciler.js';

/**
 * Routines.
 *
 * `BotsModule` for the message and turn services a prompt routine uses, and
 * `SkillsModule` for the skill run a skill routine uses. Neither knows this
 * module exists: a routine is a caller of both, the way `InterbotModule` is
 * a caller of `BotsModule`.
 */
@Module({
  imports: [PrismaModule, LoggingModule, BotsModule, ModelsModule, SkillsModule],
  controllers: [RoutinesController],
  providers: [
    RoutinesService,
    FollowupsService,
    RoutineToolsRegistrar,
    RoutineRunnerService,
    RoutineScheduleReconciler,
    {
      provide: ROUTINE_SCHEDULES_ENABLED,
      inject: [PROCESS_POLICY],
      useFactory: (policy: ProcessPolicy) =>
        policy.ownsSchedules && policy.redisUrl !== null && policy.routineSchedulesEnabled,
    },
    queuePort(ROUTINE_SCHEDULER, BullRoutineScheduler, UNCONFIGURED_SCHEDULER),
  ],
  exports: [ROUTINE_SCHEDULER, RoutineRunnerService, FollowupsService],
})
export class RoutinesModule {}
