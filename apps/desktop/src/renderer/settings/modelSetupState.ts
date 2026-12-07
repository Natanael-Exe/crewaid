import {
  ProviderEndpointSchema,
  UpstreamModelIdSchema,
  type CreateProviderConnectionBody,
  type CreateProviderModelBody,
  type Edition,
  type ModelCapabilities,
  type ProviderConnection,
  type ProviderConnectionWithModels,
  type ProviderModel,
} from '@crewaid/shared';
import {
  createConnection,
  createModel,
  failureOf,
  listConnections,
  setCredential,
  updateConnection,
  updateSettings,
  type ApiClient,
} from '../api';
import { t } from '../i18n/i18n';
import {
  actionFailureMessage,
  apiKeyIssue,
  parseContextWindow,
  providerLabel,
} from './connectionsState';

/** Providers offered in the streamlined first-run model setup dialog. */
export const MODEL_SETUP_PROVIDERS = ['openai', 'anthropic', 'openrouter', 'custom'] as const;
export type ModelSetupProviderKind = (typeof MODEL_SETUP_PROVIDERS)[number];
export type BuiltInModelSetupProviderKind = Exclude<ModelSetupProviderKind, 'custom'>;

export type StarterModelPreset = {
  readonly upstreamModelId: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly capabilities: ModelCapabilities;
};

const FULL_CAPABILITIES: ModelCapabilities = {
  tools: true,
  vision: true,
  reasoning: true,
};

/** Default context window applied when a custom model entry leaves context blank. */
export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 128_000;

/** Curated starter presets per built-in provider; users can also enter any custom model id. */
export const STARTER_MODEL_PRESETS: Readonly<
  Record<BuiltInModelSetupProviderKind, readonly StarterModelPreset[]>
> = {
  openai: [
    {
      upstreamModelId: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      contextWindow: 1_050_000,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'gpt-6.2-sol',
      label: 'GPT-6.2 Sol',
      contextWindow: 1_050_000,
      capabilities: FULL_CAPABILITIES,
    },
  ],
  anthropic: [
    {
      upstreamModelId: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      contextWindow: 1_000_000,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'claude-haiku-5-5',
      label: 'Claude Haiku 5.5',
      contextWindow: 1_000_000,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      capabilities: FULL_CAPABILITIES,
    },
  ],
  openrouter: [
    {
      upstreamModelId: 'openai/gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      contextWindow: 1_050_000,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'anthropic/claude-sonnet-5.5',
      label: 'Claude Sonnet 5.5',
      contextWindow: 1_000_000,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'anthropic/claude-haiku-5.5',
      label: 'Claude Haiku 5.5',
      contextWindow: 1_000_000,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'deepseek/deepseek-v4.1-flash-1017',
      label: 'DeepSeek V4.1 Flash 1017',
      contextWindow: 1_048_576,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'minimax/minimax-m3.1-flash',
      label: 'MiniMax M3.1 Flash',
      contextWindow: 1_048_576,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'moonshotai/kimi-k3.1-pro',
      label: 'Kimi K3.1 Pro',
      contextWindow: 1_048_576,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'z-ai/glm-5.3-flash',
      label: 'GLM 5.3 Flash',
      contextWindow: 1_048_576,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'z-ai/glm-5.4',
      label: 'GLM 5.4',
      contextWindow: 1_048_576,
      capabilities: FULL_CAPABILITIES,
    },
    {
      upstreamModelId: 'google/gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      contextWindow: 1_048_576,
      capabilities: FULL_CAPABILITIES,
    },
  ],
};

export type ModelSetupCatalogStatus = 'idle' | 'has_usable' | 'needs_setup' | 'error';

export type TaggedCatalogStatus = {
  readonly key: string;
  readonly status: ModelSetupCatalogStatus;
};

/**
 * Treat any catalog result captured under an older fetch key (e.g. before
 * Settings closed or before an account switch) as `'idle'` synchronously during
 * render so the setup modal never flashes on stale status.
 */
export function effectiveCatalogStatus(
  state: TaggedCatalogStatus,
  currentKey: string,
): ModelSetupCatalogStatus {
  return state.key === currentKey ? state.status : 'idle';
}

/**
 * Pure trigger rule for the self-hosted post-signup model setup modal.
 *
 * Fires only on `selfhosted` builds once the catalog has loaded cleanly with
 * zero usable (`available: true`) models, stays out of the way when Settings
 * is open, and respects per-user dismissal for the current session.
 */
export function shouldShowModelSetupPrompt(input: {
  readonly edition: Edition | null;
  readonly catalogStatus: ModelSetupCatalogStatus;
  readonly userId: string;
  readonly dismissedUserId: string | null;
  readonly settingsOpen: boolean;
}): boolean {
  return (
    input.edition === 'selfhosted' &&
    input.catalogStatus === 'needs_setup' &&
    input.dismissedUserId !== input.userId &&
    !input.settingsOpen
  );
}

