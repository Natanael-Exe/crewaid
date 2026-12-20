import { describe, expect, it, vi } from 'vitest';
import type { AnyTextAdapter } from '@tanstack/ai';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { CredentialService } from '../src/credentials/credential.service.js';
import type { IncludedModels } from '../src/models/included-models.port.js';
import type {
  OpenRouterCatalogService,
  OpenRouterModelMeta,
} from '../src/models/openrouter-catalog.service.js';
import { ModelResolutionService } from '../src/models/model-resolution.service.js';
import { reasoningChatOptions } from '../src/models/reasoning-policy.js';

function fakeAdapter(): AnyTextAdapter {
  return { name: 'fake' } as unknown as AnyTextAdapter;
}

type MockRow = {
  id: string;
  upstreamModelId: string;
  label: string;
  contextWindow: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsReasoning: boolean;
  reasoningEfforts: string[];
  connection: {
    id: string;
    name: string;
    kind: 'CREWAID' | 'OPENROUTER' | 'CUSTOM' | 'OPENAI' | 'ANTHROPIC';
    state: 'ACTIVE' | 'DISABLED';
    endpoint: string | null;
  };
};

function makePrisma(overrides: {
  utilityModelId?: string | null;
  defaultModelId?: string | null;
  findFirstRow?: MockRow | null;
  findManyRows?: MockRow[];
}): PrismaService {
  return {
    userSettings: {
      findFirst: vi.fn().mockResolvedValue({
        utilityModelId: overrides.utilityModelId ?? null,
        defaultModelId: overrides.defaultModelId ?? null,
      }),
    },
    providerModel: {
      findFirst: vi.fn().mockResolvedValue(overrides.findFirstRow ?? null),
      findMany: vi.fn().mockResolvedValue(overrides.findManyRows ?? []),
    },
  } as unknown as PrismaService;
}

function makeCredentials(apiKey: string | null = 'sk-test-key'): CredentialService {
  return {
    credentialFor: vi.fn().mockResolvedValue(apiKey),
  } as unknown as CredentialService;
}

function makeCatalog(
  overrides: Partial<Pick<OpenRouterCatalogService, 'lookup' | 'peek'>>,
): OpenRouterCatalogService {
  return {
    lookup: overrides.lookup ?? vi.fn().mockResolvedValue(null),
    peek: overrides.peek ?? vi.fn().mockReturnValue(null),
  } as unknown as OpenRouterCatalogService;
}

const crewaidRow: MockRow = {
  id: 'pm_crewaid',
  upstreamModelId: 'crewaid/default',
  label: 'Crewaid',
  contextWindow: 1_050_000,
  supportsTools: true,
  supportsVision: true,
  supportsReasoning: true,
  reasoningEfforts: ['low', 'high'],
  connection: {
    id: 'conn_crewaid',
    name: 'Crewaid',
    kind: 'CREWAID',
    state: 'ACTIVE',
    endpoint: null,
  },
};

