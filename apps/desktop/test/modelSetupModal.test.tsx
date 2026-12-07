import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderConnectionWithModels } from '@crewaid/shared';
import { ModelSetupBody } from '../src/renderer/settings/ModelSetupModal';
import {
  initialModelSetupDraft,
  selectModelSetupProvider,
  type ModelSetupDraft,
} from '../src/renderer/settings/modelSetupState';

function renderBody(overrides: {
  draft?: ModelSetupDraft;
  existingConnection?: ProviderConnectionWithModels | null;
  busy?: boolean;
  problem?: string | null;
} = {}): string {
  return renderToStaticMarkup(
    createElement(ModelSetupBody, {
      draft: overrides.draft ?? initialModelSetupDraft([]),
      existingConnection: overrides.existingConnection ?? null,
      busy: overrides.busy ?? false,
      problem: overrides.problem ?? null,
      onChange: vi.fn(),
      onSubmit: vi.fn(),
      onDismiss: vi.fn(),
      onOpenSettings: vi.fn(),
    }),
  );
}

describe('ModelSetupBody', () => {
  it('renders providers, OpenAI presets, password key input, and footer actions', () => {
    const html = renderBody();
    expect(html).toContain('OpenAI');
    expect(html).toContain('Anthropic');
    expect(html).toContain('OpenRouter');
    expect(html).toContain('Custom (OpenAI-compatible)');
    expect(html).toContain('GPT-6.1 Terra');
    expect(html).toContain('GPT-6.2 Sol');
    expect(html).toContain('Custom model');
    expect(html).toContain('type="password"');
    expect(html).toContain('Set up later');
    expect(html).toContain('Manage in Settings');
    expect(html).toContain('Save &amp; start chatting');
    expect(html).not.toContain('data-anthropic-credits-hint');
  });

  it('renders all 9 OpenRouter starter presets plus Custom model', () => {
    const draft = selectModelSetupProvider(initialModelSetupDraft([]), 'openrouter');
    const html = renderBody({ draft });
    for (const label of [
      'GPT-6.1 Terra',
      'Claude Sonnet 5.5',
      'Claude Haiku 5.5',
      'DeepSeek V4.1 Flash 1017',
      'MiniMax M3.1 Flash',
      'Kimi K3.1 Pro',
      'GLM 5.3 Flash',
      'GLM 5.4',
      'Gemini 4 Hydrogen',
      'Custom model',
    ]) {
      expect(html).toContain(label);
    }
  });

  it('shows the Anthropic API credits hint only when Anthropic is selected', () => {
    const draft = selectModelSetupProvider(initialModelSetupDraft([]), 'anthropic');
    const html = renderBody({ draft });
    expect(html).toContain('data-anthropic-credits-hint');
    expect(html).toContain('Claude Sonnet 5.5');
    expect(html).toContain('Claude Haiku 5.5');
    expect(html).toContain('Claude Opus 5.5');
  });

  it('shows the existing-key hint when a built-in connection already has a credential stored', () => {
    const existing: ProviderConnectionWithModels = {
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
    };
    const html = renderBody({ existingConnection: existing });
    expect(html).toContain('An API key is already saved for OpenAI.');
    // D-083 write-only: never pre-fills or renders masked dots in the key input
    expect(html).toContain('id="model-setup-api-key"');
    expect(html).toContain('value=""');
    expect(html).not.toContain('••••');
  });

  it('exposes selection state to assistive technologies with role=group and aria-pressed', () => {
    const html = renderBody();
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-labelledby="model-setup-provider-heading"');
    expect(html).toContain('aria-labelledby="model-setup-model-heading"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
  });

  it('disables inputs and marks the form busy while saving', () => {
    const draft = selectModelSetupProvider(initialModelSetupDraft([]), 'custom');
    const html = renderBody({ draft, busy: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('Saving…');
    expect(html).toMatch(/id="model-setup-api-key"[^>]*disabled/);
    expect(html).toMatch(/id="model-setup-endpoint"[^>]*disabled/);
    expect(html).toMatch(/id="model-setup-custom-id"[^>]*disabled/);
  });

  it('renders Base URL and custom model inputs when Custom provider is selected', () => {
    const draft = selectModelSetupProvider(initialModelSetupDraft([]), 'custom');
    const html = renderBody({ draft });
    expect(html).toContain('Base URL');
    expect(html).toContain('Provider model id');
    expect(html).toContain('Display label (optional)');
    expect(html).toContain('Context window (optional)');
  });

  it('renders an alert banner when problem is present', () => {
    const html = renderBody({ problem: 'Paste the API key first.' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('Paste the API key first.');
  });
});
