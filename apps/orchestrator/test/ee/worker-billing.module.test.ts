import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { BILLING_PLANS } from '@crewaid/shared';
import { TurnEventBus } from '../../src/agent/turn-event.bus.js';
import { BillingComputePolicy } from '../../src/ee/billing/billing-compute.policy.js';
import { readBillingConfig, readWorkerBillingConfig } from '../../src/ee/billing/billing.config.js';
import { BILLING_CONFIG, STRIPE_CLIENT } from '../../src/ee/billing/billing.tokens.js';
import { EntitlementLedgerService } from '../../src/ee/billing/entitlement-ledger.service.js';
import { IncludedModelsService } from '../../src/ee/billing/included-models.service.js';
import { WorkerBillingModule } from '../../src/ee/billing/worker-billing.module.js';
import {
  INCLUDED_MODELS,
  ModelAllowanceExhaustedError,
} from '../../src/models/included-models.port.js';
import { HOSTED_VOICE, type HostedVoice } from '../../src/models/voice/hosted-voice.port.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { COMPUTE_POLICY, type ComputePolicy } from '../../src/sandbox/compute-policy.js';
import {
  HOSTED_WEB_SEARCH,
  type HostedWebSearch,
} from '../../src/web-search/hosted-web-search.port.js';

const env = { NODE_ENV: 'production', CREWAID_OPENROUTER_API_KEY: 'sk-test' };
const voice = { speech: 'fish', calls: 'elevenlabs' } as const;

