import { Alert, Button, Input, Modal, useOverlayState } from '@heroui/react';
import { IconSparkles } from '@tabler/icons-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProviderConnectionWithModels } from '@crewaid/shared';
import { listConnections, useApiClient } from '../api';
import { useT } from '../i18n/i18n';
import { providerLabel } from './connectionsState';
import { contextWindowLabel } from './modelSettings';
import {
  MODEL_SETUP_PROVIDERS,
  STARTER_MODEL_PRESETS,
  existingConnectionForDraft,
  initialModelSetupDraft,
  liveModelSetupActions,
  modelSetupDraftIssue,
  selectModelSetupProvider,
  submitModelSetup,
  type ModelSetupActions,
  type ModelSetupDraft,
} from './modelSetupState';

/** Shape of an OpenAI-compatible base URL; not localized copy. */
const ENDPOINT_EXAMPLE = 'https://api.example.com/v1';

export type ModelSetupModalProps = {
  readonly isOpen: boolean;
  /** `dirty` is true when a save attempt ran and may have modified server state. */
  readonly onDismiss: (dirty?: boolean) => void;
  readonly onOpenSettings: (dirty?: boolean) => void;
  readonly onCompleted: () => void;
  /** Test seam for injecting connection actions instead of live REST calls. */
  readonly actions?: ModelSetupActions;
};

export type ModelSetupBodyProps = {
  readonly draft: ModelSetupDraft;
  readonly existingConnection: ProviderConnectionWithModels | null;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly onChange: (next: ModelSetupDraft) => void;
  readonly onSubmit: () => void;
  readonly onDismiss: () => void;
  readonly onOpenSettings: () => void;
};

/**
 * Presentational body exported separately so static-markup tests can verify
 * every provider, preset, hint and error state without React Aria portals.
 */
