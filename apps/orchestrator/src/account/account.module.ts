import { Module } from '@nestjs/common';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { ChatDeliveryModule } from '../chat/chat-delivery.module.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { McpModule } from '../mcp/mcp.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RoutinesModule } from '../routines/routines.module.js';
import { SandboxModule } from '../sandbox/sandbox.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { AccountController } from './account.controller.js';
import { AccountService } from './account.service.js';

@Module({
  imports: [
    PrismaModule,
    AttachmentsModule,
    SandboxModule,
    TelegramModule,
    McpModule,
    ChatDeliveryModule,
    ConnectorsModule,
    RoutinesModule,
    TurnEventsModule,
  ],
  controllers: [AccountController],
  providers: [AccountService],
})
export class AccountModule {}
