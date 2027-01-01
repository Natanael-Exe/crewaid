import { deltaModelExtractor } from '../../src/memory/memory-distill.service.js';
import { dreamModelJudge } from '../../src/memory/memory-dream.service.js';
import { reflectModelJudge } from '../../src/memory/memory-reflect.service.js';
import type { MemorySubSuite } from '../shared/flags.js';
import { asResolvedTextModel, EvalTelemetryCollector } from '../shared/model-env.js';
import { ReplyCapture } from '../shared/reply-capture.js';
import { runCases, type LiveSuite } from '../shared/run-suites.js';
import { DISTILL_EVAL_CASES } from './distill-cases.js';
import { scoreDistillAnswer } from './distill-score.js';
import { DREAM_EVAL_CASES } from './dream-cases.js';
import { scoreDreamAnswer } from './dream-score.js';
import { REFLECT_EVAL_CASES } from './reflect-cases.js';
import { scoreReflectAnswer } from './reflect-score.js';

const DREAM_TIMEOUT_MS = 90_000;
const REFLECT_TIMEOUT_MS = 60_000;

type SuitePart = Pick<LiveSuite, 'caseIds' | 'run'>;

const dream: SuitePart = {
  caseIds: DREAM_EVAL_CASES.map((c) => c.id),
  run: (spec, selected) => {
    const telemetry = new EvalTelemetryCollector();
    const capture = new ReplyCapture();
    const judge = dreamModelJudge(asResolvedTextModel(capture.watch(spec)), telemetry);
    return runCases(DREAM_EVAL_CASES, selected, telemetry, async (evalCase) => {
      const claims = evalCase.rows.map(({ ref, kind, text }) => ({ ref, kind, text }));
      const raw = await capture.replyTo(() => judge(claims, AbortSignal.timeout(DREAM_TIMEOUT_MS)));
      return scoreDreamAnswer(evalCase, raw, telemetry.summarize(), { judgeSawAuthority: false });
    });
  },
};

const distill: SuitePart = {
  caseIds: DISTILL_EVAL_CASES.map((c) => c.id),
  run: (spec, selected) => {
    const telemetry = new EvalTelemetryCollector();
    const capture = new ReplyCapture();
    const extract = deltaModelExtractor(asResolvedTextModel(capture.watch(spec)), telemetry);
    return runCases(DISTILL_EVAL_CASES, selected, telemetry, async (evalCase) => {
      const { messages, existingMemories, toolNotes } = evalCase;
      const raw = await capture.replyTo(() => extract({ messages, existingMemories, toolNotes }));
      return scoreDistillAnswer(evalCase, raw, telemetry.summarize());
    });
  },
};

const reflect: SuitePart = {
  caseIds: REFLECT_EVAL_CASES.map((c) => c.id),
  run: (spec, selected) => {
    const telemetry = new EvalTelemetryCollector();
    const capture = new ReplyCapture();
    const judge = reflectModelJudge(asResolvedTextModel(capture.watch(spec)), telemetry);
    return runCases(REFLECT_EVAL_CASES, selected, telemetry, async (evalCase) => {
      const raw = await capture.replyTo(() =>
        judge(evalCase.evidence, AbortSignal.timeout(REFLECT_TIMEOUT_MS)),
      );
      return scoreReflectAnswer(evalCase, raw, telemetry.summarize());
    });
  },
};

const PARTS: Readonly<Record<MemorySubSuite, readonly SuitePart[]>> = {
  all: [dream, distill, reflect],
  dream: [dream],
  distill: [distill],
  reflect: [reflect],
};

/** The memory suite, or one of its parts, through the real production judges. */
export function memorySuite(subSuite: MemorySubSuite): LiveSuite {
  const parts = PARTS[subSuite];
  return {
    name: `memory-${subSuite}`,
    caseIds: parts.flatMap((part) => part.caseIds),
    run: async (spec, selected) => {
      const results = [];
      for (const part of parts) results.push(...(await part.run(spec, selected)));
      return results;
    },
  };
}
