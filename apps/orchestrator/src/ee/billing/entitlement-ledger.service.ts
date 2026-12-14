import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { entitlementFrom, type Entitlement } from './entitlement.js';

export type BillingPeriod = NonNullable<Entitlement['period']>;

/** Both the API and workers enforce the same limits from persisted subscription and usage rows. */
@Injectable()
export class EntitlementLedgerService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** What this account may use right now. The one read every limit goes through. */
  async entitlementFor(userId: string, now: Date = new Date()): Promise<Entitlement> {
    return (await this.accountOf(userId, now)).entitlement;
  }

  async accountOf(userId: string, now: Date) {
    const [subscriptions, user] = await Promise.all([
      this.subscriptionsOf(userId),
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true } }),
    ]);
    return { subscriptions, entitlement: entitlementFrom(subscriptions, user, now) };
  }

  subscriptionsOf(userId: string) {
    // `referenceId` is the plugin's name for a subscription's owner.
    return this.prisma.subscription.findMany({
      where: { referenceId: userId },
      select: {
        plan: true,
        status: true,
        periodStart: true,
        periodEnd: true,
        trialStart: true,
        trialEnd: true,
        cancelAtPeriodEnd: true,
        cancelAt: true,
      },
    });
  }

  /** Computer seconds this account has used in the period starting at `periodStart`. */
  async computeSecondsUsed(userId: string, periodStart: Date): Promise<number> {
    const row = await this.prisma.usageLedger.findUnique({
      where: { userId_periodStart: { userId, periodStart } },
      select: { computeSeconds: true },
    });
    return row?.computeSeconds ?? 0;
  }

  /**
   * Add computer time to this account's period and answer the new total.
   *
   * One upsert, so the first minute of a period creates its row and every
   * later one increments it atomically — two computers of one account metered
   * in the same pass both land.
   */
  async addComputeSeconds(userId: string, period: BillingPeriod, seconds: number): Promise<number> {
    const row = await this.prisma.usageLedger.upsert({
      where: { userId_periodStart: { userId, periodStart: period.start } },
      create: { userId, periodStart: period.start, periodEnd: period.end, computeSeconds: seconds },
      update: { computeSeconds: { increment: seconds } },
      select: { computeSeconds: true },
    });
    return row.computeSeconds;
  }

  /** Included-model spend, in micro-dollars, in the period starting at `periodStart`. */
  async modelMicroUsdUsed(userId: string, periodStart: Date): Promise<number> {
    const row = await this.prisma.usageLedger.findUnique({
      where: { userId_periodStart: { userId, periodStart } },
      select: { modelMicroUsd: true },
    });
    return Number(row?.modelMicroUsd ?? 0n);
  }

  /**
   * Reserve an included-model call's estimated cost before it runs.
   *
   * One conditional UPDATE adds the estimate to the period's total, and only
   * while the total is under the allowance. Its row lock is what serialises an
   * account's calls: a second call arriving while the first is in flight sees
   * the first one's reservation already counted, so N concurrent calls cannot
   * all slip in under the same remaining balance. `null`: refused, nothing
   * reserved. A `null` allowance is no limit, and the call is still reserved
   * so it is itemised the same way.
   */
  async reserveModelCharge(
    userId: string,
    period: BillingPeriod,
    allowanceMicroUsd: number | null,
    upstreamModelId: string,
    estimateMicroUsd: number,
  ): Promise<string | null> {
    const estimate = BigInt(estimateMicroUsd);
    return this.prisma.$transaction(async (tx) => {
      await tx.usageLedger.upsert({
        where: { userId_periodStart: { userId, periodStart: period.start } },
        create: { userId, periodStart: period.start, periodEnd: period.end },
        update: {},
      });
      const admitted = await tx.usageLedger.updateMany({
        where: {
          userId,
          periodStart: period.start,
          ...(allowanceMicroUsd === null
            ? {}
            : { modelMicroUsd: { lt: BigInt(allowanceMicroUsd) } }),
        },
        data: { modelMicroUsd: { increment: estimate } },
      });
      if (admitted.count === 0) return null;
      const charge = await tx.modelCharge.create({
        data: { userId, periodStart: period.start, upstreamModelId, costMicroUsd: estimate },
        select: { id: true },
      });
      return charge.id;
    });
  }

  /**
   * Settle a reservation to what the call actually cost, and answer the
   * period's total without it and with it — the two the notice compares.
   *
   * Idempotent: only an unsettled row is settled, so a retry after a write that
   * did land changes nothing. `null` when there was nothing left to settle.
   */
  async settleModelCharge(
    userId: string,
    chargeId: string,
    actualMicroUsd: number,
  ): Promise<{ readonly before: number; readonly after: number } | null> {
    const actual = BigInt(actualMicroUsd);
    return this.prisma.$transaction(async (tx) => {
      const charge = await tx.modelCharge.findFirst({
        where: { id: chargeId, userId, settledAt: null },
        select: { costMicroUsd: true, periodStart: true },
      });
      if (charge === null) return null;
      const claimed = await tx.modelCharge.updateMany({
        where: { id: chargeId, userId, settledAt: null },
        data: { costMicroUsd: actual, settledAt: new Date() },
      });
      if (claimed.count === 0) return null;
      const ledger = await tx.usageLedger.update({
        where: { userId_periodStart: { userId, periodStart: charge.periodStart } },
        data: { modelMicroUsd: { increment: actual - charge.costMicroUsd } },
        select: { modelMicroUsd: true },
      });
      const after = Number(ledger.modelMicroUsd);
      return { before: after - actualMicroUsd, after };
    });
  }
}
