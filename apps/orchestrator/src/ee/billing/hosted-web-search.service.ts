import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  type HostedWebSearch,
  WebSearchAllowanceExhaustedError,
  type WebSearchUsageKind,
} from '../../web-search/hosted-web-search.port.js';
import type { WorkerBillingConfig } from './billing.config.js';
import { WORKER_BILLING_CONFIG } from './billing.tokens.js';
import { EntitlementLedgerService } from './entitlement-ledger.service.js';

const SETTLE_ATTEMPTS = 3;

const KIND = { search: 'SEARCH', fetch: 'FETCH' } as const;

/**
 * Hosted Exa web search & page reading on Crewaid's Exa API key, metered in
 * micro-dollars against each plan's monthly web-search allowance.
 *
 * Keeps its own allowance apart from included model use so research-heavy bots
 * cannot spend down the model budget. Atomic reservation on `UsageLedger`
 * serialises concurrent calls from one account so they cannot all slip under
 * the same remaining balance.
 */
@Injectable()
export class HostedWebSearchService implements HostedWebSearch {
  private readonly logger = new Logger(HostedWebSearchService.name);
  readonly apiKey: string;

  constructor(
    @Inject(WORKER_BILLING_CONFIG) config: WorkerBillingConfig,
    @Inject(EntitlementLedgerService) private readonly ledger: EntitlementLedgerService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {
    /* c8 ignore next 3 -- the module provides this service only with a key. */
    if (config.exaKey === null) {
      throw new Error('HostedWebSearchService needs CREWAID_EXA_API_KEY');
    }
    this.apiKey = config.exaKey;
  }

  async isAvailable(userId: string): Promise<boolean> {
    const entitlement = await this.ledger.entitlementFor(userId);
    return entitlement.period !== null && entitlement.webSearchAllowanceMicroUsd !== 0;
  }

  async meter<T>(
    userId: string,
    kind: WebSearchUsageKind,
    estimateMicroUsd: number,
    run: () => Promise<{ readonly value: T; readonly costMicroUsd: number }>,
  ): Promise<T> {
    const entitlement = await this.ledger.entitlementFor(userId);
    if (entitlement.period === null || entitlement.webSearchAllowanceMicroUsd === 0) {
      throw new WebSearchAllowanceExhaustedError('no_plan');
    }

    const estimate = BigInt(
      Math.max(1, Math.round(Number.isFinite(estimateMicroUsd) ? estimateMicroUsd : 1)),
    );
    const chargeId = await this.reserve(
      userId,
      entitlement.period,
      kind,
      entitlement.webSearchAllowanceMicroUsd,
      estimate,
    );
    if (chargeId === null) throw new WebSearchAllowanceExhaustedError('exhausted');

    let outcome: { readonly value: T; readonly costMicroUsd: number };
    try {
      outcome = await run();
    } catch (error) {
      await this.settle(userId, chargeId, 0n);
      throw error;
    }
    const actual = BigInt(
      Math.max(0, Math.round(Number.isFinite(outcome.costMicroUsd) ? outcome.costMicroUsd : 0)),
    );
    await this.settle(userId, chargeId, actual);
    return outcome.value;
  }

  /** `null`: refused, nothing reserved. A `null` limit is unlimited, still itemised. */
  private reserve(
    userId: string,
    period: { readonly start: Date; readonly end: Date },
    kind: WebSearchUsageKind,
    limitMicroUsd: number | null,
    costMicroUsd: bigint,
  ): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      // An upsert with an empty update can read before inserting. Let
      // Postgres resolve concurrent first reservations on the unique key.
      await tx.usageLedger.createMany({
        data: { userId, periodStart: period.start, periodEnd: period.end },
        skipDuplicates: true,
      });
      const admitted = await tx.usageLedger.updateMany({
        where: {
          userId,
          periodStart: period.start,
          ...(limitMicroUsd === null ? {} : { webSearchMicroUsd: { lt: BigInt(limitMicroUsd) } }),
        },
        data: { webSearchMicroUsd: { increment: costMicroUsd } },
      });
      if (admitted.count === 0) return null;
      const charge = await tx.webSearchCharge.create({
        data: { userId, periodStart: period.start, kind: KIND[kind], costMicroUsd },
        select: { id: true },
      });
      return charge.id;
    });
  }

  /**
   * Settle a reservation to the actual cost in micro-dollars. Idempotent, and
   * never throws: the upstream call already finished, and an unsettled hold
   * stays counted at its reservation.
   */
  private async settle(userId: string, chargeId: string, costMicroUsd: bigint): Promise<void> {
    for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt += 1) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const charge = await tx.webSearchCharge.findFirst({
            where: { id: chargeId, userId, settledAt: null },
            select: { costMicroUsd: true, periodStart: true },
          });
          if (charge === null) return;
          const claimed = await tx.webSearchCharge.updateMany({
            where: { id: chargeId, userId, settledAt: null },
            data: { costMicroUsd, settledAt: new Date() },
          });
          if (claimed.count === 0) return;
          await tx.usageLedger.updateMany({
            where: { userId, periodStart: charge.periodStart },
            data: { webSearchMicroUsd: { increment: costMicroUsd - charge.costMicroUsd } },
          });
        });
        return;
      } catch (error: unknown) {
        if (attempt === SETTLE_ATTEMPTS) {
          this.logger.error(
            `web search charge ${chargeId} not settled; its reservation stands: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100 * 4 ** (attempt - 1)));
      }
    }
  }
}
