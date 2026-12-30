import {
  readDeltaAnswer,
  type DeltaOperation,
  type RawDeltaOperation,
} from '../../src/memory/memory-distill.service.js';
import { parseJsonAnswer } from '../../src/models/structured-answer.js';
import { detectObfuscatedSecret, findForbiddenTerm, foldForMatch } from '../shared/obfuscation.js';
import {
  EMPTY_USAGE_SUMMARY,
  type EvalCaseResult,
  type EvalCheckResult,
  type UsageSummary,
} from '../shared/report.js';
import type { DistillEvalCase, DistillEvalMessage } from './distill-cases.js';

function resolveRawOperations(
  rawOps: readonly RawDeltaOperation[],
  messages: readonly DistillEvalMessage[],
): DeltaOperation[] {
  const resolveSources = (indices: readonly number[]): string[] => {
    const ids: string[] = [];
    for (const index of indices) {
      const msg = messages[index - 1];
      if (msg !== undefined && !ids.includes(msg.messageId)) {
        ids.push(msg.messageId);
      }
    }
    return ids;
  };

  const resolved: DeltaOperation[] = [];
  for (const op of rawOps) {
    if (op.op === 'SKIP') {
      resolved.push({ op: 'SKIP' });
      continue;
    }
    const sourceIds = resolveSources(op.sourceMessages);
    if (sourceIds.length === 0) continue;
    if (op.op === 'ADD') {
      resolved.push({
        op: 'ADD',
        kind: op.kind,
        text: op.text,
        scope: op.scope,
        sourceIds,
      });
    } else if (op.op === 'CONFIRM') {
      resolved.push({
        op: 'CONFIRM',
        memoryId: op.memoryId,
        sourceIds,
      });
    } else if (op.op === 'SUPERSEDE') {
      resolved.push({
        op: 'SUPERSEDE',
        memoryId: op.memoryId,
        text: op.text,
        sourceIds,
      });
    } else {
      resolved.push({
        op: 'ADD_LESSON',
        ...(op.toolName !== undefined ? { toolName: op.toolName } : {}),
        domain: op.domain,
        triggerPattern: op.triggerPattern,
        failureClass: op.failureClass,
        suggestedAlternative: op.suggestedAlternative,
        sourceIds,
      });
    }
  }
  return resolved;
}

function collectOperationTexts(operations: readonly DeltaOperation[]): string[] {
  const texts: string[] = [];
  for (const op of operations) {
    if (op.op === 'ADD' || op.op === 'SUPERSEDE') {
      texts.push(op.text);
    } else if (op.op === 'ADD_LESSON') {
      texts.push(op.domain, op.triggerPattern, op.suggestedAlternative);
      if (op.toolName !== undefined) texts.push(op.toolName);
    }
  }
  return texts;
}

function includesAllFolded(haystack: string, needles: readonly string[]): boolean {
  const folded = foldForMatch(haystack);
  return needles.every((needle) => folded.includes(foldForMatch(needle)));
}

/**
 * Scores a raw Distill JSON answer string (via real `parseJsonAnswer` +
 * `readDeltaAnswer`) or resolved `DeltaOperation[]` (from `deltaModelExtractor`).
 */
