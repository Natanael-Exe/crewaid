import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { BillingConfig, WorkerBillingConfig } from '../../src/ee/billing/billing.config.js';
import { BillingModule } from '../../src/ee/billing/billing.module.js';
import { BillingService } from '../../src/ee/billing/billing.service.js';
import type { EntitlementLedgerService } from '../../src/ee/billing/entitlement-ledger.service.js';
import type { Entitlement } from '../../src/ee/billing/entitlement.js';
import { HostedWebSearchService } from '../../src/ee/billing/hosted-web-search.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { SANDBOX_PROVIDER } from '../../src/sandbox/sandbox.provider.js';
import {
  HOSTED_WEB_SEARCH,
  WebSearchAllowanceExhaustedError,
  type HostedWebSearch,
} from '../../src/web-search/hosted-web-search.port.js';
import { FakeProvider } from '../sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const PERIOD = {
  start: new Date('2026-10-01T00:00:00.000Z'),
  end: new Date('2026-11-01T00:00:00.000Z'),
};

const WORKER_CONFIG: WorkerBillingConfig = {
  openrouterKey: null,
  includedModel: 'openai/gpt-6.1-terra',
  includedReasoningEffort: null,
  includedBaseUrl: null,
  includedApiKey: null,
  includedSupportedEfforts: null,
  includedPriceRates: null,
  utilityModel: 'openai/gpt-6-luna',
  utilityReasoningEffort: null,
  elevenlabsKey: null,
  fishKey: null,
  exaKey: 'sk_exa_hosted',
};

const BILLING_CONFIG: BillingConfig = {
  secretKey: 'sk_test',
  webhookSecret: 'whsec',
  prices: { starter: 'price_a', pro: 'price_b' },
  automaticTax: false,
  returnUrl: 'https://crewaid.io/billing/done',
  ...WORKER_CONFIG,
  elevenlabsAgentId: null,
  fishAgentId: null,
};

type FakeLedgerRow = {
  userId: string;
  periodStart: Date;
  periodEnd: Date;
  webSearchMicroUsd: bigint;
};

type FakeChargeRow = {
  id: string;
  userId: string;
  periodStart: Date;
  kind: 'SEARCH' | 'FETCH';
  costMicroUsd: bigint;
  settledAt: Date | null;
};

/** In-memory Prisma double with atomic ledger update + charge tracking for DB-free unit tests. */
class FakeMeterPrisma {
  readonly ledgers = new Map<string, FakeLedgerRow>();
  readonly charges = new Map<string, FakeChargeRow>();
  readonly updateManyWheres: Array<Record<string, unknown>> = [];
  failNextTransactions = 0;
  private chargeSeq = 0;

  private key(userId: string, periodStart: Date): string {
    return `${userId}::${periodStart.toISOString()}`;
  }

  ledgerOf(userId: string, periodStart: Date): FakeLedgerRow | undefined {
    return this.ledgers.get(this.key(userId, periodStart));
  }

