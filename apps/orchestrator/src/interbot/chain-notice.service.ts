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
};

/**
 * How a chain tells its participants that it stopped or failed to deliver.
 *
 * `post` writes the operator-facing `SYSTEM` notice in the transcript.
 * `notifyModel` (D-250) writes a model-visible `[System Event]` trigger row so
 * the sender LLM learns when a queued delivery could not land (`botGone`,
 * `deliveryFailed`, or a chain ceiling) and wakes the sender when `expectReply`
 * was true so it does not sit waiting on a reply that can never arrive.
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
      const row = await this.messages.createSystemMessage({ botId, content });
      this.events.emitCreated(botId, { ...row, attachments: [] });
    } catch (error) {
      this.logger.child({ botId, chainId }).warn('interbot.notice.failed', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
    }
  };

  notifyModel = async (input: ModelFailureNoticeInput): Promise<void> => {
    try {
      const row = await this.messages.createSystemEventMessage({
        botId: input.botId,
        content: input.content,
        chainId: input.chainId,
        hopCount: input.hopCount,
      });
      this.events.emitCreated(input.botId, row);
      if (input.wake && this.turns !== undefined) {
        await this.turns.dispatchStored(input.userId, input.botId, {
          id: row.id,
          content: row.content,
          chainId: input.chainId,
          hopCount: input.hopCount,
        });
      }
    } catch (error) {
      this.logger
        .child({ botId: input.botId, chainId: input.chainId })
        .warn('interbot.model_notice.failed', {
          detail: error instanceof Error ? error.message : 'unknown',
        });
    }
  };
}
