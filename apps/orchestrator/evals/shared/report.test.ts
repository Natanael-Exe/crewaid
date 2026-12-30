import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  aggregateUsage,
  buildSuiteReport,
  compareWithBaseline,
  readBaselineReport,
  renderMarkdownReport,
  writeEvalReport,
  type EvalCaseResult,
} from './report.js';

function makeCase(
  id: string,
  passed: boolean,
  latencyMs: number,
  costUsd: number | null = 0.001,
): EvalCaseResult {
  return {
    id,
    category: 'unit',
    passed,
    score: passed ? 1 : 0,
    checks: [{ label: 'primary', passed, detail: passed ? 'ok' : 'mismatch' }],
    usage: aggregateUsage([
      {
        inputTokens: 1_000,
        outputTokens: 200,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        latencyMs,
        estimatedCostUsd: costUsd,
      },
    ]),
  };
}

describe('evals/shared/report', () => {
  it('aggregates tokens, cache hit rate, median/max latency, and cost', () => {
    const summary = aggregateUsage([
      {
        inputTokens: 1_000,
        outputTokens: 100,
        cachedInputTokens: 500,
        cacheCreationTokens: 200,
        latencyMs: 300,
        estimatedCostUsd: 0.002,
      },
      {
        inputTokens: 1_000,
        outputTokens: 300,
        cachedInputTokens: 250,
        cacheCreationTokens: 0,
        latencyMs: 900,
        estimatedCostUsd: 0.004,
      },
      {
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        cacheCreationTokens: null,
        latencyMs: 500,
        estimatedCostUsd: null,
      },
    ]);

    expect(summary.calls).toBe(3);
    expect(summary.inputTokens).toBe(2_000);
    expect(summary.outputTokens).toBe(400);
    expect(summary.cachedInputTokens).toBe(750);
    expect(summary.cacheCreationTokens).toBe(200);
    expect(summary.cacheHitRate).toBe(0.375);
    expect(summary.totalLatencyMs).toBe(1_700);
    expect(summary.p50LatencyMs).toBe(500);
    expect(summary.maxLatencyMs).toBe(900);
    expect(summary.estimatedCostUsd).toBe(0.006);
  });

  it('flags pass-rate drops, case regressions, latency drift, and cost drift', () => {
    const baseline = buildSuiteReport({
      suite: 'memory-dream',
      model: 'anthropic:claude-haiku-4-5',
      cases: [makeCase('a', true, 400, 0.001), makeCase('b', true, 400, 0.001)],
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
    });

    const regressed = buildSuiteReport({
      suite: 'memory-dream',
      model: 'anthropic:claude-haiku-4-5',
      cases: [makeCase('a', true, 1_200, 0.004), makeCase('b', false, 1_200, 0.004)],
      startedAt: '2026-01-02T00:00:00.000Z',
      finishedAt: '2026-01-02T00:00:02.000Z',
    });

    const diff = compareWithBaseline(regressed, baseline, {
      maxPassRateDrop: 0,
      maxLatencyMultiplier: 2.0,
      maxCostMultiplier: 2.0,
    });

    expect(diff.ok).toBe(false);
    expect(diff.regressedCaseIds).toEqual(['b']);
    expect(diff.violations.map((v) => v.kind)).toEqual([
      'pass-rate-drop',
      'case-regression',
      'latency-drift',
      'cost-drift',
    ]);
  });

  it('writes JSON + Markdown reports and baseline snapshots cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crewaid-eval-report-'));
    try {
      const report = buildSuiteReport({
        suite: 'proactive-gate',
        model: 'openai:gpt-5-mini',
        cases: [makeCase('quiet', true, 250), makeCase('blocked', false, 310)],
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:00:01.000Z',
      });
      const baselinePath = join(dir, 'baselines', 'proactive.json');
      const written = writeEvalReport(report, {
        dir,
        baselinePath,
        updateBaseline: true,
      });

      const reloaded = readBaselineReport(written.jsonPath);
      expect(reloaded.suite).toBe('proactive-gate');
      expect(reloaded.passedCases).toBe(1);

      const md = readFileSync(written.markdownPath, 'utf8');
      expect(md).toContain('# Eval Report: proactive-gate');
      expect(md).toContain('## Failures');
      expect(md).toContain('### `blocked`');
      expect(renderMarkdownReport(report)).toBe(md);

      const baselineReloaded = readBaselineReport(baselinePath);
      expect(baselineReloaded.model).toBe('openai:gpt-5-mini');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
