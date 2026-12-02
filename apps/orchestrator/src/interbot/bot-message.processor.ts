import { Inject, Logger, Optional } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { BotMessageDeliveryService } from './bot-message.delivery.service.js';
import {
  BOT_MESSAGE_JOB,
  DELIVERY_ATTEMPTS,
  WORKFLOW_DEADLINE_JOB,
  type BotMessageJobData,
  type WorkflowDeadlineJobData,
} from './bot-message.queue.js';
import { ChainNoticeService } from './chain-notice.service.js';
import { deliveryFailedNotice } from './chain.js';
import { WorkflowControlService } from './workflow-control.service.js';

/**
 * D-250: decoupled parallel delivery concurrency.
 *
 * Inbound persistence serializes per recipient conversation via `FOR UPDATE` in
 * `MessagesService.createInboundBotMessage` and turns launch fire-and-forget via
 * `dispatchStored`, so 16 concurrent slots let multi-bot fan-out land in
 * milliseconds across accounts without waiting on any bot's LLM run.
 */
export const BOT_MESSAGE_CONCURRENCY = 16;

type InterbotQueueJobData = BotMessageJobData | WorkflowDeadlineJobData;

function isWorkflowDeadlineJob(job: Job<InterbotQueueJobData>): boolean {
  return job.name === WORKFLOW_DEADLINE_JOB;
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
  ) {
    super();
  }

  async process(job: Job<InterbotQueueJobData>): Promise<void> {
    if (isWorkflowDeadlineJob(job)) {
      await this.workflow?.finalizeWrapUp(job.data.userId, job.data.chainId, 'deadline');
      return;
    }
    await this.delivery.deliver(job.data as BotMessageJobData);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<InterbotQueueJobData> | undefined, error: Error): Promise<void> {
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
    if (deliveryJob === undefined || deliveryJob.attemptsMade < DELIVERY_ATTEMPTS) return;
    const noticeText = deliveryFailedNotice(deliveryJob.data.toBotName, error.message);
    await this.notice.post(deliveryJob.data.fromBotId, deliveryJob.data.chainId, noticeText);
    await this.notice.notifyModel?.({
      userId: deliveryJob.data.userId,
      botId: deliveryJob.data.fromBotId,
      chainId: deliveryJob.data.chainId,
      hopCount: deliveryJob.data.hopCount,
      content: noticeText,
      wake: deliveryJob.data.expectReply !== false,
    });
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`${BOT_MESSAGE_JOB} worker error: ${error.message}`);
  }
}
