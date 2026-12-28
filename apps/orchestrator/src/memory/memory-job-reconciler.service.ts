import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { MemoryJobKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { readMemoryDistillIntervalMs } from '../agent/agent-loop.config.js';
import { MemoryDistillService } from './memory-distill.service.js';
import { MemoryDreamService } from './memory-dream.service.js';
import { MemoryJobService } from './memory-job.service.js';
import { MEMORY_JOB_QUEUE, type MemoryJobQueue } from './memory-job.queue.js';

const RECONCILE_SWEEP_MS = 60_000;
const BACKLOG_SCAN_MS = 15 * 60_000;
/** Hourly, so every owner's 02:00–06:00 local window is visited at least once a night. */
const DREAM_SCAN_MS = 60 * 60_000;
const BATCH = 50;
const INTERRUPTED_AFTER_MODEL =
  'Memory worker stopped after starting a model call; marked FAILED to avoid unbounded duplicate charges.';

interface ExpiredCandidate {
  id: string;
  kind: MemoryJobKind;
  workerId: string | null;
  attemptId: string | null;
  leaseEpoch: number;
  leaseExpiresAt: Date | null;
  paid: boolean;
}

/**
 * Server-only (`ownsMaintenance`) reconciler for durable `MemoryJob` rows (Wave C4).
 *
 * 1. Releases expired `RUNNING` leases (marking `FAILED` if `modelStartedAt IS NOT NULL`
 *    so a crash mid-model call never loops paid retries blindly, or returning to `PENDING`
 *    if the crash happened before dispatch).
 * 2. Re-enqueues due `PENDING` jobs whose Redis publish was deferred during an outage.
 * 3. Runs a bounded 15-minute backlog scan so missed debounced triggers never strand a bot.
 * 4. Hourly, schedules nightly consolidation for changed scopes when it is enabled.
 */
@Injectable()
export class MemoryJobReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MemoryJobReconciler.name);
  private reconcileTimer: NodeJS.Timeout | undefined;
  private backlogTimer: NodeJS.Timeout | undefined;
  private dreamTimer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MemoryDistillService) private readonly distill: MemoryDistillService,
    @Inject(MemoryJobService) private readonly jobs: MemoryJobService,
    @Optional() @Inject(MEMORY_JOB_QUEUE) private readonly queue?: MemoryJobQueue | null,
    @Optional() @Inject(MemoryDreamService) private readonly dreams?: MemoryDreamService,
  ) {}

  onApplicationBootstrap(): void {
    this.start();
  }

  start(): void {
    if (this.reconcileTimer !== undefined) return;
    void this.sweep();
    this.reconcileTimer = setInterval(() => void this.sweep(), RECONCILE_SWEEP_MS).unref();
    if (readMemoryDistillIntervalMs(process.env['AGENT_MEMORY_DISTILL_INTERVAL_MS']) > 0) {
      this.backlogTimer = setInterval(() => {
        // Caught here because nothing awaits a timer: a rejection that escapes
        // one is unhandled, and ends the process over a missed optional scan.
        void this.scanBacklog().catch((error: unknown) =>
          this.logger.warn(
            `Memory backlog scan failed: ${error instanceof Error ? error.message : 'unknown'}`,
          ),
        );
      }, BACKLOG_SCAN_MS).unref();
    }
    if (this.dreams !== undefined && this.dreams.mode !== 'off') {
      this.dreamTimer = setInterval(() => {
        void this.dreams
          ?.scheduleDue()
          .catch((error: unknown) =>
            this.logger.warn(
              `Memory consolidation scheduling failed: ${error instanceof Error ? error.message : 'unknown'}`,
            ),
          );
      }, DREAM_SCAN_MS).unref();
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.reconcileTimer);
    clearInterval(this.backlogTimer);
    clearInterval(this.dreamTimer);
    this.reconcileTimer = undefined;
    this.backlogTimer = undefined;
    this.dreamTimer = undefined;
    await this.running;
  }

  sweep(): Promise<void> {
    this.running ??= this.runSweep()
      .catch((error: unknown) => {
        this.logger.warn(
          `Memory job recovery sweep failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async runSweep(): Promise<void> {
    const expired = await this.prisma.$queryRaw<ExpiredCandidate[]>`
      SELECT id, kind, "workerId", "attemptId", "leaseEpoch", "leaseExpiresAt",
             "modelStartedAt" IS NOT NULL AS paid
      FROM "MemoryJob"
      WHERE status = 'RUNNING'::"MemoryJobStatus"
        AND "leaseExpiresAt" <= clock_timestamp()
      ORDER BY "leaseExpiresAt" ASC
      LIMIT ${BATCH}`;

    for (const row of expired) {
      const changed = await this.prisma.$executeRaw`
        UPDATE "MemoryJob"
        SET status = CASE WHEN ${row.paid} THEN 'FAILED' ELSE 'PENDING' END::"MemoryJobStatus",
            error = ${row.paid ? INTERRUPTED_AFTER_MODEL : null},
            "endedAt" = CASE WHEN ${row.paid} THEN clock_timestamp() ELSE NULL END,
            "workerId" = NULL,
            "attemptId" = NULL,
            "leaseExpiresAt" = NULL,
            "updatedAt" = clock_timestamp()
        WHERE id = ${row.id}
          AND status = 'RUNNING'::"MemoryJobStatus"
          AND "workerId" = ${row.workerId}
          AND "attemptId" = ${row.attemptId}
          AND "leaseEpoch" = ${row.leaseEpoch}
          AND "leaseExpiresAt" = ${row.leaseExpiresAt}
          AND ("modelStartedAt" IS NOT NULL) = ${row.paid}`;
      if (changed === 1 && !row.paid && this.queue !== undefined && this.queue !== null) {
        await this.queue.enqueue(row.id, row.kind).catch(() => undefined);
      }
    }

    if (this.queue === undefined || this.queue === null) return;
    const duePending = await this.prisma.$queryRaw<Array<{ id: string; kind: MemoryJobKind }>>`
      SELECT id, kind
      FROM "MemoryJob"
      WHERE status = 'PENDING'::"MemoryJobStatus"
        AND "dueAt" <= clock_timestamp()
        AND "workerId" IS NULL
        AND "attemptId" IS NULL
        AND "leaseExpiresAt" IS NULL
      ORDER BY "dueAt" ASC
      LIMIT ${BATCH}`;
    for (const row of duePending) {
      await this.queue.enqueue(row.id, row.kind).catch(() => undefined);
    }
  }

  async scanBacklog(): Promise<number> {
    if (readMemoryDistillIntervalMs(process.env['AGENT_MEMORY_DISTILL_INTERVAL_MS']) <= 0) {
      return 0;
    }
    const dueBots = await this.distill.listDueBots(BATCH);
    let scheduled = 0;
    for (const bot of dueBots) {
      const id = await this.jobs.scheduleDebouncedCapture(bot.userId, bot.botId, 0);
      if (id !== null) scheduled += 1;
    }
    return scheduled;
  }
}
