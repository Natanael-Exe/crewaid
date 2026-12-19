import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '@heroui/react';
import {
  REASONING_EFFORT_ORDER,
  type ProviderKind,
  type ProviderModel,
  type ReasoningEffort,
} from '@crewaid/shared';
import { ModelForm } from '../src/renderer/settings/ModelForm';
import {
  EMPTY_MODEL_DRAFT,
  modelDraftFrom,
  toCreateModelBody,
  toUpdateModelBody,
  toggleReasoningEffort,
  type ModelDraft,
} from '../src/renderer/settings/connectionsState';

const BASE_MODEL: ProviderModel = {
  id: 'clx1model0000000000000001',
  connectionId: 'clx1conn00000000000000001',
  upstreamModelId: 'my-reasoning-model',
  label: 'My Reasoning Model',
  contextWindow: 128_000,
  capabilities: {
    tools: true,
    vision: false,
    reasoning: true,
  },
  createdAt: '2026-12-19T00:00:00.000Z',
};

const EXPECTED_LABELS: Record<ReasoningEffort, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

function renderModelForm(options: {
  readonly connectionKind?: ProviderKind;
  readonly initial?: ModelDraft;
}): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      null,
      createElement(ModelForm, {
        ...(options.connectionKind === undefined
          ? {}
          : { connectionKind: options.connectionKind }),
        ...(options.initial === undefined ? {} : { initial: options.initial }),
        busy: false,
        submitLabel: 'Save model',
        onSubmit: () => undefined,
        onCancel: () => undefined,
      }),
    ),
  );
}

function effortButtons(html: string): ReadonlyArray<{ label: string; pressed: string }> {
  return [...html.matchAll(/<button[^>]*aria-pressed="([^"]*)"[^>]*>([^<]*)<\/button>/g)].map(
    (match) => ({
      pressed: match[1] ?? '',
      label: match[2] ?? '',
    }),
  );
}

describe('custom model reasoning levels state', () => {
  it('toggles effort levels on and off while keeping canonical REASONING_EFFORT_ORDER', () => {
    const start: readonly ReasoningEffort[] = ['high', 'low'];
    const added = toggleReasoningEffort(start, 'minimal');
    expect(added).toEqual(['minimal', 'low', 'high']);
    expect(start).toEqual(['high', 'low']);

    const addedMax = toggleReasoningEffort(added, 'max');
    expect(addedMax).toEqual(['minimal', 'low', 'high', 'max']);

    const addedOff = toggleReasoningEffort(addedMax, 'off');
    expect(addedOff).toEqual(['off', 'minimal', 'low', 'high', 'max']);

    const removed = toggleReasoningEffort(addedOff, 'low');
    expect(removed).toEqual(['off', 'minimal', 'high', 'max']);
  });

  it('includes canonicalized reasoningEfforts when reasoning is enabled and clears to [] when disabled', () => {
    const enabledDraft: ModelDraft = {
      ...EMPTY_MODEL_DRAFT,
      upstreamModelId: ' custom-think ',
      label: ' Custom Think ',
      contextWindow: '200000',
      reasoning: true,
      reasoningEfforts: ['max', 'low', 'xhigh', 'low'],
    };

    expect(toCreateModelBody(enabledDraft)).toEqual({
      upstreamModelId: 'custom-think',
      label: 'Custom Think',
      contextWindow: 200_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      reasoningEfforts: ['low', 'xhigh', 'max'],
    });
    expect(toUpdateModelBody(enabledDraft).reasoningEfforts).toEqual(['low', 'xhigh', 'max']);

    const disabledDraft: ModelDraft = {
      ...enabledDraft,
      reasoning: false,
    };
    expect(toCreateModelBody(disabledDraft).reasoningEfforts).toEqual([]);
    expect(toUpdateModelBody(disabledDraft).reasoningEfforts).toEqual([]);
  });

  it('hydrates reasoningEfforts from ProviderModel and defaults missing values to []', () => {
    expect(
      modelDraftFrom({
        ...BASE_MODEL,
        reasoningEfforts: ['high', 'minimal', 'high'],
      }).reasoningEfforts,
    ).toEqual(['minimal', 'high']);

    expect(modelDraftFrom(BASE_MODEL).reasoningEfforts).toEqual([]);
  });
});

describe('ModelForm custom reasoning effort selector', () => {
  it('renders all 7 effort toggle buttons in canonical order for custom models with reasoning enabled', () => {
    const html = renderModelForm({
      connectionKind: 'custom',
      initial: {
        ...EMPTY_MODEL_DRAFT,
        reasoning: true,
        reasoningEfforts: ['low', 'xhigh'],
      },
    });

    expect(html).toContain('Supported reasoning levels');
    expect(html).toContain('role="group"');
    const buttons = effortButtons(html);
    expect(buttons).toEqual(
      REASONING_EFFORT_ORDER.map((effort) => ({
        label: EXPECTED_LABELS[effort],
        pressed: effort === 'low' || effort === 'xhigh' ? 'true' : 'false',
      })),
    );
  });

  it('hides the effort selector when reasoning is disabled on a custom model', () => {
    const html = renderModelForm({
      connectionKind: 'custom',
      initial: {
        ...EMPTY_MODEL_DRAFT,
        reasoning: false,
        reasoningEfforts: ['low', 'high'],
      },
    });

    expect(html).not.toContain('Supported reasoning levels');
    expect(effortButtons(html)).toEqual([]);
  });

  it('hides the effort selector for non-custom or unspecified connection kinds', () => {
    for (const connectionKind of ['openrouter', 'openai', undefined] as const) {
      const html = renderModelForm({
        ...(connectionKind === undefined ? {} : { connectionKind }),
        initial: {
          ...EMPTY_MODEL_DRAFT,
          reasoning: true,
          reasoningEfforts: ['medium'],
        },
      });
      expect(html).not.toContain('Supported reasoning levels');
      expect(effortButtons(html)).toEqual([]);
    }
  });
});
