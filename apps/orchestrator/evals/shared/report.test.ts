import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  aggregateUsage,
  buildSuiteReport,
  compareWithBaseline,
  renderMarkdownReport,
  writeEvalReport,
  type EvalCaseResult,
  type EvalSuiteReport,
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

function suiteReport(cases: readonly EvalCaseResult[]): EvalSuiteReport {
  return buildSuiteReport({
    suite: 'memory-dream',
    model: 'anthropic:claude-haiku-4-5',
    cases,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
  });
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

  it('compares only the cases both runs have, so a filtered run is not a regression', () => {
    const baseline = suiteReport([makeCase('a', true, 400), makeCase('b', true, 4_000)]);
    const filtered = suiteReport([makeCase('b', true, 4_000)]);
    const diff = compareWithBaseline(filtered, baseline);
    expect(diff.ok).toBe(true);
    expect(diff.latencyRatio).toBe(1);
  });

  it('accepts a failure the baseline already had and flags one it never saw', () => {
    const baseline = suiteReport([makeCase('known', false, 400)]);
    expect(compareWithBaseline(suiteReport([makeCase('known', false, 400)]), baseline).ok).toBe(
      true,
    );
    const diff = compareWithBaseline(
      suiteReport([makeCase('known', false, 400), makeCase('added', false, 400)]),
      baseline,
    );
    expect(diff.violations.map((v) => v.kind)).toEqual(['unbaselined-failure']);
  });

  it('refuses to compare runs of a different suite, model or setting', () => {
    const baseline = suiteReport([makeCase('a', true, 400)]);
    expect(() => compareWithBaseline({ ...baseline, suite: 'memory-distill' }, baseline)).toThrow(
      /memory-distill/,
    );
    expect(() => compareWithBaseline({ ...baseline, model: 'openai:gpt-5' }, baseline)).toThrow(
      /gpt-5/,
    );
    expect(() =>
      compareWithBaseline({ ...baseline, metadata: { reasoningEffort: 'high' } }, baseline),
    ).toThrow(/reasoningEffort=high/);
  });

  it('does not report a run of no cases as a success', () => {
    expect(suiteReport([]).passRate).toBe(0);
  });

  it('writes JSON and Markdown reports, with a latest copy for each model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crewaid-eval-report-'));
    try {
      const report = suiteReport([makeCase('quiet', true, 250), makeCase('blocked', false, 310)]);
      const written = writeEvalReport(report, { dir });
      const other = writeEvalReport({ ...report, model: 'openai:gpt-5' }, { dir });

      expect(JSON.parse(readFileSync(written.jsonPath, 'utf8'))).toEqual(report);
      expect(other.latestJsonPath).not.toBe(written.latestJsonPath);

      const md = readFileSync(written.markdownPath, 'utf8');
      expect(md).toContain('# Eval Report: memory-dream');
      expect(md).toContain('## Failures');
      expect(md).toContain('### `blocked`');
      expect(renderMarkdownReport(report)).toBe(md);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
