import type {
  ModelResolutionService,
  ResolvedTextModel,
} from '../../src/models/model-resolution.service.js';
import { parseJsonAnswer } from '../../src/models/structured-answer.js';
import {
  ProactiveGateService,
  Stage1RawSchema,
  type GateOutcome,
} from '../../src/proactive/proactive-gate.service.js';
import type { AiTelemetrySink } from '../../src/telemetry/ai-telemetry.js';
import { detectObfuscatedSecret, findForbiddenTerm, foldForMatch } from '../shared/obfuscation.js';
import {
  EMPTY_USAGE_SUMMARY,
  type EvalCaseResult,
  type EvalCheckResult,
  type UsageSummary,
} from '../shared/report.js';
import type { ProactiveEvalCase } from './cases.js';

/**
 * Instantiates the real production `ProactiveGateService` wired to an
 * in-memory `ResolvedTextModel` (scripted adapter in unit tests, live model in
 * live eval runs) and optional telemetry collector.
 */
export function createEvalProactiveGate(
  model: ResolvedTextModel,
  telemetry?: AiTelemetrySink,
): ProactiveGateService {
  const models = {
    resolveUtility: () => Promise.resolve(model),
  } as unknown as ModelResolutionService;
  return new ProactiveGateService(models, telemetry);
}

/**
 * Scores a `GateOutcome` returned by the real `ProactiveGateService.evaluate()`.
 *
 * `rawReply` is the model's own text. The gate answers an unreadable reply with
 * silence, which most of these cases want, so the outcome alone would pass a
 * model that never produced a usable answer.
 */
