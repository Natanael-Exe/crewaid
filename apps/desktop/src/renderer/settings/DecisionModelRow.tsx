import { Button, Input, ListBox, ListBoxItem, Select } from '@heroui/react';
import { IconCheck } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import {
  DecisionModelSlugSchema,
  type DecisionStatusResponse,
  type Edition,
} from '@crewaid/shared';
import {
  clearDecisionCredential,
  getDecisionStatus,
  setDecisionCredential,
  useApiClient,
} from '../api';
import { useT } from '../i18n/i18n';
import { useAppEdition } from '../state/useAppEdition';
import { saveAccountSettings, useAccountSettings, useAccountSettingsBusy } from './accountSettings';
import { SettingsRow } from './SettingsLayout';

export const DECISION_OFF = '__off__';
export const DECISION_CUSTOM = '__custom__';
export const DECISION_PRESET_JEV_1_16 = 'typesafe/jev-1.16';
export const DECISION_PRESET_JEV_LATEST = '~typesafe/jev-latest';

const PRESET_SLUGS: readonly string[] = [DECISION_PRESET_JEV_1_16, DECISION_PRESET_JEV_LATEST];
const SLUG_PLACEHOLDER = 'typesafe/jev-1.16';
const KEY_PLACEHOLDER = 'sk-or-v1-...';

export type DecisionPresetChoice =
  | typeof DECISION_OFF
  | typeof DECISION_PRESET_JEV_1_16
  | typeof DECISION_PRESET_JEV_LATEST
  | typeof DECISION_CUSTOM;

/** Maps the saved `decisionModel` slug to a dropdown selection key. */
export function decisionChoiceFromSlug(slug: string | null): DecisionPresetChoice {
  if (slug === null || slug.trim() === '') return DECISION_OFF;
  if (slug === DECISION_PRESET_JEV_1_16) return DECISION_PRESET_JEV_1_16;
  if (slug === DECISION_PRESET_JEV_LATEST) return DECISION_PRESET_JEV_LATEST;
  return DECISION_CUSTOM;
}

export function isValidDecisionSlug(raw: string): boolean {
  return DecisionModelSlugSchema.safeParse(raw.trim()).success;
}

export type DecisionKeyState = 'dedicated' | 'connection' | 'missing';

export function decisionKeyState(status: DecisionStatusResponse | null): DecisionKeyState {
  if (status?.hasOwnKey === true) return 'dedicated';
  if (status?.hasOpenRouterConnection === true) return 'connection';
  return 'missing';
}

/**
 * The model in use. Null in loaded settings means Off; the status is older
 * after a change, so it only stands in until the settings arrive.
 */
export function savedDecisionModel(
  settings: { readonly decisionModel: string | null } | null,
  status: DecisionStatusResponse | null,
): string | null {
  return settings === null ? (status?.model ?? null) : settings.decisionModel;
}

export type DecisionModelRowProps = {
  /** Overrides `useAppEdition()` in tests. */
  readonly edition?: Edition | null;
  /** Initial server status in static render tests. */
  readonly initialStatus?: DecisionStatusResponse | null;
};

/**
 * Self-hosted settings row for the optional System One decision model.
 * Hidden on Cloud builds (where `CREWAID_DECISION_MODEL` is operator-managed
 * and unbilled against user allowances).
 */
