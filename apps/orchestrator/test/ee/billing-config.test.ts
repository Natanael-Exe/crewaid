import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import {
  hostedCallAgent,
  hostedSpeechKey,
  readBillingConfig,
} from '../../src/ee/billing/billing.config.js';
import { BillingModule } from '../../src/ee/billing/billing.module.js';
import { VoiceCallsController } from '../../src/ee/billing/voice-calls.controller.js';
import { HOSTED_VOICE } from '../../src/models/voice/hosted-voice.port.js';
import { HOSTED_WEB_SEARCH } from '../../src/web-search/hosted-web-search.port.js';

/** D-156 — when a server bills, and what it refuses to boot without. */
const STRIPE = {
  STRIPE_SECRET_KEY: 'sk_test_123',
  STRIPE_WEBHOOK_SECRET: 'whsec_123',
  STRIPE_PRICE_STARTER: 'price_starter',
  STRIPE_PRICE_PRO: 'price_pro',
};

describe('D-156 — readBillingConfig', () => {
  it('never bills on a self-hosted server, even with a hosted .env copied in', () => {
    expect(readBillingConfig('selfhosted', STRIPE)).toBeNull();
  });

  it('runs a cloud server without Stripe unbilled', () => {
    expect(readBillingConfig('cloud', {})).toBeNull();
  });

  it('requires billing before a production cloud server can allocate compute', () => {
    expect(() => readBillingConfig('cloud', { NODE_ENV: 'production' })).toThrow(
      'STRIPE_SECRET_KEY',
    );
    expect(readBillingConfig('selfhosted', { NODE_ENV: 'production' })).toBeNull();
  });

  it('bills a cloud server with Stripe configured', () => {
    expect(readBillingConfig('cloud', STRIPE)).toEqual({
      secretKey: 'sk_test_123',
      webhookSecret: 'whsec_123',
      prices: { starter: 'price_starter', pro: 'price_pro' },
      automaticTax: false,
      returnUrl: 'https://crewaid.io/billing/done',
      openrouterKey: null,
      includedModel: 'openai/gpt-6.1-terra',
      includedReasoningEffort: null,
      includedBaseUrl: null,
      includedApiKey: null,
      includedSupportedEfforts: null,
      includedPriceRates: null,
      utilityModel: 'openai/gpt-6-luna',
      utilityReasoningEffort: null,
      decisionModel: null,
      elevenlabsKey: null,
      elevenlabsAgentId: null,
      fishKey: null,
      fishAgentId: null,
      exaKey: null,
    });
  });

  it('reads Crewaid’s own Exa key for hosted web search', () => {
    expect(
      readBillingConfig('cloud', { ...STRIPE, CREWAID_EXA_API_KEY: '  exa-key-1  ' })?.exaKey,
    ).toBe('exa-key-1');
    expect(
      readBillingConfig('cloud', { ...STRIPE, CREWAID_EXA_API_KEY: '   ' })?.exaKey,
    ).toBeNull();
  });

  it('reads Crewaid’s own Fish key and agent (D-243)', () => {
    const config = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_FISH_API_KEY: 'sk_fish_1',
      CREWAID_FISH_AGENT_ID: 'fish_agent_1',
    });
    expect(config).toMatchObject({
      fishKey: 'sk_fish_1',
      fishAgentId: 'fish_agent_1',
    });
    expect(
      readBillingConfig('cloud', { ...STRIPE, CREWAID_FISH_API_KEY: 'sk_fish_1' }),
    ).toMatchObject({
      fishKey: 'sk_fish_1',
      fishAgentId: null,
    });
  });

  it('refuses to boot with a Fish agent and no Fish key', () => {
    expect(() =>
      readBillingConfig('cloud', { ...STRIPE, CREWAID_FISH_AGENT_ID: 'fish_agent_1' }),
    ).toThrow(
      'CREWAID_FISH_AGENT_ID is set, so calls are on and CREWAID_FISH_API_KEY is required (see infra/compose/.env.example)',
    );
  });

  it('hosted speech uses the key of the active speech provider', () => {
    const both = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_ELEVENLABS_API_KEY: 'sk_el_1',
      CREWAID_FISH_API_KEY: 'sk_fish_1',
    })!;
    expect(hostedSpeechKey(both, 'fish')).toBe('sk_fish_1');
    expect(hostedSpeechKey(both, 'elevenlabs')).toBe('sk_el_1');

    const elOnly = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_ELEVENLABS_API_KEY: 'sk_el_1',
    })!;
    expect(hostedSpeechKey(elOnly, 'fish')).toBeNull();
    expect(hostedSpeechKey(elOnly, 'elevenlabs')).toBe('sk_el_1');
  });

  it('hosted call agent resolves only when the active call provider has both key and agent', () => {
    const both = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_ELEVENLABS_API_KEY: 'sk_el_1',
      CREWAID_ELEVENLABS_AGENT_ID: 'agent_el_1',
      CREWAID_FISH_API_KEY: 'sk_fish_1',
      CREWAID_FISH_AGENT_ID: 'agent_fish_1',
    })!;
    expect(hostedCallAgent(both, 'fish')).toEqual({ key: 'sk_fish_1', agentId: 'agent_fish_1' });
    expect(hostedCallAgent(both, 'elevenlabs')).toEqual({
      key: 'sk_el_1',
      agentId: 'agent_el_1',
    });

    const elOnly = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_ELEVENLABS_API_KEY: 'sk_el_1',
      CREWAID_ELEVENLABS_AGENT_ID: 'agent_el_1',
      CREWAID_FISH_API_KEY: 'sk_fish_1',
    })!;
    expect(hostedCallAgent(elOnly, 'fish')).toBeNull();
    expect(hostedCallAgent(elOnly, 'elevenlabs')).toEqual({
      key: 'sk_el_1',
      agentId: 'agent_el_1',
    });
  });

  it('reads the call agent alongside the ElevenLabs key (D-222)', () => {
    expect(
      readBillingConfig('cloud', {
        ...STRIPE,
        CREWAID_ELEVENLABS_API_KEY: 'sk_el_1',
        CREWAID_ELEVENLABS_AGENT_ID: 'agent_1',
      })?.elevenlabsAgentId,
    ).toBe('agent_1');
  });

  it('refuses to boot with a call agent and no ElevenLabs key to reach it', () => {
    expect(() =>
      readBillingConfig('cloud', { ...STRIPE, CREWAID_ELEVENLABS_AGENT_ID: 'agent_1' }),
    ).toThrow(/CREWAID_ELEVENLABS_API_KEY is required/);
  });

  it('reads Crewaid’s own ElevenLabs key for voice (D-221)', () => {
    expect(
      readBillingConfig('cloud', { ...STRIPE, CREWAID_ELEVENLABS_API_KEY: 'sk_el_1' })
        ?.elevenlabsKey,
    ).toBe('sk_el_1');
  });

  it('reads Crewaid’s own OpenRouter key for the included models (D-157)', () => {
    expect(
      readBillingConfig('cloud', { ...STRIPE, CREWAID_OPENROUTER_API_KEY: 'sk-or-1' })
        ?.openrouterKey,
    ).toBe('sk-or-1');
  });

  it('reads CREWAID_INCLUDED_MODEL and CREWAID_UTILITY_MODEL overrides and ignores whitespace-only values', () => {
    expect(
      readBillingConfig('cloud', {
        ...STRIPE,
        CREWAID_INCLUDED_MODEL: '  openai/gpt-6.2-sol  ',
        CREWAID_UTILITY_MODEL: 'anthropic/claude-haiku-5.5',
      }),
    ).toMatchObject({
      includedModel: 'openai/gpt-6.2-sol',
      includedReasoningEffort: null,
      utilityModel: 'anthropic/claude-haiku-5.5',
      utilityReasoningEffort: null,
    });
    expect(
      readBillingConfig('cloud', {
        ...STRIPE,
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
      readBillingConfig('cloud', {
        ...STRIPE,
        CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:free:max',
      }),
    ).toMatchObject({
      includedModel: 'meta/muse-ember-1.1:free',
      includedReasoningEffort: 'max',
    });
    expect(
      readBillingConfig('cloud', {
        ...STRIPE,
        CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:free',
      }),
    ).toMatchObject({
      includedModel: 'meta/muse-ember-1.1:free',
      includedReasoningEffort: null,
    });
    expect(
      readBillingConfig('cloud', {
        ...STRIPE,
        CREWAID_INCLUDED_MODEL: '   ',
        CREWAID_UTILITY_MODEL: '',
      }),
    ).toMatchObject({
      includedModel: 'openai/gpt-6.1-terra',
      includedReasoningEffort: null,
      utilityModel: 'openai/gpt-6-luna',
      utilityReasoningEffort: null,
    });
  });

  it('refuses to boot with a malformed CREWAID_INCLUDED_MODEL or CREWAID_UTILITY_MODEL', () => {
    expect(() =>
      readBillingConfig('cloud', { ...STRIPE, CREWAID_INCLUDED_MODEL: 'bad model id' }),
    ).toThrow(/CREWAID_INCLUDED_MODEL/);
    expect(() => readBillingConfig('cloud', { ...STRIPE, CREWAID_INCLUDED_MODEL: ':max' })).toThrow(
      /CREWAID_INCLUDED_MODEL/,
    );
    expect(() =>
      readBillingConfig('cloud', {
        ...STRIPE,
        CREWAID_INCLUDED_MODEL: '"meta/muse-ember-1.1:max"',
      }),
    ).toThrow(/CREWAID_INCLUDED_MODEL/);
    expect(() =>
      readBillingConfig('cloud', { ...STRIPE, CREWAID_UTILITY_MODEL: 'has space' }),
    ).toThrow(/CREWAID_UTILITY_MODEL/);
    expect(() =>
      readBillingConfig('cloud', { ...STRIPE, CREWAID_UTILITY_MODEL: ':minimal' }),
    ).toThrow(/CREWAID_UTILITY_MODEL/);
  });

  it('refuses to boot half-configured, naming every missing variable', () => {
    expect(() =>
      readBillingConfig('cloud', {
        STRIPE_SECRET_KEY: 'sk_test_123',
        STRIPE_PRICE_STARTER: 'price_starter',
      }),
    ).toThrow(/STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PRO are required/);
  });

  it('reads Stripe Tax and the return page when set', () => {
    const config = readBillingConfig('cloud', {
      ...STRIPE,
      STRIPE_AUTOMATIC_TAX: 'true',
      BILLING_RETURN_URL: 'https://example.test/done',
    });
    expect(config?.automaticTax).toBe(true);
    expect(config?.returnUrl).toBe('https://example.test/done');
  });

  it('parses custom included model upstream settings (cloud edition) and canonicalizes supported efforts', () => {
    const config = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_INCLUDED_BASE_URL: '  https://vllm.crewaid.internal/v1  ',
      CREWAID_INCLUDED_API_KEY: '  sk-vllm-internal  ',
      CREWAID_INCLUDED_SUPPORTED_EFFORTS: 'xhigh, low, high, medium',
      CREWAID_INCLUDED_PRICE_INPUT_PER_M: '0.2',
      CREWAID_INCLUDED_PRICE_CACHED_PER_M: '0.05',
      CREWAID_INCLUDED_PRICE_OUTPUT_PER_M: '0.8',
    });
    expect(config).toMatchObject({
      includedBaseUrl: 'https://vllm.crewaid.internal/v1',
      includedApiKey: 'sk-vllm-internal',
      includedSupportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      includedPriceRates: { input: 0.2, cacheRead: 0.05, output: 0.8 },
    });

    const httpWithoutCached = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_INCLUDED_BASE_URL: 'http://vllm.internal:8000/v1',
      CREWAID_INCLUDED_API_KEY: 'sk-vllm-http',
      CREWAID_INCLUDED_PRICE_INPUT_PER_M: '0.25',
      CREWAID_INCLUDED_PRICE_OUTPUT_PER_M: '1',
    });
    expect(httpWithoutCached).toMatchObject({
      includedBaseUrl: 'http://vllm.internal:8000/v1',
      includedApiKey: 'sk-vllm-http',
      includedSupportedEfforts: null,
      includedPriceRates: { input: 0.25, output: 1 },
    });
    expect(httpWithoutCached?.includedPriceRates).not.toHaveProperty('cacheRead');
  });

  it('refuses CREWAID_INCLUDED_BASE_URL without key, valid URL, valid efforts, or positive price rates', () => {
    const validCustom = {
      ...STRIPE,
      CREWAID_INCLUDED_BASE_URL: 'https://vllm.crewaid.internal/v1',
      CREWAID_INCLUDED_API_KEY: 'sk-vllm-internal',
      CREWAID_INCLUDED_PRICE_INPUT_PER_M: '0.2',
      CREWAID_INCLUDED_PRICE_OUTPUT_PER_M: '0.8',
    };

    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_BASE_URL: 'ftp://vllm/v1' }),
    ).toThrow(/CREWAID_INCLUDED_BASE_URL/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_BASE_URL: 'not-a-url' }),
    ).toThrow(/CREWAID_INCLUDED_BASE_URL/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_API_KEY: '   ' }),
    ).toThrow(/CREWAID_INCLUDED_API_KEY/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_PRICE_INPUT_PER_M: '' }),
    ).toThrow(/CREWAID_INCLUDED_PRICE_INPUT_PER_M/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_PRICE_INPUT_PER_M: '0' }),
    ).toThrow(/CREWAID_INCLUDED_PRICE_INPUT_PER_M/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_PRICE_INPUT_PER_M: '-0.1' }),
    ).toThrow(/CREWAID_INCLUDED_PRICE_INPUT_PER_M/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_PRICE_OUTPUT_PER_M: '0' }),
    ).toThrow(/CREWAID_INCLUDED_PRICE_OUTPUT_PER_M/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_PRICE_OUTPUT_PER_M: 'NaN' }),
    ).toThrow(/CREWAID_INCLUDED_PRICE_OUTPUT_PER_M/);
    expect(() =>
      readBillingConfig('cloud', { ...validCustom, CREWAID_INCLUDED_PRICE_CACHED_PER_M: '-0.01' }),
    ).toThrow(/CREWAID_INCLUDED_PRICE_CACHED_PER_M/);
    expect(() =>
      readBillingConfig('cloud', {
        ...validCustom,
        CREWAID_INCLUDED_SUPPORTED_EFFORTS: 'low,turbo',
      }),
    ).toThrow(/CREWAID_INCLUDED_SUPPORTED_EFFORTS/);
    expect(() =>
      readBillingConfig('cloud', {
        ...validCustom,
        CREWAID_INCLUDED_SUPPORTED_EFFORTS: 'low,,high',
      }),
    ).toThrow(/CREWAID_INCLUDED_SUPPORTED_EFFORTS/);
  });
});