export function ModelSetupBody({
  draft,
  existingConnection,
  busy,
  problem,
  onChange,
  onSubmit,
  onDismiss,
  onOpenSettings,
}: ModelSetupBodyProps) {
  const t = useT();
  const presets = draft.kind === 'custom' ? [] : STARTER_MODEL_PRESETS[draft.kind];
  const activePreset =
    draft.modelMode === 'preset'
      ? (presets.find((preset) => preset.upstreamModelId === draft.presetId) ?? null)
      : null;
  const issue = modelSetupDraftIssue(draft, existingConnection);
  const hasSavedKey = existingConnection?.hasCredential === true;

  function handleFormSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!busy) onSubmit();
  }

  return (
    <form
      onSubmit={handleFormSubmit}
      aria-busy={busy}
      className="flex flex-col gap-4"
      data-model-setup-form
    >
      <p className="text-footnote leading-[19px] text-muted">
        {t('settings.modelSetup.subtitle')}
      </p>

      <div className="space-y-1.5">
        <span
          id="model-setup-provider-heading"
          className="block text-caption font-medium text-foreground"
        >
          {t('settings.modelSetup.providerLabel')}
        </span>
        <div
          role="group"
          aria-labelledby="model-setup-provider-heading"
          className="flex flex-wrap gap-1.5"
        >
          {MODEL_SETUP_PROVIDERS.map((kind) => (
            <Button
              key={kind}
              type="button"
              variant={draft.kind === kind ? 'primary' : 'tertiary'}
              size="sm"
              aria-pressed={draft.kind === kind}
              isDisabled={busy}
              onPress={() => onChange(selectModelSetupProvider(draft, kind))}
              className="h-8 rounded-[10px] px-3 text-caption font-medium"
            >
              {providerLabel(kind)}
            </Button>
          ))}
        </div>
      </div>

      {draft.kind === 'custom' ? (
        <div className="space-y-1.5">
          <label
            htmlFor="model-setup-endpoint"
            className="block text-caption font-medium text-foreground"
          >
            {t('settings.connections.baseUrl.label')}
          </label>
          <Input
            id="model-setup-endpoint"
            variant="secondary"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            placeholder={ENDPOINT_EXAMPLE}
            value={draft.endpoint}
            onChange={(event) => onChange({ ...draft, endpoint: event.target.value })}
            className="w-full"
          />
          <p className="text-caption text-muted">{t('settings.connections.baseUrl.description')}</p>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <label
          htmlFor="model-setup-api-key"
          className="block text-caption font-medium text-foreground"
        >
          {t('settings.connections.apiKey.label')}
        </label>
        <Input
          id="model-setup-api-key"
          variant="secondary"
          type="password"
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          placeholder={t('settings.connections.apiKey.placeholder')}
          value={draft.apiKey}
          onChange={(event) => onChange({ ...draft, apiKey: event.target.value })}
          className="w-full"
        />
        <p className="text-caption text-muted">
          {hasSavedKey
            ? t('settings.modelSetup.apiKeyExistingHint', {
                provider: providerLabel(draft.kind),
              })
            : t('settings.modelSetup.apiKeyWriteOnlyHint')}
        </p>
        {draft.kind === 'anthropic' ? (
          <p data-anthropic-credits-hint className="text-caption text-muted">
            {t('settings.connection.anthropicCreditsHint')}
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <span
          id="model-setup-model-heading"
          className="block text-caption font-medium text-foreground"
        >
          {t('settings.modelSetup.modelLabel')}
        </span>

        {presets.length > 0 ? (
          <div
            role="group"
            aria-labelledby="model-setup-model-heading"
            className="flex flex-wrap gap-1.5"
          >
            {presets.map((preset) => {
              const selected =
                draft.modelMode === 'preset' && draft.presetId === preset.upstreamModelId;
              return (
                <Button
                  key={preset.upstreamModelId}
                  type="button"
                  variant={selected ? 'primary' : 'tertiary'}
                  size="sm"
                  aria-pressed={selected}
                  isDisabled={busy}
                  onPress={() =>
                    onChange({
                      ...draft,
                      modelMode: 'preset',
                      presetId: preset.upstreamModelId,
                    })
                  }
                  className="h-8 rounded-[10px] px-3 text-caption font-medium"
                >
                  {preset.label}
                </Button>
              );
            })}
            <Button
              type="button"
              variant={draft.modelMode === 'custom' ? 'primary' : 'tertiary'}
              size="sm"
              aria-pressed={draft.modelMode === 'custom'}
              isDisabled={busy}
              onPress={() => onChange({ ...draft, modelMode: 'custom' })}
              className="h-8 rounded-[10px] px-3 text-caption font-medium"
            >
              {t('settings.modelSetup.customModelChip')}
            </Button>
          </div>
        ) : null}

        {activePreset !== null ? (
          <div className="flex items-center justify-between gap-2 rounded-lg bg-surface-secondary px-3 py-2 text-micro text-muted">
            <code className="truncate font-mono text-foreground" dir="ltr">
              {activePreset.upstreamModelId}
            </code>
            <span className="shrink-0 tabular-nums">
              {contextWindowLabel(activePreset.contextWindow)}
            </span>
          </div>
        ) : null}

        {draft.modelMode === 'custom' || draft.kind === 'custom' ? (
          <div className="space-y-2.5 rounded-card bg-surface-secondary p-3">
            <div>
              <label
                htmlFor="model-setup-custom-id"
                className="mb-1 block text-caption font-medium text-foreground"
              >
                {t('settings.model.upstreamId')}
              </label>
              <Input
                id="model-setup-custom-id"
                variant="secondary"
                type="text"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                placeholder={t('settings.model.upstreamId.placeholder')}
                value={draft.customModelId}
                onChange={(event) => onChange({ ...draft, customModelId: event.target.value })}
                className="w-full"
              />
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="model-setup-custom-label"
                  className="mb-1 block text-caption font-medium text-foreground"
                >
                  {t('settings.modelSetup.customLabelOptional')}
                </label>
                <Input
                  id="model-setup-custom-label"
                  variant="secondary"
                  type="text"
                  autoComplete="off"
                  disabled={busy}
                  placeholder={t('settings.model.label.placeholder')}
                  value={draft.customLabel}
                  onChange={(event) => onChange({ ...draft, customLabel: event.target.value })}
                  className="w-full"
                />
              </div>

              <div>
                <label
                  htmlFor="model-setup-custom-context"
                  className="mb-1 block text-caption font-medium text-foreground"
                >
                  {t('settings.modelSetup.customContextOptional')}
                </label>
                <Input
                  id="model-setup-custom-context"
                  variant="secondary"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  disabled={busy}
                  placeholder={t('settings.model.contextWindow.placeholder')}
                  value={draft.customContextWindow}
                  onChange={(event) =>
                    onChange({ ...draft, customContextWindow: event.target.value })
                  }
                  className="w-full"
                />
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {problem === null ? null : (
        <Alert status="danger" role="alert">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{problem}</Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-separator pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          isDisabled={busy}
          onPress={onOpenSettings}
          className="h-8 rounded-[10px] px-2.5 text-caption font-medium text-muted"
        >
          {t('settings.modelSetup.manageInSettings')}
        </Button>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="tertiary"
            size="sm"
            isDisabled={busy}
            onPress={onDismiss}
            className="h-8 rounded-[10px] px-3.5 text-caption font-medium"
          >
            {t('settings.modelSetup.later')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            isDisabled={busy || issue !== null}
            className="h-8 rounded-[10px] px-4 text-caption font-medium"
          >
            {busy ? t('settings.modelSetup.saving') : t('settings.modelSetup.submit')}
          </Button>
        </div>
      </div>
    </form>
  );
}

/**
 * Dismissible first-run setup dialog shown on self-hosted builds when the
 * account has no usable model yet.
 */
export function ModelSetupModal({
  isOpen,
  onDismiss,
  onOpenSettings,
  onCompleted,
  actions,
}: ModelSetupModalProps) {
  const t = useT();
  const client = useApiClient();

  const [connections, setConnections] = useState<readonly ProviderConnectionWithModels[]>([]);
  const [draft, setDraft] = useState<ModelSetupDraft>(() => initialModelSetupDraft([]));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const touchedRef = useRef(false);
  const submittingRef = useRef(false);
  const mutatedRef = useRef(false);
  const actionsRef = useRef(actions);
  useEffect(() => {
    actionsRef.current = actions;
  }, [actions]);

  const overlay = useOverlayState({
    isOpen,
    onOpenChange: (open) => {
      if (!open && !submittingRef.current) onDismiss(mutatedRef.current);
    },
  });

  useEffect(() => {
    if (!isOpen) {
      // D-083: drop plaintext API key and stale connection state as soon as
      // the dialog closes, since AppModals keeps this component mounted.
      touchedRef.current = false;
      mutatedRef.current = false;
      setConnections([]);
      setDraft(initialModelSetupDraft([]));
      setProblem(null);
      return;
    }
    let active = true;
    touchedRef.current = false;
    mutatedRef.current = false;
    setConnections([]);
    setDraft(initialModelSetupDraft([]));
    setProblem(null);
    const load =
      actionsRef.current?.listConnections ??
      (async () => (await listConnections(client)).connections);
    void load()
      .then((rows) => {
        if (!active) return;
        setConnections(rows);
        if (!touchedRef.current) setDraft(initialModelSetupDraft(rows));
      })
      .catch(() => {
        if (!active) return;
        setConnections([]);
      });
    return () => {
      active = false;
    };
  }, [isOpen, client]);

  const existingConnection = existingConnectionForDraft(connections, draft);

  async function handleSubmit(): Promise<void> {
    if (submittingRef.current) return;
    const issue = modelSetupDraftIssue(draft, existingConnection);
    if (issue !== null) {
      setProblem(issue);
      return;
    }
    submittingRef.current = true;
    mutatedRef.current = true;
    setBusy(true);
    setProblem(null);
    const activeActions = actionsRef.current ?? liveModelSetupActions(client);
    let result;
    try {
      result = await submitModelSetup(draft, activeActions);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
    if (result.ok) {
      // Clear secret material immediately before closing.
      setDraft(initialModelSetupDraft([]));
      setConnections([]);
      setProblem(null);
      mutatedRef.current = false;
      onCompleted();
      return;
    }
    setProblem(result.message);
    void activeActions
      .listConnections()
      .then((rows) => setConnections(rows))
      .catch(() => undefined);
  }

  return (
    <Modal state={overlay}>
      <Modal.Backdrop isDismissable={!busy} isKeyboardDismissDisabled={busy}>
        <Modal.Container size="lg" placement="center" scroll="inside">
          <Modal.Dialog
            aria-label={t('settings.modelSetup.title')}
            className="sm:max-w-[540px]"
          >
            <Modal.CloseTrigger
              isDisabled={busy}
              aria-label={t('settings.modelSetup.later')}
            />
            <Modal.Header>
              <div className="flex items-center gap-2">
                <IconSparkles className="size-4 text-accent" stroke={1.8} aria-hidden />
                <Modal.Heading className="text-body font-semibold">
                  {t('settings.modelSetup.title')}
                </Modal.Heading>
              </div>
            </Modal.Header>
            <Modal.Body>
              <ModelSetupBody
                draft={draft}
                existingConnection={existingConnection}
                busy={busy}
                problem={problem}
                onChange={(next) => {
                  touchedRef.current = true;
                  setDraft(next);
                  if (problem !== null) setProblem(null);
                }}
                onSubmit={() => void handleSubmit()}
                onDismiss={() => onDismiss(mutatedRef.current)}
                onOpenSettings={() => onOpenSettings(mutatedRef.current)}
              />
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
