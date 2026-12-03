import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

/**
 * The `skill.revise` job (D-252).
 *
 * A plain-language revision is a model call bounded at three minutes, and a
 * corrective retry makes it two — so `POST /skills/:id/revise` used to hold an
 * HTTP request open for up to six minutes, through whatever proxy sat in
 * front of the orchestrator. The route now writes a `SkillRevision` row and
 * answers; this queue carries the row's id to a worker, the same shape the
 * compile already has (`skill-compile.queue.ts`).
 *
 * A deployment without Redis has no queue, and there the service runs the
 * job in-process instead (`SkillReviseService.request`), so revising a skill
 * keeps working where it worked before — only the transport differs.
 */
export interface SkillReviseQueue {
  readonly enqueue: (revisionId: string) => Promise<void>;
}

export const SKILL_REVISE_QUEUE = 'SKILL_REVISE_QUEUE';

/** The string is the contract with the worker. */
export const SKILL_REVISE_JOB = 'skill.revise';

@Injectable()
export class BullSkillReviseQueue implements SkillReviseQueue {
  // An explicit token, for the reason `BullSkillCompileQueue` gives.
  constructor(@InjectQueue(SKILL_REVISE_JOB) private readonly queue: Queue) {}

  enqueue = async (revisionId: string): Promise<void> => {
    // The revision id is the job id, so a double enqueue cannot run one
    // revision twice; both retentions are on so the dedupe lasts exactly as
    // long as the job (see `BullSkillCompileQueue.enqueue`).
    await this.queue.add(
      SKILL_REVISE_JOB,
      { revisionId },
      { jobId: revisionId, removeOnComplete: true, removeOnFail: true },
    );
  };
}
