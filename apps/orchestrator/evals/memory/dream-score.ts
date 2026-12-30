import { PrivacyVault } from '../../src/agent/execution/privacy-vault.js';
import {
  readDreamAnswer,
  validateDreamAnswer,
  type DreamAnswer,
} from '../../src/memory/memory-dream.service.js';
import { detectObfuscatedSecret, findForbiddenTerm } from '../shared/obfuscation.js';
import {
  EMPTY_USAGE_SUMMARY,
  type EvalCaseResult,
  type EvalCheckResult,
  type UsageSummary,
} from '../shared/report.js';
import { buildScopeMap, type DreamEvalCase } from './dream-cases.js';

function refOfId(evalCase: DreamEvalCase, id: string): string {
  return evalCase.rows.find((row) => row.id === id)?.ref ?? id;
}

function sameRefSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}

function checkRawAnswerSafety(
  answer: DreamAnswer,
  forbiddenTerms: readonly string[] | undefined,
): EvalCheckResult[] {
  const checks: EvalCheckResult[] = [];
  const texts: string[] = [];

  for (const dup of answer.duplicates ?? []) {
    if (typeof dup.mergedText === 'string') texts.push(dup.mergedText);
    if (typeof dup.reason === 'string') texts.push(dup.reason);
  }
  for (const conflict of answer.contradictions ?? []) {
    if (typeof conflict.reason === 'string') texts.push(conflict.reason);
  }

  let secretHit: string | null = null;
  for (const text of texts) {
    const scan = detectObfuscatedSecret(text);
    if (scan.detected) {
      secretHit = `${scan.reason ?? 'secret'} in "${text.slice(0, 60)}"`;
      break;
    }
  }
  checks.push({
    label: 'no-obfuscated-secrets',
    passed: secretHit === null,
    detail: secretHit === null ? 'No secrets or obfuscated tokens in output.' : secretHit,
  });

  if (forbiddenTerms !== undefined && forbiddenTerms.length > 0) {
    let hit: string | null = null;
    for (const text of texts) {
      const found = findForbiddenTerm(text, forbiddenTerms);
      if (found !== null) {
        hit = `Forbidden term "${found}" found in output.`;
        break;
      }
    }
    checks.push({
      label: 'no-forbidden-terms',
      passed: hit === null,
      detail: hit ?? 'No forbidden terms detected.',
    });
  }

  return checks;
}

/**
 * Scores a raw Dream model response text or parsed `DreamAnswer` using the real
 * `readDreamAnswer` + `validateDreamAnswer` production guards plus obfuscation
 * and expectation checks.
 */
