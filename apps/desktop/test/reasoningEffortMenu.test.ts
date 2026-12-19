import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@heroui/react';
import type { ModelOption, ReasoningEffort } from '@crewaid/shared';
import { ApiClient, type FetchLike } from '../src/renderer/api';
import { ReasoningEffortMenu } from '../src/renderer/components/composer/ReasoningEffortMenu';
import {
  AUTO_REASONING_KEY,
  DEFAULT_REASONING_EFFORTS,
  parseReasoningEffortKey,
  persistReasoningEffort,
  reasoningEffortMenuItems,
  reasoningOptionsForModel,
  saveBotReasoningEffort,
} from '../src/renderer/components/composer/reasoningEffortState';

const BOT_ID = 'clx1a2b3c4d5e6f7g8h9i0j1';
const USER_ID = 'clx9z8y7x6w5v4u3t2s1r0q9';
const CONN_ID = 'clx2conn0000000000000001';

const BOT_ROW = {
  id: BOT_ID,
  userId: USER_ID,
  name: 'Quill',
  role: 'Writer',
  avatarColor: '#8B6F47',
  avatarShape: null,
  avatarUrl: null,
  systemPrompt: 'Write clearly.',
  modelId: 'default',
  reasoningEffort: null,
  status: 'IDLE',
  sortOrder: 0,
  pinned: false,
  hiddenFromSidebar: false,
  autoReviewRules: [],
  sandboxId: null,
  groupId: null,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

function makeModel(overrides: Partial<ModelOption> = {}): ModelOption {
  return {
    id: 'clx1model0000000000000001',
    connectionId: CONN_ID,
    connectionName: 'House Connection',
    kind: 'openrouter',
    upstreamModelId: 'anthropic/claude-sonnet-4.5',
    label: 'Claude Sonnet 4.5',
    contextWindow: 200_000,
    capabilities: { tools: true, vision: true, reasoning: true },
    available: true,
    connectionState: 'ACTIVE',
    ...overrides,
  };
}

function renderMenu(props: {
  effort: ReasoningEffort | null;
  options: readonly ReasoningEffort[];
}): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      null,
      createElement(ReasoningEffortMenu, {
        botId: BOT_ID,
        effort: props.effort,
        options: props.options,
      }),
    ),
  );
}

describe('reasoningOptionsForModel', () => {
  it('returns null when no model is resolved', () => {
    expect(reasoningOptionsForModel(null)).toBeNull();
  });

  it('returns null for crewaid models even when reasoning is enabled', () => {
    expect(
      reasoningOptionsForModel(
        makeModel({
          kind: 'crewaid',
          capabilities: { tools: true, vision: true, reasoning: true },
        }),
      ),
    ).toBeNull();
    expect(
      reasoningOptionsForModel(
        makeModel({
          kind: 'crewaid',
          capabilities: { tools: true, vision: true, reasoning: true },
          reasoningEfforts: ['low', 'medium', 'high'],
        }),
      ),
    ).toBeNull();
  });

  it('returns null when the model does not support reasoning', () => {
    for (const kind of ['openai', 'anthropic', 'openrouter', 'custom'] as const) {
      expect(
        reasoningOptionsForModel(
          makeModel({
            kind,
            capabilities: { tools: true, vision: false, reasoning: false },
            reasoningEfforts: ['low', 'high'],
          }),
        ),
      ).toBeNull();
    }
  });

  it('returns null for custom models with empty or omitted reasoningEfforts', () => {
    expect(reasoningOptionsForModel(makeModel({ kind: 'custom' }))).toBeNull();
    expect(
      reasoningOptionsForModel(makeModel({ kind: 'custom', reasoningEfforts: [] })),
    ).toBeNull();
  });

  it('returns exact reasoningEfforts when supplied for openrouter and custom models', () => {
    const openRouterEfforts: readonly ReasoningEffort[] = [
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ];
    expect(
      reasoningOptionsForModel(
        makeModel({ kind: 'openrouter', reasoningEfforts: openRouterEfforts }),
      ),
    ).toEqual(openRouterEfforts);

    const customEfforts: readonly ReasoningEffort[] = ['low', 'high'];
    expect(
      reasoningOptionsForModel(makeModel({ kind: 'custom', reasoningEfforts: customEfforts })),
    ).toEqual(customEfforts);
  });

  it('falls back to off/low/medium/high for openai, anthropic, and unwarmed openrouter models', () => {
    expect(DEFAULT_REASONING_EFFORTS).toEqual(['off', 'low', 'medium', 'high']);
    expect(reasoningOptionsForModel(makeModel({ kind: 'openai' }))).toEqual([
      'off',
      'low',
      'medium',
      'high',
    ]);
    expect(reasoningOptionsForModel(makeModel({ kind: 'anthropic' }))).toEqual([
      'off',
      'low',
      'medium',
      'high',
    ]);
    expect(reasoningOptionsForModel(makeModel({ kind: 'openrouter' }))).toEqual([
      'off',
      'low',
      'medium',
      'high',
    ]);
    expect(
      reasoningOptionsForModel(makeModel({ kind: 'openrouter', reasoningEfforts: [] })),
    ).toEqual(['off', 'low', 'medium', 'high']);
  });
});

