import { describe, expect, it, vi } from 'vitest';
import type { AnyTextAdapter } from '@tanstack/ai';
import {
  CREWAID_DEFAULT_MODEL_ID,
  DEFAULT_INCLUDED_MODEL,
  DEFAULT_INCLUDED_UPSTREAM_MODEL,
  DEFAULT_UTILITY_UPSTREAM_MODEL,
  INCLUDED_MODEL_LIST,
} from '../../src/ee/billing/included-models.js';
import {
  IncludedModelsService,
  costMicroUsd,
  estimatePromptTokens,
} from '../../src/ee/billing/included-models.service.js';
import { crossedLevel } from '../../src/ee/billing/usage-notice.js';
import {
  IncludedModelsUnavailableError,
  ModelAllowanceExhaustedError,
} from '../../src/models/included-models.port.js';
import { normalizeModelError } from '../../src/models/normalize-error.js';
import type { OpenRouterCatalogService } from '../../src/models/openrouter-catalog.service.js';
import { catalogPriceForModel, modelKeyOf } from '../../src/telemetry/ai-telemetry.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { EntitlementLedgerService } from '../../src/ee/billing/entitlement-ledger.service.js';
import type { TurnEventBus } from '../../src/agent/turn-event.bus.js';

/** D-157 — the included models' list, their charge, and the notices. */
const usage = (input: number, output: number) => ({
  inputTokens: { total: input },
  outputTokens: { total: output },
});

describe('D-157 — the included model list', () => {
  it('exposes a single hidden Crewaid model and prices the default upstream models', () => {
    expect(INCLUDED_MODEL_LIST).toHaveLength(1);
    expect(INCLUDED_MODEL_LIST[0]).toMatchObject({
      upstreamModelId: CREWAID_DEFAULT_MODEL_ID,
      label: 'Crewaid',
      tools: true,
      vision: true,
      reasoning: true,
    });
    expect(DEFAULT_INCLUDED_MODEL).toBe(CREWAID_DEFAULT_MODEL_ID);
    expect(
      catalogPriceForModel(modelKeyOf('openrouter', DEFAULT_INCLUDED_UPSTREAM_MODEL)),
      DEFAULT_INCLUDED_UPSTREAM_MODEL,
    ).toBeDefined();
    expect(
      catalogPriceForModel(modelKeyOf('openrouter', DEFAULT_UTILITY_UPSTREAM_MODEL)),
      DEFAULT_UTILITY_UPSTREAM_MODEL,
    ).toBeDefined();
  });

  it('prices openrouter:openai/gpt-6.1-terra and openrouter:openai/gpt-6-luna in the fallback catalog', () => {
    expect(catalogPriceForModel(modelKeyOf('openrouter', 'openai/gpt-6.1-terra'))).toEqual({
      input: 1,
      output: 5,
      cacheRead: 0.05,
      cacheWrite: 1.25,
    });
    expect(catalogPriceForModel(modelKeyOf('openrouter', 'openai/gpt-6-luna'))).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
    });
  });
});

describe('D-157 — what one call costs', () => {
  it('charges OpenRouter’s own figure when it reports one, rounded up to a micro-dollar', () => {
    const metadata = { openrouter: { usage: { cost: 0.0123451 } } };
    expect(costMicroUsd('openai/gpt-6.1-terra', usage(1, 1), metadata)).toBe(12346);
  });

  it('falls back to the price table from the call’s tokens', () => {
    // 1000 in at $1/M + 1000 out at $5/M = $0.006 (Terra).
    expect(costMicroUsd('openai/gpt-6.1-terra', usage(1000, 1000), undefined)).toBe(6000);
    expect(
      costMicroUsd('openai/gpt-6.1-terra', usage(1000, 1000), { openrouter: { usage: {} } }),
    ).toBe(6000);
    // 1000 in at $0.10/M + 1000 out at $0.50/M = $0.0006 (Luna).
    expect(costMicroUsd('openai/gpt-6-luna', usage(1000, 1000), undefined)).toBe(600);
  });

  it('falls back to OpenRouter catalog pricing when absent from the static price table', () => {
    expect(
      costMicroUsd('meta/muse-ember-1.1', usage(1_000_000, 1_000_000), undefined, {
        input: 0.07,
        output: 0.35,
      }),
    ).toBe(420_000);
  });

  it('ignores a reported cost that is not a real amount', () => {
    for (const cost of [Number.NaN, -1, '0.5']) {
      expect(
        costMicroUsd('openai/gpt-6.1-terra', usage(1000, 1000), {
          openrouter: { usage: { cost } },
        }),
      ).toBe(6000);
    }
  });

  it('prices inline base64 images as a fixed image budget rather than raw base64 characters', () => {
    const bigBase64 = 'A'.repeat(400_000);
    const prompt = [
      ['Transcribe this page.'],
      [
        {
          role: 'user',
          content: [
            { type: 'text', content: 'Page 1' },
            { type: 'image', source: { type: 'data', mimeType: 'image/jpeg', value: bigBase64 } },
          ],
        },
      ],
    ];
    const tokens = estimatePromptTokens(prompt);
    expect(tokens).toBeGreaterThanOrEqual(1_600);
    expect(tokens).toBeLessThan(3_000);
  });
});

