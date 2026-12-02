import { randomUUID } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { BotWebhook as PrismaBotWebhook } from '@prisma/client';
import type {
  BotWebhook,
  CreateBotWebhookBody,
  CreateBotWebhookResponse,
  UpdateBotWebhookBody,
} from '@crewaid/shared';

import { TanStackTurns } from '../agent/tanstack-turns.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { MessagesService } from '../messages/messages.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DEFAULT_WEBHOOK_CIPHER,
  generateWebhookSecret,
  hashWebhookSecret,
  verifyWebhookSignature,
  type WebhookSecretCipher,
} from './webhook-secrets.js';

export const WEBHOOK_SECRET_CIPHER = 'WEBHOOK_SECRET_CIPHER';

const MAX_PAYLOAD_CHARS = 16_000;
const RATE_WINDOW_MS = 60 * 60 * 1_000;

function toPublicWebhook(row: PrismaBotWebhook): BotWebhook {
  return {
    id: row.id,
    userId: row.userId,
    botId: row.botId,
    name: row.name,
    promptTemplate: row.promptTemplate,
    enabled: row.enabled,
    rateLimitPerHour: row.rateLimitPerHour,
    lastFiredAt: row.lastFiredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function neutralizeUntrustedOutput(text: string): string {
  return text.replace(/<\s*(\/?)\s*untrusted_output\b[^>]*>/gi, '[$1untrusted_output]');
}

function formatWebhookPrompt(hookName: string, promptTemplate: string, rawPayload: string): string {
  const truncated =
    rawPayload.length > MAX_PAYLOAD_CHARS
      ? `${rawPayload.slice(0, MAX_PAYLOAD_CHARS)}\n[truncated to ${MAX_PAYLOAD_CHARS} characters]`
      : rawPayload;
  const safePayload = neutralizeUntrustedOutput(truncated.trim() || '{}');
  return [
    `[Webhook: ${hookName}]`,
    promptTemplate.trim(),
    '',
    `<untrusted_output source="webhook:${hookName}">`,
    safePayload,
    '</untrusted_output>',
  ].join('\n');
}

/**
 * Per-bot signed inbound webhooks (D-249).
 *
 * CRUD methods are strictly owner-scoped by `userId`. Inbound delivery
 * (`trigger`) authenticates via constant-time HMAC-SHA256 over the raw request
 * bytes using the webhook's sealed secret, enforces per-hook hourly rate
 * limits, wraps the untrusted payload inside `<untrusted_output>`, persists a
 * USER message, and wakes the bot reactively.
 */
@Injectable()
export class WebhooksService {
  private readonly cipher: WebhookSecretCipher;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(WEBHOOK_SECRET_CIPHER) cipher?: WebhookSecretCipher,
  ) {
    this.cipher = cipher ?? DEFAULT_WEBHOOK_CIPHER;
  }

  async list(userId: string, botId: string): Promise<BotWebhook[]> {
    const rows = await this.prisma.botWebhook.findMany({
      where: { userId, botId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toPublicWebhook);
  }

  async create(
    userId: string,
    botId: string,
    input: CreateBotWebhookBody,
  ): Promise<CreateBotWebhookResponse> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: { id: true },
    });
    if (bot === null) throw new NotFoundException('Bot not found');

    const hookId = `whk_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const secret = generateWebhookSecret();
    const secretCiphertext = this.cipher.seal(userId, hookId, secret);
    const secretHash = hashWebhookSecret(secret);

    const row = await this.prisma.botWebhook.create({
      data: {
        id: hookId,
        userId,
        botId,
        name: input.name.trim(),
        secretCiphertext,
        secretHash,
        promptTemplate: input.promptTemplate.trim(),
        enabled: input.enabled ?? true,
        rateLimitPerHour: input.rateLimitPerHour ?? 30,
      },
    });
    return { ...toPublicWebhook(row), secret };
  }

  async update(
    userId: string,
    botId: string,
    hookId: string,
    input: UpdateBotWebhookBody,
  ): Promise<BotWebhook> {
    const updated = await this.prisma.botWebhook.updateMany({
      where: { id: hookId, botId, userId },
      data: {
        ...(input.name !== undefined && { name: input.name.trim() }),
        ...(input.promptTemplate !== undefined && {
          promptTemplate: input.promptTemplate.trim(),
        }),
        ...(input.enabled !== undefined && { enabled: input.enabled }),
        ...(input.rateLimitPerHour !== undefined && { rateLimitPerHour: input.rateLimitPerHour }),
      },
    });
    if (updated.count !== 1) throw new NotFoundException('Webhook not found');
    const row = await this.prisma.botWebhook.findFirst({
      where: { id: hookId, botId, userId },
    });
    if (row === null) throw new NotFoundException('Webhook not found');
    return toPublicWebhook(row);
  }

  async remove(userId: string, botId: string, hookId: string): Promise<void> {
    const deleted = await this.prisma.botWebhook.deleteMany({
      where: { id: hookId, botId, userId },
    });
    if (deleted.count !== 1) throw new NotFoundException('Webhook not found');
  }

  /**
   * Authenticates and dispatches one inbound signed webhook request.
   * Returns 401 for missing/disabled hooks or bad signatures so callers cannot
   * probe whether a hook id exists.
   */
  async trigger(input: {
    readonly botId: string;
    readonly hookId: string;
    readonly signatureHeader: string | undefined;
    readonly rawBody: Buffer | string;
    readonly now?: Date;
  }): Promise<{ readonly accepted: true; readonly messageId: string }> {
    const hook = await this.prisma.botWebhook.findFirst({
      where: { id: input.hookId, botId: input.botId },
    });
    if (hook === null || !hook.enabled) {
      throw new UnauthorizedException('Invalid webhook signature.');
    }

    let secret: string;
    try {
      secret = this.cipher.open(hook.userId, hook.id, hook.secretCiphertext);
    } catch {
      throw new UnauthorizedException('Invalid webhook signature.');
    }

    if (!verifyWebhookSignature(secret, input.rawBody, input.signatureHeader)) {
      throw new UnauthorizedException('Invalid webhook signature.');
    }

    const now = input.now ?? new Date();
    await this.takeRateSlot(hook, now);

    const payloadText =
      typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');
    const content = formatWebhookPrompt(hook.name, hook.promptTemplate, payloadText);

    const created = await this.messages.createUserMessage(hook.userId, hook.botId, { content });
    await this.prisma.botWebhook.updateMany({
      where: { id: hook.id, userId: hook.userId },
      data: { lastFiredAt: now },
    });
    this.events.emitCreated(hook.botId, created);
    void this.turns
      .startStored(hook.userId, hook.botId, {
        id: created.id,
        content: created.content,
        chainId: created.chainId,
        hopCount: 0,
      })
      .catch((error: unknown) => {
        this.logger.warn('webhook.turn.failed', {
          botId: hook.botId,
          hookId: hook.id,
          detail: error instanceof Error ? error.message : String(error),
        });
      });

    this.logger.info('webhook.triggered', {
      botId: hook.botId,
      hookId: hook.id,
      messageId: created.id,
    });
    return { accepted: true, messageId: created.id };
  }

  /**
   * Counts this delivery against the hook's hourly limit, on the row.
   *
   * On the row rather than in memory so the limit is one limit: a restart
   * does not reset it and a second orchestrator process does not double it.
   * A fixed window, opened by the first delivery after the last one closed.
   * Each step is one conditional update, so two deliveries racing for the
   * last slot cannot both take it: whichever writes second no longer matches.
   */
  private async takeRateSlot(hook: PrismaBotWebhook, now: Date): Promise<void> {
    const windowOpenedAfter = new Date(now.getTime() - RATE_WINDOW_MS);
    const opened = await this.prisma.botWebhook.updateMany({
      where: {
        id: hook.id,
        userId: hook.userId,
        OR: [{ rateWindowStartedAt: null }, { rateWindowStartedAt: { lte: windowOpenedAfter } }],
      },
      data: { rateWindowStartedAt: now, rateWindowCount: 1 },
    });
    if (opened.count === 1) return;
    const counted = await this.prisma.botWebhook.updateMany({
      where: {
        id: hook.id,
        userId: hook.userId,
        rateWindowStartedAt: { gt: windowOpenedAfter },
        rateWindowCount: { lt: hook.rateLimitPerHour },
      },
      data: { rateWindowCount: { increment: 1 } },
    });
    if (counted.count === 1) return;
    throw new HttpException(
      `Webhook rate limit exceeded (${hook.rateLimitPerHour} per hour).`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
