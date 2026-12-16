import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { currentWorker, trackWorkerTask } from '../common/worker-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';

const workerId = randomUUID();
const logger = new Logger('MemoryJobLease');

export const MEMORY_JOB_LEASE_SECONDS = 30;
export const MEMORY_JOB_HEARTBEAT_MS = 10_000;

/**
 * Database-fenced lease for durable `MemoryJob` rows (Wave C4).
 *
 * Uses Postgres `clock_timestamp()` and compare-and-set `(workerId, attemptId, leaseEpoch)`
 * matching `SkillJobLease`: a stalled worker loses authority before any provider
 * call or final commit can write stale results.
 */
export class MemoryJobLease {
  readonly attemptId = randomUUID();
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private renewing = false;
  private claimedEpoch = 0;
  private readonly shutdown = currentWorker()?.signal;
  private readonly abort = () => {
    this.stop();
    this.controller.abort();
  };

  constructor(
    private readonly prisma: PrismaService,
    readonly jobId: string,
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get epoch(): number {
    return this.claimedEpoch;
  }

  async claim(): Promise<boolean> {
    if (this.shutdown?.aborted) return false;
    const rows = await this.prisma.$queryRaw<Array<{ leaseEpoch: number }>>`
      UPDATE "MemoryJob"
      SET status = 'RUNNING'::"MemoryJobStatus",
          "startedAt" = COALESCE("startedAt", clock_timestamp()),
          attempts = attempts + 1,
          "workerId" = ${workerId},
          "attemptId" = ${this.attemptId},
          "leaseEpoch" = "leaseEpoch" + 1,
          "leaseExpiresAt" = clock_timestamp() + interval '30 seconds',
          "updatedAt" = clock_timestamp()
      WHERE id = ${this.jobId}
        AND status = 'PENDING'::"MemoryJobStatus"
        AND "workerId" IS NULL
        AND "attemptId" IS NULL
        AND "leaseExpiresAt" IS NULL
        AND "modelStartedAt" IS NULL
      RETURNING "leaseEpoch"`;
    const row = rows[0];
    if (row === undefined) return false;
    this.claimedEpoch = row.leaseEpoch;
    this.shutdown?.throwIfAborted();
    this.shutdown?.addEventListener('abort', this.abort, { once: true });
    this.timer = setInterval(
      () => trackWorkerTask(this.jobId, this.heartbeat()),
      MEMORY_JOB_HEARTBEAT_MS,
    ).unref();
    return true;
  }

  stop(): void {
    clearInterval(this.timer);
    this.shutdown?.removeEventListener('abort', this.abort);
  }

  /** Commits `modelStartedAt` before any potentially billable provider call. */
  async beforeDispatch(): Promise<void> {
    await this.renew(this.prisma, true);
    this.signal.throwIfAborted();
  }

  /** Verifies and extends lease ownership inside the final committing transaction. */
  async fence(tx: Prisma.TransactionClient): Promise<void> {
    await this.renew(tx, false);
  }

  /** Completes the job atomically under this lease fence. */
  async complete(tx: Prisma.TransactionClient): Promise<void> {
    this.signal.throwIfAborted();
    const changed = await tx.$executeRaw`
      WITH owned AS MATERIALIZED (
        SELECT id, "leaseExpiresAt" AS expires FROM "MemoryJob"
        WHERE id = ${this.jobId}
          AND status = 'RUNNING'::"MemoryJobStatus"
          AND "workerId" = ${workerId}
          AND "attemptId" = ${this.attemptId}
          AND "leaseEpoch" = ${this.claimedEpoch}
        FOR UPDATE
      )
      UPDATE "MemoryJob"
      SET status = 'COMPLETED'::"MemoryJobStatus",
          "endedAt" = clock_timestamp(),
          "workerId" = NULL,
          "attemptId" = NULL,
          "leaseExpiresAt" = NULL,
          error = NULL,
          "updatedAt" = clock_timestamp()
      FROM owned
      WHERE "MemoryJob".id = owned.id AND owned.expires > clock_timestamp()`;
    if (changed !== 1) throw new Error(`Lost memory job lease for ${this.jobId}`);
  }

  /**
   * Hands the job back as PENDING, due at `dueAt`, without counting it done.
   *
   * Only valid before `beforeDispatch`: a deferred job is re-claimed later, and
   * the claim refuses rows with `modelStartedAt` set so a paid attempt is never
   * silently repeated. The attempt counter is rewound for the same reason it
   * exists — it measures failures, and waiting for more messages is not one.
   */
  async defer(tx: Prisma.TransactionClient, dueAt: Date): Promise<void> {
    this.signal.throwIfAborted();
    const changed = await tx.$executeRaw`
      WITH owned AS MATERIALIZED (
        SELECT id, "leaseExpiresAt" AS expires FROM "MemoryJob"
        WHERE id = ${this.jobId}
          AND status = 'RUNNING'::"MemoryJobStatus"
          AND "workerId" = ${workerId}
          AND "attemptId" = ${this.attemptId}
          AND "leaseEpoch" = ${this.claimedEpoch}
          AND "modelStartedAt" IS NULL
        FOR UPDATE
      )
      UPDATE "MemoryJob"
      SET status = 'PENDING'::"MemoryJobStatus",
          "dueAt" = ${dueAt},
          attempts = GREATEST(attempts - 1, 0),
          "workerId" = NULL,
          "attemptId" = NULL,
          "leaseExpiresAt" = NULL,
          "updatedAt" = clock_timestamp()
      FROM owned
      WHERE "MemoryJob".id = owned.id AND owned.expires > clock_timestamp()`;
    if (changed !== 1) throw new Error(`Lost memory job lease for ${this.jobId}`);
  }

  /** Marks the job terminally failed if this worker still owns the lease. */
  async fail(detail: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "MemoryJob"
      SET status = 'FAILED'::"MemoryJobStatus",
          "endedAt" = clock_timestamp(),
          "workerId" = NULL,
          "attemptId" = NULL,
          "leaseExpiresAt" = NULL,
          error = ${detail.slice(0, 1000)},
          "updatedAt" = clock_timestamp()
      WHERE id = ${this.jobId}
        AND status = 'RUNNING'::"MemoryJobStatus"
        AND "workerId" = ${workerId}
        AND "attemptId" = ${this.attemptId}
        AND "leaseEpoch" = ${this.claimedEpoch}`;
  }

  private async heartbeat(): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      await this.renew(this.prisma, false);
    } catch {
      logger.warn(`Lost memory job lease for ${this.jobId}`);
      this.controller.abort();
      this.stop();
    } finally {
      this.renewing = false;
    }
  }

  private async renew(tx: Prisma.TransactionClient, paid: boolean): Promise<void> {
    this.signal.throwIfAborted();
    const changed = await tx.$executeRaw`
      WITH owned AS MATERIALIZED (
        SELECT id, "leaseExpiresAt" AS expires FROM "MemoryJob"
        WHERE id = ${this.jobId}
          AND status = 'RUNNING'::"MemoryJobStatus"
          AND "workerId" = ${workerId}
          AND "attemptId" = ${this.attemptId}
          AND "leaseEpoch" = ${this.claimedEpoch}
        FOR UPDATE
      )
      UPDATE "MemoryJob"
      SET "leaseExpiresAt" = clock_timestamp() + interval '30 seconds',
          "modelStartedAt" = CASE WHEN ${paid}
            THEN COALESCE("modelStartedAt", clock_timestamp())
            ELSE "modelStartedAt" END,
          "updatedAt" = clock_timestamp()
      FROM owned
      WHERE "MemoryJob".id = owned.id AND owned.expires > clock_timestamp()`;
    if (changed !== 1) throw new Error(`Lost memory job lease for ${this.jobId}`);
  }
}