describe('D-243 — BillingModule registers hosted voice and calls for the active provider', () => {
  it('provides HOSTED_VOICE and call routes only when the active provider is configured', () => {
    const elConfig = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_ELEVENLABS_API_KEY: 'sk_el_1',
      CREWAID_ELEVENLABS_AGENT_ID: 'agent_el_1',
    })!;
    const fishSpeechOnly = BillingModule.register(elConfig, {
      speech: 'fish',
      calls: 'elevenlabs',
    });
    expect(fishSpeechOnly.exports).not.toContain(HOSTED_VOICE);
    expect(fishSpeechOnly.controllers).toContain(VoiceCallsController);

    const fishConfig = readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_FISH_API_KEY: 'sk_fish_1',
      CREWAID_FISH_AGENT_ID: 'agent_fish_1',
    })!;
    const fishAll = BillingModule.register(fishConfig, { speech: 'fish', calls: 'fish' });
    expect(fishAll.exports).toContain(HOSTED_VOICE);
    expect(fishAll.controllers).toContain(VoiceCallsController);

    const fishCallsOnElConfig = BillingModule.register(elConfig, {
      speech: 'elevenlabs',
      calls: 'fish',
    });
    expect(fishCallsOnElConfig.exports).toContain(HOSTED_VOICE);
    expect(fishCallsOnElConfig.controllers).not.toContain(VoiceCallsController);
  });

  it('exports HOSTED_WEB_SEARCH only when CREWAID_EXA_API_KEY is configured', () => {
    const withoutExa = BillingModule.register(readBillingConfig('cloud', STRIPE)!);
    expect(withoutExa.exports).not.toContain(HOSTED_WEB_SEARCH);

    const withExa = BillingModule.register(
      readBillingConfig('cloud', { ...STRIPE, CREWAID_EXA_API_KEY: 'sk_exa_1' })!,
    );
    expect(withExa.exports).toContain(HOSTED_WEB_SEARCH);
  });
});

