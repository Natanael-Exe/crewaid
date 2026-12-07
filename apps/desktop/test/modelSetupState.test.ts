import { describe, expect, it, vi } from 'vitest';
import type { ProviderConnectionWithModels, ProviderModel } from '@crewaid/shared';
import { ApiRequestError, normalizeApiFailure } from '../src/renderer/api';
import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  MODEL_SETUP_PROVIDERS,
  STARTER_MODEL_PRESETS,
  customConnectionName,
  existingBuiltInConnection,
  initialModelSetupDraft,
  modelSetupDraftIssue,
  selectModelSetupProvider,
  shouldShowModelSetupPrompt,
  submitModelSetup,
  type ModelSetupActions,
  type ModelSetupDraft,
} from '../src/renderer/settings/modelSetupState';

function connection(
  overrides: Partial<ProviderConnectionWithModels> = {},
): ProviderConnectionWithModels {
  return {
    id: 'conn_1',
    userId: 'user_1',
    kind: 'openai',
    name: 'OpenAI',
    endpoint: null,
    authKind: 'api_key',
    state: 'ACTIVE',
    hasCredential: true,
    credentialSetAt: '2026-12-06T00:00:00.000Z',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    models: [],
    ...overrides,
  };
}

function model(overrides: Partial<ProviderModel> = {}): ProviderModel {
  return {
    id: 'model_1',
    connectionId: 'conn_1',
    upstreamModelId: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    contextWindow: 1_050_000,
    capabilities: { tools: true, vision: true, reasoning: true },
    createdAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

describe('shouldShowModelSetupPrompt', () => {
  it('opens only on self-hosted when catalog needs setup, not dismissed, and settings are closed', () => {
    expect(
      shouldShowModelSetupPrompt({
        edition: 'selfhosted',
        catalogStatus: 'needs_setup',
        userId: 'user_1',
        dismissedUserId: null,
        settingsOpen: false,
      }),
    ).toBe(true);
  });

  it('stays closed on cloud or unknown edition', () => {
    for (const edition of ['cloud', null] as const) {
      expect(
        shouldShowModelSetupPrompt({
          edition,
          catalogStatus: 'needs_setup',
          userId: 'user_1',
          dismissedUserId: null,
          settingsOpen: false,
        }),
      ).toBe(false);
    }
  });

  it('stays closed while loading, when usable models exist, or on fetch error', () => {
    for (const catalogStatus of ['idle', 'has_usable', 'error'] as const) {
      expect(
        shouldShowModelSetupPrompt({
          edition: 'selfhosted',
          catalogStatus,
          userId: 'user_1',
          dismissedUserId: null,
          settingsOpen: false,
        }),
      ).toBe(false);
    }
  });

  it('stays closed after dismissal for the same user, but re-opens for another user', () => {
    expect(
      shouldShowModelSetupPrompt({
        edition: 'selfhosted',
        catalogStatus: 'needs_setup',
        userId: 'user_1',
        dismissedUserId: 'user_1',
        settingsOpen: false,
      }),
    ).toBe(false);

    expect(
      shouldShowModelSetupPrompt({
        edition: 'selfhosted',
        catalogStatus: 'needs_setup',
        userId: 'user_2',
        dismissedUserId: 'user_1',
        settingsOpen: false,
      }),
    ).toBe(true);
  });

  it('stays closed while SettingsModal is open so dialogs never stack', () => {
    expect(
      shouldShowModelSetupPrompt({
        edition: 'selfhosted',
        catalogStatus: 'needs_setup',
        userId: 'user_1',
        dismissedUserId: null,
        settingsOpen: true,
      }),
    ).toBe(false);
  });
});

describe('STARTER_MODEL_PRESETS', () => {
  it('offers openai, anthropic, openrouter and custom providers', () => {
    expect(MODEL_SETUP_PROVIDERS).toEqual(['openai', 'anthropic', 'openrouter', 'custom']);
  });

  it('includes every requested OpenRouter starter model with verified ids and context windows', () => {
    const ids = STARTER_MODEL_PRESETS.openrouter.map((preset) => preset.upstreamModelId);
    expect(ids).toEqual([
      'openai/gpt-6.1-terra',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
      'deepseek/deepseek-v4.1-flash-1017',
      'minimax/minimax-m3.1-flash',
      'moonshotai/kimi-k3.1-pro',
      'z-ai/glm-5.3-flash',
      'z-ai/glm-5.4',
      'google/gemini-4-hydrogen',
    ]);
    for (const preset of [
      ...STARTER_MODEL_PRESETS.openai,
      ...STARTER_MODEL_PRESETS.anthropic,
      ...STARTER_MODEL_PRESETS.openrouter,
    ]) {
      expect(preset.contextWindow).toBeGreaterThanOrEqual(1_000_000);
      expect(preset.capabilities).toEqual({ tools: true, vision: true, reasoning: true });
    }
  });
});

describe('initialModelSetupDraft & selectModelSetupProvider', () => {
  it('defaults to OpenAI and its first starter preset on a blank account', () => {
    const draft = initialModelSetupDraft([]);
    expect(draft.kind).toBe('openai');
    expect(draft.modelMode).toBe('preset');
    expect(draft.presetId).toBe('gpt-6.1-terra');
  });

  it('pre-selects an existing built-in connection kind when one already exists', () => {
    const draft = initialModelSetupDraft([
      connection({ kind: 'openrouter', name: 'OpenRouter', state: 'NEEDS_CREDENTIAL', hasCredential: false }),
    ]);
    expect(draft.kind).toBe('openrouter');
    expect(draft.presetId).toBe('openai/gpt-6.1-terra');
  });

  it('switches custom provider into custom model mode and clears fixed provider endpoint', () => {
    const initial = initialModelSetupDraft([]);
    const custom = selectModelSetupProvider(
      { ...initial, apiKey: 'sk-keep', endpoint: '' },
      'custom',
    );
    expect(custom.kind).toBe('custom');
    expect(custom.modelMode).toBe('custom');
    expect(custom.apiKey).toBe('sk-keep');

    const backToAnthropic = selectModelSetupProvider(
      { ...custom, endpoint: 'https://llm.example.com/v1' },
      'anthropic',
    );
    expect(backToAnthropic.kind).toBe('anthropic');
    expect(backToAnthropic.modelMode).toBe('preset');
    expect(backToAnthropic.presetId).toBe('claude-sonnet-5-5');
    expect(backToAnthropic.endpoint).toBe('');
  });
});

describe('modelSetupDraftIssue', () => {
  it('requires an API key when no saved credential exists for the chosen provider', () => {
    const draft = initialModelSetupDraft([]);
    expect(modelSetupDraftIssue(draft, null)).not.toBeNull();
    expect(modelSetupDraftIssue({ ...draft, apiKey: 'sk-test-123' }, null)).toBeNull();
  });

  it('allows a blank API key when reusing an existing built-in connection that already has a key', () => {
    const existing = connection({ kind: 'openai', hasCredential: true, state: 'ACTIVE' });
    const draft = initialModelSetupDraft([existing]);
    expect(existingBuiltInConnection([existing], 'openai')).toEqual(existing);
    expect(modelSetupDraftIssue(draft, existing)).toBeNull();
  });

  it('requires a valid https endpoint and model id for custom connections', () => {
    const base: ModelSetupDraft = {
      ...selectModelSetupProvider(initialModelSetupDraft([]), 'custom'),
      apiKey: 'sk-custom',
      customModelId: 'llama-3.3-70b',
      customLabel: '',
      customContextWindow: '',
    };
    expect(modelSetupDraftIssue(base, null)).not.toBeNull();
    expect(modelSetupDraftIssue({ ...base, endpoint: 'http://insecure.local/v1' }, null)).not.toBeNull();
    expect(
      modelSetupDraftIssue({ ...base, endpoint: 'https://api.example.com/v1' }, null),
    ).toBeNull();
    expect(
      modelSetupDraftIssue(
        { ...base, endpoint: 'https://api.example.com/v1', customModelId: 'bad model id!' },
        null,
      ),
    ).not.toBeNull();
    expect(
      modelSetupDraftIssue(
        { ...base, endpoint: 'https://api.example.com/v1', customContextWindow: '128k' },
        null,
      ),
    ).not.toBeNull();
  });

  it('derives custom connection name from endpoint hostname', () => {
    expect(customConnectionName('https://api.together.xyz/v1')).toBe('api.together.xyz');
    expect(customConnectionName('not-a-url')).toBe('Custom (OpenAI-compatible)');
  });
});

describe('submitModelSetup', () => {
  function actions(overrides: Partial<ModelSetupActions> = {}): ModelSetupActions {
    return {
      listConnections: vi.fn(async () => []),
      createConnection: vi.fn(async (body) =>
        connection({ id: 'conn_new', kind: body.kind, name: body.name, endpoint: body.endpoint ?? null }),
      ),
      setCredential: vi.fn(async () => undefined),
      activateConnection: vi.fn(async () => undefined),
      createModel: vi.fn(async (connectionId, body) =>
        model({
          id: 'model_new',
          connectionId,
          upstreamModelId: body.upstreamModelId,
          label: body.label,
          contextWindow: body.contextWindow,
          capabilities: body.capabilities,
        }),
      ),
      setDefaultModel: vi.fn(async () => undefined),
      ...overrides,
    };
  }

  it('creates connection, preset model, and sets defaultModelId on a fresh account', async () => {
    const act = actions();
    const draft: ModelSetupDraft = {
      ...selectModelSetupProvider(initialModelSetupDraft([]), 'openrouter'),
      presetId: 'deepseek/deepseek-v4.1-flash-1017',
      apiKey: '  sk-or-test  ',
    };

    const result = await submitModelSetup(draft, act);
    expect(result).toEqual({ ok: true, modelId: 'model_new' });
    expect(act.createConnection).toHaveBeenCalledWith({
      kind: 'openrouter',
      name: 'OpenRouter',
      apiKey: 'sk-or-test',
    });
    expect(act.createModel).toHaveBeenCalledWith('conn_new', {
      upstreamModelId: 'deepseek/deepseek-v4.1-flash-1017',
      label: 'DeepSeek V4.1 Flash 1017',
      contextWindow: 1_048_576,
      capabilities: { tools: true, vision: true, reasoning: true },
    });
    expect(act.setDefaultModel).toHaveBeenCalledWith('model_new');
  });

  it('reuses an existing NEEDS_CREDENTIAL built-in connection without calling createConnection', async () => {
    const existing = connection({
      id: 'conn_existing',
      kind: 'openai',
      state: 'NEEDS_CREDENTIAL',
      hasCredential: false,
      models: [],
    });
    const act = actions({
      listConnections: vi.fn(async () => [existing]),
    });
    const draft: ModelSetupDraft = {
      ...initialModelSetupDraft([existing]),
      apiKey: 'sk-openai-new',
    };

    const result = await submitModelSetup(draft, act);
    expect(result).toEqual({ ok: true, modelId: 'model_new' });
    expect(act.createConnection).not.toHaveBeenCalled();
    expect(act.setCredential).toHaveBeenCalledWith('conn_existing', 'sk-openai-new');
    expect(act.activateConnection).not.toHaveBeenCalled();
    expect(act.createModel).toHaveBeenCalledWith('conn_existing', {
      upstreamModelId: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      contextWindow: 1_050_000,
      capabilities: { tools: true, vision: true, reasoning: true },
    });
    expect(act.setDefaultModel).toHaveBeenCalledWith('model_new');
  });

  it('reactivates a DISABLED built-in connection with saved key and reuses matching existing model', async () => {
    const existingModel = model({
      id: 'model_existing',
      connectionId: 'conn_disabled',
      upstreamModelId: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      contextWindow: 1_000_000,
    });
    const existing = connection({
      id: 'conn_disabled',
      kind: 'anthropic',
      name: 'Anthropic',
      state: 'DISABLED',
      hasCredential: true,
      models: [existingModel],
    });
    const act = actions({
      listConnections: vi.fn(async () => [existing]),
    });
    const draft = initialModelSetupDraft([existing]);

    const result = await submitModelSetup(draft, act);
    expect(result).toEqual({ ok: true, modelId: 'model_existing' });
    expect(act.createConnection).not.toHaveBeenCalled();
    expect(act.setCredential).not.toHaveBeenCalled();
    expect(act.activateConnection).toHaveBeenCalledWith('conn_disabled');
    expect(act.createModel).not.toHaveBeenCalled();
    expect(act.setDefaultModel).toHaveBeenCalledWith('model_existing');
  });

  it('fills default label and 128000 context window for custom model entries', async () => {
    const act = actions();
    const draft: ModelSetupDraft = {
      ...selectModelSetupProvider(initialModelSetupDraft([]), 'custom'),
      endpoint: 'https://api.example.com/v1',
      apiKey: 'sk-custom',
      customModelId: 'my-org/local-model',
      customLabel: '',
      customContextWindow: '',
    };

    const result = await submitModelSetup(draft, act);
    expect(result).toEqual({ ok: true, modelId: 'model_new' });
    expect(act.createConnection).toHaveBeenCalledWith({
      kind: 'custom',
      name: 'api.example.com',
      endpoint: 'https://api.example.com/v1',
      apiKey: 'sk-custom',
    });
    expect(act.createModel).toHaveBeenCalledWith('conn_new', {
      upstreamModelId: 'my-org/local-model',
      label: 'my-org/local-model',
      contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
      capabilities: { tools: true, vision: true, reasoning: true },
    });
  });

  it('returns a normalized failure message when an API call rejects', async () => {
    const act = actions({
      createModel: vi.fn(async () => {
        throw new ApiRequestError(
          normalizeApiFailure(400, JSON.stringify({ message: 'bad upstream id' })),
        );
      }),
    });
    const draft: ModelSetupDraft = {
      ...initialModelSetupDraft([]),
      apiKey: 'sk-test',
    };

    const result = await submitModelSetup(draft, act);
    expect(result).toEqual({ ok: false, message: 'bad upstream id' });
  });
});
