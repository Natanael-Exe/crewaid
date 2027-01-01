import { readBaselines, saveBaseline } from './baseline.js';
import type { EvalCommand, EvalFlags } from './flags.js';
import {
  isLiveEvalEnabled,
  parseEvalModels,
  skipLiveBanner,
  type EvalModelSpec,
  type EvalTelemetryCollector,
} from './model-env.js';
import {
  buildSuiteReport,
  compareWithBaseline,
  renderMarkdownReport,
  reportIdentity,
  writeEvalReport,
  type EvalCaseResult,
  type EvalSuiteReport,
} from './report.js';

type CaseFilter = (caseId: string) => boolean;

/** One suite the live CLI can run against a model. */
export interface LiveSuite {
  /** The name its reports and baselines are filed under. */
  readonly name: string;
  readonly caseIds: readonly string[];
  readonly run: (spec: EvalModelSpec, selected: CaseFilter) => Promise<EvalCaseResult[]>;
}

/** Runs the selected cases one by one. A case that throws is an error result, not the end. */
export async function runCases<C extends { readonly id: string; readonly category: string }>(
  cases: readonly C[],
  selected: CaseFilter,
  telemetry: EvalTelemetryCollector,
  run: (evalCase: C) => Promise<EvalCaseResult>,
): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = [];
  for (const evalCase of cases) {
    if (!selected(evalCase.id)) continue;
    telemetry.reset();
    try {
      results.push(await run(evalCase));
    } catch (error) {
      results.push({
        id: evalCase.id,
        category: evalCase.category,
        passed: false,
        score: 0,
        checks: [],
        usage: telemetry.summarize(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

/** What a run's reports are filed under, before the run has happened. */
function plannedReport(suite: LiveSuite, spec: EvalModelSpec) {
  return {
    suite: suite.name,
    model: spec.key,
    ...(spec.reasoningEffort === undefined
      ? {}
      : { metadata: { reasoningEffort: spec.reasoningEffort } }),
  };
}

/**
 * Runs every suite against every model, writes the reports, and returns the exit
 * code: 1 when a case errored, when a baseline comparison found drift, or, with
 * no baseline to judge by, when any case failed.
 *
 * Everything that can be wrong with the request is checked before the first
 * model call, so a mistyped path or filter never costs a run.
 */
export async function runLiveSuites(input: {
  readonly suites: readonly LiveSuite[];
  readonly models: readonly EvalModelSpec[];
  readonly flags: EvalFlags;
  readonly write: (text: string) => void;
}): Promise<number> {
  const { models, flags, write } = input;
  const only = flags.only?.toLowerCase();
  const selected: CaseFilter = (id) => only === undefined || id.toLowerCase().includes(only);
  const suites = input.suites.filter((suite) => suite.caseIds.some(selected));
  if (suites.length === 0) {
    throw new Error(
      `--only "${flags.only ?? ''}" matches no case in ${input.suites.map((s) => s.name).join(', ')}.`,
    );
  }

  const { baselinePath } = flags;
  const baselines = new Map<string, EvalSuiteReport>();
  if (baselinePath !== undefined) {
    const recorded = readBaselines(baselinePath);
    if (!flags.updateBaseline) {
      if (recorded === null) {
        throw new Error(
          `Baseline ${baselinePath} does not exist. Record it first with --update-baseline.`,
        );
      }
      for (const report of recorded) baselines.set(reportIdentity(report), report);
      for (const suite of suites) {
        for (const spec of models) {
          const identity = reportIdentity(plannedReport(suite, spec));
          if (!baselines.has(identity)) {
            throw new Error(
              `Baseline ${baselinePath} has no entry for ${identity}. It has: ${[...baselines.keys()].join('; ')}.`,
            );
          }
        }
      }
    }
  }

  let exitCode = 0;
  for (const suite of suites) {
    for (const spec of models) {
      const startedAt = new Date().toISOString();
      const cases = await suite.run(spec, selected);
      const report = buildSuiteReport({
        ...plannedReport(suite, spec),
        cases,
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      const baseline = baselines.get(reportIdentity(report));
      const comparison = baseline === undefined ? undefined : compareWithBaseline(report, baseline);

      const written = writeEvalReport(report, { dir: flags.reportDir, comparison });
      write(`${renderMarkdownReport(report, comparison)}\n`);
      write(`Report written: ${written.markdownPath}\n`);

      const errored = cases.filter((c) => c.error !== undefined).length;
      if (errored > 0) exitCode = 1;
      if (baselinePath !== undefined && flags.updateBaseline) {
        if (errored > 0) {
          write(`Baseline not updated: ${String(errored)} case(s) did not finish.\n`);
        } else {
          saveBaseline(baselinePath, report);
          write(`Baseline recorded: ${baselinePath}\n`);
        }
      } else if (
        comparison === undefined ? report.passedCases < report.totalCases : !comparison.ok
      ) {
        exitCode = 1;
      }
    }
  }
  return exitCode;
}

/** Runs suites against the configured models, or explains how to when live runs are off. */
export async function runLiveCommand(
  command: EvalCommand,
  suites: readonly LiveSuite[],
  flags: EvalFlags,
): Promise<number> {
  const write = (text: string) => void process.stdout.write(text);
  if (!isLiveEvalEnabled()) {
    const hint = command === 'all' ? 'pnpm eval all' : `pnpm eval:${command}`;
    write(`${skipLiveBanner(command, hint)}\n`);
    return 0;
  }
  return runLiveSuites({ suites, models: parseEvalModels(), flags, write });
}
