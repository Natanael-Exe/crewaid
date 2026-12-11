import { Alert, Button, Chip, ListBox, ListBoxItem, Select, Skeleton, Switch } from '@heroui/react';
import { IconAlertTriangle, IconCheck, IconPlayerPlay } from '@tabler/icons-react';
import type {
  InitiativeSummary,
  ProactiveCadence,
  ProactiveMode,
  ProactiveRunResponse,
  ProactiveSettingsResponse,
  UpdateProactiveSettingsBody,
} from '@crewaid/shared';
import { useCallback, useEffect, useState } from 'react';
import {
  failureOf,
  getProactiveSettings,
  listProactiveInitiatives,
  respondToInitiative,
  runProactiveCheckNow,
  updateProactiveSettings,
  useApiClient,
} from '../api';
import { Segment } from '../components/ui';
import { useT } from '../i18n/i18n';
import {
  CADENCE_OPTIONS,
  HOUR_OPTIONS,
  MODE_OPTIONS,
  PAUSE_AFTER_OPTIONS,
  WEEKDAY_CHIPS,
  WEEKLY_CAP_OPTIONS,
  cadenceLabel,
  describeRunOutcome,
  formatHourLabel,
  initiativeStatusLabel,
  modeLabel,
  toggleCustomDay,
  toggleMutedBotId,
} from './proactiveState';
import { SettingsRow, SettingsSection } from './SettingsLayout';

export function cadencePatchPayload(
  cadence: ProactiveCadence,
  currentCustomDays: readonly number[],
): UpdateProactiveSettingsBody {
  if (cadence === 'CUSTOM_DAYS') {
    return {
      cadence: 'CUSTOM_DAYS',
      customDays: currentCustomDays.length > 0 ? [...currentCustomDays] : [1, 3, 5],
    };
  }
  return { cadence };
}

