import { describe, expect, it } from 'vitest';

import { reasoningChatOptions } from '../../src/models/reasoning-policy.js';
import { askModelText } from '../../src/models/text-call.js';
import { asResolvedTextModel, EvalTelemetryCollector, parseEvalModels } from './model-env.js';
import { ReplyCapture } from './reply-capture.js';
import { scriptedModel } from './scripted-model.js';

const ENV = { EVAL_MODELS: 'anthropic:claude-haiku-4-5', EVAL_API_KEY_ANTHROPIC: 'test-key' };

function resolvedFrom(env: NodeJS.ProcessEnv) {
  const spec = parseEvalModels(env)[0];
  if (spec === undefined) throw new Error('Expected one model.');
  return asResolvedTextModel(spec);
}

describe('evals/shared/model-env', () => {
  it('applies EVAL_REASONING_EFFORT over the effort a service asks for itself', () => {
    const model = resolvedFrom({ ...ENV, EVAL_REASONING_EFFORT: 'high' });
    const options = reasoningChatOptions(model, 'utility', 'low', { overrideSource: 'internal' });
    expect(options.reasoning?.level).toBe('high');
    expect(reasoningChatOptions(model, 'standard').reasoning?.level).toBe('high');
  });

  it('keeps the production effort for each call when none is set', () => {
    const model = resolvedFrom(ENV);
    expect(reasoningChatOptions(model, 'utility')).toEqual({});
    expect(
      reasoningChatOptions(model, 'utility', 'low', { overrideSource: 'internal' }).reasoning
        ?.level,
    ).toBe('low');
    expect(reasoningChatOptions(model, 'standard').reasoning?.level).toBe('medium');
  });

  it('prices a call whose service reports tokens but no cost', () => {
    const telemetry = new EvalTelemetryCollector();
    const event = {
      schemaVersion: 1,
      event: 'ai.model-call',
      outcome: 'success',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      inputTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      usageUnknown: false,
      latencyMs: 10,
      estimatedCostUsd: null,
    } as const;
    telemetry.record(event);
    expect(telemetry.summarize().estimatedCostUsd).toBeGreaterThan(0);

    telemetry.reset();
    telemetry.record({ ...event, model: 'not-in-the-price-table' });
    expect(telemetry.summarize().estimatedCostUsd).toBeNull();
  });
});

describe('evals/shared/reply-capture', () => {
  it('keeps the raw text of a finished reply', async () => {
    const capture = new ReplyCapture();
    const { spec } = scriptedModel([{ messages: ['not ', 'json'] }]);
    const model = asResolvedTextModel(capture.watch(spec));
    await askModelText(model, { system: 's', prompt: 'p' });
    expect(capture.reply()).toBe('not json');
    capture.reset();
    expect(capture.reply()).toBeNull();
  });

  it('has no reply when the provider failed part-way', async () => {
    const capture = new ReplyCapture();
    const { spec } = scriptedModel([{ messages: ['{"decision":'], error: 'overloaded' }]);
    const model = asResolvedTextModel(capture.watch(spec));
    await expect(askModelText(model, { system: 's', prompt: 'p' })).rejects.toThrow('overloaded');
    expect(capture.reply()).toBeNull();
  });
});
