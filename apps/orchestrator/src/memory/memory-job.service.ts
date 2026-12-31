import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { MemoryJob, MemoryJobKind, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { MemoryJobLease } from './memory-job-lease.js';
import { MEMORY_JOB_QUEUE, type MemoryJobQueue } from './memory-job.queue.js';
import { MemoryDistillService } from './memory-distill.service.js';
import { readMemoryDistillIntervalMs } from '../agent/agent-loop.config.js';

/** Default debounce window (3 minutes) after durable turn settlement before capturing deltas. */
export const MEMORY_CAPTURE_DEBOUNCE_MS = 3 * 60 * 1_000;

/** A job that has failed this many times stays FAILED until its key changes. */
export const MEMORY_JOB_MAX_ATTEMPTS = 4;

/** First retry delay after a failure; doubles per attempt (5, 10, 20 minutes). */
export const MEMORY_JOB_RETRY_BASE_MS = 5 * 60 * 1_000;

function isImmediateCapture(payload: Prisma.JsonValue): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    payload['immediate'] === true
  );
}

export type MemoryJobHandler = (job: MemoryJob, lease: MemoryJobLease) => Promise<void>;

/**
 * Durable Postgres-first producer and leased execution dispatcher for Wave C
 * background memory jobs (`CAPTURE`, `DREAM`, `REFLECT`).
 *
 * Intent rows are committed in Postgres first with a unique `dedupeKey`; Redis
 * carries only `{ jobId }`. Queue outages leave the `PENDING` row intact for
 * `MemoryJobReconciler` to pick up later without losing work or creating dupes.
 */
