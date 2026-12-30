import {
  asResolvedTextModel,
  EvalTelemetryCollector,
  isLiveEvalEnabled,
  parseCommonFlags,
  parseEvalModels,
  skipLiveBanner,
} from '../shared/model-env.js';
import {
  buildSuiteReport,
  compareWithBaseline,
  readBaselineReport,
  renderMarkdownReport,
  writeEvalReport,
  type EvalCaseResult,
} from '../shared/report.js';
import { PROACTIVE_EVAL_CASES } from './cases.js';
import { createEvalProactiveGate, scoreProactiveOutcome } from './score.js';

function matchesFilter(id: string, only: string | undefined): boolean {
  return only === undefined || id.toLowerCase().includes(only.toLowerCase());
}

export async function runProactiveEvalCli(argv: readonly string[]): Promise<number> {
  if (!isLiveEvalEnabled()) {
    process.stdout.write(`${skipLiveBanner('proactive', 'pnpm eval:proactive')}\n`);
    return 0;
  }

  const flags = parseCommonFlags(argv);
  const models = parseEvalModels();
  let exitCode = 0;

  for (const spec of models) {
    const startedAt = new Date().toISOString();
    const telemetry = new EvalTelemetryCollector();
    const gate = createEvalProactiveGate(asResolvedTextModel(spec), telemetry);
    const cases: EvalCaseResult[] = [];

    for (const evalCase of PROACTIVE_EVAL_CASES) {
      if (!matchesFilter(evalCase.id, flags.only)) continue;
      telemetry.reset();
      try {
        const outcome = await gate.evaluate('eval-user', evalCase.mode, evalCase.digest);
        cases.push(scoreProactiveOutcome(evalCase, outcome, telemetry.summarize()));
      } catch (error) {
        cases.push({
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

    const finishedAt = new Date().toISOString();
    const report = buildSuiteReport({
      suite: 'proactive-gate',
      model: spec.key,
      cases,
      startedAt,
      finishedAt,
    });

    const comparison =
      flags.baselinePath !== undefined && !flags.updateBaseline
        ? compareWithBaseline(report, readBaselineReport(flags.baselinePath))
        : undefined;

    const written = writeEvalReport(report, {
      dir: flags.reportDir,
      baselinePath: flags.baselinePath,
      updateBaseline: flags.updateBaseline,
      comparison,
    });

    process.stdout.write(`${renderMarkdownReport(report, comparison)}\n`);
    process.stdout.write(`Report written: ${written.markdownPath}\n`);

    if (report.passedCases < report.totalCases || (comparison !== undefined && !comparison.ok)) {
      exitCode = 1;
    }
  }

  return exitCode;
}

const isDirectEntry = process.argv[1]?.endsWith('run-proactive.ts') ?? false;
if (isDirectEntry) {
  runProactiveEvalCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    },
  );
}
