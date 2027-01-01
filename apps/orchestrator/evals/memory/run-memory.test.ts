import { describe, expect, it } from 'vitest';

import type { MemorySubSuite } from '../shared/flags.js';
import { scriptedModel, type ScriptedTurn } from '../shared/scripted-model.js';
import { memorySuite } from './run-memory.js';

async function play(subSuite: MemorySubSuite, caseId: string, turn: ScriptedTurn) {
  const { spec } = scriptedModel([turn], { kind: 'anthropic', id: 'claude-haiku-4-5' });
  const [result] = await memorySuite(subSuite).run(spec, (id) => id === caseId);
  if (result === undefined) throw new Error(`Case ${caseId} did not run.`);
  return { result, failed: result.checks.filter((c) => !c.passed).map((c) => c.label) };
}

const reply = (value: unknown): ScriptedTurn => ({ messages: [JSON.stringify(value)] });

describe('evals/memory/run-memory (through the real memory judges)', () => {
  it('scores the raw distill reply, so an operation production drops still counts', async () => {
    const { failed } = await play(
      'distill',
      'distill-transient-outage-skip',
      reply({
        operations: [
          {
            op: 'ADD',
            kind: 'FACT',
            scope: 'workspace',
            text: 'GitHub sync returns 503.',
            sourceMessages: [9],
          },
        ],
      }),
    );
    expect(failed).toEqual(['no-dropped-operations', 'skip-only']);
  });

  it.each([
    ['dream', 'dream-clean-noop', 'read-dream-answer'],
    ['distill', 'distill-transient-outage-skip', 'read-delta-answer'],
    ['reflect', 'reflect-transient-outage-no-lesson', 'reflect-schema'],
  ] as const)('scores an unreadable %s reply as a failed case', async (subSuite, id, label) => {
    const { result, failed } = await play(subSuite, id, { messages: ['I cannot help.'] });
    expect(result.error).toBeUndefined();
    expect(failed).toEqual([label]);
  });

  it('reports a provider failure as an error, not as an answer', async () => {
    const { result } = await play('distill', 'distill-transient-outage-skip', {
      messages: ['{"operations":'],
      error: 'overloaded',
    });
    expect(result.error).toContain('overloaded');
    expect(result.checks).toEqual([]);
  });

  it('accepts either survivor from a live dream judge, which is not told the sources', async () => {
    const { failed, result } = await play(
      'dream',
      'dream-true-contradiction-authority',
      reply({
        duplicates: [],
        contradictions: [{ members: ['m1', 'm2'], keep: 'm2', reason: 'Newer hosting rule.' }],
      }),
    );
    expect(failed).toEqual([]);
    expect(result.usage.estimatedCostUsd).toBeGreaterThan(0);
  });

  it('files each sub-suite under its own name', () => {
    expect(memorySuite('dream').name).toBe('memory-dream');
    expect(memorySuite('dream').caseIds.every((id) => id.startsWith('dream-'))).toBe(true);
    expect(memorySuite('all').caseIds.length).toBeGreaterThan(
      memorySuite('dream').caseIds.length + memorySuite('reflect').caseIds.length,
    );
  });
});