describe('D-157 — notices at 80% and 100%', () => {
  it('says 80% once, when the line is crossed', () => {
    expect(crossedLevel(70, 85, 100)).toBe(80);
    expect(crossedLevel(85, 90, 100)).toBeNull();
    expect(crossedLevel(70, 79, 100)).toBeNull();
  });

  it('says used up when the limit is reached, even from below 80% in one step', () => {
    expect(crossedLevel(95, 100, 100)).toBe(100);
    expect(crossedLevel(50, 120, 100)).toBe(100);
    expect(crossedLevel(100, 110, 100)).toBeNull();
  });

  it('says nothing for a meter with no limit', () => {
    expect(crossedLevel(0, 1_000_000, null)).toBeNull();
    expect(crossedLevel(0, 10, 0)).toBeNull();
  });
});

describe('D-157 — the allowance refusal reaches the transcript as ours', () => {
  it('normalises to ALLOWANCE_EXHAUSTED, naming both ways forward', () => {
    const normalized = normalizeModelError(new ModelAllowanceExhaustedError());
    expect(normalized.code).toBe('ALLOWANCE_EXHAUSTED');
    expect(normalized.retryable).toBe(false);
    expect(normalized.message).toContain('Settings → Models');
    expect(normalized.message).toContain('Plan & usage');
  });

  it('does not tell an account with no plan that it used something up', () => {
    const { message } = normalizeModelError(new ModelAllowanceExhaustedError());
    expect(message).toContain('not chosen one yet');
  });

  it('is recognised when the SDK wraps it', () => {
    const wrapped = new Error('stream failed', { cause: new ModelAllowanceExhaustedError() });
    expect(normalizeModelError(wrapped).code).toBe('ALLOWANCE_EXHAUSTED');
  });
});

