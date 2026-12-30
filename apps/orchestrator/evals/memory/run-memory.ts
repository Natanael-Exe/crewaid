import { deltaModelExtractor } from '../../src/memory/memory-distill.service.js';
import { dreamModelJudge } from '../../src/memory/memory-dream.service.js';
import { reflectModelJudge } from '../../src/memory/memory-reflect.service.js';
import {
  asResolvedTextModel,
  EvalTelemetryCollector,
  isLiveEvalEnabled,
  parseCommonFlags,
  parseEvalModels,
  skipLiveBanner,
  type EvalModelSpec,
} from '../shared/model-env.js';
import {
  buildSuiteReport,
  compareWithBaseline,
  readBaselineReport,
  renderMarkdownReport,
  writeEvalReport,
  type EvalCaseResult,
} from '../shared/report.js';
import { DISTILL_EVAL_CASES } from './distill-cases.js';
import { scoreDistillAnswer } from './distill-score.js';
import { DREAM_EVAL_CASES } from './dream-cases.js';
import { scoreDreamAnswer } from './dream-score.js';
import { REFLECT_EVAL_CASES } from './reflect-cases.js';
import { scoreReflectAnswer } from './reflect-score.js';

type MemorySubSuite = 'all' | 'dream' | 'distill' | 'reflect';

function parseSubSuite(argv: readonly string[]): MemorySubSuite {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--suite') {
      const value = argv[i + 1];
      if (value === 'dream' || value === 'distill' || value === 'reflect' || value === 'all') {
        return value;
      }
      throw new Error(`Invalid --suite "${String(value)}". Expected all|dream|distill|reflect.`);
    }
  }
  return 'all';
}

function matchesFilter(id: string, only: string | undefined): boolean {
  return only === undefined || id.toLowerCase().includes(only.toLowerCase());
}

async function runDreamForModel(
  spec: EvalModelSpec,
  only: string | undefined,
): Promise<EvalCaseResult[]> {
  const telemetry = new EvalTelemetryCollector();
  const judge = dreamModelJudge(asResolvedTextModel(spec), telemetry);
  const results: EvalCaseResult[] = [];

  for (const evalCase of DREAM_EVAL_CASES) {
    if (!matchesFilter(evalCase.id, only)) continue;
    telemetry.reset();
    try {
      const answer = await judge(
        evalCase.rows.map((r) => ({ ref: r.ref, kind: r.kind, text: r.text })),
        AbortSignal.timeout(90_000),
      );
      results.push(scoreDreamAnswer(evalCase, answer, telemetry.summarize()));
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

async function runDistillForModel(
  spec: EvalModelSpec,
  only: string | undefined,
): Promise<EvalCaseResult[]> {
  const telemetry = new EvalTelemetryCollector();
  const extract = deltaModelExtractor(asResolvedTextModel(spec), telemetry);
  const results: EvalCaseResult[] = [];

  for (const evalCase of DISTILL_EVAL_CASES) {
    if (!matchesFilter(evalCase.id, only)) continue;
    telemetry.reset();
    try {
      const ops = await extract({
        messages: evalCase.messages,
        existingMemories: evalCase.existingMemories,
        toolNotes: evalCase.toolNotes,
      });
      results.push(scoreDistillAnswer(evalCase, ops, telemetry.summarize()));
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

async function runReflectForModel(
  spec: EvalModelSpec,
  only: string | undefined,
): Promise<EvalCaseResult[]> {
  const telemetry = new EvalTelemetryCollector();
  const judge = reflectModelJudge(asResolvedTextModel(spec), telemetry);
  const results: EvalCaseResult[] = [];

  for (const evalCase of REFLECT_EVAL_CASES) {
    if (!matchesFilter(evalCase.id, only)) continue;
    telemetry.reset();
    try {
      const answer = await judge(evalCase.evidence, AbortSignal.timeout(60_000));
      results.push(scoreReflectAnswer(evalCase, answer, telemetry.summarize()));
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

export async function runMemoryEvalCli(argv: readonly string[]): Promise<number> {
  if (!isLiveEvalEnabled()) {
    process.stdout.write(`${skipLiveBanner('memory', 'pnpm eval:memory')}\n`);
    return 0;
  }

  const flags = parseCommonFlags(argv);
  const subSuite = parseSubSuite(argv);
  const models = parseEvalModels();
  let exitCode = 0;

  for (const spec of models) {
    const startedAt = new Date().toISOString();
    const cases: EvalCaseResult[] = [];

    if (subSuite === 'all' || subSuite === 'dream') {
      cases.push(...(await runDreamForModel(spec, flags.only)));
    }
    if (subSuite === 'all' || subSuite === 'distill') {
      cases.push(...(await runDistillForModel(spec, flags.only)));
    }
    if (subSuite === 'all' || subSuite === 'reflect') {
      cases.push(...(await runReflectForModel(spec, flags.only)));
    }

    const finishedAt = new Date().toISOString();
    const report = buildSuiteReport({
      suite: `memory-${subSuite}`,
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

const isDirectEntry = process.argv[1]?.endsWith('run-memory.ts') ?? false;
if (isDirectEntry) {
  runMemoryEvalCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    },
  );
}
