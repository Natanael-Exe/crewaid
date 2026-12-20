import { Inject, Logger, Optional } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { WorkerDrainService } from '../common/worker-drain.service.js';
import type { Job } from 'bullmq';

import { BotMessageDeliveryService, TurnAdmissionError } from './bot-message.delivery.service.js';
import {
  BOT_MESSAGE_JOB,
  DELIVERY_ATTEMPTS,
  WORKFLOW_DEADLINE_JOB,
  type BotMessageJobData,
  type WorkflowDeadlineJobData,
} from './bot-message.queue.js';
import { ChainNoticeService } from './chain-notice.service.js';
import { deliveryFailedNotice, notStartedKey, turnNotStartedNotice } from './chain.js';
import { WorkflowControlService } from './workflow-control.service.js';

/**
 * The worker for the inter-bot delivery, and for workflow wrap-up deadlines.
 *
 * Why concurrency is 16 (D-250)
 *
 * It was one, for ordering, while a delivery waited out the receiving bot's
 * turn: two messages to one bot are answered a turn at a time regardless, so
 * parallel delivery bought nothing. A delivery now stores the message and
 * dispatches the turn without waiting (`dispatchStored`), so one slot would
 * hold every other bot's fan-out, across accounts, behind a queue of inserts.
 * Each message still lands under its conversation's row lock
 * (`MessagesService.createInboundBotMessage`), so a reader following
 * `sequence` never sees a later row before an earlier one. What this gives up
 * is send order between two messages to one bot delivered at the same moment:
 * they land in the order their jobs reach that lock.
 *
 * Why this class is only registered sometimes
 *
 * Same reason `SkillCompileProcessor` is: a `@Processor` starts a real worker
 * in every Nest context that includes it, and the integration suites boot the
 * whole application against one shared Redis. `InterbotModule` registers it
 * only when the worker is enabled, which `vitest.config.mts` turns off for
 * the run; the suites that need one drive a worker of their own.
 */
export const BOT_MESSAGE_CONCURRENCY = 16;

/** Retry budget for writing the final failure notice back to the sender. */
export const FAILURE_NOTICE_ATTEMPTS = 6;
export const FAILURE_NOTICE_FIRST_DELAY_MS = 1_000;

type InterbotQueueJobData = BotMessageJobData | WorkflowDeadlineJobData;

function isWorkflowDeadlineJob(job: Job<InterbotQueueJobData>): boolean {
  return job.name === WORKFLOW_DEADLINE_JOB;
}

async function withRetries<T>(
  work: () => Promise<T>,
  attempts: number,
  firstDelayMs: number,
): Promise<T> {
  let delayMs = firstDelayMs;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      delayMs *= 2;
    }
  }
  throw lastError;
}

@Processor(BOT_MESSAGE_JOB, { concurrency: BOT_MESSAGE_CONCURRENCY })
export class BotMessageProcessor extends WorkerHost {
  private readonly logger = new Logger(BotMessageProcessor.name);

  constructor(
    @Inject(BotMessageDeliveryService)
    private readonly delivery: BotMessageDeliveryService,
    @Inject(ChainNoticeService)
    private readonly notice: ChainNoticeService,
    @Optional() @Inject(WorkflowControlService) private readonly workflow?: WorkflowControlService,
    @Optional() @Inject(WorkerDrainService) private readonly drain?: WorkerDrainService,
  ) {
    super();
  }

  /**
   * One delivery, or one workflow's wrap-up deadline.
   *
   * `deliver` returns its refusals rather than throwing them, so this rarely
   * rejects: a hop over the ceiling and a deleted bot are both correct
   * endings. What reaches the rejection path is the machinery — a lost Redis
   * connection, a database that is away — after `DELIVERY_ATTEMPTS` tries,
   * and where that ends is the notice below.
   */
  async process(job: Job<InterbotQueueJobData>): Promise<void> {
    if (isWorkflowDeadlineJob(job)) {
      await this.workflow?.finalizeWrapUp(job.data.userId, job.data.chainId, 'deadline');
      return;
    }
    await this.delivery.deliver(job.data as BotMessageJobData);
  }

