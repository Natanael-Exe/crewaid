import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Structured reporting, usage/cost aggregation, and baseline drift comparison
 * for Phase 1 Crewaid evals.
 */

export interface UsageSample {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly latencyMs: number;
  readonly estimatedCostUsd: number | null;
}

export interface UsageSummary {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  /** Fraction of input tokens served from prompt cache (0..1), or null when inputTokens is 0. */
  readonly cacheHitRate: number | null;
  readonly totalLatencyMs: number;
  readonly p50LatencyMs: number;
  readonly maxLatencyMs: number;
  /** Sum of known call costs, or null when no call reported a cost estimate. */
  readonly estimatedCostUsd: number | null;
}

export interface EvalCheckResult {
  readonly label: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface EvalCaseResult {
  readonly id: string;
  readonly category: string;
  readonly passed: boolean;
  readonly score: number;
  readonly checks: readonly EvalCheckResult[];
  readonly usage: UsageSummary;
  readonly error?: string | undefined;
  readonly notes?: readonly string[] | undefined;
}

export interface EvalSuiteReport {
  readonly schemaVersion: 1;
  readonly suite: string;
  readonly model: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly passedCases: number;
  readonly totalCases: number;
  readonly passRate: number;
  readonly usage: UsageSummary;
  readonly cases: readonly EvalCaseResult[];
  readonly metadata?: Readonly<Record<string, string | number | boolean>> | undefined;
}

export interface BaselineDriftOptions {
  /** Maximum allowed pass-rate drop (0..1). Defaults to 0 (no regressions allowed). */
  readonly maxPassRateDrop?: number | undefined;
  /** Maximum allowed ratio of current/baseline p50 latency before flagging drift. */
  readonly maxLatencyMultiplier?: number | undefined;
  /** Maximum allowed ratio of current/baseline estimated cost before flagging drift. */
  readonly maxCostMultiplier?: number | undefined;
}

export interface BaselineDriftViolation {
  readonly kind: 'pass-rate-drop' | 'case-regression' | 'latency-drift' | 'cost-drift';
  readonly message: string;
}

export interface BaselineComparison {
  readonly baselineModel: string;
  readonly passRateDelta: number;
  readonly regressedCaseIds: readonly string[];
  readonly improvedCaseIds: readonly string[];
  readonly latencyRatio: number | null;
  readonly costRatio: number | null;
  readonly violations: readonly BaselineDriftViolation[];
  readonly ok: boolean;
}

export const EMPTY_USAGE_SUMMARY: UsageSummary = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  cacheHitRate: null,
  totalLatencyMs: 0,
  p50LatencyMs: 0,
  maxLatencyMs: 0,
  estimatedCostUsd: null,
};

function percentile50(sortedValues: readonly number[]): number {
  if (sortedValues.length === 0) return 0;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return sortedValues[mid] ?? 0;
  }
  const low = sortedValues[mid - 1] ?? 0;
  const high = sortedValues[mid] ?? 0;
  return Math.round((low + high) / 2);
}

/** Aggregates per-call telemetry samples into suite/case usage totals. */
export function aggregateUsage(samples: readonly UsageSample[]): UsageSummary {
  if (samples.length === 0) return EMPTY_USAGE_SUMMARY;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let totalLatencyMs = 0;
  let maxLatencyMs = 0;
  let costSum = 0;
  let knownCosts = 0;
  const latencies: number[] = [];

  for (const sample of samples) {
    if (sample.inputTokens !== null) inputTokens += sample.inputTokens;
    if (sample.outputTokens !== null) outputTokens += sample.outputTokens;
    if (sample.cachedInputTokens !== null) cachedInputTokens += sample.cachedInputTokens;
    if (sample.cacheCreationTokens !== null) cacheCreationTokens += sample.cacheCreationTokens;

    const lat = Math.max(0, Math.round(sample.latencyMs));
    latencies.push(lat);
    totalLatencyMs += lat;
    if (lat > maxLatencyMs) maxLatencyMs = lat;

    if (sample.estimatedCostUsd !== null && Number.isFinite(sample.estimatedCostUsd)) {
      costSum += sample.estimatedCostUsd;
      knownCosts += 1;
    }
  }

  latencies.sort((a, b) => a - b);
  const cacheHitRate =
    inputTokens > 0 ? Math.min(1, Number((cachedInputTokens / inputTokens).toFixed(4))) : null;

  return {
    calls: samples.length,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    cacheHitRate,
    totalLatencyMs,
    p50LatencyMs: percentile50(latencies),
    maxLatencyMs,
    estimatedCostUsd: knownCosts > 0 ? Number(costSum.toFixed(6)) : null,
  };
}

