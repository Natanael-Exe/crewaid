import { Inject } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  MEMORY_CAPTURE_JOB,
  MEMORY_DREAM_JOB,
  MEMORY_REFLECT_JOB,
} from './memory-job.queue.js';
import { MemoryJobService } from './memory-job.service.js';

export const MEMORY_CAPTURE_CONCURRENCY = 4;
export const MEMORY_DREAM_CONCURRENCY = 2;
export const MEMORY_REFLECT_CONCURRENCY = 2;

type MemoryJobData = { readonly jobId?: string };

@Processor(MEMORY_CAPTURE_JOB, { concurrency: MEMORY_CAPTURE_CONCURRENCY })
export class MemoryCaptureProcessor extends WorkerHost {
  constructor(@Inject(MemoryJobService) private readonly jobs: MemoryJobService) {
    super();
  }

  async process(job: Job<MemoryJobData>): Promise<void> {
    if (typeof job.data?.jobId !== 'string' || job.data.jobId === '') return;
    await this.jobs.processJob(job.data.jobId);
  }
}

@Processor(MEMORY_DREAM_JOB, { concurrency: MEMORY_DREAM_CONCURRENCY })
export class MemoryDreamProcessor extends WorkerHost {
  constructor(@Inject(MemoryJobService) private readonly jobs: MemoryJobService) {
    super();
  }

  async process(job: Job<MemoryJobData>): Promise<void> {
    if (typeof job.data?.jobId !== 'string' || job.data.jobId === '') return;
    await this.jobs.processJob(job.data.jobId);
  }
}

@Processor(MEMORY_REFLECT_JOB, { concurrency: MEMORY_REFLECT_CONCURRENCY })
export class MemoryReflectProcessor extends WorkerHost {
  constructor(@Inject(MemoryJobService) private readonly jobs: MemoryJobService) {
    super();
  }

  async process(job: Job<MemoryJobData>): Promise<void> {
    if (typeof job.data?.jobId !== 'string' || job.data.jobId === '') return;
    await this.jobs.processJob(job.data.jobId);
  }
}