describe('cloud worker billing', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads only model, speech, and web-search settings and leaves the API production check intact', () => {
    expect(readWorkerBillingConfig('selfhosted', env)).toBeNull();
    expect(() => readBillingConfig('cloud', env)).toThrow('STRIPE_SECRET_KEY');
    expect(
      readWorkerBillingConfig('cloud', {
        ...env,
        CREWAID_ELEVENLABS_AGENT_ID: 'api-only',
        CREWAID_FISH_API_KEY: ' fish-key ',
        CREWAID_EXA_API_KEY: ' exa-key ',
        CREWAID_INCLUDED_MODEL: 'vendor/main',
        CREWAID_UTILITY_MODEL: 'vendor/background',
        get STRIPE_SECRET_KEY(): string {
          throw new Error('worker read a Stripe secret');
        },
      }),
    ).toEqual({
      openrouterKey: 'sk-test',
      includedModel: 'vendor/main',
      includedReasoningEffort: null,
      includedBaseUrl: null,
      includedApiKey: null,
      includedSupportedEfforts: null,
      includedPriceRates: null,
      utilityModel: 'vendor/background',
      utilityReasoningEffort: null,
      decisionModel: null,
      elevenlabsKey: null,
      fishKey: 'fish-key',
      exaKey: 'exa-key',
    });
    expect(
      readWorkerBillingConfig('cloud', {
        ...env,
        CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:max',
        CREWAID_UTILITY_MODEL: 'meta/muse-ember-1.1:minimal',
      }),
    ).toMatchObject({
      includedModel: 'meta/muse-ember-1.1',
      includedReasoningEffort: 'max',
      utilityModel: 'meta/muse-ember-1.1',
      utilityReasoningEffort: 'minimal',
    });
    expect(
      readWorkerBillingConfig('cloud', {
        ...env,
        CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:free:max',
      }),
    ).toMatchObject({
      includedModel: 'meta/muse-ember-1.1:free',
      includedReasoningEffort: 'max',
    });
    expect(
      readWorkerBillingConfig('cloud', {
        ...env,
        CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:free',
      }),
    ).toMatchObject({
      includedModel: 'meta/muse-ember-1.1:free',
      includedReasoningEffort: null,
    });
    expect(() => readWorkerBillingConfig('cloud', { CREWAID_INCLUDED_MODEL: 'bad model' })).toThrow(
      'CREWAID_INCLUDED_MODEL',
    );
    expect(() => readWorkerBillingConfig('cloud', { CREWAID_INCLUDED_MODEL: ':max' })).toThrow(
      'CREWAID_INCLUDED_MODEL',
    );
    expect(() =>
      readWorkerBillingConfig('cloud', { CREWAID_INCLUDED_MODEL: '"meta/muse-ember-1.1:max"' }),
    ).toThrow('CREWAID_INCLUDED_MODEL');
  });

  it('boots global metering ports without controllers, SandboxModule, Stripe or timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    const config = readWorkerBillingConfig('cloud', {
      ...env,
      CREWAID_FISH_API_KEY: 'fish-key',
      CREWAID_EXA_API_KEY: 'exa-key',
    });
    assert.isNotNull(config);
    const billing = WorkerBillingModule.register(config, voice);
    const app = await Test.createTestingModule({ imports: [billing] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    try {
      await app.init();
      expect(billing.global).toBe(true);
      expect(billing.exports).toEqual(
        expect.arrayContaining([COMPUTE_POLICY, INCLUDED_MODELS, HOSTED_VOICE, HOSTED_WEB_SEARCH]),
      );
      expect(app.get(COMPUTE_POLICY)).toBeInstanceOf(BillingComputePolicy);
      expect(app.get(INCLUDED_MODELS)).toBeInstanceOf(IncludedModelsService);
      expect(app.get<HostedVoice>(HOSTED_VOICE).apiKey).toBe('fish-key');
      expect(app.get<HostedWebSearch>(HOSTED_WEB_SEARCH).apiKey).toBe('exa-key');
      expect(app.get(EntitlementLedgerService)).toBeInstanceOf(EntitlementLedgerService);
      expect(() => app.get(STRIPE_CLIENT)).toThrow();
      expect(() => app.get(BILLING_CONFIG)).toThrow();
      for (const mod of app.get(ModulesContainer).values()) {
        expect(mod.controllers.size).toBe(0);
        expect(mod.metatype.name).not.toBe('SandboxModule');
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('keeps compute metering without model, active speech, or Exa provider keys', async () => {
    const config = readWorkerBillingConfig('cloud', { CREWAID_ELEVENLABS_API_KEY: 'inactive' });
    assert.isNotNull(config);
    const app = await Test.createTestingModule({
      imports: [WorkerBillingModule.register(config, voice)],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    try {
      expect(app.get(COMPUTE_POLICY)).toBeInstanceOf(BillingComputePolicy);
      expect(() => app.get(INCLUDED_MODELS)).toThrow();
      expect(() => app.get(HOSTED_VOICE)).toThrow();
      expect(() => app.get(HOSTED_WEB_SEARCH)).toThrow();
    } finally {
      await app.close();
    }
  });

  it('registers INCLUDED_MODELS when includedBaseUrl is configured even if openrouterKey is null', async () => {
    const config = readWorkerBillingConfig('cloud', {
      CREWAID_INCLUDED_BASE_URL: 'https://vllm.crewaid.internal/v1',
      CREWAID_INCLUDED_API_KEY: 'sk-vllm-internal',
      CREWAID_INCLUDED_SUPPORTED_EFFORTS: 'low,medium,high,xhigh',
      CREWAID_INCLUDED_PRICE_INPUT_PER_M: '0.2',
      CREWAID_INCLUDED_PRICE_OUTPUT_PER_M: '0.8',
    });
    assert.isNotNull(config);
    const billing = WorkerBillingModule.register(config, voice);
    const app = await Test.createTestingModule({ imports: [billing] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    try {
      expect(billing.exports).toContain(INCLUDED_MODELS);
      expect(app.get(INCLUDED_MODELS)).toBeInstanceOf(IncludedModelsService);
    } finally {
      await app.close();
    }
  });

  it.skipIf(!process.env['DATABASE_URL'])(
    'reserves, settles and emits model usage notices at 80% and 100%',
    async () => {
      const config = readWorkerBillingConfig('cloud', env);
      assert.isNotNull(config);
      const app = await Test.createTestingModule({
        imports: [WorkerBillingModule.register(config)],
      }).compile();
      const prisma = app.get(PrismaService);
      const userId = randomUUID();
      const periodStart = new Date();
      const periodEnd = new Date(Date.now() + 86_400_000);
      try {
        await app.init();
        await prisma.user.create({
          data: { id: userId, email: userId + '@test.invalid', name: 'worker' },
        });
        const compute = app.get<ComputePolicy>(COMPUTE_POLICY);
        expect(await compute.covers(userId)).toBe(false);
        await prisma.subscription.create({
          data: {
            id: randomUUID(),
            referenceId: userId,
            plan: 'starter',
            status: 'trialing',
            periodStart,
            periodEnd,
          },
        });
        await compute.record(userId, 7, periodStart);
        const ledger = app.get(EntitlementLedgerService);
        expect(await ledger.computeSecondsUsed(userId, periodStart)).toBe(7);
        const reserve = vi.spyOn(ledger, 'reserveModelCharge');
        const settle = vi.spyOn(ledger, 'settleModelCharge');
        const notices = vi.spyOn(app.get(TurnEventBus), 'emitUsageNotice');
        const models = app.get<IncludedModelsService>(INCLUDED_MODELS);
        const upstream = models.upstreamText(config.utilityModel);
        vi.spyOn(models, 'upstreamText').mockReturnValue(upstream);
        const { adapter } = await models.utilityAdapter(userId);
        const generate = vi.spyOn(upstream, 'structuredOutput');
        const budget = BILLING_PLANS.trial.modelAllowanceUsd;
        for (const [level, cost] of [
          [80, budget * 0.8],
          [100, budget * 0.2],
        ] as const) {
          generate.mockResolvedValue({
            data: {},
            rawText: '{}',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cost },
          });
          await adapter.structuredOutput({
            chatOptions: { model: 'm', messages: [] },
            outputSchema: { type: 'object' },
          });
          expect(notices).toHaveBeenLastCalledWith(userId, {
            kind: 'model',
            level,
            resetsAt: periodEnd.toISOString(),
          });
        }
        expect(reserve).toHaveBeenCalledTimes(2);
        expect(settle).toHaveBeenCalledTimes(2);
        expect(notices).toHaveBeenCalledTimes(2);
        expect(await ledger.modelMicroUsdUsed(userId, periodStart)).toBe(budget * 1_000_000);
        await expect(models.utilityAdapter(userId)).rejects.toThrow(ModelAllowanceExhaustedError);
      } finally {
        await prisma.subscription.deleteMany({ where: { referenceId: userId } });
        await prisma.user.deleteMany({ where: { id: userId } });
        await app.close();
      }
    },
  );
});
