import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { ProducerQueuesService, type ProducerQueues } from '../common/producer-queues.service.js';
import { queueRedisUrl } from '../common/queue-config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readProactiveSweepIntervalMs } from './proactive.config.js';
import { ProactiveService } from './proactive.service.js';
import { ProactiveRunnerService } from './proactive-runner.service.js';

/** Queue and job name matching the Task 7 BullMQ repeatable job contract. */
export const PROACTIVE_SWEEP_JOB = 'crewaid-proactive-sweep';

/** The single repeatable scheduler ID held by this queue in Redis. */
export const PROACTIVE_SWEEP_SCHEDULER_ID = 'proactive-sweep';

/** DI token: whether periodic sweeping runs through BullMQ rather than an interval. */
export const PROACTIVE_SWEEP_ON_QUEUE = 'PROACTIVE_SWEEP_ON_QUEUE';

/** DI token: `PROACTIVE_SWEEP_INTERVAL_MS` (`0` disables periodic sweeping). */
export const PROACTIVE_SWEEP_INTERVAL = 'PROACTIVE_SWEEP_INTERVAL';

/** Transaction-scoped Postgres advisory lock key namespace for proactive user claims. */
const PROACTIVE_USER_LOCK_NAMESPACE = 5_390_043;
const SWEEP_BATCH_LIMIT = 50;
const SWEEP_CONCURRENCY = 4;
const CLAIM_LEASE_MS = 10 * 60_000;

export function describeProactiveSweepScheduling(env: NodeJS.ProcessEnv = process.env): {
  redisUrl: string | null;
  intervalMs: number;
} {
  return {
    redisUrl: queueRedisUrl(env['REDIS_URL']),
    intervalMs: readProactiveSweepIntervalMs(env['PROACTIVE_SWEEP_INTERVAL_MS']),
  };
}

/**
 * Claims due accounts in bounded batches under per-user Postgres advisory
 * locks and delegates evaluation + Stage 1/2 + Main Bot delivery to
 * `ProactiveRunnerService`.
 *
 * Also lazily seeds `ProactiveSettings` (with staggered 12h grace `nextDueAt`)
 * for existing accounts that have a `MAIN` bot but no row yet.
 */