export type ModelSetupDraft = {
  readonly kind: ModelSetupProviderKind;
  readonly endpoint: string;
  readonly apiKey: string;
  readonly modelMode: 'preset' | 'custom';
  readonly presetId: string;
  readonly customModelId: string;
  readonly customLabel: string;
  readonly customContextWindow: string;
};

function isBuiltInKind(kind: ModelSetupProviderKind): kind is BuiltInModelSetupProviderKind {
  return kind !== 'custom';
}

function defaultPresetIdFor(kind: ModelSetupProviderKind): string {
  if (!isBuiltInKind(kind)) return '';
  return STARTER_MODEL_PRESETS[kind][0]?.upstreamModelId ?? '';
}

function normalizedEndpointUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    return new URL(trimmed).toString();
  } catch {
    return null;
  }
}

/** Look up an existing built-in connection matching `kind`, if the account already has one. */
export function existingBuiltInConnection(
  connections: readonly ProviderConnectionWithModels[],
  kind: ModelSetupProviderKind,
): ProviderConnectionWithModels | null {
  if (!isBuiltInKind(kind)) return null;
  return connections.find((row) => row.kind === kind) ?? null;
}

/**
 * Look up an existing connection that should be reused for `draft`:
 * - Built-in kinds match the account's unique row for that kind.
 * - Custom kind matches an existing custom row with the same normalized
 *   endpoint URL so retrying after a model/default failure never creates
 *   duplicate custom connections.
 */
export function existingConnectionForDraft(
  connections: readonly ProviderConnectionWithModels[],
  draft: ModelSetupDraft,
): ProviderConnectionWithModels | null {
  if (isBuiltInKind(draft.kind)) return existingBuiltInConnection(connections, draft.kind);
  const target = normalizedEndpointUrl(draft.endpoint);
  if (target === null) return null;
  return (
    connections.find(
      (row) =>
        row.kind === 'custom' &&
        row.endpoint !== null &&
        normalizedEndpointUrl(row.endpoint) === target,
    ) ?? null
  );
}

/** Initial form state, preferring an existing built-in provider if the account already created one. */
export function initialModelSetupDraft(
  connections: readonly ProviderConnectionWithModels[],
): ModelSetupDraft {
  const existing = connections.find(
    (row): row is ProviderConnectionWithModels & { kind: BuiltInModelSetupProviderKind } =>
      row.kind === 'openai' || row.kind === 'anthropic' || row.kind === 'openrouter',
  );
  const kind: ModelSetupProviderKind = existing?.kind ?? 'openai';
  return {
    kind,
    endpoint: '',
    apiKey: '',
    modelMode: isBuiltInKind(kind) ? 'preset' : 'custom',
    presetId: defaultPresetIdFor(kind),
    customModelId: '',
    customLabel: '',
    customContextWindow: '',
  };
}

/** Switch provider while preserving typed API key and resetting provider-specific fields. */
export function selectModelSetupProvider(
  current: ModelSetupDraft,
  kind: ModelSetupProviderKind,
): ModelSetupDraft {
  if (kind === current.kind) return current;
  return {
    ...current,
    kind,
    endpoint: kind === 'custom' ? current.endpoint : '',
    modelMode: isBuiltInKind(kind) ? 'preset' : 'custom',
    presetId: defaultPresetIdFor(kind),
  };
}

/** Friendly default connection name for a custom OpenAI-compatible endpoint. */
export function customConnectionName(rawEndpoint: string): string {
  try {
    const hostname = new URL(rawEndpoint.trim()).hostname.trim();
    if (hostname !== '' && hostname.length <= 64) return hostname;
  } catch {
    // Fall back to the localized provider label below.
  }
  return providerLabel('custom');
}

function selectedPreset(draft: ModelSetupDraft): StarterModelPreset | null {
  if (!isBuiltInKind(draft.kind) || draft.modelMode !== 'preset') return null;
  return (
    STARTER_MODEL_PRESETS[draft.kind].find((preset) => preset.upstreamModelId === draft.presetId) ??
    null
  );
}

/** Client-side check before hitting the orchestrator. */
export function modelSetupDraftIssue(
  draft: ModelSetupDraft,
  existingConnection: ProviderConnectionWithModels | null,
): string | null {
  if (draft.kind === 'custom') {
    const endpoint = draft.endpoint.trim();
    if (endpoint === '') return t('settings.connectionDraft.endpointMissing');
    if (!ProviderEndpointSchema.safeParse(endpoint).success) {
      return t('settings.connectionDraft.endpointInvalid');
    }
  }

  const key = draft.apiKey.trim();
  const hasSavedKey = existingConnection?.hasCredential === true;
  if (!hasSavedKey || key !== '') {
    const keyError = apiKeyIssue(key);
    if (keyError !== null) return keyError;
  }

  if (draft.modelMode === 'preset' && isBuiltInKind(draft.kind)) {
    if (selectedPreset(draft) === null) return t('settings.modelSetup.presetMissing');
    return null;
  }

  const upstream = draft.customModelId.trim();
  if (upstream === '') return t('settings.modelDraft.idMissing');
  if (!UpstreamModelIdSchema.safeParse(upstream).success) {
    return t('settings.modelDraft.idInvalid');
  }
  const label = draft.customLabel.trim();
  if (label.length > 128) return t('settings.modelDraft.labelTooLong');

  const rawContext = draft.customContextWindow.trim();
  if (rawContext !== '' && parseContextWindow(rawContext) === null) {
    return t('settings.modelDraft.contextWindow');
  }
  return null;
}

