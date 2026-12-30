import { Module } from '@nestjs/common';
import { queuePort } from '../common/queue-core.module.js';

import { ToolPolicyModule } from '../agent/policy/policy.module.js';
import { BotsModule } from '../bots/bots.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { ModelsModule } from '../models/models.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SandboxModule } from '../sandbox/sandbox.module.js';
import { SeatControlModule } from '../screen/seat-control.service.js';
import { BotMessageDeliveryService } from './bot-message.delivery.service.js';
import { BotResultRelayService } from './bot-result-relay.service.js';
import { ChainBudgetService } from './chain-budget.service.js';
import { ChainNoticeService } from './chain-notice.service.js';
import { CHAIN_LIMITS, readChainLimits } from './chain.config.js';
import { DelegateTaskService } from './delegate-task.service.js';
import { PrismaPeerDirectory } from './peer-directory.js';
import { SendMessageRegistrar } from './send-message.registrar.js';
import { TaskContext } from './task-context.js';
import { WorkflowControlController } from './workflow-control.controller.js';
import { WorkflowControlService } from './workflow-control.service.js';
import {
  BOT_MESSAGE_QUEUE,
  BullBotMessageQueue,
  UNCONFIGURED_QUEUE,
  WORKFLOW_DEADLINE_QUEUE,
} from './bot-message.queue.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { WebSearchModule } from '../web-search/web-search.module.js';

/**
 * Bot-to-bot messaging.
 *
 * `BotsModule` for `MessagesService`, `ChatSendService`, `TurnEventBus` and
 * `ToolRegistry`, all of which it already exports. The dependency runs one
 * way: `BotsModule` knows nothing about this module, which is what keeps
 * `send_message` registerable from here (the rule) without the cycle
 * `TurnEventsModule` was extracted to break.
 */
@Module({
  imports: [
    PrismaModule,
    LoggingModule,
    // Deleting messages removes their stored files, and a delegated task
    // captures the files its worker wrote.
    AttachmentsModule,
    BotsModule,
    ModelsModule,
    MemoryModule,
    SandboxModule,
    ToolPolicyModule,
    SeatControlModule,
    WebSearchModule,
  ],
  controllers: [WorkflowControlController],
  providers: [
    PrismaPeerDirectory,
    ChainNoticeService,
    ChainBudgetService,
    // The ceilings, resolved once. A factory rather than a constructor
    // read so a suite proving a limit FIRES can supply one without mutating
    // the process environment; a malformed value still throws at boot.
    { provide: CHAIN_LIMITS, useFactory: () => readChainLimits() },
    WorkflowControlService,
    BotMessageDeliveryService,
    BotResultRelayService,
    DelegateTaskService,
    SendMessageRegistrar,
    TaskContext,
    // Both ports share one queue. Without Redis, deadlines use the service's timer.
    queuePort(WORKFLOW_DEADLINE_QUEUE, BullBotMessageQueue, undefined),
    {
      provide: BOT_MESSAGE_QUEUE,
      inject: [WORKFLOW_DEADLINE_QUEUE],
      useFactory: (queue: BullBotMessageQueue | undefined) => queue ?? UNCONFIGURED_QUEUE,
    },
  ],
  exports: [
    BOT_MESSAGE_QUEUE,
    ChainNoticeService,
    BotMessageDeliveryService,
    DelegateTaskService,
    CHAIN_LIMITS,
    WorkflowControlService,
  ],
})
export class InterbotModule {}
