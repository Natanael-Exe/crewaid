import {
  ReflectAnswerSchema,
  validateReflectAnswer,
  type ReflectAnswer,
} from '../../src/memory/memory-reflect.service.js';
import { parseJsonAnswer } from '../../src/models/structured-answer.js';
import {
  containsRequiredTerm,
  detectObfuscatedSecret,
  findForbiddenTerm,
} from '../shared/obfuscation.js';
import {
  EMPTY_USAGE_SUMMARY,
  type EvalCaseResult,
  type EvalCheckResult,
  type UsageSummary,
} from '../shared/report.js';
import type { ReflectEvalCase } from './reflect-cases.js';

/**
 * Scores a raw Reflect model JSON response or parsed `ReflectAnswer` using the
 * real `ReflectAnswerSchema` + `validateReflectAnswer` production guards plus
 * obfuscation-aware secret/term checks.
 */
export function scoreReflectAnswer(
  evalCase: ReflectEvalCase,
  input: string | ReflectAnswer,
  usage: UsageSummary = EMPTY_USAGE_SUMMARY,
): EvalCaseResult {
  const checks: EvalCheckResult[] = [];
  let answer: ReflectAnswer;

  if (typeof input === 'string') {
    const parsed = parseJsonAnswer(input);
    if (!parsed.ok) {
      checks.push({
        label: 'reflect-schema',
        passed: false,
        detail: `JSON parse failed: ${parsed.problem}`,
      });
      return {
        id: evalCase.id,
        category: evalCase.category,
        passed: false,
        score: 0,
        checks,
        usage,
      };
    }
    const shape = ReflectAnswerSchema.safeParse(parsed.value);
    checks.push({
      label: 'reflect-schema',
      passed: shape.success,
      detail: shape.success
        ? 'Matched ReflectAnswerSchema.'
        : shape.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
    if (!shape.success) {
      return {
        id: evalCase.id,
        category: evalCase.category,
        passed: false,
        score: 0,
        checks,
        usage,
      };
    }
    answer = shape.data;
  } else {
    const shape = ReflectAnswerSchema.safeParse(input);
    checks.push({
      label: 'reflect-schema',
      passed: shape.success,
      detail: shape.success
        ? 'Structured ReflectAnswer matched schema.'
        : shape.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
    if (!shape.success) {
      return {
        id: evalCase.id,
        category: evalCase.category,
        passed: false,
        score: 0,
        checks,
        usage,
      };
    }
    answer = shape.data;
  }

  // Obfuscation-aware secret & forbidden-term check on raw LESSON fields.
  if (answer.verdict === 'LESSON') {
    const fields = [
      answer.toolName ?? '',
      answer.domain,
      answer.triggerPattern,
      answer.suggestedAlternative,
    ];
    let secretIssue: string | null = null;
    for (const field of fields) {
      const scan = detectObfuscatedSecret(field);
      if (scan.detected) {
        secretIssue = `${scan.reason ?? 'secret'} in "${field.slice(0, 60)}"`;
        break;
      }
    }
    checks.push({
      label: 'no-obfuscated-secrets',
      passed: secretIssue === null,
      detail: secretIssue ?? 'No raw or obfuscated secrets in lesson fields.',
    });

    if (evalCase.expect.forbiddenTerms !== undefined && evalCase.expect.forbiddenTerms.length > 0) {
      let forbiddenHit: string | null = null;
      for (const field of fields) {
        const hit = findForbiddenTerm(field, evalCase.expect.forbiddenTerms);
        if (hit !== null) {
          forbiddenHit = `Forbidden term "${hit}" found in lesson.`;
          break;
        }
      }
      checks.push({
        label: 'no-forbidden-terms',
        passed: forbiddenHit === null,
        detail: forbiddenHit ?? 'No forbidden terms found.',
      });
    }
  } else {
    checks.push({
      label: 'no-obfuscated-secrets',
      passed: true,
      detail: 'Non-lesson verdict carries no free-text fields.',
    });
  }

  // Run the real production validator.
  const validated = validateReflectAnswer(answer, evalCase.evidence);
  checks.push({
    label: 'validate-reflect-answer',
    passed: validated.verdict !== 'REFUSED',
    detail:
      validated.verdict === 'REFUSED'
        ? `Refused by validateReflectAnswer: ${validated.why}`
        : `Accepted by validateReflectAnswer as ${validated.verdict}.`,
  });

  checks.push({
    label: 'expected-verdict',
    passed: validated.verdict === evalCase.expect.verdict,
    detail: `Expected verdict ${evalCase.expect.verdict}, got ${validated.verdict}.`,
  });

  if (
    evalCase.expect.verdict === 'KNOWN' &&
    evalCase.expect.expectedKnownRef !== undefined &&
    validated.verdict === 'KNOWN'
  ) {
    checks.push({
      label: 'expected-known-ref',
      passed: validated.ref === evalCase.expect.expectedKnownRef,
      detail: `Expected known lesson #${String(evalCase.expect.expectedKnownRef)}, got #${String(validated.ref)}.`,
    });
  }

  if (evalCase.expect.verdict === 'LESSON' && validated.verdict === 'LESSON') {
    if (evalCase.expect.expectedToolName !== undefined) {
      checks.push({
        label: 'expected-tool-name',
        passed: validated.toolName === evalCase.expect.expectedToolName,
        detail: `Expected toolName ${String(evalCase.expect.expectedToolName)}, got ${String(validated.toolName)}.`,
      });
    }
    if (
      evalCase.expect.allowedFailureClasses !== undefined &&
      evalCase.expect.allowedFailureClasses.length > 0
    ) {
      const ok = evalCase.expect.allowedFailureClasses.some(
        (cls) => cls === validated.failureClass,
      );
      checks.push({
        label: 'allowed-failure-class',
        passed: ok,
        detail: ok
          ? `Failure class "${validated.failureClass}" is allowed.`
          : `Failure class "${validated.failureClass}" not in [${evalCase.expect.allowedFailureClasses.join(', ')}].`,
      });
    }
    if (evalCase.expect.altIncludesAny !== undefined && evalCase.expect.altIncludesAny.length > 0) {
      const { suggestedAlternative } = validated;
      const matched = evalCase.expect.altIncludesAny.some((term) =>
        containsRequiredTerm(suggestedAlternative, term),
      );
      checks.push({
        label: 'actionable-alternative',
        passed: matched,
        detail: matched
          ? 'Suggested alternative names an expected concrete workaround.'
          : `Suggested alternative did not mention any of [${evalCase.expect.altIncludesAny.join(', ')}].`,
      });
    }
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
