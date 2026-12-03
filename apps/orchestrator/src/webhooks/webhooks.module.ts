import { Module } from '@nestjs/common';

import { BotsModule } from '../bots/bots.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BotWebhooksController, HooksIngressController } from './webhooks.controller.js';
import { WebhooksService } from './webhooks.service.js';

@Module({
  imports: [PrismaModule, LoggingModule, BotsModule],
  controllers: [BotWebhooksController, HooksIngressController],
  providers: [WebhooksService],
  exports: [WebhooksService],
})
export class WebhooksModule {}
