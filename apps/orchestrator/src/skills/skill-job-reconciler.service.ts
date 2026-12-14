import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { ProducerQueuesService } from '../common/producer-queues.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  SKILL_COMPILE_JOB,
  SKILL_COMPILE_QUEUE,
  type SkillCompileQueue,
} from './skill-compile.queue.js';
import {
  SKILL_REVISE_JOB,
  SKILL_REVISE_QUEUE,
  type SkillReviseQueue,
} from './skill-revise.queue.js';

const BATCH = 50;
const SWEEP_MS = 15_000;
const INTERRUPTED =
  'The skill worker stopped after starting a model call. It may have been billed. Please retry explicitly.';

type Kind = 'compile' | 'revise';
interface Candidate {
  id: string;
  ceiling: string;
  botId: string | null;
  workerId: string | null;
  attemptId: string | null;
  expires: Date | null;
  paid: boolean;
}

/** Only a maintenance owner starts this loop. A Bull stall can remove a job
 * while its original delivery still has a valid database lease. */
@Injectable()
export class SkillJobReconciler implements OnModuleDestroy {
  private readonly logger = new Logger(SkillJobReconciler.name);
  private readonly cursor: Partial<Record<Kind, { after: string; ceiling: string }>> = {};
  private running: Promise<void> | undefined;
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(ProducerQueuesService) private readonly queues: ProducerQueuesService,
    @Inject(SKILL_COMPILE_QUEUE) private readonly compiles: SkillCompileQueue,
    @Inject(SKILL_REVISE_QUEUE) private readonly revisions: SkillReviseQueue,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS).unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  sweep(): Promise<void> {
    this.running ??= Promise.allSettled([this.page('compile'), this.page('revise')])
      .then((results) => {
        for (const result of results) {
          if (result.status === 'rejected')
            this.logger.warn('Skill recovery scan failed, retrying next sweep');
        }
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** Cap each scan at the highest ID visible on its first page. Otherwise
   * steady arrivals can keep an older failed repair behind the cursor forever.
   * Read one extra candidate to detect a full final page without an empty tick. */
  private async page(kind: Kind): Promise<void> {
    const { after = '', ceiling = null } = this.cursor[kind] ?? {};
    const rows =
      kind === 'compile'
        ? await this.prisma.$queryRaw<Candidate[]>`
          WITH bounds AS (
            SELECT COALESCE(${ceiling}::text, (SELECT max(id) FROM "Recording")) AS ceiling
          )
          SELECT id, ceiling, "botId", "compileWorkerId" AS "workerId", "compileAttemptId" AS "attemptId",
                 "compileLeaseExpiresAt" AS expires, "compileModelStartedAt" IS NOT NULL AS paid
          FROM "Recording" CROSS JOIN bounds
          WHERE state = 'COMPILING' AND id > ${after} AND id <= ceiling
            AND ("compileLeaseExpiresAt" <= clock_timestamp()
              OR ("compileLeaseExpiresAt" IS NULL AND "compileAttemptId" IS NULL
                AND "compileWorkerId" IS NULL AND "compileModelStartedAt" IS NULL
                AND COALESCE("endedAt", "startedAt") <= clock_timestamp() - interval '15 seconds'))
          ORDER BY id LIMIT ${BATCH + 1}`
        : await this.prisma.$queryRaw<Candidate[]>`
          WITH bounds AS (
            SELECT COALESCE(${ceiling}::text, (SELECT max(id) FROM "SkillRevision")) AS ceiling
          )
          SELECT r.id, ceiling, s."botId", r."workerId", r."attemptId", r."leaseExpiresAt" AS expires,
                 r."modelStartedAt" IS NOT NULL AS paid
          FROM "SkillRevision" r JOIN "Skill" s ON s.id = r."skillId"
          CROSS JOIN bounds
          WHERE r.id > ${after} AND r.id <= ceiling
            AND ((r.status = 'RUNNING' AND r."leaseExpiresAt" <= clock_timestamp())
              OR (r.status = 'PENDING' AND r."leaseExpiresAt" IS NULL AND r."attemptId" IS NULL
                AND r."workerId" IS NULL AND r."modelStartedAt" IS NULL
                AND r."createdAt" <= clock_timestamp() - interval '15 seconds'))
          ORDER BY r.id LIMIT ${BATCH + 1}`;
    if (rows.length > BATCH) {
      rows.pop();
      const last = rows[BATCH - 1]!;
      this.cursor[kind] = { after: last.id, ceiling: last.ceiling };
    } else {
      delete this.cursor[kind];
    }
    await Promise.all(
      rows.map(async (row) => {
        try {
          if (row.expires !== null && !(await this.release(kind, row))) return;
          await this.repair(kind, row.id);
        } catch {
          // Even a definite queue refusal here is transient. Leave the durable
          // intent in place and check both systems again on the next pass.
          this.logger.warn(`Deferred skill ${kind} recovery for ${row.id}`);
        }
      }),
    );
  }

  /** Single-statement transactions. A heartbeat, replacement or paid marker
   * committed after the scan invalidates this exact snapshot. */
  private async release(kind: Kind, row: Candidate): Promise<boolean> {
    const changed =
      kind === 'compile'
        ? await this.prisma.$executeRaw`
          UPDATE "Recording"
          SET state = CASE WHEN ${row.paid} THEN 'FAILED'::"RecordingState" ELSE state END,
              error = ${row.paid ? INTERRUPTED : null},
              "compileWorkerId" = NULL, "compileAttemptId" = NULL, "compileLeaseExpiresAt" = NULL
          WHERE id = ${row.id} AND state = 'COMPILING'
            AND "compileWorkerId" = ${row.workerId} AND "compileAttemptId" = ${row.attemptId}
            AND "compileLeaseExpiresAt" = ${row.expires} AND "compileLeaseExpiresAt" <= clock_timestamp()
            AND ("compileModelStartedAt" IS NOT NULL) = ${row.paid}`
        : await this.prisma.$executeRaw`
          UPDATE "SkillRevision"
          SET status = CASE WHEN ${row.paid} THEN 'FAILED' ELSE 'PENDING' END::"RunStatus",
              error = ${row.paid ? INTERRUPTED : null},
              "endedAt" = CASE WHEN ${row.paid} THEN clock_timestamp() END,
              "startedAt" = CASE WHEN ${row.paid} THEN "startedAt" END,
              "workerId" = NULL, "attemptId" = NULL, "leaseExpiresAt" = NULL
          WHERE id = ${row.id} AND status = 'RUNNING'
            AND "workerId" = ${row.workerId} AND "attemptId" = ${row.attemptId}
            AND "leaseExpiresAt" = ${row.expires} AND "leaseExpiresAt" <= clock_timestamp()
            AND ("modelStartedAt" IS NOT NULL) = ${row.paid}`;
    if (changed !== 1) return false;
    if (!row.paid) return true;
    if (row.botId !== null) {
      if (kind === 'compile') this.events.emitRecordingState(row.botId, row.id, 'FAILED');
      else this.events.emitError(row.botId, 'SKILL_REVISION_INTERRUPTED', INTERRUPTED);
    }
    return false;
  }

  private async repair(kind: Kind, id: string): Promise<void> {
    const name = kind === 'compile' ? SKILL_COMPILE_JOB : SKILL_REVISE_JOB;
    if (await this.queues.withReadyQueue(name, (queue) => queue.getJob(id))) return;
    // removeOnComplete/removeOnFail can remove the hash between the scan and
    // getJob. Confirm the row still exists and still needs a delivery.
    if (kind === 'compile') {
      const pending = await this.prisma.recording.findUnique({
        where: {
          id,
          state: 'COMPILING',
          compileWorkerId: null,
          compileAttemptId: null,
          compileLeaseExpiresAt: null,
          compileModelStartedAt: null,
        },
        select: { id: true },
      });
      if (pending) await this.compiles.enqueue(id);
    } else {
      const pending = await this.prisma.skillRevision.findUnique({
        where: {
          id,
          status: 'PENDING',
          workerId: null,
          attemptId: null,
          leaseExpiresAt: null,
          modelStartedAt: null,
        },
        select: { id: true },
      });
      if (pending) await this.revisions.enqueue(id);
    }
  }
}
