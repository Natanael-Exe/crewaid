import { Inject, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { SkillReviseService } from './skill-revise.service.js';
import { SKILL_REVISE_JOB } from './skill-revise.queue.js';

export interface SkillReviseJobData {
  readonly revisionId: string;
}

/**
 * The worker for `skill.revise` (D-252).
 *
 * Registered under the same switch as the compile worker
 * (`SKILL_COMPILE_WORKER`), for the same reason: a `@Processor` starts a real
 * worker in every Nest context that includes it, and the integration suites
 * share one Redis. Two at a time — a revision is one person waiting on one
 * dialog, and each job resolves its owner's own model.
 */
@Processor(SKILL_REVISE_JOB, { concurrency: 2 })
export class SkillReviseProcessor extends WorkerHost {
  private readonly logger = new Logger(SkillReviseProcessor.name);

  constructor(@Inject(SkillReviseService) private readonly revisions: SkillReviseService) {
    super();
  }

  async process(job: Job<SkillReviseJobData>): Promise<void> {
    await this.revisions.process(job.data.revisionId);
  }

  // Bull only supplies a job ID. It cannot prove which attempt owns the row.
  @OnWorkerEvent('failed')
  onFailed(job: Job<SkillReviseJobData> | undefined, error: Error): void {
    this.logger.error(`skill.revise job ${job?.id ?? 'unknown'} failed: ${error.message}`);
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`skill.revise worker error: ${error.message}`);
  }
}
