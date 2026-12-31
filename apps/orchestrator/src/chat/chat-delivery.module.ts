import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BotsModule } from '../bots/bots.module.js';
import { SandboxModule } from '../sandbox/sandbox.module.js';
import { SeatControlModule } from '../screen/seat-control.service.js';
import { ToolPolicyModule } from '../agent/policy/policy.module.js';
import { ModelsModule } from '../models/models.module.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { TurnDecisionService } from '../agent/turn-decision.service.js';
import { VoiceModule } from '../voice/voice.module.js';
import { WebSearchModule } from '../web-search/web-search.module.js';
import { ProactiveModule } from '../proactive/proactive.module.js';
import { ChatDeliveryController } from './chat-delivery.controller.js';
import { ChatDeliveryService } from './chat-delivery.service.js';
import { ChatSendService } from './chat-send.service.js';
import { ProcessWakeupRegistrar } from './process-wakeup.registrar.js';
import { RunEventRetentionService } from './run-event-retention.service.js';
import { RunEventWakeupsService } from './run-event-wakeups.service.js';
import { RunProducerService } from './run-producer.service.js';
import { RunRecoveryService } from './run-recovery.service.js';
import { RunSettlementService } from './run-settlement.service.js';

/**
 * Conversation delivery, turn admission, detached execution, post-run
 * settlement, and expired-lease recovery. Imports the shared bot, sandbox,
 * model, and policy modules so turns are assembled from one source of truth.
 */
@Module({
  imports: [
    PrismaModule,
    CredentialsModule,
    LoggingModule,
    BotsModule,
    SandboxModule,
    SeatControlModule,
    ToolPolicyModule,
    ModelsModule,
    AttachmentsModule,
    MemoryModule,
    VoiceModule,
    WebSearchModule,
    ProactiveModule,
  ],
  controllers: [ChatDeliveryController],
  providers: [
    ChatDeliveryService,
    TurnDecisionService,
    RunProducerService,
    RunSettlementService,
    RunRecoveryService,
    ChatSendService,
    ProcessWakeupRegistrar,
    RunEventWakeupsService,
    RunEventRetentionService,
  ],
  exports: [RunEventWakeupsService, ChatSendService],
})
export class ChatDeliveryModule {}