/** Combines multiple already-aggregated `UsageSummary` records (e.g. across cases). */
export function mergeUsageSummaries(summaries: readonly UsageSummary[]): UsageSummary {
  if (summaries.length === 0) return EMPTY_USAGE_SUMMARY;
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let totalLatencyMs = 0;
  let maxLatencyMs = 0;
  let costSum = 0;
  let knownCosts = 0;
  const caseLatencies: number[] = [];

  for (const item of summaries) {
    calls += item.calls;
    inputTokens += item.inputTokens;
    outputTokens += item.outputTokens;
    cachedInputTokens += item.cachedInputTokens;
    cacheCreationTokens += item.cacheCreationTokens;
    totalLatencyMs += item.totalLatencyMs;
    if (item.maxLatencyMs > maxLatencyMs) maxLatencyMs = item.maxLatencyMs;
    if (item.calls > 0) caseLatencies.push(item.p50LatencyMs);
    if (item.estimatedCostUsd !== null && Number.isFinite(item.estimatedCostUsd)) {
      costSum += item.estimatedCostUsd;
      knownCosts += 1;
    }
  }

  caseLatencies.sort((a, b) => a - b);
  const cacheHitRate =
    inputTokens > 0 ? Math.min(1, Number((cachedInputTokens / inputTokens).toFixed(4))) : null;

  return {
    calls,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    cacheHitRate,
    totalLatencyMs,
    p50LatencyMs: percentile50(caseLatencies),
    maxLatencyMs,
    estimatedCostUsd: knownCosts > 0 ? Number(costSum.toFixed(6)) : null,
  };
}

