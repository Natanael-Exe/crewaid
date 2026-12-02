import { Inject, Logger, Optional } from '@nestjs/common';
import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';

import { StructuredLogger } from '../logging/structured-logger.js';
import { FOLLOWUP_JOB, ROUTINE_JOB, type RoutineQueueJobData } from './routine.queue.js';
import { FollowupsService, type FollowupFireOutcome } from './followups.service.js';
import { heldBy } from './routine-overlap.js';
import { RoutineRunnerService, type RoutineRunOutcome } from './routine-runner.service.js';

/**
 * How many firings this process works on at once (D-249).
 *
 * Prompt routines no longer cold-boot sandboxes unconditionally, so 16 slots
 * allow morning spikes and one-shot follow-ups to run concurrently without
 * stalling unrelated bots behind one slow turn.
 */
export const ROUTINE_CONCURRENCY = 16;

@Processor(ROUTINE_JOB, { concurrency: ROUTINE_CONCURRENCY })
export class RoutineProcessor extends WorkerHost {
  private readonly logger = new Logger(RoutineProcessor.name);

  constructor(
    @Inject(RoutineRunnerService) private readonly runner: RoutineRunnerService,
    @InjectQueue(ROUTINE_JOB) private readonly queue: Queue<RoutineQueueJobData>,
    @Inject(StructuredLogger) private readonly structured: StructuredLogger,
    @Optional() @Inject(FollowupsService) private readonly followups?: FollowupsService,
  ) {
    super();
  }

  async process(job: Job<RoutineQueueJobData>): Promise<RoutineRunOutcome | FollowupFireOutcome> {
    if (job.name === FOLLOWUP_JOB || 'followupId' in job.data) {
      const followupId = 'followupId' in job.data ? job.data.followupId : '';
      if (this.followups === undefined || followupId === '') {
        return { kind: 'skipped', reason: 'gone' };
      }
      return this.followups.fire(followupId);
    }
    const routineId = job.data.routineId;
    const active = await this.queue.getActive();
    const holder = heldBy(
      { id: job.id, timestamp: job.timestamp, routineId },
      active.map((other) => ({
        id: other.id,
        timestamp: other.timestamp,
        routineId: routineIdOf(other.data),
      })),
    );
    if (holder !== null) {
      this.structured.info('routine.run.skipped', {
        routineId,
        reason: 'overlap',
        jobId: job.id ?? null,
        heldByJobId: holder.id ?? null,
      });
      return { kind: 'skipped', heldByJobId: holder.id ?? null };
    }
    return this.runner.run(routineId);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<RoutineQueueJobData> | undefined, error: Error): void {
    const label =
      job === undefined
        ? 'routine unknown'
        : 'followupId' in job.data
          ? `followup ${job.data.followupId}`
          : `routine ${job.data.routineId}`;
    this.logger.error(
      `${ROUTINE_JOB} job ${job?.id ?? 'unknown'} (${label}) failed: ${error.message}`,
    );
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`${ROUTINE_JOB} worker error: ${error.message}`);
  }
}

/**
 * An active job's routine id, read defensively: the active set is the whole
 * queue's, and a job whose data is not a firing names no routine to hold.
 */
function routineIdOf(data: unknown): string {
  if (data !== null && typeof data === 'object' && 'routineId' in data) {
    const { routineId } = data;
    if (typeof routineId === 'string') return routineId;
  }
  return '';
}