const openRouterMetaMandatory: OpenRouterModelMeta = {
  id: 'meta/muse-ember-1.1',
  reasoning: {
    mandatory: true,
    supportedEfforts: ['minimal', 'low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  vision: true,
  contextWindow: 256_000,
  pricing: { input: 0.2, output: 0.8 },
};

describe('ModelResolutionService reasoning metadata and utility wiring', () => {
  it('propagates reasoning, vision, and constraints for mandatory-reasoning hidden utility models', async () => {
    const prisma = makePrisma({ findFirstRow: crewaidRow });
    const included: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn(),
      utilityAdapter: vi.fn().mockResolvedValue({
        adapter: fakeAdapter(),
        upstreamModelId: 'meta/muse-ember-1.1',
        vision: true,
        reasoning: true,
        reasoningConstraints: {
          mandatory: true,
          supportedEfforts: ['minimal', 'low', 'medium', 'high'],
        },
      }),
    };
    const service = new ModelResolutionService(prisma, makeCredentials(), included);

    const resolved = await service.resolveUtility('user_1');

    expect(resolved.capabilities).toEqual({
      tools: false,
      vision: true,
      reasoning: true,
    });
    expect(resolved.reasoningConstraints).toEqual({
      mandatory: true,
      supportedEfforts: ['minimal', 'low', 'medium', 'high'],
    });
    expect(reasoningChatOptions(resolved, 'utility')).toEqual({
      modelOptions: { reasoning: { effort: 'minimal' } },
    });
  });

  it('propagates forcedReasoningEffort for utility models configured with utilityReasoningEffort', async () => {
    const prisma = makePrisma({ findFirstRow: crewaidRow });
    const included: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn(),
      utilityAdapter: vi.fn().mockResolvedValue({
        adapter: fakeAdapter(),
        upstreamModelId: 'meta/muse-ember-1.1',
        reasoning: true,
        reasoningEffort: 'low',
        reasoningConstraints: {
          mandatory: true,
          supportedEfforts: ['minimal', 'low', 'medium', 'high'],
        },
      }),
    };
    const service = new ModelResolutionService(prisma, makeCredentials(), included);

    const resolved = await service.resolveUtility('user_1');

    expect(resolved.forcedReasoningEffort).toBe('low');
    expect(reasoningChatOptions(resolved, 'utility')).toEqual({
      modelOptions: { reasoning: { effort: 'low' } },
    });
  });

  it('propagates forcedReasoningEffort and constraints on CREWAID resolveText and overrides user effort', async () => {
    const prisma = makePrisma({ findFirstRow: crewaidRow });
    const included: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn().mockResolvedValue({
        adapter: fakeAdapter(),
        upstreamModelId: 'anthropic/claude-opus-4.6',
        reasoning: true,
        reasoningEffort: 'max',
        reasoningConstraints: {
          mandatory: false,
          supportedEfforts: ['off', 'low', 'medium', 'high', 'max'],
        },
      }),
    };
    const service = new ModelResolutionService(prisma, makeCredentials(), included);

    const resolved = await service.resolveText('user_1', 'pm_crewaid');

    expect(resolved.included).toBe(true);
    expect(resolved.forcedReasoningEffort).toBe('max');
    expect(resolved.capabilities.reasoning).toBe(true);
    expect(resolved.reasoningConstraints).toEqual({
      mandatory: false,
      supportedEfforts: ['off', 'low', 'medium', 'high', 'max'],
    });
    expect(reasoningChatOptions(resolved, 'standard', 'low')).toEqual({
      modelOptions: { reasoning: { effort: 'max' } },
    });
  });

  it('emits custom reasoning_effort when IncludedModels resolves kind: custom with supportedEfforts', async () => {
    const prisma = makePrisma({ findFirstRow: crewaidRow });
    const included: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn().mockResolvedValue({
        adapter: fakeAdapter(),
        upstreamModelId: 'crewaid/glimmer-1.5',
        kind: 'custom',
        reasoning: true,
        reasoningConstraints: {
          mandatory: true,
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        },
      }),
    };
    const service = new ModelResolutionService(prisma, makeCredentials(), included);

    const resolved = await service.resolveText('user_1', 'pm_crewaid');

    expect(resolved.kind).toBe('custom');
    expect(resolved.included).toBe(true);
    expect(reasoningChatOptions(resolved, 'standard')).toEqual({
      modelOptions: { reasoning_effort: 'medium' },
    });
  });

  it('prefers included resolution reasoning capability when provided and falls back to row otherwise', async () => {
    const prisma = makePrisma({ findFirstRow: crewaidRow });
    const includedFalse: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn().mockResolvedValue({
        adapter: fakeAdapter(),
        upstreamModelId: 'openai/gpt-5-mini',
        reasoning: false,
      }),
    };
    const serviceFalse = new ModelResolutionService(prisma, makeCredentials(), includedFalse);
    expect((await serviceFalse.resolveText('user_1', 'pm_crewaid')).capabilities.reasoning).toBe(
      false,
    );

    const includedOmitted: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn().mockResolvedValue({
        adapter: fakeAdapter(),
        upstreamModelId: 'openai/gpt-5-mini',
      }),
    };
    const serviceOmitted = new ModelResolutionService(prisma, makeCredentials(), includedOmitted);
    expect((await serviceOmitted.resolveText('user_1', 'pm_crewaid')).capabilities.reasoning).toBe(
      true,
    );
  });

  it('attaches reasoningConstraints from OpenRouterCatalogService.lookup() on BYOK OPENROUTER resolveText', async () => {
    const openRouterRow: MockRow = {
      id: 'pm_or',
      upstreamModelId: 'meta/muse-ember-1.1',
      label: 'Muse Ember',
      contextWindow: 256_000,
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
      reasoningEfforts: [],
      connection: {
        id: 'conn_or',
        name: 'OpenRouter',
        kind: 'OPENROUTER',
        state: 'ACTIVE',
        endpoint: null,
      },
    };
    const lookup = vi.fn().mockResolvedValue(openRouterMetaMandatory);
    const catalog = makeCatalog({ lookup });
    const service = new ModelResolutionService(
      makePrisma({ findFirstRow: openRouterRow }),
      makeCredentials('sk-or-key'),
      undefined,
      catalog,
    );

    const resolved = await service.resolveText('user_1', 'pm_or');

    expect(lookup).toHaveBeenCalledWith('meta/muse-ember-1.1');
    expect(resolved.included).toBe(false);
    expect(resolved.reasoningConstraints).toEqual({
      mandatory: true,
      supportedEfforts: ['minimal', 'low', 'medium', 'high'],
    });
    expect(reasoningChatOptions(resolved, 'utility')).toEqual({
      modelOptions: { reasoning: { effort: 'minimal' } },
    });
  });

  it('skips OpenRouterCatalogService.lookup() on non-reasoning BYOK OPENROUTER models', async () => {
    const openRouterRow: MockRow = {
      id: 'pm_or_plain',
      upstreamModelId: 'openai/gpt-4o-mini',
      label: 'GPT-4o mini',
      contextWindow: 128_000,
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: false,
      reasoningEfforts: [],
      connection: {
        id: 'conn_or',
        name: 'OpenRouter',
        kind: 'OPENROUTER',
        state: 'ACTIVE',
        endpoint: null,
      },
    };
    const lookup = vi.fn().mockResolvedValue(openRouterMetaMandatory);
    const service = new ModelResolutionService(
      makePrisma({ findFirstRow: openRouterRow }),
      makeCredentials('sk-or-key'),
      undefined,
      makeCatalog({ lookup }),
    );

    const resolved = await service.resolveText('user_1', 'pm_or_plain');

    expect(lookup).not.toHaveBeenCalled();
    expect(resolved.reasoningConstraints).toBeUndefined();
    expect('reasoningConstraints' in resolved).toBe(false);
  });

  it('omits reasoningConstraints on BYOK OPENROUTER when catalog metadata has no reasoning', async () => {
    const openRouterRow: MockRow = {
      id: 'pm_or_no_meta',
      upstreamModelId: 'openai/gpt-4o-mini',
      label: 'GPT-4o mini',
      contextWindow: 128_000,
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
      reasoningEfforts: [],
      connection: {
        id: 'conn_or',
        name: 'OpenRouter',
        kind: 'OPENROUTER',
        state: 'ACTIVE',
        endpoint: null,
      },
    };
    const lookup = vi.fn().mockResolvedValue({
      ...openRouterMetaMandatory,
      id: 'openai/gpt-4o-mini',
      reasoning: null,
    });
    const service = new ModelResolutionService(
      makePrisma({ findFirstRow: openRouterRow }),
      makeCredentials('sk-or-key'),
      undefined,
      makeCatalog({ lookup }),
    );

    const resolved = await service.resolveText('user_1', 'pm_or_no_meta');

    expect(lookup).toHaveBeenCalledWith('openai/gpt-4o-mini');
    expect(resolved.reasoningConstraints).toBeUndefined();
    expect('reasoningConstraints' in resolved).toBe(false);
  });

  it('derives canonical reasoningConstraints on CUSTOM resolveText and omits when empty or non-reasoning', async () => {
    const customRow = (overrides: Partial<MockRow>): MockRow => ({
      id: 'pm_custom',
      upstreamModelId: 'my-reasoner',
      label: 'My Reasoner',
      contextWindow: 64_000,
      supportsTools: true,
      supportsVision: false,
      supportsReasoning: true,
      reasoningEfforts: ['high', 'invalid-value', 'low'],
      connection: {
        id: 'conn_custom',
        name: 'Local vLLM',
        kind: 'CUSTOM',
        state: 'ACTIVE',
        endpoint: 'https://llm.example.com/v1',
      },
      ...overrides,
    });

    const mandatoryService = new ModelResolutionService(
      makePrisma({ findFirstRow: customRow({}) }),
      makeCredentials('sk-custom'),
    );
    const mandatory = await mandatoryService.resolveText('user_1', 'pm_custom');
    expect(mandatory.reasoningConstraints).toEqual({
      mandatory: true,
      supportedEfforts: ['low', 'high'],
    });

    const optionalService = new ModelResolutionService(
      makePrisma({ findFirstRow: customRow({ reasoningEfforts: ['high', 'off', 'low'] }) }),
      makeCredentials('sk-custom'),
    );
    const optional = await optionalService.resolveText('user_1', 'pm_custom');
    expect(optional.reasoningConstraints).toEqual({
      mandatory: false,
      supportedEfforts: ['off', 'low', 'high'],
    });

    const emptyService = new ModelResolutionService(
      makePrisma({ findFirstRow: customRow({ reasoningEfforts: [] }) }),
      makeCredentials('sk-custom'),
    );
    const empty = await emptyService.resolveText('user_1', 'pm_custom');
    expect(empty.reasoningConstraints).toBeUndefined();
    expect('reasoningConstraints' in empty).toBe(false);

    const nonReasoningService = new ModelResolutionService(
      makePrisma({
        findFirstRow: customRow({ supportsReasoning: false, reasoningEfforts: ['low', 'high'] }),
      }),
      makeCredentials('sk-custom'),
    );
    const nonReasoning = await nonReasoningService.resolveText('user_1', 'pm_custom');
    expect(nonReasoning.reasoningConstraints).toBeUndefined();
  });

  it('populates reasoningEfforts in options() via non-blocking peek for OPENROUTER, DB row for CUSTOM, and never for CREWAID', async () => {
    const orRow: MockRow = {
      id: 'pm_or',
      upstreamModelId: 'meta/muse-ember-1.1',
      label: 'Muse Ember',
      contextWindow: 256_000,
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
      reasoningEfforts: [],
      connection: {
        id: 'conn_or',
        name: 'OpenRouter',
        kind: 'OPENROUTER',
        state: 'ACTIVE',
        endpoint: null,
      },
    };
    const orNoReasoningRow: MockRow = {
      ...orRow,
      id: 'pm_or_no_r',
      upstreamModelId: 'openai/gpt-4o-mini',
      label: 'GPT-4o mini',
      supportsReasoning: false,
    };
    const customRow: MockRow = {
      id: 'pm_custom',
      upstreamModelId: 'my-reasoner',
      label: 'My Reasoner',
      contextWindow: 64_000,
      supportsTools: true,
      supportsVision: false,
      supportsReasoning: true,
      reasoningEfforts: ['max', 'low', 'bogus'],
      connection: {
        id: 'conn_custom',
        name: 'Local vLLM',
        kind: 'CUSTOM',
        state: 'ACTIVE',
        endpoint: 'https://llm.example.com/v1',
      },
    };
    const customEmptyRow: MockRow = {
      ...customRow,
      id: 'pm_custom_empty',
      label: 'My Empty Custom',
      reasoningEfforts: [],
    };

    const lookup = vi.fn(() => new Promise<OpenRouterModelMeta | null>(() => {}));
    const peek = vi.fn((modelId: string) =>
      modelId === 'meta/muse-ember-1.1' ? openRouterMetaMandatory : null,
    );
    const included: IncludedModels = {
      ensureFor: vi.fn().mockResolvedValue(undefined),
      textAdapter: vi.fn(),
    };
    const service = new ModelResolutionService(
      makePrisma({
        findManyRows: [crewaidRow, orRow, orNoReasoningRow, customRow, customEmptyRow],
      }),
      makeCredentials(),
      included,
      makeCatalog({ lookup, peek }),
    );

    const { models } = await service.options('user_1');
    const byId = new Map(models.map((m) => [m.id, m]));

    expect(lookup).not.toHaveBeenCalled();
    expect(peek).toHaveBeenCalledWith('meta/muse-ember-1.1');
    expect(peek).not.toHaveBeenCalledWith('openai/gpt-4o-mini');
    expect(peek).not.toHaveBeenCalledWith('crewaid/default');

    expect(byId.get('pm_crewaid')?.reasoningEfforts).toBeUndefined();
    expect('reasoningEfforts' in (byId.get('pm_crewaid') ?? {})).toBe(false);

    expect(byId.get('pm_or')?.reasoningEfforts).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(byId.get('pm_or_no_r')?.reasoningEfforts).toBeUndefined();

    expect(byId.get('pm_custom')?.reasoningEfforts).toEqual(['low', 'max']);
    expect(byId.get('pm_custom_empty')?.reasoningEfforts).toBeUndefined();
  });
});
