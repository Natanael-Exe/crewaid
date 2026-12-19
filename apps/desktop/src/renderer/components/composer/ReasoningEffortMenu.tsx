import type { ReasoningEffort } from '@crewaid/shared';
import { Dropdown, Tooltip } from '@heroui/react';
import { IconBrain, IconCheck, IconChevronDown } from '@tabler/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApiClient } from '../../api';
import { useT } from '../../i18n/i18n';
import {
  AUTO_REASONING_KEY,
  parseReasoningEffortKey,
  persistReasoningEffort,
  reasoningEffortLabel,
  reasoningEffortMenuItems,
  saveBotReasoningEffort,
} from './reasoningEffortState';

export type ReasoningEffortMenuProps = {
  botId: string;
  effort: ReasoningEffort | null;
  options: readonly ReasoningEffort[];
  /** Called after the server persists the new effort, so the shell can re-read the bot. */
  onEffortChange?: (() => void) | undefined;
  /** Injected in tests; production sends `PATCH /bots/:id`. */
  saveEffort?: ((botId: string, effort: ReasoningEffort | null) => Promise<void>) | undefined;
};

/**
 * Compact reasoning-effort picker beside `ModelPicker` for BYOK reasoning models.
 *
 * Writes `Bot.reasoningEffort` (or `null` for Auto) optimistically and snaps back
 * if the orchestrator rejects the change. If a saved level is outside the newly
 * selected model's list, the trigger keeps displaying that level until replaced.
 */
export function ReasoningEffortMenu({
  botId,
  effort,
  options,
  onEffortChange,
  saveEffort,
}: ReasoningEffortMenuProps) {
  const t = useT();
  const client = useApiClient();
  const [current, setCurrent] = useState<ReasoningEffort | null>(effort);
  const [saveError, setSaveError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const optionsKey = options.join(',');

  useEffect(() => {
    // Invalidate any in-flight PATCH when the authoritative bot prop updates.
    requestSeqRef.current += 1;
    setCurrent(effort);
    setSaveError(null);
  }, [effort]);

  useEffect(() => {
    setSaveError(null);
  }, [optionsKey]);

  useEffect(
    () => () => {
      // Prevent a settled PATCH after unmount from updating state or refreshing the bot.
      requestSeqRef.current += 1;
    },
    [],
  );

  const save = useMemo(
    () => saveEffort ?? ((id: string, next: ReasoningEffort | null) => saveBotReasoningEffort(client, id, next)),
    [saveEffort, client],
  );

  const items = useMemo(() => reasoningEffortMenuItems(options), [options]);
  const currentLabel = reasoningEffortLabel(current);
  const isUnsupported = current !== null && !options.includes(current);
  const selectedKey =
    current === null ? AUTO_REASONING_KEY : isUnsupported ? null : current;
  const selectedKeys = selectedKey === null ? new Set<string>() : new Set<string>([selectedKey]);

  const choose = (next: ReasoningEffort | null) => {
    if (next === current) return;
    const requestId = ++requestSeqRef.current;
    setSaveError(null);
    void persistReasoningEffort({
      botId,
      previous: current,
      next,
      save,
      onOptimistic: setCurrent,
      onSaved: onEffortChange,
      onError: setSaveError,
      isLatest: () => requestSeqRef.current === requestId,
    });
  };

  return (
    <div className="flex shrink-0 items-center">
      <Dropdown>
        <Tooltip>
          <Dropdown.Trigger
            aria-label={t('composer.reasoning.label', { effort: currentLabel })}
            data-reasoning-effort={current ?? AUTO_REASONING_KEY}
            data-reasoning-effort-options={optionsKey}
            data-reasoning-effort-unsupported={isUnsupported ? 'true' : undefined}
            className={`flex h-7 shrink-0 cursor-[var(--cursor-interactive)] items-center gap-1 rounded-2xl border border-transparent bg-transparent px-1.5 py-1 text-caption outline-none transition-colors hover:text-foreground data-[hovered]:bg-default data-[pressed]:bg-default aria-expanded:bg-default data-[focus-visible]:ring-2 data-[focus-visible]:ring-focus/40 ${
              isUnsupported ? 'text-warning' : 'text-muted'
            }`}
          >
            <IconBrain aria-hidden className="size-3.5 shrink-0" stroke={1.8} />
            <span className="truncate">{currentLabel}</span>
            <IconChevronDown aria-hidden className="size-3 shrink-0 opacity-70" stroke={1.8} />
          </Dropdown.Trigger>
          <Tooltip.Content>{t('composer.reasoning.label', { effort: currentLabel })}</Tooltip.Content>
        </Tooltip>
        <Dropdown.Popover
          placement="top end"
          className="crewaid-bot-context w-[260px] rounded-xl p-2"
        >
          <p className="px-2 pt-1.5 pb-1 text-caption text-muted">
            {t('composer.reasoning.question')}
          </p>
          <Dropdown.Menu
            aria-label={t('composer.reasoning.question')}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={selectedKeys}
            onSelectionChange={(keys) => {
              const [key] = keys === 'all' ? [] : [...keys];
              const parsed = parseReasoningEffortKey(key, options);
              if (parsed.valid) choose(parsed.value);
            }}
          >
            {items.map((item) => {
              const selected = item.key === selectedKey;
              return (
                <Dropdown.Item
                  key={item.key}
                  id={item.key}
                  textValue={item.label}
                  className="items-start gap-2 rounded-lg py-1.5"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-footnote font-medium text-foreground">
                      {item.label}
                    </span>
                    {item.effort === null ? (
                      <span className="block text-caption leading-[17px] text-muted">
                        {t('composer.reasoning.autoHint')}
                      </span>
                    ) : null}
                  </span>
                  {selected ? (
                    <IconCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" stroke={2} />
                  ) : null}
                </Dropdown.Item>
              );
            })}
          </Dropdown.Menu>
          {isUnsupported ? (
            <p className="border-t border-separator px-2 pt-1.5 pb-1 text-micro text-warning">
              {t('composer.reasoning.unsupported', { effort: currentLabel })}
            </p>
          ) : null}
          <p
            className={`${isUnsupported ? '' : 'border-t border-separator'} px-2 pt-1.5 pb-1 text-micro text-muted`}
          >
            {t('composer.reasoning.applies')}
          </p>
        </Dropdown.Popover>
      </Dropdown>
      {saveError === null ? null : (
        <span
          role="alert"
          title={t('composer.reasoning.saveFailed', { reason: saveError })}
          className="ms-1 max-w-[160px] truncate text-micro text-danger"
        >
          {t('composer.reasoning.saveFailed', { reason: saveError })}
        </span>
      )}
    </div>
  );
}