describe('readBillingConfig — CREWAID_DECISION_MODEL', () => {
  const baseEnv = {
    STRIPE_SECRET_KEY: 'sk_test_123',
    STRIPE_WEBHOOK_SECRET: 'whsec_123',
    STRIPE_PRICE_STARTER: 'price_starter',
    STRIPE_PRICE_PRO: 'price_pro',
    BILLING_RETURN_URL: 'https://crewaid.io',
    CREWAID_OPENROUTER_API_KEY: 'sk-or-cloud',
  };

  it('defaults decisionModel to null when unset and accepts valid OpenRouter decision slugs', () => {
    expect(readBillingConfig('cloud', baseEnv)?.decisionModel).toBeNull();
    expect(
      readBillingConfig('cloud', { ...baseEnv, CREWAID_DECISION_MODEL: 'typesafe/jev-1.16' })
        ?.decisionModel,
    ).toBe('typesafe/jev-1.16');
    expect(
      readBillingConfig('cloud', { ...baseEnv, CREWAID_DECISION_MODEL: '~typesafe/jev-latest' })
        ?.decisionModel,
    ).toBe('~typesafe/jev-latest');
  });

  it('rejects malformed CREWAID_DECISION_MODEL values', () => {
    expect(() =>
      readBillingConfig('cloud', { ...baseEnv, CREWAID_DECISION_MODEL: 'not a valid slug' }),
    ).toThrow(/CREWAID_DECISION_MODEL/);
  });
});
