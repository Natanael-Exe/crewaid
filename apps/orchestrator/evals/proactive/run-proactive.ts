import { asResolvedTextModel, EvalTelemetryCollector } from '../shared/model-env.js';
import { ReplyCapture } from '../shared/reply-capture.js';
import { runCases, type LiveSuite } from '../shared/run-suites.js';
import { PROACTIVE_EVAL_CASES } from './cases.js';
import { createEvalProactiveGate, scoreProactiveOutcome } from './score.js';

/** The proactive Stage 1 suite, through the real `ProactiveGateService`. */
export function proactiveSuite(): LiveSuite {
  return {
    name: 'proactive-gate',
    caseIds: PROACTIVE_EVAL_CASES.map((c) => c.id),
    run: (spec, selected) => {
      const telemetry = new EvalTelemetryCollector();
      const capture = new ReplyCapture();
      const gate = createEvalProactiveGate(asResolvedTextModel(capture.watch(spec)), telemetry);
      return runCases(PROACTIVE_EVAL_CASES, selected, telemetry, async (evalCase) => {
        capture.reset();
        const outcome = await gate.evaluate('eval-user', evalCase.mode, evalCase.digest);
        return scoreProactiveOutcome(
          evalCase,
          outcome,
          capture.reply() ?? '',
          telemetry.summarize(),
        );
      });
    },
  };
}
