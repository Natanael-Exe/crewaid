import { Module } from '@nestjs/common';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { queuePort } from '../common/queue-core.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import {
  BullTaskSeriesScheduler,
  type TaskSeriesScheduler,
  TASK_SERIES_SCHEDULER,
  UNCONFIGURED_SERIES_SCHEDULER,
} from './task-series.queue.js';
import { TaskSeriesService } from './task-series.service.js';
import { WorkEvents } from './work-events.js';

/** An occurrence can be written without loading HTTP, schedules or the turn producer. */
@Module({
  imports: [PrismaModule, LoggingModule, TurnEventsModule],
  providers: [
    WorkEvents,
    TaskSeriesService,
    queuePort<TaskSeriesScheduler>(
      TASK_SERIES_SCHEDULER,
      BullTaskSeriesScheduler,
      UNCONFIGURED_SERIES_SCHEDULER,
    ),
  ],
  exports: [WorkEvents, TaskSeriesService, TASK_SERIES_SCHEDULER],
})
export class WorkCoreModule {}
