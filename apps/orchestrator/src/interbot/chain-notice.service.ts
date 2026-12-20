import { Inject, Injectable, Optional } from '@nestjs/common';

import { MessagesService } from '../messages/messages.service.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { TanStackTurns } from '../agent/tanstack-turns.js';

export type ModelFailureNoticeInput = {
  readonly userId: string;
  readonly botId: string;
  readonly chainId: string;
  readonly hopCount: number;
  readonly content: string;
  readonly wake: boolean;
  /** Keeps the notice to one row when writing it is retried. */
  readonly deliveryKey?: string;
};

type StoredModelNotice = { readonly id: string; readonly content: string };

/**
 * How a chain tells its participants that it stopped or failed to deliver.
 *
 * §6/M7 posts "a system message to both bots" when a chain is cut, and D-047
 * keeps that sentence: "a chain that ends must still say why." One place
 * knows how such a notice reaches a transcript, because two paths produce
 * them — the tool refusing a send, and the worker dropping a delivery — and a
 * notice that reached the database but not the socket would be invisible
 * until the next history fetch.
 *
 * `post` writes the operator-facing `SYSTEM` notice in the transcript.
 * `notifyModel` (D-250) writes a model-visible `[System Event]` trigger row so
 * the sender LLM learns when a queued delivery could not land (`botGone`,
 * `deliveryFailed`, or a chain ceiling) and wakes the sender when `expectReply`
 * was true so it does not sit waiting on a reply that can never arrive.
 *
 * A notice that fails must not fail what it was explaining
 *
 * Same posture as `ChatSendService`'s limit announcement: the refusal has
 * already happened and is already correct. Turning a failed write into a
 * failed turn would take the bot down over the sentence describing why it
 * stopped, which is the one outcome worse than the operator not reading it.
 */
@Injectable()
export class ChainNoticeService {
  constructor(
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(TanStackTurns) private readonly turns?: TanStackTurns,
  ) {}

  post = async (botId: string, chainId: string, content: string): Promise<void> => {
    try {
      await this.write(botId, content);
    } catch (error) {
      this.logger.child({ botId, chainId }).warn('interbot.notice.failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
    }
  };

  notifyModel = async (input: ModelFailureNoticeInput): Promise<void> => {
    try {
      const row = await this.writeForModel(input);
      if (input.wake) await this.wake(input, row);
    } catch (error) {
      this.logger
        .child({ botId: input.botId, chainId: input.chainId })
        .warn('interbot.model_notice.failed', {
          detail: error instanceof Error ? error.message : 'unknown',
        });
    }
  };

  /**
   * The steps behind `post` and `notifyModel`, for a caller that retries.
   *
   * These reject on failure, because a caller cannot retry what it is never
   * told about. They are separate so that retrying the wake does not write the
   * model's notice a second time.
   */
  write = async (botId: string, content: string): Promise<void> => {
    const row = await this.messages.createSystemMessage({ botId, content });
    this.events.emitCreated(botId, { ...row, attachments: [] });
  };

  writeForModel = async (input: ModelFailureNoticeInput): Promise<StoredModelNotice> => {
    const { deliveryKey } = input;
    try {
      return await this.messages.createSystemEventMessage({
        botId: input.botId,
        content: input.content,
        chainId: input.chainId,
        hopCount: input.hopCount,
        ...(deliveryKey !== undefined && { deliveryKey }),
      });
    } catch (error) {
      // The write before this one may have landed and lost only its answer.
      const stored =
        deliveryKey === undefined
          ? null
          : await this.messages.findInboundBotMessage(input.botId, deliveryKey);
      if (stored === null) throw error;
      return stored;
    }
  };

  wake = async (input: ModelFailureNoticeInput, row: StoredModelNotice): Promise<void> => {
    await this.turns?.dispatchStored(input.userId, input.botId, {
      id: row.id,
      content: row.content,
      chainId: input.chainId,
      hopCount: input.hopCount,
    });
  };
}