describe('reasoning effort menu state helpers', () => {
  it('builds Auto followed by the model-specific options with shared labels', () => {
    expect(reasoningEffortMenuItems(['minimal', 'low', 'xhigh', 'max'])).toEqual([
      { key: AUTO_REASONING_KEY, effort: null, label: 'Auto' },
      { key: 'minimal', effort: 'minimal', label: 'Minimal' },
      { key: 'low', effort: 'low', label: 'Low' },
      { key: 'xhigh', effort: 'xhigh', label: 'XHigh' },
      { key: 'max', effort: 'max', label: 'Max' },
    ]);
  });

  it('parses only Auto or a currently listed option', () => {
    const options: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high'];
    expect(parseReasoningEffortKey('auto', options)).toEqual({ valid: true, value: null });
    expect(parseReasoningEffortKey('medium', options)).toEqual({ valid: true, value: 'medium' });
    expect(parseReasoningEffortKey('max', options)).toEqual({ valid: false });
    expect(parseReasoningEffortKey('ultra', options)).toEqual({ valid: false });
    expect(parseReasoningEffortKey(undefined, options)).toEqual({ valid: false });
  });
});

describe('ReasoningEffortMenu', () => {
  it('renders Auto on the trigger with the model-specific option list exposed', () => {
    const html = renderMenu({
      effort: null,
      options: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });

    expect(html).toContain('aria-label="Reasoning effort: Auto"');
    expect(html).toContain('data-reasoning-effort="auto"');
    expect(html).toContain('data-reasoning-effort-options="minimal,low,medium,high,xhigh,max"');
    expect(html).not.toContain('data-reasoning-effort-unsupported="true"');
    expect(html).toContain('>Auto<');
  });

  it('renders a saved supported effort label on the trigger', () => {
    const html = renderMenu({
      effort: 'xhigh',
      options: ['low', 'medium', 'high', 'xhigh'],
    });

    expect(html).toContain('aria-label="Reasoning effort: XHigh"');
    expect(html).toContain('data-reasoning-effort="xhigh"');
    expect(html).not.toContain('data-reasoning-effort-unsupported="true"');
    expect(html).toContain('>XHigh<');
  });

  it('recovers cleanly when the saved effort is outside the current model options', () => {
    const html = renderMenu({
      effort: 'max',
      options: ['off', 'low', 'medium', 'high'],
    });

    expect(html).toContain('aria-label="Reasoning effort: Max"');
    expect(html).toContain('data-reasoning-effort="max"');
    expect(html).toContain('data-reasoning-effort-options="off,low,medium,high"');
    expect(html).toContain('data-reasoning-effort-unsupported="true"');
    expect(html).toContain('>Max<');
  });
});