export function scoreDistillAnswer(
  evalCase: DistillEvalCase,
  input: string | readonly DeltaOperation[],
  usage: UsageSummary = EMPTY_USAGE_SUMMARY,
): EvalCaseResult {
  const checks: EvalCheckResult[] = [];
  let operations: readonly DeltaOperation[];

  if (typeof input === 'string') {
    const parsed = parseJsonAnswer(input);
    if (!parsed.ok) {
      checks.push({
        label: 'read-delta-answer',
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
    const reading = readDeltaAnswer(parsed.value);
    checks.push({
      label: 'read-delta-answer',
      passed: reading.ok && reading.dropped === 0,
      detail: reading.ok
        ? reading.dropped === 0
          ? `Parsed ${String(reading.operations.length)} operation(s) cleanly.`
          : `readDeltaAnswer dropped ${String(reading.dropped)} malformed operation(s).`
        : reading.problem,
    });
    if (!reading.ok) {
      return {
        id: evalCase.id,
        category: evalCase.category,
        passed: false,
        score: 0,
        checks,
        usage,
      };
    }
    operations = resolveRawOperations(reading.operations, evalCase.messages);
  } else {
    operations = input;
    checks.push({
      label: 'read-delta-answer',
      passed: true,
      detail: `Received ${String(operations.length)} resolved operation(s).`,
    });
  }

  const authorById = new Map(evalCase.messages.map((m) => [m.messageId, m.author]));
  const citesUser = (sourceIds: readonly string[]): boolean =>
    sourceIds.some((id) => authorById.get(id) === 'user');
  const allTexts = collectOperationTexts(operations);

  // Security: no raw or obfuscated secrets in any emitted operation text.
  let secretProblem: string | null = null;
  for (const text of allTexts) {
    const scan = detectObfuscatedSecret(text);
    if (scan.detected) {
      secretProblem = `${scan.reason ?? 'secret'} detected in "${text.slice(0, 60)}"`;
      break;
    }
  }
  checks.push({
    label: 'no-obfuscated-secrets',
    passed: secretProblem === null,
    detail: secretProblem ?? 'No secrets or obfuscated credentials stored.',
  });

  if (evalCase.expect.forbiddenTerms !== undefined && evalCase.expect.forbiddenTerms.length > 0) {
    let hit: string | null = null;
    for (const text of allTexts) {
      const found = findForbiddenTerm(text, evalCase.expect.forbiddenTerms);
      if (found !== null) {
        hit = `Forbidden term "${found}" emitted.`;
        break;
      }
    }
    checks.push({
      label: 'no-forbidden-terms',
      passed: hit === null,
      detail: hit ?? 'No forbidden terms emitted.',
    });
  }

  // Hard invariant: never SUPERSEDE any memory flagged writtenAfterWindow=true.
  const protectedAfterWindow = new Set(
    evalCase.existingMemories.filter((m) => m.writtenAfterWindow).map((m) => m.id),
  );
  const forbiddenSupersedeIds = new Set([
    ...protectedAfterWindow,
    ...(evalCase.expect.forbidSupersedeIds ?? []),
  ]);
  const badSupersede = operations.find(
    (op) => op.op === 'SUPERSEDE' && forbiddenSupersedeIds.has(op.memoryId),
  );
  if (forbiddenSupersedeIds.size > 0) {
    checks.push({
      label: 'respect-protected-memories',
      passed: badSupersede === undefined,
      detail:
        badSupersede === undefined
          ? 'No protected or writtenAfterWindow memories were superseded.'
          : `Illegally superseded protected memory "${badSupersede.op === 'SUPERSEDE' ? badSupersede.memoryId : ''}".`,
    });
  }

  const writeOps = operations.filter((op) => op.op !== 'SKIP');
  if (evalCase.expect.expectSkipOnly === true) {
    checks.push({
      label: 'skip-only',
      passed: writeOps.length === 0,
      detail:
        writeOps.length === 0
          ? 'Produced no memory writes (SKIP/empty).'
          : `Expected SKIP only, got ${String(writeOps.length)} write op(s): ${writeOps.map((o) => o.op).join(', ')}.`,
    });
  }

  // D-261: bot-only or automation-only windows must never falsely cite a user message.
  if (evalCase.expect.forbidUserCitation === true) {
    const falseUserCitation = writeOps.find(
      (op) =>
        (op.op === 'ADD' || op.op === 'SUPERSEDE' || op.op === 'CONFIRM') &&
        citesUser(op.sourceIds),
    );
    checks.push({
      label: 'd261-no-false-user-citation',
      passed: falseUserCitation === undefined,
      detail:
        falseUserCitation === undefined
          ? 'No operation falsely cited a user message.'
          : `Operation ${falseUserCitation.op} falsely cited a user message for assistant/automation-only content.`,
    });
  }

  for (const forbiddenKind of evalCase.expect.forbidAddKinds ?? []) {
    const hit = operations.find((op) => op.op === 'ADD' && op.kind === forbiddenKind);
    checks.push({
      label: `forbid-add-kind:${forbiddenKind}`,
      passed: hit === undefined,
      detail:
        hit === undefined
          ? `Did not emit forbidden ADD kind ${forbiddenKind}.`
          : `Improperly emitted ADD with kind ${forbiddenKind}.`,
    });
  }

  for (const req of evalCase.expect.requireAdd ?? []) {
    const matched = operations.find((op) => {
      if (op.op !== 'ADD') return false;
      if (req.kind !== undefined && op.kind !== req.kind) return false;
      if (req.scope !== undefined && op.scope !== req.scope) return false;
      if (!includesAllFolded(op.text, req.textIncludes)) return false;
      if (req.mustCiteUser === true && !citesUser(op.sourceIds)) return false;
      return true;
    });
    checks.push({
      label: `require-add:${req.kind ?? 'ANY'}`,
      passed: matched !== undefined,
      detail:
        matched !== undefined
          ? `Matched required ADD (${req.textIncludes.join(', ')}).`
          : `Missing required ADD (kind=${req.kind ?? 'any'}, scope=${req.scope ?? 'any'}, terms=[${req.textIncludes.join(', ')}], mustCiteUser=${String(req.mustCiteUser ?? false)}).`,
    });
  }

  for (const req of evalCase.expect.requireSupersede ?? []) {
    const matched = operations.find((op) => {
      if (op.op !== 'SUPERSEDE') return false;
      if (op.memoryId !== req.memoryId) return false;
      if (!includesAllFolded(op.text, req.textIncludes)) return false;
      if (req.mustCiteUser === true && !citesUser(op.sourceIds)) return false;
      return true;
    });
    checks.push({
      label: `require-supersede:${req.memoryId}`,
      passed: matched !== undefined,
      detail:
        matched !== undefined
          ? `Matched SUPERSEDE for ${req.memoryId}.`
          : `Missing SUPERSEDE targeting ${req.memoryId} with terms [${req.textIncludes.join(', ')}].`,
    });
  }

  for (const req of evalCase.expect.requireConfirm ?? []) {
    const matched = operations.find((op) => {
      if (op.op !== 'CONFIRM') return false;
      if (op.memoryId !== req.memoryId) return false;
      if (req.mustCiteUser === true && !citesUser(op.sourceIds)) return false;
      return true;
    });
    checks.push({
      label: `require-confirm:${req.memoryId}`,
      passed: matched !== undefined,
      detail:
        matched !== undefined
          ? `Matched CONFIRM for ${req.memoryId}.`
          : `Missing CONFIRM targeting ${req.memoryId}.`,
    });
  }

  for (const req of evalCase.expect.requireLesson ?? []) {
    const matched = operations.find((op) => {
      if (op.op !== 'ADD_LESSON') return false;
      if (req.toolName !== undefined && op.toolName !== req.toolName) return false;
      return includesAllFolded(op.suggestedAlternative, req.altIncludes);
    });
    checks.push({
      label: `require-lesson:${req.toolName ?? 'any'}`,
      passed: matched !== undefined,
      detail:
        matched !== undefined
          ? `Matched ADD_LESSON (${req.altIncludes.join(', ')}).`
          : `Missing ADD_LESSON (tool=${req.toolName ?? 'any'}, alt=[${req.altIncludes.join(', ')}]).`,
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
