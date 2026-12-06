import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import type { BillingAccountCleanup } from '../../account/account-cleanup.port.js';
import { nextOutboxRetryAt, OutboxSweeper } from '../../common/outbox-sweeper.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { STRIPE_CLIENT } from './billing.tokens.js';

function isPermanentStripeDeletionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === 'resource_missing') return true;
  if ('statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode === 400 || error.statusCode === 404 || error.statusCode === 410;
  }
  return false;
}

@Injectable()
export class StripeCustomerDeletionService
  implements BillingAccountCleanup, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(StripeCustomerDeletionService.name);
  private readonly sweeper = new OutboxSweeper(() => this.drain());

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
  ) {}

  onModuleInit(): void {
    this.sweeper.start();
  }

  onModuleDestroy(): void {
    this.sweeper.stop();
  }

  async prepareAccountReset(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    // Detach call usage before the bot cascade. Unsettled calls lose their vendor
    // conversationId and can no longer be measured, so hold them at reservedSeconds.
    await tx.$executeRaw`
      UPDATE "VoiceCall"
      SET "botId" = NULL, "conversationId" = NULL,
          "durationSeconds" = COALESCE("durationSeconds", "reservedSeconds"),
          "endedAt" = COALESCE("endedAt", CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
          "settledAt" = COALESCE("settledAt", CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "userId" = ${userId} AND "botId" IS NOT NULL
    `;
  }

  async prepareAccountDeletion(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<{ readonly hasRemoteCleanup: boolean }> {
    const account = await tx.user.findUnique({
      where: { id: userId },
      select: { stripeCustomerId: true },
    });
    await tx.subscription.deleteMany({ where: { referenceId: userId } });
    const customerId = account?.stripeCustomerId ?? null;
    if (customerId !== null) {
      await tx.stripeCustomerDeletion.createMany({
        data: [{ customerId }],
        skipDuplicates: true,
      });
      return { hasRemoteCleanup: true };
    }
    return { hasRemoteCleanup: false };
  }

  sweep(): Promise<void> {
    return this.sweeper.trigger();
  }

  private async drain(): Promise<void> {
    try {
      const pending = await this.prisma.stripeCustomerDeletion.findMany({
        where: { retryAt: { lte: new Date() } },
        orderBy: { retryAt: 'asc' },
        take: 100,
      });
      for (const { customerId, attempts } of pending) {
        try {
          await this.remove(customerId);
          await this.prisma.stripeCustomerDeletion.deleteMany({ where: { customerId } });
        } catch (error: unknown) {
          const nextRetry = isPermanentStripeDeletionError(error)
            ? null
            : nextOutboxRetryAt(attempts);
          if (nextRetry === null) {
            this.logger.error(
              `Abandoning Stripe customer cleanup for ${customerId} after ${attempts + 1} attempts: ${String(error)}`,
            );
            await this.prisma.stripeCustomerDeletion.deleteMany({ where: { customerId } });
          } else {
            this.logger.warn(`Stripe customer cleanup will retry: ${String(error)}`);
            await this.prisma.stripeCustomerDeletion.updateMany({
              where: { customerId },
              data: { retryAt: nextRetry, attempts: { increment: 1 } },
            });
          }
        }
      }
    } catch (error: unknown) {
      this.logger.warn(`Stripe customer cleanup failed: ${String(error)}`);
    }
  }

  private async remove(customerId: string): Promise<void> {
    try {
      await this.stripe.customers.del(customerId, { timeout: 10_000 });
    } catch (error: unknown) {
      // A retry may reach Stripe after the original DELETE already committed.
      if (!(error instanceof Error && 'code' in error && error.code === 'resource_missing')) {
        throw error;
      }
    }
  }
}