function CompactSelect({
  ariaLabel,
  selectedKey,
  options,
  isDisabled,
  onSelect,
}: {
  readonly ariaLabel: string;
  readonly selectedKey: string;
  readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly isDisabled: boolean;
  readonly onSelect: (key: string) => void;
}) {
  const selectedLabel = options.find((o) => o.id === selectedKey)?.label ?? selectedKey;
  return (
    <Select
      aria-label={ariaLabel}
      selectedKey={selectedKey}
      isDisabled={isDisabled}
      onSelectionChange={(key) => {
        if (key !== null) onSelect(String(key));
      }}
    >
      <Select.Trigger className="max-w-[min(220px,45vw)] items-center gap-1.5 text-footnote">
        <span className="min-w-0 truncate">{selectedLabel}</span>
        <Select.Indicator className="size-3.5 shrink-0 text-muted" />
      </Select.Trigger>
      <Select.Popover placement="bottom end" className="max-h-72 min-w-44 overflow-auto">
        <ListBox items={options}>
          {(option: { id: string; label: string }) => (
            <ListBoxItem
              key={option.id}
              id={option.id}
              textValue={option.label}
              className="flex cursor-default items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-footnote text-foreground data-[focused]:bg-background-secondary"
            >
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {option.id === selectedKey ? <IconCheck className="size-3.5" stroke={2} /> : null}
              </span>
            </ListBoxItem>
          )}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export interface ProactivePaneViewProps {
  readonly data: ProactiveSettingsResponse | null;
  readonly initiatives: readonly InitiativeSummary[];
  readonly loading: boolean;
  readonly saving: boolean;
  readonly running: boolean;
  readonly runResult: ProactiveRunResponse | null;
  readonly error: string | null;
  readonly onPatch: (patch: UpdateProactiveSettingsBody) => void;
  readonly onRunNow: () => void;
  readonly onResumeNow: () => void;
  readonly onUndismiss: (initiativeId: string) => void;
  readonly onOpenConnections?: (() => void) | undefined;
  readonly onJumpToMainChat?: (() => void) | undefined;
}

export function ProactivePaneView({
  data,
  initiatives,
  loading,
  saving,
  running,
  runResult,
  error,
  onPatch,
  onRunNow,
  onResumeNow,
  onUndismiss,
  onOpenConnections,
  onJumpToMainChat,
}: ProactivePaneViewProps) {
  const t = useT();

  if (loading && data === null) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-32 rounded-card" />
      </div>
    );
  }

  if (data === null) {
    return error === null ? null : (
      <Alert status="danger" className="mb-4">
        <Alert.Content>
          <Alert.Description>{error}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }

  const { settings, effectiveTimezone, modelReady, crew } = data;
  const controlsDisabled = saving;

  const hourOptions = HOUR_OPTIONS.map((hour) => ({
    id: String(hour),
    label: formatHourLabel(hour),
  }));
  const capOptions = WEEKLY_CAP_OPTIONS.map((cap) => ({
    id: String(cap),
    label: String(cap),
  }));
  const pauseOptions = PAUSE_AFTER_OPTIONS.map((count) => ({
    id: String(count),
    label:
      count === 0
        ? t('settings.proactive.pauseAfter.off')
        : t('settings.proactive.pauseAfter.count', { count }),
  }));

  return (
    <div className="flex flex-col">
      {settings.pausedByBackoffAt === null ? null : (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator>
            <IconAlertTriangle className="size-4" />
          </Alert.Indicator>
          <Alert.Content>
            <Alert.Title>{t('settings.proactive.backoffTitle')}</Alert.Title>
            <Alert.Description>{t('settings.proactive.backoffBody')}</Alert.Description>
          </Alert.Content>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={saving}
            onPress={onResumeNow}
            className="shrink-0 rounded-full"
          >
            {t('settings.proactive.resumeNow')}
          </Button>
        </Alert>
      )}

      {modelReady ? null : (
        <Alert status="default" className="mb-4">
          <Alert.Content>
            <Alert.Title>{t('settings.proactive.noModelTitle')}</Alert.Title>
            <Alert.Description>{t('settings.proactive.noModelBody')}</Alert.Description>
          </Alert.Content>
          {onOpenConnections === undefined ? null : (
            <Button
              size="sm"
              variant="secondary"
              onPress={onOpenConnections}
              className="shrink-0 rounded-full"
            >
              {t('settings.proactive.openModels')}
            </Button>
          )}
        </Alert>
      )}

      {error === null ? null : (
        <Alert status="danger" className="mb-4">
          <Alert.Content>
            <Alert.Description>{error}</Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      <SettingsSection title={t('settings.proactive.section.schedule')}>
        <SettingsRow
          label={t('settings.proactive.enabled.label')}
          description={t('settings.proactive.enabled.description')}
          control={
            <Switch
              size="sm"
              isSelected={settings.enabled}
              isDisabled={controlsDisabled}
              onChange={(enabled) => onPatch({ enabled })}
              aria-label={t('settings.proactive.enabled.label')}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          }
        />

        <SettingsRow
          label={t('settings.proactive.cadence.label')}
          stacked
          control={
            <div className="flex flex-wrap gap-1.5">
              {CADENCE_OPTIONS.map((cadence) => {
                const selected = settings.cadence === cadence;
                return (
                  <Button
                    key={cadence}
                    size="sm"
                    variant={selected ? 'primary' : 'secondary'}
                    isDisabled={controlsDisabled}
                    onPress={() => onPatch(cadencePatchPayload(cadence, settings.customDays))}
                    className="rounded-full"
                  >
                    {cadenceLabel(cadence)}
                  </Button>
                );
              })}
            </div>
          }
        />

        {settings.cadence !== 'CUSTOM_DAYS' ? null : (
          <SettingsRow
            label={t('settings.proactive.customDays.label')}
            stacked
            control={
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAY_CHIPS.map((day) => {
                  const active = settings.customDays.includes(day.isoDay);
                  return (
                    <Button
                      key={day.isoDay}
                      size="sm"
                      variant={active ? 'primary' : 'secondary'}
                      isDisabled={controlsDisabled}
                      onPress={() =>
                        onPatch({
                          customDays: toggleCustomDay(settings.customDays, day.isoDay),
                        })
                      }
                      className="rounded-full px-3"
                    >
                      {t(day.shortLabelKey)}
                    </Button>
                  );
                })}
              </div>
            }
          />
        )}

        <SettingsRow
          label={t('settings.proactive.preferredHour.label')}
          description={t('settings.proactive.preferredHour.description', {
            zone: effectiveTimezone,
          })}
          control={
            <CompactSelect
              ariaLabel={t('settings.proactive.preferredHour.label')}
              selectedKey={String(settings.preferredHour)}
              options={hourOptions}
              isDisabled={controlsDisabled}
              onSelect={(key) => onPatch({ preferredHour: Number(key) })}
            />
          }
        />

        <SettingsRow
          label={t('settings.proactive.quietStart.label')}
          description={t('settings.proactive.quietHours.description')}
          control={
            <div className="flex items-center gap-2">
              <CompactSelect
                ariaLabel={t('settings.proactive.quietStart.label')}
                selectedKey={String(settings.quietStartHour)}
                options={hourOptions}
                isDisabled={controlsDisabled}
                onSelect={(key) => onPatch({ quietStartHour: Number(key) })}
              />
              <CompactSelect
                ariaLabel={t('settings.proactive.quietEnd.label')}
                selectedKey={String(settings.quietEndHour)}
                options={hourOptions}
                isDisabled={controlsDisabled}
                onSelect={(key) => onPatch({ quietEndHour: Number(key) })}
              />
            </div>
          }
        />

        <SettingsRow
          label={t('settings.proactive.runNow.label')}
          description={t('settings.proactive.runNow.description')}
          control={
            <Button
              size="sm"
              variant="secondary"
              isDisabled={running || saving}
              onPress={onRunNow}
              className="gap-1.5 rounded-full"
            >
              <IconPlayerPlay className="size-3.5" stroke={1.8} />
              {running
                ? t('settings.proactive.runNow.running')
                : t('settings.proactive.runNow.button')}
            </Button>
          }
        />

        {runResult === null ? null : (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/40 px-4 py-3 text-caption text-muted">
            <span>{describeRunOutcome(runResult)}</span>
            {runResult.outcome === 'delivered' && onJumpToMainChat !== undefined ? (
              <Button size="sm" variant="secondary" onPress={onJumpToMainChat} className="rounded-full">
                {t('settings.proactive.openConversation')}
              </Button>
            ) : null}
          </div>
        )}
      </SettingsSection>

      <SettingsSection title={t('settings.proactive.section.behavior')}>
        <SettingsRow
          label={t('settings.proactive.mode.label')}
          description={
            <p className="mt-1 text-caption leading-[17px] text-muted">
              {t('settings.proactive.mode.usageNote')}
            </p>
          }
          stacked
          control={
            <Segment
              aria-label={t('settings.proactive.mode.label')}
              selectedKey={settings.mode}
              isDisabled={controlsDisabled}
              onSelectionChange={(key) => onPatch({ mode: String(key) as ProactiveMode })}
            >
              {MODE_OPTIONS.map((mode) => (
                <Segment.Item key={mode} id={mode}>
                  {modeLabel(mode)}
                </Segment.Item>
              ))}
            </Segment>
          }
        />

        <SettingsRow
          label={t('settings.proactive.maxPerWeek.label')}
          description={t('settings.proactive.maxPerWeek.description')}
          control={
            <CompactSelect
              ariaLabel={t('settings.proactive.maxPerWeek.label')}
              selectedKey={String(settings.maxPerWeek)}
              options={capOptions}
              isDisabled={controlsDisabled}
              onSelect={(key) => onPatch({ maxPerWeek: Number(key) })}
            />
          }
        />

        <SettingsRow
          label={t('settings.proactive.pauseAfter.label')}
          description={t('settings.proactive.pauseAfter.description')}
          control={
            <CompactSelect
              ariaLabel={t('settings.proactive.pauseAfter.label')}
              selectedKey={String(settings.pauseAfterIgnored)}
              options={pauseOptions}
              isDisabled={controlsDisabled}
              onSelect={(key) => onPatch({ pauseAfterIgnored: Number(key) })}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title={t('settings.proactive.section.crew')}>
        {crew.length === 0 ? (
          <div className="px-4 py-3.5 text-caption text-muted">
            {t('settings.proactive.crew.empty')}
          </div>
        ) : (
          crew.map((bot) => {
            const included = !settings.mutedBotIds.includes(bot.id);
            return (
              <SettingsRow
                key={bot.id}
                label={bot.name}
                description={
                  bot.role !== null && bot.role.trim().length > 0
                    ? bot.role
                    : t('settings.proactive.crew.noRole')
                }
                control={
                  <Switch
                    size="sm"
                    isSelected={included}
                    isDisabled={controlsDisabled}
                    onChange={() =>
                      onPatch({ mutedBotIds: toggleMutedBotId(settings.mutedBotIds, bot.id) })
                    }
                    aria-label={t('settings.proactive.crew.include', { name: bot.name })}
                  >
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                    </Switch.Content>
                  </Switch>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <SettingsSection title={t('settings.proactive.section.history')}>
        {initiatives.length === 0 ? (
          <div className="px-4 py-3.5 text-caption text-muted">
            {t('settings.proactive.history.empty')}
          </div>
        ) : (
          initiatives.map((item) => (
            <div
              key={item.id}
              className="flex items-start justify-between gap-3 border-b border-separator/40 px-4 py-3 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-footnote font-medium text-foreground">
                    {item.title}
                  </span>
                  <Chip size="sm" variant="soft">
                    {initiativeStatusLabel(item.status)}
                  </Chip>
                </div>
                <p className="mt-1 line-clamp-2 text-caption text-muted">{item.summary}</p>
              </div>
              {item.status === 'DISMISSED_ANGLE' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={controlsDisabled}
                  onPress={() => onUndismiss(item.id)}
                  className="shrink-0 rounded-full"
                >
                  {t('settings.proactive.allowAgain')}
                </Button>
              ) : null}
            </div>
          ))
        )}
      </SettingsSection>
    </div>
  );
}

export function ProactivePane({
  proactiveVersion = 0,
  onOpenConnections,
  onJumpToMainChat,
}: {
  readonly proactiveVersion?: number | undefined;
  readonly onOpenConnections?: (() => void) | undefined;
  readonly onJumpToMainChat?: (() => void) | undefined;
}) {
  const client = useApiClient();
  const t = useT();
  const [data, setData] = useState<ProactiveSettingsResponse | null>(null);
  const [initiatives, setInitiatives] = useState<readonly InitiativeSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<ProactiveRunResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [settingsRes, listRes] = await Promise.all([
          getProactiveSettings(client, signal),
          listProactiveInitiatives(client, { limit: 10 }, signal),
        ]);
        if (signal?.aborted) return;
        setData(settingsRes);
        setInitiatives(listRes.initiatives);
        setError(null);
      } catch (err: unknown) {
        if (!signal?.aborted) setError(failureOf(err).message);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, proactiveVersion]);

  const handlePatch = useCallback(
    async (patch: UpdateProactiveSettingsBody) => {
      setSaving(true);
      setError(null);
      try {
        const next = await updateProactiveSettings(client, patch);
        setData(next);
      } catch (err: unknown) {
        setError(failureOf(err).message);
      } finally {
        setSaving(false);
      }
    },
    [client],
  );

  const handleRunNow = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      const result = await runProactiveCheckNow(client);
      setRunResult(result);
      await load();
    } catch (err: unknown) {
      const failure = failureOf(err);
      let cooldownSeconds: number | null = null;
      if (failure.detail !== undefined) {
        try {
          const parsed = JSON.parse(failure.detail) as {
            code?: unknown;
            retryAfterSeconds?: unknown;
          };
          if (
            parsed.code === 'PROACTIVE_MANUAL_COOLDOWN' &&
            typeof parsed.retryAfterSeconds === 'number'
          ) {
            cooldownSeconds = parsed.retryAfterSeconds;
          }
        } catch {
          // Non-JSON detail falls back to standard failure copy.
        }
      }
      if (cooldownSeconds !== null) {
        setError(t('settings.proactive.runNow.cooldown', { seconds: cooldownSeconds }));
      } else {
        setError(failure.message);
      }
    } finally {
      setRunning(false);
    }
  }, [client, load, t]);

  const handleResumeNow = useCallback(async () => {
    await handlePatch({ resumeBackoff: true });
  }, [handlePatch]);

  const handleUndismiss = useCallback(
    async (initiativeId: string) => {
      setSaving(true);
      setError(null);
      try {
        await respondToInitiative(client, initiativeId, { action: 'undismiss' });
        await load();
      } catch (err: unknown) {
        setError(failureOf(err).message);
      } finally {
        setSaving(false);
      }
    },
    [client, load],
  );

  return (
    <ProactivePaneView
      data={data}
      initiatives={initiatives}
      loading={loading}
      saving={saving}
      running={running}
      runResult={runResult}
      error={error}
      onPatch={(patch) => void handlePatch(patch)}
      onRunNow={() => void handleRunNow()}
      onResumeNow={() => void handleResumeNow()}
      onUndismiss={(id) => void handleUndismiss(id)}
      onOpenConnections={onOpenConnections}
      onJumpToMainChat={onJumpToMainChat}
    />
  );
}
