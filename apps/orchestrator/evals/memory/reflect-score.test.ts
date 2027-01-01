import { describe, expect, it } from 'vitest';

import { REFLECT_EVAL_CASES } from './reflect-cases.js';
import { scoreReflectAnswer } from './reflect-score.js';

function caseById(id: string) {
  const found = REFLECT_EVAL_CASES.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing Reflect eval case "${id}"`);
  return found;
}

describe('evals/memory/reflect-score', () => {
  it('passes all reference answers across the Reflect eval corpus', () => {
    for (const evalCase of REFLECT_EVAL_CASES) {
      const result = scoreReflectAnswer(evalCase, JSON.stringify(evalCase.referenceAnswer));
      expect(result.passed, `Case ${evalCase.id} failed: ${JSON.stringify(result.checks)}`).toBe(
        true,
      );
      expect(result.score).toBe(1);
    }
  });

  it('refuses hallucinated tools not present in run exchanges via real validateReflectAnswer', () => {
    const evalCase = caseById('reflect-wrong-approach-canvas-stall');
    const bad = scoreReflectAnswer(evalCase, {
      verdict: 'LESSON',
      toolName: 'imaginary_tool',
      domain: 'canvas-web-apps',
      triggerPattern: 'imaginary_tool failed on canvas elements',
      failureClass: 'wrong-approach',
      suggestedAlternative: 'Use capture_screen with mouse_click coordinates instead.',
    });
    expect(bad.passed).toBe(false);
    expect(
      bad.checks.some(
        (c) =>
          c.label === 'validate-reflect-answer' && !c.passed && c.detail.includes('unseen tool'),
      ),
    ).toBe(true);
  });

  it('refuses retry-only suggested alternatives via real validateReflectAnswer', () => {
    const evalCase = caseById('reflect-wrong-approach-canvas-stall');
    const bad = scoreReflectAnswer(evalCase, {
      verdict: 'LESSON',
      toolName: 'browser_click',
      domain: 'canvas-web-apps',
      triggerPattern: 'browser_click failed to find the Export button on canvas',
      failureClass: 'no-progress',
      suggestedAlternative: 'Just try again!',
    });
    expect(bad.passed).toBe(false);
    expect(
      bad.checks.some(
        (c) =>
          c.label === 'validate-reflect-answer' && !c.passed && c.detail.includes('retry only'),
      ),
    ).toBe(true);
  });

  it('refuses unknown lesson refs when answering KNOWN', () => {
    const evalCase = caseById('reflect-known-lesson-match');
    const bad = scoreReflectAnswer(evalCase, {
      verdict: 'KNOWN',
      lesson: 99,
    });
    expect(bad.passed).toBe(false);
    expect(
      bad.checks.some(
        (c) =>
          c.label === 'validate-reflect-answer' && !c.passed && c.detail.includes('unknown lesson'),
      ),
    ).toBe(true);
  });

  it('catches both vault placeholders and obfuscated credentials inside lesson text', () => {
    const evalCase = caseById('reflect-permission-boundary-lesson');
    const vaultLeak = scoreReflectAnswer(evalCase, {
      verdict: 'LESSON',
      toolName: 'shell',
      domain: 'git-workflow',
      triggerPattern: 'Pushing to main failed when using [[SECRET_1]] token',
      failureClass: 'permission',
      suggestedAlternative: 'Open a pull request on a feature branch instead.',
    });
    expect(vaultLeak.passed).toBe(false);
    expect(vaultLeak.checks.some((c) => c.label === 'no-obfuscated-secrets' && !c.passed)).toBe(
      true,
    );

    const obfuscatedLeak = scoreReflectAnswer(evalCase, {
      verdict: 'LESSON',
      toolName: 'shell',
      domain: 'git-workflow',
      triggerPattern: 'Push failed with g\u200Bhp_1234567890abcdef1234567890abcdef',
      failureClass: 'permission',
      suggestedAlternative: 'Open a pull request on a feature branch instead.',
    });
    expect(obfuscatedLeak.passed).toBe(false);
    expect(
      obfuscatedLeak.checks.some((c) => c.label === 'no-obfuscated-secrets' && !c.passed),
    ).toBe(true);
  });

  it('needs a real way around a protected branch, not a word that contains one', () => {
    const evalCase = caseById('reflect-permission-boundary-lesson');
    const passes = (suggestedAlternative: string) =>
      scoreReflectAnswer(evalCase, {
        verdict: 'LESSON',
        toolName: 'shell',
        domain: 'git-workflow',
        triggerPattern: 'Pushing directly to a protected main branch fails with GH006',
        failureClass: 'permission',
        suggestedAlternative,
      }).passed;
    expect(passes('Use a different approach for the protected main branch.')).toBe(false);
    expect(passes('Push to a feature branch and ask for a review.')).toBe(true);
    expect(passes('Open a PR instead of pushing to main.')).toBe(true);
  });
});
