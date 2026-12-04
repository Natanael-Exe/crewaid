import type { IncomingMessage } from 'node:http';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import {
  CreateBotWebhookBodySchema,
  UpdateBotWebhookBodySchema,
  type CreateBotWebhookBody,
  type Principal,
  type UpdateBotWebhookBody,
} from '@crewaid/shared';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { OwnedResource } from '../ownership/owned-resource.decorator.js';
import { WebhooksService } from './webhooks.service.js';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../auth/public.decorator.js';

type RawBodyRequest = IncomingMessage & { readonly rawBody?: Buffer };

/** Authenticated CRUD over a bot's inbound webhooks (D-249). */
@Controller('bots/:id/webhooks')
export class BotWebhooksController {
  constructor(@Inject(WebhooksService) private readonly webhooks: WebhooksService) {}

  @Get()
  @OwnedResource('bot')
  list(@Param('id') botId: string, @CurrentUser() principal: Principal) {
    return this.webhooks.list(principal.userId, botId);
  }

  @Post()
  @OwnedResource('bot')
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('id') botId: string,
    @Body({ schema: CreateBotWebhookBodySchema }) body: CreateBotWebhookBody,
    @CurrentUser() principal: Principal,
  ) {
    return this.webhooks.create(principal.userId, botId, body);
  }

  @Patch(':hookId')
  @OwnedResource('bot')
  update(
    @Param('id') botId: string,
    @Param('hookId') hookId: string,
    @Body({ schema: UpdateBotWebhookBodySchema }) body: UpdateBotWebhookBody,
    @CurrentUser() principal: Principal,
  ) {
    return this.webhooks.update(principal.userId, botId, hookId, body);
  }

  @Delete(':hookId')
  @OwnedResource('bot')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('id') botId: string,
    @Param('hookId') hookId: string,
    @CurrentUser() principal: Principal,
  ): Promise<void> {
    await this.webhooks.remove(principal.userId, botId, hookId);
  }
}

/**
 * Public HMAC-SHA256 authenticated webhook ingress (`POST /hooks/:botId/:hookId`, D-249).
 * Exempted in `AuthGuard` for exact two-segment POST paths only; verifies the
 * signature over raw request bytes before touching bot state.
 */
@Controller('hooks')
export class HooksIngressController {
  constructor(@Inject(WebhooksService) private readonly webhooks: WebhooksService) {}

  @SkipThrottle()
  @Public()
  @Post(':botId/:hookId')
  @HttpCode(HttpStatus.ACCEPTED)
  trigger(
    @Param('botId') botId: string,
    @Param('hookId') hookId: string,
    @Headers('x-crewaid-signature') crewaidSignature: string | undefined,
    @Headers('x-hub-signature-256') hubSignature: string | undefined,
    @Req() req: RawBodyRequest,
    @Body() body: unknown,
  ) {
    const rawBody =
      req.rawBody !== undefined
        ? req.rawBody
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}), 'utf8');
    return this.webhooks.trigger({
      botId,
      hookId,
      signatureHeader: crewaidSignature ?? hubSignature,
      rawBody,
    });
  }
}