function toModelBody(draft: ModelSetupDraft): CreateProviderModelBody {
  const preset = selectedPreset(draft);
  if (preset !== null) {
    return {
      upstreamModelId: preset.upstreamModelId,
      label: preset.label,
      contextWindow: preset.contextWindow,
      capabilities: preset.capabilities,
    };
  }
  const upstreamModelId = draft.customModelId.trim();
  const customLabel = draft.customLabel.trim();
  const rawContext = draft.customContextWindow.trim();
  const contextWindow =
    rawContext === ''
      ? DEFAULT_CUSTOM_CONTEXT_WINDOW
      : (parseContextWindow(rawContext) ?? DEFAULT_CUSTOM_CONTEXT_WINDOW);
  return {
    upstreamModelId,
    label: (customLabel === '' ? upstreamModelId : customLabel).slice(0, 128),
    contextWindow,
    capabilities: FULL_CAPABILITIES,
  };
}

export type ModelSetupActions = {
  readonly listConnections: () => Promise<readonly ProviderConnectionWithModels[]>;
  readonly createConnection: (body: CreateProviderConnectionBody) => Promise<ProviderConnection>;
  readonly setCredential: (connectionId: string, apiKey: string) => Promise<void>;
  readonly activateConnection: (connectionId: string) => Promise<void>;
  readonly createModel: (
    connectionId: string,
    body: CreateProviderModelBody,
  ) => Promise<ProviderModel>;
  readonly setDefaultModel: (modelId: string) => Promise<void>;
};

export function liveModelSetupActions(client: ApiClient): ModelSetupActions {
  return {
    listConnections: async () => (await listConnections(client)).connections,
    createConnection: (body) => createConnection(client, body),
    setCredential: (connectionId, apiKey) => setCredential(client, connectionId, { apiKey }),
    activateConnection: async (connectionId) => {
      await updateConnection(client, connectionId, { state: 'ACTIVE' });
    },
    createModel: (connectionId, body) => createModel(client, connectionId, body),
    setDefaultModel: async (modelId) => {
      await updateSettings(client, { defaultModelId: modelId });
    },
  };
}

export type SubmitModelSetupResult =
  | { readonly ok: true; readonly modelId: string }
  | { readonly ok: false; readonly message: string };

/**
 * Orchestrate connection + credential + model + default-model setup in one click.
 *
 * Re-reads connections first so retries after a failed model call (or accounts
 * that already have an unkeyed/disabled built-in connection) reuse the existing
 * row cleanly instead of failing with `409 Conflict`.
 */
export async function submitModelSetup(
  draft: ModelSetupDraft,
  actions: ModelSetupActions,
): Promise<SubmitModelSetupResult> {
  try {
    const connections = await actions.listConnections();
    const existing = existingConnectionForDraft(connections, draft);
    const issue = modelSetupDraftIssue(draft, existing);
    if (issue !== null) return { ok: false, message: issue };

    const apiKey = draft.apiKey.trim();
    let connectionId: string;
    let existingModels: readonly ProviderModel[] = [];

    if (existing !== null) {
      connectionId = existing.id;
      existingModels = existing.models;
      if (apiKey !== '') {
        await actions.setCredential(existing.id, apiKey);
      }
      if (existing.state === 'DISABLED') {
        await actions.activateConnection(existing.id);
      }
    } else {
      const created = await actions.createConnection({
        kind: draft.kind,
        name:
          draft.kind === 'custom'
            ? customConnectionName(draft.endpoint)
            : providerLabel(draft.kind),
        ...(draft.kind === 'custom' ? { endpoint: draft.endpoint.trim() } : {}),
        apiKey,
      });
      connectionId = created.id;
    }

    const modelBody = toModelBody(draft);
    const matchingModel = existingModels.find(
      (candidate) => candidate.upstreamModelId === modelBody.upstreamModelId,
    );
    const targetModel =
      matchingModel ?? (await actions.createModel(connectionId, modelBody));

    await actions.setDefaultModel(targetModel.id);
    return { ok: true, modelId: targetModel.id };
  } catch (error: unknown) {
    return {
      ok: false,
      message: actionFailureMessage(failureOf(error), t('settings.modelSetup.actionSave')),
    };
  }
}
