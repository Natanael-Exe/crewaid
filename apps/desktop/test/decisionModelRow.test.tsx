import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import {
  DECISION_CUSTOM,
  DECISION_OFF,
  DECISION_PRESET_JEV_1_16,
  DECISION_PRESET_JEV_LATEST,
  DecisionModelRow,
  decisionChoiceFromSlug,
  decisionKeyState,
  isValidDecisionSlug,
  savedDecisionModel,
} from '../src/renderer/settings/DecisionModelRow';

describe('DecisionModelRow helpers', () => {
  it('maps saved decisionModel slugs to dropdown choices', () => {
    expect(decisionChoiceFromSlug(null)).toBe(DECISION_OFF);
    expect(decisionChoiceFromSlug('')).toBe(DECISION_OFF);
    expect(decisionChoiceFromSlug('typesafe/jev-1.16')).toBe(DECISION_PRESET_JEV_1_16);
    expect(decisionChoiceFromSlug('~typesafe/jev-latest')).toBe(DECISION_PRESET_JEV_LATEST);
    expect(decisionChoiceFromSlug('acme/custom-decider')).toBe(DECISION_CUSTOM);
  });

  it('validates OpenRouter decision model slugs including leading tilde', () => {
    expect(isValidDecisionSlug('typesafe/jev-1.16')).toBe(true);
    expect(isValidDecisionSlug('~typesafe/jev-latest')).toBe(true);
    expect(isValidDecisionSlug('bad slug')).toBe(false);
    expect(isValidDecisionSlug('')).toBe(false);
  });

  it('keeps a saved Off over an older status, and uses the status before settings load', () => {
    const status = {
      mode: 'selfhosted' as const,
      enabled: true,
      model: 'typesafe/jev-1.16',
      hasOwnKey: true,
      hasOpenRouterConnection: false,
    };
    expect(savedDecisionModel({ decisionModel: null }, status)).toBeNull();
    expect(savedDecisionModel({ decisionModel: 'acme/decider' }, status)).toBe('acme/decider');
    expect(savedDecisionModel(null, status)).toBe('typesafe/jev-1.16');
    expect(savedDecisionModel(null, null)).toBeNull();
  });

  it('reports key readiness cleanly', () => {
    expect(
      decisionKeyState({
        mode: 'selfhosted',
        enabled: true,
        model: 'typesafe/jev-1.16',
        hasOwnKey: true,
        hasOpenRouterConnection: true,
      }),
    ).toBe('dedicated');
    expect(
      decisionKeyState({
        mode: 'selfhosted',
        enabled: true,
        model: 'typesafe/jev-1.16',
        hasOwnKey: false,
        hasOpenRouterConnection: true,
      }),
    ).toBe('connection');
    expect(
      decisionKeyState({
        mode: 'selfhosted',
        enabled: false,
        model: 'typesafe/jev-1.16',
        hasOwnKey: false,
        hasOpenRouterConnection: false,
      }),
    ).toBe('missing');
  });
});

describe('DecisionModelRow rendering', () => {
  it('renders nothing on cloud builds or hosted mode', () => {
    const cloudHtml = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <DecisionModelRow edition="cloud" />
      </I18nProvider>,
    );
    expect(cloudHtml).toBe('');

    const hostedHtml = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <DecisionModelRow
          edition="selfhosted"
          initialStatus={{
            mode: 'hosted',
            enabled: true,
            model: 'typesafe/jev-1.16',
            hasOwnKey: false,
            hasOpenRouterConnection: false,
          }}
        />
      </I18nProvider>,
    );
    expect(hostedHtml).toBe('');
  });

  it('renders model selector on self-hosted and hides the API key row while Off', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <DecisionModelRow
          edition="selfhosted"
          initialStatus={{
            mode: 'selfhosted',
            enabled: false,
            model: null,
            hasOwnKey: false,
            hasOpenRouterConnection: false,
          }}
        />
      </I18nProvider>,
    );
    expect(html).toContain('Decision model');
    expect(html).toContain('Off');
    expect(html).not.toContain('Decision model API key');
  });

  it('shows automatic OpenRouter connection reuse, dedicated key status, or missing key input', () => {
    const connHtml = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <DecisionModelRow
          edition="selfhosted"
          initialStatus={{
            mode: 'selfhosted',
            enabled: true,
            model: 'typesafe/jev-1.16',
            hasOwnKey: false,
            hasOpenRouterConnection: true,
          }}
        />
      </I18nProvider>,
    );
    expect(connHtml).toContain('typesafe/jev-1.16');
    expect(connHtml).toContain('Using your OpenRouter connection key automatically.');
    expect(connHtml).toContain('Use dedicated key');

    const dedicatedHtml = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <DecisionModelRow
          edition="selfhosted"
          initialStatus={{
            mode: 'selfhosted',
            enabled: true,
            model: 'typesafe/jev-1.16',
            hasOwnKey: true,
            hasOpenRouterConnection: false,
          }}
        />
      </I18nProvider>,
    );
    expect(dedicatedHtml).toContain('Using a dedicated OpenRouter key for decisions.');
    expect(dedicatedHtml).toContain('Remove key');

    const missingHtml = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <DecisionModelRow
          edition="selfhosted"
          initialStatus={{
            mode: 'selfhosted',
            enabled: false,
            model: 'typesafe/jev-1.16',
            hasOwnKey: false,
            hasOpenRouterConnection: false,
          }}
        />
      </I18nProvider>,
    );
    expect(missingHtml).toContain(
      'Add an OpenRouter API key here or connect OpenRouter under Models to activate.',
    );
    expect(missingHtml).toContain('type="password"');
    expect(missingHtml).toContain('Save key');
  });
});