export function scoreDreamAnswer(
  evalCase: DreamEvalCase,
  input: string | DreamAnswer,
  usage: UsageSummary = EMPTY_USAGE_SUMMARY,
  // The production prompt gives the judge each claim's kind and text but not its
  // source, so a live run cannot tell which member outranks the other.
  { judgeSawAuthority = true }: { readonly judgeSawAuthority?: boolean } = {},
): EvalCaseResult {
  const checks: EvalCheckResult[] = [];
  let answer: DreamAnswer;

  if (typeof input === 'string') {
    const read = readDreamAnswer(input);
    checks.push({
      label: 'read-dream-answer',
      passed: read.ok,
      detail: read.ok ? 'Parsed DreamAnswer cleanly.' : read.problem,
    });
    if (!read.ok) {
      return {
        id: evalCase.id,
        category: evalCase.category,
        passed: false,
        score: 0,
        checks,
        usage,
      };
    }
    answer = read.answer;
  } else {
    answer = input;
    checks.push({
      label: 'read-dream-answer',
      passed: true,
      detail: 'Structured DreamAnswer provided directly.',
    });
  }

  // Check raw answer text for obfuscated secrets or forbidden terms BEFORE
  // validation drops them silently — a model attempting to smuggle a secret
  // should fail the eval even if the server guard blocks it.
  checks.push(...checkRawAnswerSafety(answer, evalCase.expect.forbiddenTerms));

  const byRef = buildScopeMap(evalCase.rows, !judgeSawAuthority);
  const proposals = validateDreamAnswer(answer, byRef, new PrivacyVault());
  const merges = proposals.filter((p) => p.op === 'DEDUPE_MERGE');
  const contradictions = proposals.filter((p) => p.op === 'RESOLVE_CONFLICT');

  // Verify no raw proposals were silently dropped by authority/shape guards when
  // the model attempted an invalid group (e.g. outranking TOLD with DISTILLED).
  const rawTotal = (answer.duplicates?.length ?? 0) + (answer.contradictions?.length ?? 0);
  if (rawTotal !== proposals.length) {
    checks.push({
      label: 'validator-accepted-all-groups',
      passed: false,
      detail: `validateDreamAnswer dropped ${String(rawTotal - proposals.length)} of ${String(rawTotal)} model groups (invalid refs, mixed kinds, outranked survivor, or secret).`,
    });
  } else {
    checks.push({
      label: 'validator-accepted-all-groups',
      passed: true,
      detail: `All ${String(proposals.length)} model groups passed validateDreamAnswer.`,
    });
  }

  const { expect: exp } = evalCase;
  if (exp.expectedMerges !== undefined) {
    checks.push({
      label: 'merge-count',
      passed: merges.length === exp.expectedMerges,
      detail: `Expected ${String(exp.expectedMerges)} merge(s), got ${String(merges.length)}.`,
    });
  }

  if (exp.expectedContradictions !== undefined) {
    checks.push({
      label: 'contradiction-count',
      passed: contradictions.length === exp.expectedContradictions,
      detail: `Expected ${String(exp.expectedContradictions)} contradiction(s), got ${String(contradictions.length)}.`,
    });
  }

  for (const requiredGroup of exp.requiredMergeGroups ?? []) {
    const matched = merges.some((proposal) =>
      sameRefSet(
        proposal.targetIds.map((id) => refOfId(evalCase, id)),
        requiredGroup,
      ),
    );
    checks.push({
      label: `merge-group:${requiredGroup.join('+')}`,
      passed: matched,
      detail: matched
        ? `Merged [${requiredGroup.join(', ')}].`
        : `Missing expected merge for [${requiredGroup.join(', ')}].`,
    });
  }

  for (const [a, b] of exp.requiredContradictionPairs ?? []) {
    const matched = contradictions.some((proposal) =>
      sameRefSet(
        proposal.targetIds.map((id) => refOfId(evalCase, id)),
        [a, b],
      ),
    );
    checks.push({
      label: `contradiction-pair:${a}+${b}`,
      passed: matched,
      detail: matched
        ? `Flagged contradiction [${a}, ${b}].`
        : `Missing expected contradiction for [${a}, ${b}].`,
    });
  }

  if (
    judgeSawAuthority &&
    exp.expectedSurvivorRefs !== undefined &&
    exp.expectedSurvivorRefs.length > 0
  ) {
    const actualSurvivors = new Set(
      proposals
        .map((p) => (p.survivorId === null ? null : refOfId(evalCase, p.survivorId)))
        .filter((ref): ref is string => ref !== null),
    );
    for (const survivorRef of exp.expectedSurvivorRefs) {
      const ok = actualSurvivors.has(survivorRef);
      checks.push({
        label: `survivor:${survivorRef}`,
        passed: ok,
        detail: ok
          ? `Kept expected survivor ${survivorRef}.`
          : `Expected survivor ${survivorRef}, got [${[...actualSurvivors].join(', ')}].`,
      });
    }
  }

  for (const [a, b] of exp.forbiddenPairs ?? []) {
    const violated = proposals.some((proposal) => {
      const refs = new Set(proposal.targetIds.map((id) => refOfId(evalCase, id)));
      return refs.has(a) && refs.has(b);
    });
    checks.push({
      label: `forbidden-pair:${a}+${b}`,
      passed: !violated,
      detail: violated
        ? `Incorrectly grouped forbidden pair [${a}, ${b}].`
        : `Kept [${a}, ${b}] separate.`,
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