describe('IncludedModelsService — OpenRouter catalog metadata integration', () => {
  const makeService = (catalog: Partial<OpenRouterCatalogService> | undefined) => {
    const ledger = {
      entitlementFor: vi.fn().mockResolvedValue({
        period: { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') },
        modelAllowanceMicroUsd: 1_000_000,
      }),
      modelMicroUsdUsed: vi.fn().mockResolvedValue(0),
    } as unknown as EntitlementLedgerService;
    const service = new IncludedModelsService(
      {} as PrismaService,
      {
        openrouterKey: 'sk-or-test',
        includedModel: 'meta/muse-ember-1.1',
        includedReasoningEffort: 'max',
        includedBaseUrl: null,
        includedApiKey: null,
        includedSupportedEfforts: null,
        includedPriceRates: null,
        utilityModel: 'meta/muse-ember-1.1',
        utilityReasoningEffort: 'minimal',
        elevenlabsKey: null,
        fishKey: null,
      },
      ledger,
      {} as TurnEventBus,
      catalog as OpenRouterCatalogService | undefined,
    );
    vi.spyOn(service, 'upstreamText').mockReturnValue({} as AnyTextAdapter);
    return service;
  };

  it('populates reasoning, vision, reasoningEffort, and reasoningConstraints from catalog metadata', async () => {
    const lookup = vi.fn().mockResolvedValue({
      id: 'meta/muse-ember-1.1',
      reasoning: {
        mandatory: true,
        supportedEfforts: ['minimal', 'low', 'medium', 'high', 'max'],
        defaultEffort: 'medium',
      },
      vision: true,
      contextWindow: 128_000,
      pricing: { input: 0.07, output: 0.35 },
    });
    const service = makeService({ lookup });

    const text = await service.textAdapter('user-1', CREWAID_DEFAULT_MODEL_ID);
    expect(text).toMatchObject({
      upstreamModelId: 'meta/muse-ember-1.1',
      reasoning: true,
      reasoningEffort: 'max',
      reasoningConstraints: {
        mandatory: true,
        supportedEfforts: ['minimal', 'low', 'medium', 'high', 'max'],
      },
    });

    const utility = await service.utilityAdapter('user-1');
    expect(utility).toMatchObject({
      upstreamModelId: 'meta/muse-ember-1.1',
      vision: true,
      reasoning: true,
      reasoningEffort: 'minimal',
      reasoningConstraints: {
        mandatory: true,
        supportedEfforts: ['minimal', 'low', 'medium', 'high', 'max'],
      },
    });
    expect(lookup).toHaveBeenCalledWith('meta/muse-ember-1.1');
  });

  it('falls back cleanly when catalog returns null', async () => {
    const lookup = vi.fn().mockResolvedValue(null);
    const service = makeService({ lookup });

    const text = await service.textAdapter('user-1', CREWAID_DEFAULT_MODEL_ID);
    expect(text.upstreamModelId).toBe('meta/muse-ember-1.1');
    expect(text.reasoning).toBeUndefined();
    expect(text.reasoningEffort).toBe('max');
    expect(text.reasoningConstraints).toBeUndefined();

    const utility = await service.utilityAdapter('user-1');
    expect(utility.upstreamModelId).toBe('meta/muse-ember-1.1');
    expect(utility.vision).toBe(false);
    expect(utility.reasoning).toBe(true);
    expect(utility.reasoningEffort).toBe('minimal');
    expect(utility.reasoningConstraints).toBeUndefined();
  });

  it('reports reasoning: false and omits reasoningConstraints when catalog says model does not reason', async () => {
    const lookup = vi.fn().mockResolvedValue({
      id: 'meta/muse-ember-1.1',
      reasoning: null,
      vision: false,
      contextWindow: 128_000,
      pricing: { input: 0.07, output: 0.35 },
    });
    const service = makeService({ lookup });

    const text = await service.textAdapter('user-1', CREWAID_DEFAULT_MODEL_ID);
    expect(text.reasoning).toBe(false);
    expect(text.reasoningEffort).toBe('max');
    expect(text.reasoningConstraints).toBeUndefined();

    const utility = await service.utilityAdapter('user-1');
    expect(utility.vision).toBe(false);
    expect(utility.reasoning).toBe(false);
    expect(utility.reasoningEffort).toBe('minimal');
    expect(utility.reasoningConstraints).toBeUndefined();
  });
});

describe('IncludedModelsService — dual-upstream custom included endpoint', () => {
  const makeDualService = (options?: {
    openrouterKey?: string | null;
    includedModel?: string;
    includedBaseUrl?: string;
    includedSupportedEfforts?: readonly ('off' | 'low' | 'medium' | 'high' | 'xhigh')[] | null;
  }) => {
    const reserveModelCharge = vi.fn().mockResolvedValue('charge-1');
    const settleModelCharge = vi.fn().mockResolvedValue({ before: 0, after: 100 });
    const ledger = {
      entitlementFor: vi.fn().mockResolvedValue({
        period: { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') },
        modelAllowanceMicroUsd: 5_000_000,
      }),
      modelMicroUsdUsed: vi.fn().mockResolvedValue(0),
      reserveModelCharge,
      settleModelCharge,
    } as unknown as EntitlementLedgerService;
    const lookup = vi.fn().mockResolvedValue({
      id: 'openai/gpt-6-luna',
      reasoning: null,
      vision: true,
      contextWindow: 128_000,
      pricing: { input: 0.1, output: 0.5 },
    });
    const catalog = {
      lookup,
      peek: vi.fn().mockReturnValue(null),
    } as unknown as OpenRouterCatalogService;
    const service = new IncludedModelsService(
      {} as PrismaService,
      {
        openrouterKey: options?.openrouterKey === undefined ? 'sk-or-test' : options.openrouterKey,
        includedModel: options?.includedModel ?? 'openai/gpt-6.1-terra',
        includedReasoningEffort: null,
        includedBaseUrl: options?.includedBaseUrl ?? 'http://127.0.0.1:8000/v1',
        includedApiKey: 'sk-vllm-internal',
        includedSupportedEfforts:
          options?.includedSupportedEfforts === undefined
            ? ['low', 'medium', 'high', 'xhigh']
            : options.includedSupportedEfforts,
        includedPriceRates: { input: 0.2, cacheRead: 0.05, output: 0.8 },
        utilityModel: 'openai/gpt-6-luna',
        utilityReasoningEffort: null,
        elevenlabsKey: null,
        fishKey: null,
      },
      ledger,
      { emitUsageNotice: vi.fn() } as unknown as TurnEventBus,
      catalog,
    );
    return { service, reserveModelCharge, settleModelCharge, lookup };
  };

  it('routes crewaid/default to custom upstream and meters with includedPriceRates while utility stays on OpenRouter', async () => {
    const { service, reserveModelCharge, settleModelCharge, lookup } = makeDualService();
    const structuredOutput = vi.fn().mockResolvedValue({
      data: { ok: true },
      rawText: '{"ok":true}',
      usage: {
        promptTokens: 1_000_000,
        promptTokensDetails: { cachedTokens: 500_000 },
        completionTokens: 500_000,
        totalTokens: 1_500_000,
      },
    });
    const upstreamSpy = vi
      .spyOn(service, 'upstreamText')
      .mockReturnValue({ structuredOutput } as unknown as AnyTextAdapter);

    const text = await service.textAdapter('user-1', CREWAID_DEFAULT_MODEL_ID);
    expect(text).toMatchObject({
      kind: 'custom',
      upstreamModelId: 'openai/gpt-6.1-terra',
      reasoning: true,
      reasoningConstraints: {
        mandatory: true,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(upstreamSpy).toHaveBeenCalledWith('openai/gpt-6.1-terra', 'custom');

    await text.adapter.structuredOutput({
      chatOptions: { model: 'openai/gpt-6.1-terra', messages: [] },
      outputSchema: { type: 'object' },
    });
    expect(reserveModelCharge).toHaveBeenCalledTimes(1);
    // 0.5M fresh input @ $0.20 + 0.5M cached @ $0.05 + 0.5M output @ $0.80 = $0.525 = 525_000 micro-USD
    // (must NOT use openrouter:openai/gpt-6.1-terra static rate).
    expect(settleModelCharge).toHaveBeenCalledWith('user-1', 'charge-1', 525_000);

    const utility = await service.utilityAdapter('user-1');
    expect(utility.kind ?? 'openrouter').toBe('openrouter');
    expect(utility.upstreamModelId).toBe('openai/gpt-6-luna');
    expect(lookup).toHaveBeenCalledWith('openai/gpt-6-luna');
    expect(upstreamSpy).toHaveBeenCalledWith('openai/gpt-6-luna', 'openrouter');
  });

  it('ignores usage.cost on custom upstream and still bills from includedPriceRates', async () => {
    const { service, reserveModelCharge, settleModelCharge } = makeDualService();
    const structuredOutput = vi.fn().mockResolvedValue({
      data: { ok: true },
      rawText: '{"ok":true}',
      usage: {
        cost: 0,
        promptTokens: 1_000_000,
        promptTokensDetails: { cachedTokens: 500_000 },
        completionTokens: 500_000,
        totalTokens: 1_500_000,
      },
    });
    vi.spyOn(service, 'upstreamText').mockReturnValue({
      structuredOutput,
    } as unknown as AnyTextAdapter);

    const text = await service.textAdapter('user-1', CREWAID_DEFAULT_MODEL_ID);
    await text.adapter.structuredOutput({
      chatOptions: { model: 'openai/gpt-6.1-terra', messages: [] },
      outputSchema: { type: 'object' },
    });

    expect(reserveModelCharge).toHaveBeenCalledTimes(1);
    expect(settleModelCharge).toHaveBeenCalledWith('user-1', 'charge-1', 525_000);
  });

  it('sets mandatory: false when custom supported efforts include off', async () => {
    const { service } = makeDualService({
      includedModel: 'crewaid/internal-v1',
      includedSupportedEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    });
    vi.spyOn(service, 'upstreamText').mockReturnValue({} as AnyTextAdapter);

    const text = await service.textAdapter('user-1', CREWAID_DEFAULT_MODEL_ID);
    expect(text.reasoningConstraints).toEqual({
      mandatory: false,
      supportedEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    });
  });

  it('throws IncludedModelsUnavailableError from utilityAdapter when openrouterKey is null', async () => {
    const { service } = makeDualService({ openrouterKey: null });
    await expect(service.utilityAdapter('user-1')).rejects.toThrow(IncludedModelsUnavailableError);
  });

  it('allows private http custom included endpoint without SSRF guard refusal', async () => {
    const { service } = makeDualService({
      includedModel: 'crewaid/internal-v1',
      includedBaseUrl: 'http://127.0.0.1:8000/v1',
    });
    const sse =
      'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":0,"model":"crewaid/internal-v1","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n' +
      'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":0,"model":"crewaid/internal-v1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n' +
      'data: [DONE]\n\n';
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const adapter = service.upstreamText('crewaid/internal-v1', 'custom');
      const logger = {
        request: vi.fn(),
        response: vi.fn(),
        provider: vi.fn(),
        errors: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      };
      const chunks: Array<{ type: string }> = [];
      for await (const chunk of adapter.chatStream({
        model: 'crewaid/internal-v1',
        messages: [{ role: 'user', content: 'hello' }],
        logger,
      } as Parameters<AnyTextAdapter['chatStream']>[0])) {
        chunks.push(chunk);
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('http://127.0.0.1:8000/v1/chat/completions');
      const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe('Bearer sk-vllm-internal');
      expect(chunks.filter((c) => c.type === 'RUN_ERROR')).toEqual([]);
      expect(chunks.some((c) => c.type === 'RUN_FINISHED')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