@Injectable()
export class ProactiveSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProactiveSweepService.name);
  private timer: NodeJS.Timeout | undefined;
  private active: Promise<{ backfilled: number; claimed: number }> | null = null;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProactiveService) private readonly proactive: ProactiveService,
    @Inject(ProactiveRunnerService) private readonly runner: ProactiveRunnerService,
    @Optional() @Inject(PROACTIVE_SWEEP_ON_QUEUE) private readonly onQueue: boolean = false,
    @Optional() @Inject(PROACTIVE_SWEEP_INTERVAL) private readonly intervalMs: number = 0,
  ) {}

  onModuleInit(): void {
    if (this.onQueue || this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        this.logger.warn(
          `proactive interval sweep failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async sweep(now: Date = new Date()): Promise<{ backfilled: number; claimed: number }> {
    if (this.active !== null) return this.active;
    const pass = this.runPass(now).finally(() => {
      this.active = null;
    });
    this.active = pass;
    return pass;
  }

  private async runPass(now: Date): Promise<{ backfilled: number; claimed: number }> {
    const missing = await this.prisma.user.findMany({
      where: {
        proactiveSettings: { is: null },
        bots: { some: { kind: 'MAIN' } },
      },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_BATCH_LIMIT,
      select: { id: true },
    });

    let backfilled = 0;
    for (const user of missing) {
      try {
        await this.proactive.ensureSettings(user.id);
        backfilled += 1;
      } catch (error: unknown) {
        this.logger.warn(
          `Failed to backfill ProactiveSettings for ${user.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const dueRows = await this.prisma.proactiveSettings.findMany({
      where: {
        enabled: true,
        pausedByBackoffAt: null,
        OR: [{ nextDueAt: null }, { nextDueAt: { lte: now } }],
      },
      orderBy: { nextDueAt: 'asc' },
      take: SWEEP_BATCH_LIMIT,
      select: { userId: true },
    });

    let claimed = 0;
    let nextIndex = 0;
    const workerCount = Math.min(SWEEP_CONCURRENCY, dueRows.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < dueRows.length) {
        const entry = dueRows[nextIndex];
        nextIndex += 1;
        if (entry === undefined) break;

        const acquired = await this.claimDueUser(entry.userId, now).catch(() => false);
        if (!acquired) continue;

        claimed += 1;
        try {
          await this.runner.runForUser(entry.userId, { now });
        } catch (error: unknown) {
          this.logger.warn(
            `Proactive sweep run failed for ${entry.userId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    });

    await Promise.all(workers);
    return { backfilled, claimed };
  }

  /**
   * Acquires a transaction-scoped per-user Postgres advisory lock so two
   * sweep workers never evaluate the same account simultaneously, then records
   * a short `lastEvaluatedAt` lease before releasing the DB connection prior to
   * model/sandbox work.
   */
  private async claimDueUser(userId: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(${PROACTIVE_USER_LOCK_NAMESPACE}::int, hashtext(${userId})) AS locked
      `;
      if (rows[0]?.locked !== true) return false;

      const current = await tx.proactiveSettings.findUnique({
        where: { userId },
        select: {
          enabled: true,
          pausedByBackoffAt: true,
          nextDueAt: true,
          lastEvaluatedAt: true,
        },
      });
      if (current === null || !current.enabled || current.pausedByBackoffAt !== null) {
        return false;
      }
      if (current.nextDueAt !== null && now < current.nextDueAt) {
        return false;
      }
      if (
        current.lastEvaluatedAt !== null &&
        now.getTime() - current.lastEvaluatedAt.getTime() < CLAIM_LEASE_MS
      ) {
        return false;
      }

      await tx.proactiveSettings.update({
        where: { userId },
        data: { lastEvaluatedAt: now },
      });
      return true;
    });
  }
}

/** Registers or clears the repeatable proactive sweep job in Redis on boot. */
@Injectable()
export class ProactiveSweepScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(ProactiveSweepScheduler.name);

  constructor(
    @Inject(ProducerQueuesService) private readonly queues: ProducerQueues,
    @Inject(PROACTIVE_SWEEP_INTERVAL) private readonly intervalMs: number,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.apply();
    } catch (error: unknown) {
      this.logger.warn(
        `proactive sweep schedule could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  async apply(): Promise<void> {
    if (this.intervalMs === 0) {
      await this.queues.withReadyQueue(PROACTIVE_SWEEP_JOB, (queue) =>
        queue.removeJobScheduler(PROACTIVE_SWEEP_SCHEDULER_ID),
      );
      await this.queues.withReadyQueue(PROACTIVE_SWEEP_JOB, (queue) => queue.drain(true));
      this.logger.log('periodic proactive sweep disabled');
      return;
    }
    await this.queues.withReadyQueue(PROACTIVE_SWEEP_JOB, (queue) => queue.setGlobalConcurrency(1));
    await this.queues.withReadyQueue(PROACTIVE_SWEEP_JOB, (queue) =>
      queue.upsertJobScheduler(
        PROACTIVE_SWEEP_SCHEDULER_ID,
        { every: this.intervalMs },
        { name: PROACTIVE_SWEEP_JOB, data: {} },
      ),
    );
  }
}

/** BullMQ worker executing periodic proactive sweep passes when enabled. */
@Processor(PROACTIVE_SWEEP_JOB, { concurrency: 1 })
export class ProactiveSweepProcessor extends WorkerHost {
  private readonly logger = new Logger(ProactiveSweepProcessor.name);

  constructor(@Inject(ProactiveSweepService) private readonly sweeper: ProactiveSweepService) {
    super();
  }

  process(): Promise<{ backfilled: number; claimed: number }> {
    return this.sweeper.sweep();
  }

  @OnWorkerEvent('failed')
  onFailed(_job: unknown, error: Error): void {
    this.logger.error(`${PROACTIVE_SWEEP_JOB} failed: ${error.message}`);
  }
}