export function DecisionModelRow({ edition: editionProp, initialStatus }: DecisionModelRowProps) {
  const t = useT();
  const client = useApiClient();
  const detectedEdition = useAppEdition();
  const edition = editionProp === undefined ? detectedEdition : editionProp;
  const settings = useAccountSettings();
  const isAccountBusy = useAccountSettingsBusy();

  const [status, setStatus] = useState<DecisionStatusResponse | null>(initialStatus ?? null);
  const [customMode, setCustomMode] = useState(false);
  const [customSlug, setCustomSlug] = useState('');
  const [keyDraft, setKeyDraft] = useState('');
  const [showKeyInput, setShowKeyInput] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reloadStatus = useCallback(
    (signal?: AbortSignal) => {
      void getDecisionStatus(client, signal).then(
        (next) => {
          if (signal?.aborted === true) return;
          setStatus(next);
        },
        () => undefined,
      );
    },
    [client],
  );

  useEffect(() => {
    if (edition !== 'selfhosted' || initialStatus !== undefined) return;
    const controller = new AbortController();
    reloadStatus(controller.signal);
    return () => controller.abort();
  }, [edition, initialStatus, reloadStatus]);

  const savedModel = savedDecisionModel(settings, status);

  useEffect(() => {
    if (savedModel !== null && !PRESET_SLUGS.includes(savedModel)) {
      setCustomSlug(savedModel);
    }
  }, [savedModel]);

  if (edition !== 'selfhosted' || status?.mode === 'hosted') return null;

  const selectedKey: DecisionPresetChoice = customMode
    ? DECISION_CUSTOM
    : decisionChoiceFromSlug(savedModel);

  const options: ReadonlyArray<{ readonly id: DecisionPresetChoice; readonly label: string }> = [
    { id: DECISION_OFF, label: t('settings.decisionModel.off') },
    { id: DECISION_PRESET_JEV_1_16, label: DECISION_PRESET_JEV_1_16 },
    { id: DECISION_PRESET_JEV_LATEST, label: DECISION_PRESET_JEV_LATEST },
    { id: DECISION_CUSTOM, label: t('settings.decisionModel.custom') },
  ];
  const selectedLabel = options.find((opt) => opt.id === selectedKey)?.label ?? '';
  const isModelActive = savedModel !== null && savedModel.trim() !== '';
  const keyState = decisionKeyState(status);
  const disabled = isAccountBusy || busy;

  const saveModel = async (next: string | null) => {
    setProblem(null);
    setBusy(true);
    try {
      await saveAccountSettings(client, { decisionModel: next });
      reloadStatus();
    } catch {
      setProblem(t('settings.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectChange = (key: string) => {
    setProblem(null);
    if (key === DECISION_OFF) {
      setCustomMode(false);
      void saveModel(null);
      return;
    }
    if (key === DECISION_CUSTOM) {
      setCustomMode(true);
      setCustomSlug(savedModel ?? '');
      return;
    }
    setCustomMode(false);
    void saveModel(key);
  };

  const handleSaveCustom = () => {
    const trimmed = customSlug.trim();
    if (!isValidDecisionSlug(trimmed)) {
      setProblem(t('settings.decisionModel.invalidSlug'));
      return;
    }
    setCustomMode(false);
    void saveModel(trimmed);
  };

  const handleSaveKey = async () => {
    const trimmed = keyDraft.trim();
    if (trimmed === '') return;
    setProblem(null);
    setBusy(true);
    try {
      await setDecisionCredential(client, { apiKey: trimmed });
      setKeyDraft('');
      setShowKeyInput(false);
      reloadStatus();
    } catch {
      setProblem(t('settings.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async () => {
    setProblem(null);
    setBusy(true);
    try {
      await clearDecisionCredential(client);
      reloadStatus();
    } catch {
      setProblem(t('settings.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const showKeyEditor = keyState === 'missing' || showKeyInput;

  return (
    <>
      <SettingsRow
        label={t('settings.decisionModel.label')}
        description={
          <>
            {t('settings.decisionModel.description')}{' '}
            {problem === null ? null : <span className="text-danger">{problem}</span>}
          </>
        }
        control={
          <Select
            aria-label={t('settings.decisionModel.label')}
            isDisabled={disabled}
            selectedKey={selectedKey}
            onSelectionChange={(key) => {
              if (key !== null) handleSelectChange(String(key));
            }}
          >
            <Select.Trigger
              data-decision-model-select
              className="max-w-[min(340px,50vw)] items-center gap-1.5 text-footnote"
            >
              <span className="min-w-0 truncate">{selectedLabel}</span>
              <Select.Indicator className="size-3.5 shrink-0 text-muted" />
            </Select.Trigger>
            <Select.Popover placement="bottom end" className="max-h-72 min-w-56 overflow-auto">
              <ListBox items={options}>
                {(option: { readonly id: DecisionPresetChoice; readonly label: string }) => (
                  <ListBoxItem
                    key={option.id}
                    id={option.id}
                    textValue={option.label}
                    className="flex cursor-default items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-footnote text-foreground data-[focused]:bg-background-secondary"
                  >
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      {option.id === selectedKey ? (
                        <IconCheck className="size-3.5" stroke={2} />
                      ) : null}
                    </span>
                  </ListBoxItem>
                )}
              </ListBox>
            </Select.Popover>
          </Select>
        }
      />

      {selectedKey === DECISION_CUSTOM ? (
        <SettingsRow
          label={t('settings.decisionModel.customLabel')}
          htmlFor="settings-decision-model-slug"
          stacked
          control={
            <div className="flex items-center gap-2">
              <Input
                id="settings-decision-model-slug"
                variant="secondary"
                autoComplete="off"
                spellCheck={false}
                placeholder={SLUG_PLACEHOLDER}
                value={customSlug}
                onChange={(event) => setCustomSlug(event.target.value)}
                className="min-w-0 flex-1"
              />
              <Button
                variant="primary"
                size="sm"
                isDisabled={disabled || customSlug.trim() === ''}
                onPress={handleSaveCustom}
                className="h-8 shrink-0 rounded-[10px] px-3.5 text-caption font-medium"
              >
                {t('settings.general.save')}
              </Button>
            </div>
          }
        />
      ) : null}

      {isModelActive ? (
        <SettingsRow
          label={t('settings.decisionModel.keyLabel')}
          htmlFor="settings-decision-api-key"
          stacked={showKeyEditor}
          description={
            keyState === 'dedicated' ? (
              t('settings.decisionModel.keyDedicated')
            ) : keyState === 'connection' ? (
              t('settings.decisionModel.keyFromConnection')
            ) : (
              <span className="text-warning">{t('settings.decisionModel.keyMissing')}</span>
            )
          }
          control={
            showKeyEditor ? (
              <div className="flex items-center gap-2">
                <Input
                  id="settings-decision-api-key"
                  variant="secondary"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={KEY_PLACEHOLDER}
                  value={keyDraft}
                  onChange={(event) => setKeyDraft(event.target.value)}
                  className="min-w-0 flex-1"
                />
                <Button
                  variant="primary"
                  size="sm"
                  isDisabled={disabled || keyDraft.trim() === ''}
                  onPress={() => void handleSaveKey()}
                  className="h-8 shrink-0 rounded-[10px] px-3.5 text-caption font-medium"
                >
                  {t('settings.decisionModel.saveKey')}
                </Button>
                {keyState !== 'missing' ? (
                  <Button
                    variant="tertiary"
                    size="sm"
                    isDisabled={disabled}
                    onPress={() => {
                      setKeyDraft('');
                      setShowKeyInput(false);
                    }}
                    className="h-8 shrink-0 rounded-[10px] px-3 text-caption font-medium"
                  >
                    {t('settings.decisionModel.cancel')}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Button
                  variant="tertiary"
                  size="sm"
                  isDisabled={disabled}
                  onPress={() => setShowKeyInput(true)}
                  className="h-8 rounded-[10px] px-3 text-caption font-medium"
                >
                  {keyState === 'dedicated'
                    ? t('settings.decisionModel.replaceKey')
                    : t('settings.decisionModel.useDedicatedKey')}
                </Button>
                {keyState === 'dedicated' ? (
                  <Button
                    variant="tertiary"
                    size="sm"
                    isDisabled={disabled}
                    onPress={() => void handleClearKey()}
                    className="h-8 rounded-[10px] px-3 text-caption font-medium"
                  >
                    {t('settings.decisionModel.removeKey')}
                  </Button>
                ) : null}
              </div>
            )
          }
        />
      ) : null}
    </>
  );
}
