import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';

import { reportIdentity, type EvalSuiteReport } from './report.js';

/**
 * A baseline file holds one report for each suite, model and setting, so one
 * path serves a run over several models or suites.
 */

const UsageSummarySchema = z.object({
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheHitRate: z.number().nullable(),
  totalLatencyMs: z.number(),
  p50LatencyMs: z.number(),
  maxLatencyMs: z.number(),
  estimatedCostUsd: z.number().nullable(),
});

const SuiteReportSchema = z.object({
  schemaVersion: z.literal(1),
  suite: z.string(),
  model: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  passedCases: z.number(),
  totalCases: z.number(),
  passRate: z.number(),
  usage: UsageSummarySchema,
  cases: z.array(
    z.object({
      id: z.string(),
      category: z.string(),
      passed: z.boolean(),
      score: z.number(),
      checks: z.array(z.object({ label: z.string(), passed: z.boolean(), detail: z.string() })),
      usage: UsageSummarySchema,
      error: z.string().optional(),
      notes: z.array(z.string()).optional(),
    }),
  ),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

const BaselineFileSchema = z.object({
  kind: z.literal('crewaid-eval-baseline'),
  schemaVersion: z.literal(1),
  reports: z.array(SuiteReportSchema),
});

/** Every report in a baseline file, or null when the file does not exist yet. */
export function readBaselines(filePath: string): readonly EvalSuiteReport[] | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${filePath} is not an eval baseline: it is not valid JSON.`);
  }
  const file = BaselineFileSchema.safeParse(value);
  if (!file.success) {
    throw new Error(
      `${filePath} is not an eval baseline. Record one with --baseline <file> --update-baseline.`,
    );
  }
  return file.data.reports;
}

/** Records `report`, replacing the one it supersedes and keeping the rest. */
export function saveBaseline(filePath: string, report: EvalSuiteReport): void {
  const others = (readBaselines(filePath) ?? []).filter(
    (other) => reportIdentity(other) !== reportIdentity(report),
  );
  const file = { kind: 'crewaid-eval-baseline', schemaVersion: 1, reports: [...others, report] };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
}
