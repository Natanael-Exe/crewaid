import { currentWorker, trackWorkerTask } from '../common/worker-context.js';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service.js';

const workerId = randomUUID();
const logger = new Logger('SkillJobLease');

/**
 * The queue identifies work. Only Postgres grants a particular delivery the
 * right to spend money or write a result. All clocks here are database clocks.
 */
export class SkillJobLease {
  private readonly attemptId = randomUUID();
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private renewing = false;
  private readonly shutdown = currentWorker()?.signal;
  private readonly abort = () => {
    this.stop();
    this.controller.abort();
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly kind: 'compile' | 'revise',
    readonly id: string,
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  async claim(): Promise<boolean> {
    if (this.shutdown?.aborted) return false;
    const changed =
      this.kind === 'compile'
        ? await this.prisma.$executeRaw`
          UPDATE "Recording"
          SET "compileWorkerId" = ${workerId}, "compileAttemptId" = ${this.attemptId},
              "compileLeaseExpiresAt" = clock_timestamp() + interval '30 seconds'
          WHERE id = ${this.id} AND state = 'COMPILING'
            AND "compileWorkerId" IS NULL AND "compileAttemptId" IS NULL
            AND "compileLeaseExpiresAt" IS NULL AND "compileModelStartedAt" IS NULL`
        : await this.prisma.$executeRaw`
          UPDATE "SkillRevision"
          SET status = 'RUNNING', "startedAt" = clock_timestamp(),
              "workerId" = ${workerId}, "attemptId" = ${this.attemptId},
              "leaseExpiresAt" = clock_timestamp() + interval '30 seconds'
          WHERE id = ${this.id} AND status = 'PENDING'
            AND "workerId" IS NULL AND "attemptId" IS NULL
            AND "leaseExpiresAt" IS NULL AND "modelStartedAt" IS NULL`;
    if (changed !== 1) return false;
    this.shutdown?.throwIfAborted();
    this.shutdown?.addEventListener('abort', this.abort, { once: true });
    this.timer = setInterval(() => trackWorkerTask(this.id, this.heartbeat()), 10_000).unref();
    return true;
  }

  stop(): void {
    clearInterval(this.timer);
    this.shutdown?.removeEventListener('abort', this.abort);
  }

  private async heartbeat(): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      await this.renew(this.prisma);
    } catch {
      // Uncertain renewal is a loss of authority. Recovery can decide whether
      // another worker may try again by inspecting the committed paid marker.
      logger.warn(`Lost skill ${this.kind} lease for ${this.id}`);
      this.controller.abort();
      this.stop();
    } finally {
      this.renewing = false;
    }
  }

  /** Autocommit the first paid marker before calling out, including judgement. */
  async beforeDispatch(): Promise<void> {
    await this.renew(this.prisma, true);
    this.signal.throwIfAborted();
  }

  /** Renew under the transaction's row lock. The terminal write and any
   * draft commit together, or roll back if this attempt has lost ownership. */
  async fence(tx: Prisma.TransactionClient): Promise<void> {
    await this.renew(tx);
  }

  private async renew(tx: Prisma.TransactionClient, paid = false): Promise<void> {
    this.signal.throwIfAborted();
    // A plain UPDATE can evaluate its time predicate before waiting on a
    // concurrent row lock. Materialize the locked claim first so that a
    // blocked heartbeat or dispatch can never revive an expired lease.
    const changed =
      this.kind === 'compile'
        ? await tx.$executeRaw`
          WITH owned AS MATERIALIZED (
            SELECT id, "compileLeaseExpiresAt" AS expires FROM "Recording"
            WHERE id = ${this.id} AND state = 'COMPILING'
              AND "compileWorkerId" = ${workerId} AND "compileAttemptId" = ${this.attemptId}
            FOR UPDATE
          )
          UPDATE "Recording"
          SET "compileLeaseExpiresAt" = clock_timestamp() + interval '30 seconds',
              "compileModelStartedAt" = CASE WHEN ${paid}
                THEN COALESCE("compileModelStartedAt", clock_timestamp()) ELSE "compileModelStartedAt" END
          FROM owned
          WHERE "Recording".id = owned.id AND owned.expires > clock_timestamp()`
        : await tx.$executeRaw`
          WITH owned AS MATERIALIZED (
            SELECT id, "leaseExpiresAt" AS expires FROM "SkillRevision"
            WHERE id = ${this.id} AND status = 'RUNNING'
              AND "workerId" = ${workerId} AND "attemptId" = ${this.attemptId}
            FOR UPDATE
          )
          UPDATE "SkillRevision"
          SET "leaseExpiresAt" = clock_timestamp() + interval '30 seconds',
              "modelStartedAt" = CASE WHEN ${paid}
                THEN COALESCE("modelStartedAt", clock_timestamp()) ELSE "modelStartedAt" END
          FROM owned
          WHERE "SkillRevision".id = owned.id AND owned.expires > clock_timestamp()`;
    if (changed !== 1) this.controller.abort();
    this.signal.throwIfAborted();
  }
}
