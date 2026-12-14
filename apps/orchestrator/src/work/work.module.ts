import { Module } from '@nestjs/common';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { LoggingModule } from '../logging/logging.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { DeliverablesController } from './deliverables.controller.js';
import { DeliverablesService } from './deliverables.service.js';
import { GoalsController } from './goals.controller.js';
import { GoalsService } from './goals.service.js';
import { ProjectsController } from './projects.controller.js';
import { ProjectsService } from './projects.service.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';
import { TaskSeriesController } from './task-series.controller.js';
import { TASK_SERIES_SCHEDULES_ENABLED, TaskSeriesReconciler } from './task-series.reconciler.js';
import { TasksController } from './tasks.controller.js';
import { TasksService } from './tasks.service.js';
import { WorkCoreModule } from './work-core.module.js';

/**
 * Work: the user's projects, goals, tasks and deliverables.
 * A record the user and their bots read and write — nothing in this module
 * starts, schedules or messages anything on its own. The one scheduled act is
 * a recurring task's next occurrence, which the user asked for and which puts
 * a card on the board and nothing else.
 */
@Module({
  imports: [PrismaModule, LoggingModule, WorkCoreModule],
  controllers: [
    ProjectsController,
    GoalsController,
    TasksController,
    TaskSeriesController,
    DeliverablesController,
    SearchController,
  ],
  providers: [
    ProjectsService,
    GoalsService,
    TasksService,
    DeliverablesService,
    SearchService,
    TaskSeriesReconciler,
    {
      provide: TASK_SERIES_SCHEDULES_ENABLED,
      inject: [PROCESS_POLICY],
      useFactory: (policy: ProcessPolicy) =>
        policy.ownsSchedules && policy.redisUrl !== null && policy.routineSchedulesEnabled,
    },
  ],
  exports: [ProjectsService, GoalsService, TasksService, DeliverablesService, WorkCoreModule],
})
export class WorkModule {}