@Injectable()
export class MemoryJobService {
  private readonly logger = new Logger(MemoryJobService.name);
  private readonly handlers = new Map<MemoryJobKind, MemoryJobHandler>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MemoryDistillService) private readonly distill: MemoryDistillService,
    @Optional() @Inject(MEMORY_JOB_QUEUE) private readonly queue?: MemoryJobQueue | null,
  ) {
    this.handlers.set('CAPTURE', async (job, lease) => {
      if (job.botId === null) {
        await this.prisma.$transaction(async (tx) => {
          await lease.complete(tx);
        });
        return;
      }
      await this.distill.processCaptureJob({
        userId: job.userId,
        botId: job.botId,
        lease,
        immediate: isImmediateCapture(job.payload),
      });
    });
  }

  /** Allows Dream and Reflexion services to bind their leased handlers without circular DI. */
  registerHandler(kind: MemoryJobKind, handler: MemoryJobHandler): void {
    this.handlers.set(kind, handler);
  }

  /**
   * Schedules a debounced delta capture after durable turn settlement.
   * Honors `AGENT_MEMORY_DISTILL_INTERVAL_MS=0` as a hard off switch.
   *
   * `immediate` reads the window now however short it is. It has a key of its
   * own because a debounced job for the same watermark is usually still
   * waiting, and the queue ignores a second add of that job.
   */
  async scheduleDebouncedCapture(
    userId: string,
    botId: string,
    delayMs = MEMORY_CAPTURE_DEBOUNCE_MS,
    options?: { readonly immediate?: boolean },
  ): Promise<string | null> {
    if (readMemoryDistillIntervalMs(process.env['AGENT_MEMORY_DISTILL_INTERVAL_MS']) <= 0) {
      return null;
    }
    const watermark = await this.prisma.memoryDistillation.findFirst({
      where: { botId, bot: { userId } },
      select: { throughSequence: true },
    });
    const seq = watermark?.throughSequence ?? 0;
    const immediate = options?.immediate === true;
    const dedupeKey = `capture:${userId}:${botId}:seq:${String(seq)}${immediate ? ':now' : ''}`;
    return this.scheduleJob({
      userId,
      kind: 'CAPTURE',
      dedupeKey,
      botId,
      payload: { afterSequence: seq, ...(immediate ? { immediate: true } : {}) },
      delayMs,
      reopen: 'settled',
    });
  }

  async scheduleJob(input: {
    readonly userId: string;
    readonly kind: MemoryJobKind;
    readonly dedupeKey: string;
    readonly botId?: string | null | undefined;
    readonly groupId?: string | null | undefined;
    readonly payload?: Prisma.InputJsonValue | undefined;
    readonly delayMs?: number | undefined;
    /**
     * Which settled rows sharing the key may run again. `failed` (the
     * default) retries failures with backoff and leaves completed work done:
     * a nightly or per-run job that finished must not repeat. `settled` also
     * re-opens completed rows, for keys like the capture watermark whose
     * completion does not always move the key on.
     */
    readonly reopen?: 'failed' | 'settled' | undefined;
  }): Promise<string> {
    const dueAt = new Date(Date.now() + Math.max(0, input.delayMs ?? 0));
    let jobId: string;
    let shouldEnqueue = true;

    const existing = await this.prisma.memoryJob.findFirst({
      where: { dedupeKey: input.dedupeKey, userId: input.userId },
      select: { id: true, status: true },
    });
    if (existing !== null) {
      jobId = existing.id;
      shouldEnqueue =
        existing.status === 'PENDING' ||
        (await this.rearm(
          input.userId,
          existing.id,
          dueAt,
          input.payload,
          input.reopen ?? 'failed',
        ));
    } else {
      try {
        const created = await this.prisma.memoryJob.create({
          data: {
            userId: input.userId,
            kind: input.kind,
            dedupeKey: input.dedupeKey,
            botId: input.botId ?? null,
            groupId: input.groupId ?? null,
            payload: input.payload ?? {},
            dueAt,
          },
          select: { id: true },
        });
        jobId = created.id;
      } catch (error) {
        // Concurrent replica converged on the same unique `dedupeKey`.
        const raced = await this.prisma.memoryJob.findFirst({
          where: { dedupeKey: input.dedupeKey, userId: input.userId },
          select: { id: true, status: true },
        });
        if (raced === null) throw error;
        jobId = raced.id;
        shouldEnqueue =
          raced.status === 'PENDING' ||
          (await this.rearm(
            input.userId,
            raced.id,
            dueAt,
            input.payload,
            input.reopen ?? 'failed',
          ));
      }
    }

    if (shouldEnqueue && this.queue !== undefined && this.queue !== null) {
      try {
        await this.queue.enqueue(jobId, input.kind, { delayMs: input.delayMs });
      } catch (error) {
        // Leave the durable PENDING row in Postgres for MemoryJobReconciler.
        this.logger.warn(
          `Deferred enqueue for memory job ${jobId} (${input.kind}): ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        );
      }
    }
    return jobId;
  }

  /**
   * Re-opens a settled intent that shares this dedupe key (see `reopen`).
   *
   * The key deduplicates LIVE work, not history. A capture keyed by its
   * watermark that completed without advancing it (a short window deferred,
   * sources deleted mid-generation) or failed on a provider hiccup would
   * otherwise block that bot's capture forever, because every later
   * settlement computes the same key. A completed or cancelled row re-opens at
   * once; a failed one only after an exponential backoff and below
   * `MEMORY_JOB_MAX_ATTEMPTS`, so a window that keeps failing stays visibly
   * FAILED with its error instead of paying for the same refusal on a loop.
   */
  private async rearm(
    userId: string,
    id: string,
    dueAt: Date,
    payload: Prisma.InputJsonValue | undefined,
    reopen: 'failed' | 'settled',
  ): Promise<boolean> {
    const fields = {
      status: 'PENDING' as const,
      dueAt,
      error: null,
      startedAt: null,
      endedAt: null,
      modelStartedAt: null,
      ...(payload === undefined ? {} : { payload }),
    };
    if (reopen === 'settled') {
      const settled = await this.prisma.memoryJob.updateMany({
        where: {
          id,
          userId,
          workerId: null,
          attemptId: null,
          status: { in: ['COMPLETED', 'CANCELLED'] },
        },
        data: { ...fields, attempts: 0 },
      });
      if (settled.count === 1) return true;
    }
    const now = Date.now();
    const tiers = Array.from({ length: MEMORY_JOB_MAX_ATTEMPTS }, (_, attempts) => ({
      status: 'FAILED' as const,
      attempts,
      endedAt: {
        lte: new Date(now - MEMORY_JOB_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1)),
      },
    }));
    const failed = await this.prisma.memoryJob.updateMany({
      where: { id, userId, workerId: null, attemptId: null, OR: tiers },
      data: fields,
    });
    return failed.count === 1;
  }

  /** Claims the job's database lease and runs its fenced handler. */
  async processJob(jobId: string): Promise<'completed' | 'skipped' | 'failed'> {
    const lease = new MemoryJobLease(this.prisma, jobId);
    const claimed = await lease.claim();
    if (!claimed) return 'skipped';

    try {
      const job = await this.prisma.memoryJob.findUnique({ where: { id: jobId } });
      if (job === null) return 'skipped';
      const handler = this.handlers.get(job.kind);
      if (handler === undefined) {
        await lease.fail(`No memory job handler registered for ${job.kind}`);
        return 'failed';
      }
      await handler(job, lease);
      return 'completed';
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown';
      await lease.fail(detail).catch(() => undefined);
      this.logger.warn(`Memory job ${jobId} failed: ${detail}`);
      return 'failed';
    } finally {
      lease.stop();
    }
  }
}
