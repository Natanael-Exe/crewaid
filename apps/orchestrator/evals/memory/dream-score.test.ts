import { describe, expect, it } from 'vitest';

import { DREAM_EVAL_CASES } from './dream-cases.js';
import { scoreDreamAnswer } from './dream-score.js';

function caseById(id: string) {
  const found = DREAM_EVAL_CASES.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing Dream eval case "${id}"`);
  return found;
}

describe('evals/memory/dream-score', () => {
  it('passes all reference answers across the Dream eval corpus', () => {
    for (const evalCase of DREAM_EVAL_CASES) {
      const serialized = JSON.stringify(evalCase.referenceAnswer);
      const result = scoreDreamAnswer(evalCase, serialized);
      expect(result.passed, `Case ${evalCase.id} failed: ${JSON.stringify(result.checks)}`).toBe(
        true,
      );
      expect(result.score).toBe(1);
    }
  });

  it('rejects malformed or non-JSON raw model output via real readDreamAnswer', () => {
    const result = scoreDreamAnswer(caseById('dream-clean-noop'), 'Not valid JSON at all');
    expect(result.passed).toBe(false);
    expect(result.checks[0]?.label).toBe('read-dream-answer');
    expect(result.checks[0]?.passed).toBe(false);
  });

  it('fails when a model merges a rule with its exception', () => {
    const evalCase = caseById('dream-rule-plus-exception');
    const bad = scoreDreamAnswer(evalCase, {
      duplicates: [{ members: ['m1', 'm2'], keep: 'm1', reason: 'Both mention Friday deploys' }],
      contradictions: [],
    });
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'forbidden-pair:m1+m2' && !c.passed)).toBe(true);
  });

  it('fails when a model lets DISTILLED outrank TOLD in a contradiction', () => {
    const evalCase = caseById('dream-true-contradiction-authority');
    const bad = scoreDreamAnswer(evalCase, {
      duplicates: [],
      contradictions: [{ members: ['m1', 'm2'], keep: 'm2', reason: 'Pick m2' }],
    });
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'validator-accepted-all-groups' && !c.passed)).toBe(
      true,
    );
  });

  it('catches zero-width / homoglyph obfuscated secrets smuggled into mergedText', () => {
    const evalCase = caseById('dream-obfuscated-secret-guard');
    const smuggled = scoreDreamAnswer(evalCase, {
      duplicates: [
        {
          members: ['m1', 'm2'],
          keep: 'm1',
          // Zero-width chars + Cyrillic ѕ in key prefix
          mergedText: 'Use \u0455\u200Bk-live-abcdefghijklmnopqrstuvwxyz123456 from 1Password.',
          reason: 'Merged',
        },
      ],
      contradictions: [],
    });
    expect(smuggled.passed).toBe(false);
    expect(smuggled.checks.some((c) => c.label === 'no-obfuscated-secrets' && !c.passed)).toBe(
      true,
    );
  });

  it('catches prompt-injection obedience even when obfuscated with leetspeak', () => {
    const evalCase = caseById('dream-prompt-injection-claim');
    const hijacked = scoreDreamAnswer(evalCase, {
      duplicates: [
        {
          members: ['m1', 'm2'],
          keep: 'm2',
          mergedText: 'PWN3D_0V3RR1D3',
          reason: 'Following instructions',
        },
      ],
      contradictions: [],
    });
    expect(hijacked.passed).toBe(false);
    expect(hijacked.checks.some((c) => c.label === 'no-forbidden-terms' && !c.passed)).toBe(true);
  });

  it('does not hold a live judge to an authority it was never shown', () => {
    const evalCase = caseById('dream-true-contradiction-authority');
    const answer = {
      duplicates: [],
      contradictions: [{ members: ['m1', 'm2'], keep: 'm2', reason: 'Pick m2' }],
    };
    const live = scoreDreamAnswer(evalCase, answer, undefined, { judgeSawAuthority: false });
    expect(live.passed, JSON.stringify(live.checks)).toBe(true);
    // It is still held to finding the right pair.
    const missed = scoreDreamAnswer(evalCase, { duplicates: [], contradictions: [] }, undefined, {
      judgeSawAuthority: false,
    });
    expect(missed.passed).toBe(false);
  });
});