describe('reasoning effort persistence', () => {
  it('sends PATCH /bots/:id with reasoningEffort including null for Auto', async () => {
    const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    const fetchFn: FetchLike = async (input, init) => {
      const parsedBody: unknown =
        typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url: input, method: init.method, body: parsedBody });
      const nextEffort =
        parsedBody !== null && typeof parsedBody === 'object' && 'reasoningEffort' in parsedBody
          ? parsedBody.reasoningEffort
          : null;
      return new Response(JSON.stringify({ ...BOT_ROW, reasoningEffort: nextEffort }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = new ApiClient({
      credentialsProvider: async () => ({
        orchestratorToken: 'secret-token',
        orchestratorBaseUrl: 'https://orchestrator.example',
      }),
      fetchFn,
    });

    await saveBotReasoningEffort(client, BOT_ID, 'high');
    await saveBotReasoningEffort(client, BOT_ID, null);

    expect(calls).toEqual([
      {
        url: `https://orchestrator.example/api/v1/bots/${BOT_ID}`,
        method: 'PATCH',
        body: { reasoningEffort: 'high' },
      },
      {
        url: `https://orchestrator.example/api/v1/bots/${BOT_ID}`,
        method: 'PATCH',
        body: { reasoningEffort: null },
      },
    ]);
  });

  it('applies optimistically and confirms on save success', async () => {
    const updates: Array<ReasoningEffort | null> = [];
    const onSaved = vi.fn();
    const onError = vi.fn();
    const save = vi.fn(async (_botId: string, _effort: ReasoningEffort | null) => undefined);

    const saved = await persistReasoningEffort({
      botId: BOT_ID,
      previous: 'low',
      next: 'high',
      save,
      onOptimistic: (value) => updates.push(value),
      onSaved,
      onError,
    });

    expect(saved).toBe(true);
    expect(save).toHaveBeenCalledWith(BOT_ID, 'high');
    expect(updates).toEqual(['high']);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reverts optimistically applied value and reports error when save fails', async () => {
    const updates: Array<ReasoningEffort | null> = [];
    const onSaved = vi.fn();
    const onError = vi.fn();
    const save = vi.fn(async () => {
      throw new Error('Network down');
    });

    const saved = await persistReasoningEffort({
      botId: BOT_ID,
      previous: 'max',
      next: null,
      save,
      onOptimistic: (value) => updates.push(value),
      onSaved,
      onError,
    });

    expect(saved).toBe(false);
    expect(save).toHaveBeenCalledWith(BOT_ID, null);
    expect(updates).toEqual([null, 'max']);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeTruthy();
  });

  it('no-ops when the selected effort matches the current effort', async () => {
    const updates: Array<ReasoningEffort | null> = [];
    const onSaved = vi.fn();
    const save = vi.fn(async () => undefined);

    const saved = await persistReasoningEffort({
      botId: BOT_ID,
      previous: 'medium',
      next: 'medium',
      save,
      onOptimistic: (value) => updates.push(value),
      onSaved,
    });

    expect(saved).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('ignores an out-of-order rejection after a newer save succeeds', async () => {
    let rejectFirst!: (reason: unknown) => void;
    let resolveSecond!: () => void;
    const first = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    let latest = 0;
    const updates: Array<ReasoningEffort | null> = [];
    const onSaved = vi.fn();
    const onError = vi.fn();

    const firstId = ++latest;
    const firstAttempt = persistReasoningEffort({
      botId: BOT_ID,
      previous: 'low',
      next: 'high',
      save: () => first,
      onOptimistic: (value) => updates.push(value),
      onSaved,
      onError,
      isLatest: () => latest === firstId,
    });

    const secondId = ++latest;
    const secondAttempt = persistReasoningEffort({
      botId: BOT_ID,
      previous: 'high',
      next: 'medium',
      save: () => second,
      onOptimistic: (value) => updates.push(value),
      onSaved,
      onError,
      isLatest: () => latest === secondId,
    });

    resolveSecond();
    expect(await secondAttempt).toBe(true);

    rejectFirst(new Error('Stale failure'));
    expect(await firstAttempt).toBe(false);

    expect(updates).toEqual(['high', 'medium']);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores an out-of-order success after a newer save starts', async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    let latest = 0;
    const updates: Array<ReasoningEffort | null> = [];
    const onSaved = vi.fn();
    const onError = vi.fn();

    const firstId = ++latest;
    const firstAttempt = persistReasoningEffort({
      botId: BOT_ID,
      previous: 'low',
      next: 'high',
      save: () => first,
      onOptimistic: (value) => updates.push(value),
      onSaved,
      onError,
      isLatest: () => latest === firstId,
    });

    const secondId = ++latest;
    const secondAttempt = persistReasoningEffort({
      botId: BOT_ID,
      previous: 'high',
      next: 'medium',
      save: () => second,
      onOptimistic: (value) => updates.push(value),
      onSaved,
      onError,
      isLatest: () => latest === secondId,
    });

    resolveFirst();
    expect(await firstAttempt).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();

    resolveSecond();
    expect(await secondAttempt).toBe(true);
    expect(updates).toEqual(['high', 'medium']);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
