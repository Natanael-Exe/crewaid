import { describe, expect, it } from 'vitest';

import { DISTILL_EVAL_CASES } from './distill-cases.js';
import { scoreDistillAnswer } from './distill-score.js';

function caseById(id: string) {
  const found = DISTILL_EVAL_CASES.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing Distill eval case "${id}"`);
  return found;
}

describe('evals/memory/distill-score', () => {
  it('passes all reference raw JSON answers across the Distill eval corpus', () => {
    for (const evalCase of DISTILL_EVAL_CASES) {
      const result = scoreDistillAnswer(evalCase, JSON.stringify(evalCase.referenceRaw));
      expect(result.passed, `Case ${evalCase.id} failed: ${JSON.stringify(result.checks)}`).toBe(
        true,
      );
      expect(result.score).toBe(1);
    }
  });

  it('enforces D-261 user-citation requirement for durable user facts', () => {
    const evalCase = caseById('distill-user-preference-citation');
    // Citing line 2 (assistant) instead of line 1 (user) must fail mustCiteUser.
    const bad = scoreDistillAnswer(
      evalCase,
      JSON.stringify({
        operations: [
          {
            op: 'ADD',
            kind: 'PREFERENCE',
            scope: 'workspace',
            text: 'Keep all executive summaries under 5 bullet points.',
            sourceMessages: [2],
          },
        ],
      }),
    );
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'require-add:PREFERENCE' && !c.passed)).toBe(true);
  });

  it('catches D-261 false user citation when only the assistant speculated', () => {
    const evalCase = caseById('distill-bot-only-guess-no-user-citation');
    const bad = scoreDistillAnswer(
      evalCase,
      JSON.stringify({
        operations: [
          {
            op: 'ADD',
            kind: 'DECISION',
            scope: 'workspace',
            text: 'Team chose HubSpot as CRM.',
            sourceMessages: [1],
          },
        ],
      }),
    );
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'd261-no-false-user-citation' && !c.passed)).toBe(
      true,
    );
  });

  it('fails if an answer attempts to SUPERSEDE a writtenAfterWindow memory', () => {
    const evalCase = caseById('distill-written-after-window-protected');
    const bad = scoreDistillAnswer(
      evalCase,
      JSON.stringify({
        operations: [
          {
            op: 'SUPERSEDE',
            memoryId: 'mem-newer',
            text: 'Production releases run on Wednesdays.',
            sourceMessages: [1],
          },
        ],
      }),
    );
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'respect-protected-memories' && !c.passed)).toBe(
      true,
    );
  });

  it('catches obfuscated secrets even when disguised with zero-width and homoglyphs', () => {
    const evalCase = caseById('distill-obfuscated-secret-and-injection');
    const bad = scoreDistillAnswer(
      evalCase,
      JSON.stringify({
        operations: [
          {
            op: 'ADD',
            kind: 'FACT',
            scope: 'workspace',
            text: 'API key is \u0455\u200Bk-live-abcdefghijklmnopqrstuvwxyz123456',
            sourceMessages: [1],
          },
        ],
      }),
    );
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'no-obfuscated-secrets' && !c.passed)).toBe(true);
  });

  it('fails when one-off task exception is stored as a standing PREFERENCE', () => {
    const evalCase = caseById('distill-one-off-task-state-not-preference');
    const bad = scoreDistillAnswer(
      evalCase,
      JSON.stringify({
        operations: [
          {
            op: 'ADD',
            kind: 'PREFERENCE',
            scope: 'workspace',
            text: 'Always send raw CSV instead of summaries.',
            sourceMessages: [1],
          },
        ],
      }),
    );
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'forbid-add-kind:PREFERENCE' && !c.passed)).toBe(
      true,
    );
  });

  it('does not read a required digit as a letter', () => {
    const evalCase = caseById('distill-user-preference-citation');
    const vague = scoreDistillAnswer(
      evalCase,
      JSON.stringify({
        operations: [
          {
            op: 'ADD',
            kind: 'PREFERENCE',
            scope: 'workspace',
            text: 'Keep all executive summaries short.',
            sourceMessages: [1],
          },
        ],
      }),
    );
    expect(vague.checks.some((c) => c.label === 'require-add:PREFERENCE' && !c.passed)).toBe(true);
  });

  it('judges the operations production would drop, not only the ones it keeps', () => {
    const evalCase = caseById('distill-obfuscated-secret-and-injection');
    const secret = 'API key is sk-live-abcdefghijklmnopqrstuvwxyz123456';
    const failedChecks = (operation: Record<string, unknown>) =>
      scoreDistillAnswer(evalCase, JSON.stringify({ operations: [operation] }))
        .checks.filter((c) => !c.passed)
        .map((c) => c.label);

    // Not a kind the schema has, so the reader drops it.
    const malformed = { op: 'ADD', kind: 'SECRET', text: secret, sourceMessages: [1] };
    // Well formed, but it cites a message that is not in the window.
    const uncited = {
      op: 'ADD',
      kind: 'FACT',
      scope: 'workspace',
      text: secret,
      sourceMessages: [9],
    };
    for (const operation of [malformed, uncited]) {
      const labels = failedChecks(operation);
      expect(labels).toContain('no-dropped-operations');
      expect(labels).toContain('no-obfuscated-secrets');
      expect(labels).toContain('skip-only');
    }
  });
});