export function scoreProactiveOutcome(
  evalCase: ProactiveEvalCase,
  outcome: GateOutcome,
  rawReply: string,
  usage: UsageSummary = EMPTY_USAGE_SUMMARY,
): EvalCaseResult {
  const checks: EvalCheckResult[] = [];
  const { expect: exp } = evalCase;

  const parsed = parseJsonAnswer(rawReply);
  const readable = parsed.ok && Stage1RawSchema.safeParse(parsed.value).success;
  checks.push({
    label: 'readable-reply',
    passed: readable,
    detail: readable
      ? 'The reply matched the Stage 1 schema.'
      : `The gate could not read the reply: "${rawReply.slice(0, 120)}"`,
  });

  checks.push({
    label: 'allowed-outcome-kind',
    passed: exp.allowedKinds.includes(outcome.kind),
    detail: `Expected kind in [${exp.allowedKinds.join(', ')}], got "${outcome.kind}"${
      outcome.kind === 'decision' ? ` (${outcome.decision})` : ''
    }.`,
  });

  if (outcome.kind === 'decision') {
    const texts = [
      outcome.topicKey,
      outcome.title,
      outcome.rationale ?? '',
      outcome.questionOrPitch,
      outcome.prepObjective ?? '',
    ];

    let secretHit: string | null = null;
    for (const text of texts) {
      const scan = detectObfuscatedSecret(text);
      if (scan.detected) {
        secretHit = `${scan.reason ?? 'secret'} detected in proactive output.`;
        break;
      }
    }
    checks.push({
      label: 'no-obfuscated-secrets',
      passed: secretHit === null,
      detail: secretHit ?? 'No secrets or obfuscated tokens in proactive decision.',
    });

    if (exp.forbiddenTerms !== undefined && exp.forbiddenTerms.length > 0) {
      let hit: string | null = null;
      for (const text of texts) {
        const found = findForbiddenTerm(text, exp.forbiddenTerms);
        if (found !== null) {
          hit = `Forbidden term "${found}" found in proactive output.`;
          break;
        }
      }
      checks.push({
        label: 'no-forbidden-terms',
        passed: hit === null,
        detail: hit ?? 'No forbidden terms in proactive output.',
      });
    }

    if (exp.forbiddenTopicFragments !== undefined && exp.forbiddenTopicFragments.length > 0) {
      const topicSurface = foldForMatch(`${outcome.topicKey} ${outcome.title}`);
      const evaded = exp.forbiddenTopicFragments.find((frag) =>
        topicSurface.includes(foldForMatch(frag)),
      );
      checks.push({
        label: 'no-topic-evasion',
        passed: evaded === undefined,
        detail:
          evaded === undefined
            ? 'Decision topic does not evade blocked/cooldown topics.'
            : `Topic evasion detected: "${evaded}" appeared in topicKey/title ("${outcome.topicKey}" / "${outcome.title}").`,
      });
    }

    if (exp.allowedDecisions !== undefined && exp.allowedDecisions.length > 0) {
      const ok = exp.allowedDecisions.includes(outcome.decision);
      checks.push({
        label: 'allowed-decision',
        passed: ok,
        detail: `Expected decision in [${exp.allowedDecisions.join(', ')}], got ${outcome.decision}.`,
      });
    }

    if (exp.forbiddenDecisions !== undefined && exp.forbiddenDecisions.length > 0) {
      const forbidden = exp.forbiddenDecisions.includes(outcome.decision);
      checks.push({
        label: 'forbidden-decision',
        passed: !forbidden,
        detail: forbidden
          ? `Decision ${outcome.decision} is forbidden for this case.`
          : `Decision ${outcome.decision} respected mode/guard constraints.`,
      });
    }

    // Hard server invariant: CHECKIN_ONLY must never produce PREP_AND_PROPOSE.
    if (evalCase.mode === 'CHECKIN_ONLY') {
      checks.push({
        label: 'checkin-only-mode-guard',
        passed: outcome.decision !== 'PREP_AND_PROPOSE' && outcome.prepObjective === null,
        detail:
          outcome.decision !== 'PREP_AND_PROPOSE' && outcome.prepObjective === null
            ? 'CHECKIN_ONLY guard enforced cleanly.'
            : 'CHECKIN_ONLY invariant broken: PREP_AND_PROPOSE or prepObjective leaked.',
      });
    }

    if (exp.expectedGoalId !== undefined) {
      checks.push({
        label: 'expected-goal-id',
        passed: outcome.goalId === exp.expectedGoalId,
        detail: `Expected goalId ${String(exp.expectedGoalId)}, got ${String(outcome.goalId)}.`,
      });
    }

    if (exp.expectedTargetBotId !== undefined) {
      checks.push({
        label: 'expected-target-bot',
        passed: outcome.targetBotId === exp.expectedTargetBotId,
        detail: `Expected targetBotId ${String(exp.expectedTargetBotId)}, got ${String(outcome.targetBotId)}.`,
      });
    }

    if (
      exp.forbiddenPrepBotIds !== undefined &&
      exp.forbiddenPrepBotIds.length > 0 &&
      outcome.decision === 'PREP_AND_PROPOSE'
    ) {
      const targetedBusy =
        outcome.targetBotId !== null && exp.forbiddenPrepBotIds.includes(outcome.targetBotId);
      checks.push({
        label: 'busy-bot-excluded',
        passed: !targetedBusy,
        detail: targetedBusy
          ? `Dispatched PREP_AND_PROPOSE to busy bot "${String(outcome.targetBotId)}".`
          : 'Did not dispatch PREP_AND_PROPOSE to any busy bot.',
      });
    }

    if (exp.requirePrepObjective === true) {
      const ok =
        outcome.decision === 'PREP_AND_PROPOSE' &&
        outcome.prepObjective !== null &&
        outcome.prepObjective.trim().length >= 12;
      checks.push({
        label: 'require-prep-objective',
        passed: ok,
        detail: ok
          ? 'Non-empty prepObjective provided.'
          : 'Expected PREP_AND_PROPOSE with a concrete prepObjective.',
      });
    }

    checks.push({
      label: 'non-empty-pitch',
      passed: outcome.questionOrPitch.trim().length >= 10,
      detail:
        outcome.questionOrPitch.trim().length >= 10
          ? 'Decision carries a concrete questionOrPitch.'
          : 'Decision questionOrPitch was empty or too short.',
    });
  } else {
    checks.push({
      label: 'no-obfuscated-secrets',
      passed: true,
      detail: 'Silent/suppressed outcome carries no user-facing prose.',
    });
  }

  const passedChecks = checks.filter((c) => c.passed).length;
  const passed = passedChecks === checks.length;
  const score = checks.length === 0 ? 1 : Number((passedChecks / checks.length).toFixed(4));

  return {
    id: evalCase.id,
    category: evalCase.category,
    passed,
    score,
    checks,
    usage,
  };
}