  /**
   * A delivery that failed leaves the SENDER believing it delegated work.
   *
   * There is nothing useful to write to the receiving bot — no message
   * arrived, and starting a turn to explain that would be a turn nobody
   * asked for. The SENDER is the other reader, and it is the one who can act:
   * the tool result it holds said "queued", which was true when it was said,
   * and nothing since has corrected it. The notice is that correction, written
   * to the sender's own transcript and also where the sender's model reads it
   * (D-250). Each write is retried, because what used up the job's attempts is
   * often still going on, and a notice that still cannot be written is logged
   * rather than failing the handler that is reporting the failure.
   *
   * Only attempted jobs are told. `job` can be undefined on a worker-level
   * error with no job attached, and the sender of nothing is told nothing.
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<InterbotQueueJobData> | undefined, error: Error): Promise<void> {
    const notify = () => this.notifyFailure(job, error);
    if (this.drain) await this.drain.followOn(job?.id ?? BOT_MESSAGE_JOB, notify);
    else await notify();
  }

  private async notifyFailure(
    job: Job<InterbotQueueJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (job !== undefined && isWorkflowDeadlineJob(job)) {
      this.logger.error(
        `${WORKFLOW_DEADLINE_JOB} job ${job.id ?? 'unknown'} failed ` +
          `(chain ${job.data.chainId}): ${error.message}`,
      );
      return;
    }
    const deliveryJob = job as Job<BotMessageJobData> | undefined;
    this.logger.error(
      `${BOT_MESSAGE_JOB} job ${deliveryJob?.id ?? 'unknown'} failed ` +
        `(chain ${deliveryJob?.data.chainId ?? 'unknown'}, hop ${deliveryJob?.data.hopCount ?? '?'}): ` +
        error.message,
    );
    // This fires on EVERY failed attempt, and a transient failure that a
    // retry then delivers is not news: telling the sender "it failed" about a
    // message that is on its way, and "delivered" a moment later, is two
    // notices where one would have been true. Only the attempt that used up
    // the last retry is the ending.
    if (deliveryJob === undefined) return;
    // A job keeps the attempts it was queued with, so one that was waiting
    // when this number changed ends on the old one.
    const { data, opts } = deliveryJob;
    if (deliveryJob.attemptsMade < (opts.attempts ?? DELIVERY_ATTEMPTS)) return;
    const retried = <T>(work: () => Promise<T>) =>
      withRetries(work, FAILURE_NOTICE_ATTEMPTS, FAILURE_NOTICE_FIRST_DELAY_MS);
    try {
      // An outage that began after the row was written fails the later attempts
      // before they reach the admission, so the last error alone cannot say
      // whether the receiver has the message.
      const landedId =
        error instanceof TurnAdmissionError
          ? error.messageId
          : await retried(() => this.delivery.landedMessageId(data));
      const content =
        landedId === null
          ? deliveryFailedNotice(data.toBotName, error.message)
          : turnNotStartedNotice(data.toBotName);
      const modelNotice = {
        userId: data.userId,
        botId: data.fromBotId,
        chainId: data.chainId,
        hopCount: data.hopCount,
        content,
        wake: data.expectReply !== false,
        ...(landedId !== null && { deliveryKey: notStartedKey(landedId, data.fromBotId) }),
      };
      await retried(() => this.notice.write(data.fromBotId, content));
      const row = await retried(() => this.notice.writeForModel(modelNotice));
      if (modelNotice.wake) await retried(() => this.notice.wake(modelNotice, row));
    } catch (noticeError) {
      const detail = noticeError instanceof Error ? noticeError.message : String(noticeError);
      this.logger.error(
        `interbot.delivery.notice-lost job=${deliveryJob.id ?? 'unknown'} ` +
          `chain=${data.chainId} sender=${data.fromBotId}: ${detail}`,
      );
    }
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`${BOT_MESSAGE_JOB} worker error: ${error.message}`);
  }
}
