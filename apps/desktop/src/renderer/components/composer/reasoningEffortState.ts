import type { ModelOption, ReasoningEffort } from '@crewaid/shared';
import { type ApiClient, failureOf, updateBot } from '../../api';
import { t } from '../../i18n/i18n';

/** Key used for the `null` (Auto) item inside the reasoning effort dropdown. */
export const AUTO_REASONING_KEY = 'auto';

/** Fallback levels for BYOK reasoning models when the catalog omits explicit levels. */
export const DEFAULT_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'off',
  'low',
  'medium',
  'high',
];

export type ReasoningEffortMenuItem = {
  readonly key: string;
  readonly effort: ReasoningEffort | null;
  readonly label: string;
};

/**
 * Effort levels to offer in the composer for `model`, or `null` to hide the picker.
 *
 * Included Crewaid models manage reasoning server-side, and custom models only
 * expose levels the user explicitly configured in Settings.
 */
export function reasoningOptionsForModel(
  model: ModelOption | null,
): readonly ReasoningEffort[] | null {
  if (model === null) return null;
  if (model.kind === 'crewaid') return null;
  if (!model.capabilities.reasoning) return null;
  if (model.reasoningEfforts !== undefined && model.reasoningEfforts.length > 0) {
    return model.reasoningEfforts;
  }
  if (model.kind === 'custom') return null;
  return DEFAULT_REASONING_EFFORTS;
}

export function reasoningEffortLabel(effort: ReasoningEffort | null): string {
  if (effort === null) return t('reasoning.effort.auto');
  return t(`reasoning.effort.${effort}`);
}

export function reasoningEffortMenuItems(
  options: readonly ReasoningEffort[],
): readonly ReasoningEffortMenuItem[] {
  return [
    { key: AUTO_REASONING_KEY, effort: null, label: reasoningEffortLabel(null) },
    ...options.map((effort) => ({
      key: effort,
      effort,
      label: reasoningEffortLabel(effort),
    })),
  ];
}

export function parseReasoningEffortKey(
  key: string | number | undefined,
  options: readonly ReasoningEffort[],
): { readonly valid: true; readonly value: ReasoningEffort | null } | { readonly valid: false } {
  if (key === AUTO_REASONING_KEY) return { valid: true, value: null };
  if (typeof key !== 'string') return { valid: false };
  const matched = options.find((option) => option === key);
  if (matched === undefined) return { valid: false };
  return { valid: true, value: matched };
}

export async function saveBotReasoningEffort(
  client: ApiClient,
  botId: string,
  reasoningEffort: ReasoningEffort | null,
): Promise<void> {
  await updateBot(client, botId, { reasoningEffort });
}

export async function persistReasoningEffort(params: {
  readonly botId: string;
  readonly previous: ReasoningEffort | null;
  readonly next: ReasoningEffort | null;
  readonly save: (botId: string, effort: ReasoningEffort | null) => Promise<void>;
  readonly onOptimistic: (effort: ReasoningEffort | null) => void;
  readonly onSaved?: (() => void) | undefined;
  readonly onError?: ((reason: string) => void) | undefined;
  /** Returns false once a newer selection or bot change has superseded this request. */
  readonly isLatest?: (() => boolean) | undefined;
}): Promise<boolean> {
  if (params.next === params.previous) return false;
  const isLatest = params.isLatest ?? (() => true);
  params.onOptimistic(params.next);
  try {
    await params.save(params.botId, params.next);
    if (!isLatest()) return false;
    params.onSaved?.();
    return true;
  } catch (error: unknown) {
    if (!isLatest()) return false;
    params.onOptimistic(params.previous);
    params.onError?.(failureOf(error).message);
    return false;
  }
}