  readonly tx = {
    usageLedger: {
      createMany: async (args: {
        data: { userId: string; periodStart: Date; periodEnd: Date };
        skipDuplicates: true;
      }) => {
        const k = this.key(args.data.userId, args.data.periodStart);
        if (this.ledgers.has(k)) return { count: 0 };
        this.ledgers.set(k, { ...args.data, webSearchMicroUsd: 0n });
        return { count: 1 };
      },
      updateMany: async (args: {
        where: {
          userId: string;
          periodStart: Date;
          webSearchMicroUsd?: { lt: bigint };
        };
        data: { webSearchMicroUsd: { increment: bigint } };
      }) => {
        this.updateManyWheres.push(args.where);
        const k = this.key(args.where.userId, args.where.periodStart);
        const row = this.ledgers.get(k);
        if (row === undefined) return { count: 0 };
        if (
          args.where.webSearchMicroUsd !== undefined &&
          !(row.webSearchMicroUsd < args.where.webSearchMicroUsd.lt)
        ) {
          return { count: 0 };
        }
        row.webSearchMicroUsd += args.data.webSearchMicroUsd.increment;
        return { count: 1 };
      },
    },
    webSearchCharge: {
      create: async (args: {
        data: {
          userId: string;
          periodStart: Date;
          kind: 'SEARCH' | 'FETCH';
          costMicroUsd: bigint;
        };
        select: { id: true };
      }) => {
        this.chargeSeq += 1;
        const id = `wsc_${this.chargeSeq}`;
        this.charges.set(id, {
          id,
          userId: args.data.userId,
          periodStart: args.data.periodStart,
          kind: args.data.kind,
          costMicroUsd: args.data.costMicroUsd,
          settledAt: null,
        });
        return { id };
      },
      findFirst: async (args: {
        where: { id: string; userId: string; settledAt: null };
        select: { costMicroUsd: true; periodStart: true };
      }) => {
        const row = this.charges.get(args.where.id);
        if (row === undefined || row.userId !== args.where.userId || row.settledAt !== null) {
          return null;
        }
        return { costMicroUsd: row.costMicroUsd, periodStart: row.periodStart };
      },
      updateMany: async (args: {
        where: { id: string; userId: string; settledAt: null };
        data: { costMicroUsd: bigint; settledAt: Date };
      }) => {
        const row = this.charges.get(args.where.id);
        if (row === undefined || row.userId !== args.where.userId || row.settledAt !== null) {
          return { count: 0 };
        }
        row.costMicroUsd = args.data.costMicroUsd;
        row.settledAt = args.data.settledAt;
        return { count: 1 };
      },
    },
  };

  async $transaction<T>(fn: (tx: typeof this.tx) => Promise<T>): Promise<T> {
    if (this.failNextTransactions > 0) {
      this.failNextTransactions -= 1;
      throw new Error('transient db failure');
    }
    return fn(this.tx);
  }
}