export function buildSuiteReport(input: {
  readonly suite: string;
  readonly model: string;
  readonly cases: readonly EvalCaseResult[];
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>> | undefined;
}): EvalSuiteReport {
  const passedCases = input.cases.filter((c) => c.passed).length;
  const totalCases = input.cases.length;
  const passRate = totalCases === 0 ? 1 : Number((passedCases / totalCases).toFixed(4));
  const usage = mergeUsageSummaries(input.cases.map((c) => c.usage));

  return {
    schemaVersion: 1,
    suite: input.suite,
    model: input.model,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    passedCases,
    totalCases,
    passRate,
    usage,
    cases: input.cases,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

/** Compares a fresh suite report against a recorded baseline report. */
export function compareWithBaseline(
  current: EvalSuiteReport,
  baseline: EvalSuiteReport,
  options: BaselineDriftOptions = {},
): BaselineComparison {
  const maxPassRateDrop = options.maxPassRateDrop ?? 0;
  const maxLatencyMultiplier = options.maxLatencyMultiplier ?? 2.0;
  const maxCostMultiplier = options.maxCostMultiplier ?? 2.0;

  const baseById = new Map(baseline.cases.map((c) => [c.id, c]));
  const regressedCaseIds: string[] = [];
  const improvedCaseIds: string[] = [];

  for (const item of current.cases) {
    const prev = baseById.get(item.id);
    if (prev === undefined) continue;
    if (prev.passed && !item.passed) regressedCaseIds.push(item.id);
    if (!prev.passed && item.passed) improvedCaseIds.push(item.id);
  }

  const passRateDelta = Number((current.passRate - baseline.passRate).toFixed(4));
  const latencyRatio =
    baseline.usage.p50LatencyMs > 0
      ? Number((current.usage.p50LatencyMs / baseline.usage.p50LatencyMs).toFixed(3))
      : null;
  const costRatio =
    baseline.usage.estimatedCostUsd !== null &&
    baseline.usage.estimatedCostUsd > 0 &&
    current.usage.estimatedCostUsd !== null
      ? Number((current.usage.estimatedCostUsd / baseline.usage.estimatedCostUsd).toFixed(3))
      : null;

  const violations: BaselineDriftViolation[] = [];
  if (passRateDelta < -maxPassRateDrop) {
    violations.push({
      kind: 'pass-rate-drop',
      message: `Pass rate dropped by ${(-passRateDelta * 100).toFixed(1)}pp (baseline ${(baseline.passRate * 100).toFixed(1)}% -> current ${(current.passRate * 100).toFixed(1)}%).`,
    });
  }
  for (const id of regressedCaseIds) {
    violations.push({
      kind: 'case-regression',
      message: `Case "${id}" regressed from PASS to FAIL.`,
    });
  }
  if (latencyRatio !== null && latencyRatio > maxLatencyMultiplier) {
    violations.push({
      kind: 'latency-drift',
      message: `Median latency rose ${latencyRatio.toFixed(2)}x (${String(baseline.usage.p50LatencyMs)}ms -> ${String(current.usage.p50LatencyMs)}ms, limit ${maxLatencyMultiplier.toFixed(2)}x).`,
    });
  }
  if (costRatio !== null && costRatio > maxCostMultiplier) {
    violations.push({
      kind: 'cost-drift',
      message: `Estimated cost rose ${costRatio.toFixed(2)}x ($${baseline.usage.estimatedCostUsd?.toFixed(4) ?? '0'} -> $${current.usage.estimatedCostUsd?.toFixed(4) ?? '0'}, limit ${maxCostMultiplier.toFixed(2)}x).`,
    });
  }

  return {
    baselineModel: baseline.model,
    passRateDelta,
    regressedCaseIds,
    improvedCaseIds,
    latencyRatio,
    costRatio,
    violations,
    ok: violations.length === 0,
  };
}

function formatPct(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

function formatUsd(value: number | null): string {
  return value === null ? 'n/a' : `$${value.toFixed(4)}`;
}

/** Renders a concise Markdown report suitable for terminal logs or PR comments. */
export function renderMarkdownReport(
  report: EvalSuiteReport,
  baseline?: BaselineComparison,
): string {
  const lines: string[] = [
    `# Eval Report: ${report.suite}`,
    '',
    `- **Model:** \`${report.model}\``,
    `- **Score:** ${String(report.passedCases)}/${String(report.totalCases)} (${formatPct(report.passRate)})`,
    `- **Tokens:** in=${String(report.usage.inputTokens)}, out=${String(report.usage.outputTokens)}, cached=${String(report.usage.cachedInputTokens)} (hit rate ${formatPct(report.usage.cacheHitRate)})`,
    `- **Latency:** total=${String(report.usage.totalLatencyMs)}ms, p50=${String(report.usage.p50LatencyMs)}ms, max=${String(report.usage.maxLatencyMs)}ms`,
    `- **Estimated cost:** ${formatUsd(report.usage.estimatedCostUsd)}`,
    '',
    '| Case | Category | Result | Checks | Latency (ms) |',
    '| --- | --- | --- | --- | ---: |',
  ];

  for (const item of report.cases) {
    const passedChecks = item.checks.filter((c) => c.passed).length;
    const status = item.error !== undefined ? 'ERROR' : item.passed ? 'PASS' : 'FAIL';
    lines.push(
      `| \`${item.id}\` | ${item.category} | ${status} | ${String(passedChecks)}/${String(item.checks.length)} | ${String(item.usage.totalLatencyMs)} |`,
    );
  }

  const failing = report.cases.filter((c) => !c.passed || c.error !== undefined);
  if (failing.length > 0) {
    lines.push('', '## Failures');
    for (const item of failing) {
      lines.push('', `### \`${item.id}\``);
      if (item.error !== undefined) {
        lines.push(`- **Error:** ${item.error}`);
      }
      for (const check of item.checks.filter((c) => !c.passed)) {
        lines.push(`- **${check.label}:** ${check.detail}`);
      }
    }
  }

  if (baseline !== undefined) {
    lines.push(
      '',
      '## Baseline Comparison',
      '',
      `- **Baseline model:** \`${baseline.baselineModel}\``,
      `- **Pass-rate delta:** ${(baseline.passRateDelta * 100).toFixed(1)}pp`,
      `- **Regressions:** ${baseline.regressedCaseIds.length === 0 ? 'none' : baseline.regressedCaseIds.join(', ')}`,
      `- **Improvements:** ${baseline.improvedCaseIds.length === 0 ? 'none' : baseline.improvedCaseIds.join(', ')}`,
      `- **Status:** ${baseline.ok ? 'OK' : 'DRIFT DETECTED'}`,
    );
    for (const violation of baseline.violations) {
      lines.push(`- [${violation.kind}] ${violation.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export interface WriteReportOptions {
  readonly dir?: string | undefined;
  readonly baselinePath?: string | undefined;
  readonly updateBaseline?: boolean | undefined;
  readonly comparison?: BaselineComparison | undefined;
}

export interface WrittenReportPaths {
  readonly jsonPath: string;
  readonly markdownPath: string;
  readonly latestJsonPath: string;
  readonly latestMarkdownPath: string;
  readonly baselinePath?: string | undefined;
}

function safeSlug(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'eval';
}

export function defaultArtifactsDir(cwd = process.cwd()): string {
  return join(cwd, '.artifacts', 'evals');
}

export function readBaselineReport(filePath: string): EvalSuiteReport {
  const raw = readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as EvalSuiteReport;
}

/** Writes timestamped + `latest` JSON and Markdown reports under `.artifacts/evals/`. */
export function writeEvalReport(
  report: EvalSuiteReport,
  options: WriteReportOptions = {},
): WrittenReportPaths {
  const dir = options.dir ?? defaultArtifactsDir();
  mkdirSync(dir, { recursive: true });

  const stamp = report.finishedAt.replace(/[:.]/g, '-');
  const suiteSlug = safeSlug(report.suite);
  const modelSlug = safeSlug(report.model);

  const jsonPath = join(dir, `${suiteSlug}-${modelSlug}-${stamp}.json`);
  const markdownPath = join(dir, `${suiteSlug}-${modelSlug}-${stamp}.md`);
  const latestJsonPath = join(dir, `${suiteSlug}-latest.json`);
  const latestMarkdownPath = join(dir, `${suiteSlug}-latest.md`);

  const jsonPayload = `${JSON.stringify(report, null, 2)}\n`;
  const mdPayload = renderMarkdownReport(report, options.comparison);

  writeFileSync(jsonPath, jsonPayload, 'utf8');
  writeFileSync(markdownPath, mdPayload, 'utf8');
  writeFileSync(latestJsonPath, jsonPayload, 'utf8');
  writeFileSync(latestMarkdownPath, mdPayload, 'utf8');

  let writtenBaseline: string | undefined;
  if (options.updateBaseline === true && options.baselinePath !== undefined) {
    mkdirSync(dirname(options.baselinePath), { recursive: true });
    writeFileSync(options.baselinePath, jsonPayload, 'utf8');
    writtenBaseline = options.baselinePath;
  }

  return {
    jsonPath,
    markdownPath,
    latestJsonPath,
    latestMarkdownPath,
    ...(writtenBaseline !== undefined ? { baselinePath: writtenBaseline } : {}),
  };
}