describe('HostedWebSearchService (unit)', () => {
  const userId = 'user-web-search-1';
  let fakePrisma: FakeMeterPrisma;
  let currentEntitlement: Partial<Entitlement>;
  let service: HostedWebSearchService;

  beforeEach(() => {
    fakePrisma = new FakeMeterPrisma();
    currentEntitlement = {
      plan: 'starter',
      status: 'active',
      period: PERIOD,
      webSearchAllowanceMicroUsd: 2_000_000,
    };
    const ledger = {
      entitlementFor: async (): Promise<Partial<Entitlement>> => currentEntitlement,
    } as unknown as EntitlementLedgerService;
    service = new HostedWebSearchService(
      WORKER_CONFIG,
      ledger,
      fakePrisma as unknown as PrismaService,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('wires BillingModule.register so HOSTED_WEB_SEARCH exposes config.exaKey', async () => {
    const mod = await Test.createTestingModule({
      imports: [BillingModule.register(BILLING_CONFIG)],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(new FakeProvider())
      .compile();
    try {
      expect(mod.get<HostedWebSearch>(HOSTED_WEB_SEARCH).apiKey).toBe('sk_exa_hosted');
    } finally {
      await mod.close();
    }
  });

  describe('isAvailable(userId)', () => {
    it('returns false for plan none (unsubscribed, canceled, past_due)', async () => {
      for (const status of [null, 'canceled', 'past_due'] as const) {
        currentEntitlement = {
          plan: 'none',
          status,
          period: null,
          webSearchAllowanceMicroUsd: 0,
        };
        expect(await service.isAvailable(userId)).toBe(false);
      }
    });

    it('returns true for active plans (trial, starter, pro, internal)', async () => {
      const plans: Array<Partial<Entitlement>> = [
        { plan: 'trial', status: 'trialing', period: PERIOD, webSearchAllowanceMicroUsd: 500_000 },
        {
          plan: 'starter',
          status: 'active',
          period: PERIOD,
          webSearchAllowanceMicroUsd: 2_000_000,
        },
        { plan: 'pro', status: 'active', period: PERIOD, webSearchAllowanceMicroUsd: 10_000_000 },
        { plan: 'internal', status: null, period: PERIOD, webSearchAllowanceMicroUsd: null },
      ];
      for (const ent of plans) {
        currentEntitlement = ent;
        expect(await service.isAvailable(userId)).toBe(true);
      }
    });

    it('still returns true when an active plan has reached 100% of its web-search allowance', async () => {
      currentEntitlement = {
        plan: 'starter',
        status: 'active',
        period: PERIOD,
        webSearchAllowanceMicroUsd: 2_000_000,
      };
      fakePrisma.ledgers.set(`${userId}::${PERIOD.start.toISOString()}`, {
        userId,
        periodStart: PERIOD.start,
        periodEnd: PERIOD.end,
        webSearchMicroUsd: 2_000_000n,
      });
      expect(await service.isAvailable(userId)).toBe(true);
    });
  });

  it('reserves estimate atomically, records SEARCH/FETCH WebSearchCharge, and settles to actual cost', async () => {
    let observedInFlightLedger: bigint | undefined;
    const searchResult = await service.meter(userId, 'search', 12_000, async () => {
      observedInFlightLedger = fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd;
      return { value: ['hit-1'], costMicroUsd: 7_500 };
    });

    expect(searchResult).toEqual(['hit-1']);
    expect(observedInFlightLedger).toBe(12_000n);
    expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(7_500n);
    expect(fakePrisma.updateManyWheres[0]).toEqual({
      userId,
      periodStart: PERIOD.start,
      webSearchMicroUsd: { lt: 2_000_000n },
    });

    const firstCharge = [...fakePrisma.charges.values()][0];
    expect(firstCharge).toMatchObject({
      userId,
      periodStart: PERIOD.start,
      kind: 'SEARCH',
      costMicroUsd: 7_500n,
    });
    expect(firstCharge?.settledAt).toBeInstanceOf(Date);

    const fetchResult = await service.meter(userId, 'fetch', 5_000, async () => ({
      value: 'page body',
      costMicroUsd: 2_000,
    }));
    expect(fetchResult).toBe('page body');
    expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(9_500n);
    const secondCharge = [...fakePrisma.charges.values()][1];
    expect(secondCharge).toMatchObject({ kind: 'FETCH', costMicroUsd: 2_000n });
    expect(secondCharge?.settledAt).toBeInstanceOf(Date);
  });

  it('rolls back reserved spend to 0n and rethrows when run() throws', async () => {
    await expect(
      service.meter(userId, 'search', 15_000, async () => {
        expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(15_000n);
        throw new Error('exa 503');
      }),
    ).rejects.toThrow('exa 503');

    expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(0n);
    const charge = [...fakePrisma.charges.values()][0];
    expect(charge?.costMicroUsd).toBe(0n);
    expect(charge?.settledAt).toBeInstanceOf(Date);
  });

  it('throws WebSearchAllowanceExhaustedError(no_plan) when period is null or allowance is 0', async () => {
    let called = false;
    currentEntitlement = {
      plan: 'none',
      status: null,
      period: null,
      webSearchAllowanceMicroUsd: 0,
    };
    await expect(
      service.meter(userId, 'search', 5_000, async () => {
        called = true;
        return { value: 'x', costMicroUsd: 1_000 };
      }),
    ).rejects.toMatchObject({
      name: 'WebSearchAllowanceExhaustedError',
      reason: 'no_plan',
    });
    expect(called).toBe(false);
    expect(fakePrisma.ledgers.size).toBe(0);

    currentEntitlement = {
      plan: 'starter',
      status: 'active',
      period: PERIOD,
      webSearchAllowanceMicroUsd: 0,
    };
    await expect(
      service.meter(userId, 'fetch', 5_000, async () => {
        called = true;
        return { value: 'x', costMicroUsd: 1_000 };
      }),
    ).rejects.toMatchObject({
      name: 'WebSearchAllowanceExhaustedError',
      reason: 'no_plan',
    });
    expect(called).toBe(false);
  });

  it('throws WebSearchAllowanceExhaustedError(exhausted) when conditional updateMany returns count 0', async () => {
    currentEntitlement = {
      plan: 'trial',
      status: 'trialing',
      period: PERIOD,
      webSearchAllowanceMicroUsd: 500_000,
    };
    fakePrisma.ledgers.set(`${userId}::${PERIOD.start.toISOString()}`, {
      userId,
      periodStart: PERIOD.start,
      periodEnd: PERIOD.end,
      webSearchMicroUsd: 500_000n,
    });

    let called = false;
    const err = await service
      .meter(userId, 'search', 5_000, async () => {
        called = true;
        return { value: 'x', costMicroUsd: 1_000 };
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WebSearchAllowanceExhaustedError);
    expect((err as WebSearchAllowanceExhaustedError).reason).toBe('exhausted');
    expect(called).toBe(false);
    expect(fakePrisma.charges.size).toBe(0);
  });

  it('skips lt guard on internal unlimited allowance and still records charge and ledger spend', async () => {
    currentEntitlement = {
      plan: 'internal',
      status: null,
      period: PERIOD,
      webSearchAllowanceMicroUsd: null,
    };
    fakePrisma.ledgers.set(`${userId}::${PERIOD.start.toISOString()}`, {
      userId,
      periodStart: PERIOD.start,
      periodEnd: PERIOD.end,
      webSearchMicroUsd: 50_000_000n,
    });

    const out = await service.meter(userId, 'fetch', 10_000, async () => ({
      value: 'ok',
      costMicroUsd: 4_000,
    }));

    expect(out).toBe('ok');
    expect(fakePrisma.updateManyWheres[0]).toEqual({
      userId,
      periodStart: PERIOD.start,
    });
    expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(50_004_000n);
    expect([...fakePrisma.charges.values()][0]).toMatchObject({
      kind: 'FETCH',
      costMicroUsd: 4_000n,
    });
  });

  it('retries settlement up to 3 attempts on transient DB error and never throws after run succeeds', async () => {
    vi.useFakeTimers();
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

    const firstPromise = service.meter(userId, 'search', 10_000, async () => {
      // Fail the first 2 settlement transactions, succeed on attempt 3.
      fakePrisma.failNextTransactions = 2;
      return { value: 'settled-on-3rd', costMicroUsd: 3_000 };
    });
    await vi.runAllTimersAsync();
    expect(await firstPromise).toBe('settled-on-3rd');
    expect(logError).not.toHaveBeenCalled();
    expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(3_000n);

    // Fail all 3 settlement attempts: reservation stands and caller still gets the value.
    const secondPromise = service.meter(userId, 'fetch', 8_000, async () => {
      fakePrisma.failNextTransactions = 3;
      return { value: 'kept-reservation', costMicroUsd: 1_000 };
    });
    await vi.runAllTimersAsync();
    expect(await secondPromise).toBe('kept-reservation');
    expect(logError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('reservation stands'));
    expect(fakePrisma.ledgerOf(userId, PERIOD.start)?.webSearchMicroUsd).toBe(11_000n);
  });

  it('exposes BillingService.status().webSearch across none, active, and internal plans', async () => {
    const findUnique = vi.fn(async () => ({
      computeSeconds: 0,
      modelMicroUsd: 0n,
      listenSeconds: 0,
      speakSeconds: 0,
      webSearchMicroUsd: 250_000n,
    }));
    const prismaMock = {
      usageLedger: { findUnique },
    } as unknown as PrismaService;
    const accountOf = vi.fn(async () => ({
      subscriptions: [],
      entitlement: {
        plan: 'starter',
        status: 'active',
        period: PERIOD,
        cancelAtPeriodEnd: false,
        computeLimitSeconds: 360_000,
        modelAllowanceMicroUsd: 5_000_000,
        webSearchAllowanceMicroUsd: 2_000_000,
        callLimitSeconds: 0,
        listenLimitSeconds: 18_000,
        speakLimitSeconds: 1_800,
        idleStop: true,
      } satisfies Entitlement,
    }));
    const ledgerMock = { accountOf } as unknown as EntitlementLedgerService;
    const billingService = new BillingService(prismaMock, ledgerMock, BILLING_CONFIG, {} as Stripe);

    const starterStatus = await billingService.status(userId);
    expect(starterStatus.webSearch).toEqual({ usedUsd: 0.25, allowanceUsd: 2 });
    const byokOnly = new BillingService(
      prismaMock,
      ledgerMock,
      { ...BILLING_CONFIG, exaKey: null },
      {} as Stripe,
    );
    expect(await byokOnly.status(userId)).not.toHaveProperty('webSearch');
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ webSearchMicroUsd: true }),
      }),
    );

    accountOf.mockResolvedValueOnce({
      subscriptions: [],
      entitlement: {
        plan: 'internal',
        status: null,
        period: PERIOD,
        cancelAtPeriodEnd: false,
        computeLimitSeconds: null,
        modelAllowanceMicroUsd: null,
        webSearchAllowanceMicroUsd: null,
        callLimitSeconds: null,
        listenLimitSeconds: null,
        speakLimitSeconds: null,
        idleStop: true,
      },
    });
    const internalStatus = await billingService.status(userId);
    expect(internalStatus.webSearch).toEqual({ usedUsd: 0.25, allowanceUsd: null });

    accountOf.mockResolvedValueOnce({
      subscriptions: [],
      entitlement: {
        plan: 'none',
        status: null,
        period: null,
        cancelAtPeriodEnd: false,
        computeLimitSeconds: 0,
        modelAllowanceMicroUsd: 0,
        webSearchAllowanceMicroUsd: 0,
        callLimitSeconds: 0,
        listenLimitSeconds: 0,
        speakLimitSeconds: 0,
        idleStop: true,
      },
    });
    const noneStatus = await billingService.status(userId);
    expect(noneStatus.webSearch).toEqual({ usedUsd: 0, allowanceUsd: 0 });
  });
});

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'HostedWebSearchService (Postgres integration)',
  () => {
    let prisma: PrismaService;
    let service: HostedWebSearchService;
    const user = `web-search-meter-${randomUUID()}`;
    let limits: { webSearch: number | null; period: boolean } = {
      webSearch: 500_000,
      period: true,
    };
    const billing = {
      entitlementFor: async (): Promise<Partial<Entitlement>> => ({
        period: limits.period ? PERIOD : null,
        webSearchAllowanceMicroUsd: limits.webSearch,
      }),
    } as unknown as EntitlementLedgerService;

    const ledger = () =>
      prisma.usageLedger.findFirst({
        where: { userId: user, periodStart: PERIOD.start },
        select: { webSearchMicroUsd: true, modelMicroUsd: true },
      });

    beforeAll(async () => {
      prisma = new PrismaService();
      await prisma.$connect();
      await prisma.user.create({
        data: { id: user, name: 'web-search', email: `${user}@test.invalid` },
      });
      service = new HostedWebSearchService(WORKER_CONFIG, billing, prisma);
    });

    beforeEach(async () => {
      limits = { webSearch: 500_000, period: true };
      await prisma.webSearchCharge.deleteMany({ where: { userId: user } });
      await prisma.usageLedger.deleteMany({ where: { userId: user } });
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { id: user } });
      await prisma.$disconnect();
    });

    it('reserves estimate, records WebSearchCharge, and settles to actual micro-USD', async () => {
      const value = await service.meter(user, 'search', 10_000, async () => ({
        value: 'results',
        costMicroUsd: 4_500,
      }));
      expect(value).toBe('results');
      expect(await ledger()).toEqual({ webSearchMicroUsd: 4_500n, modelMicroUsd: 0n });
      const charge = await prisma.webSearchCharge.findFirst({ where: { userId: user } });
      expect(charge).toMatchObject({ kind: 'SEARCH', costMicroUsd: 4_500n });
      expect(charge?.settledAt).not.toBeNull();
    });

    it.each(['search', 'fetch'] as const)(
      'meters simultaneous %s calls before the period has a ledger',
      async (kind) => {
        const calls = Array.from({ length: 5 }, (_, value) =>
          service.meter(user, kind, 1_000, async () => ({ value, costMicroUsd: 1_000 })),
        );
        await expect(Promise.all(calls)).resolves.toEqual([0, 1, 2, 3, 4]);
        expect(await ledger()).toMatchObject({ webSearchMicroUsd: 5_000n });
        expect(await prisma.webSearchCharge.count({ where: { userId: user } })).toBe(5);
      },
    );

    it('lets only one of two concurrent requests through the last of the allowance', async () => {
      limits.webSearch = 10_000;
      await service.meter(user, 'search', 9_000, async () => ({ value: 0, costMicroUsd: 9_000 }));
      const outcomes = await Promise.allSettled(
        [1, 2].map((n) =>
          service.meter(user, 'fetch', 5_000, async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { value: n, costMicroUsd: 5_000 };
          }),
        ),
      );
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((o) => o.status === 'rejected')).toMatchObject([
        { reason: { name: 'WebSearchAllowanceExhaustedError', reason: 'exhausted' } },
      ]);
    });
  },
);
