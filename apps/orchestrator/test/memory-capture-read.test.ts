import { describe, expect, it } from 'vitest';
import { MEMORY_FACT_MAX_CHARS } from '@crewaid/shared';
import { readDeltaAnswer } from '../src/memory/memory-distill.service.js';

const add = (text: string, sourceMessages: unknown = [1]) => ({
  op: 'ADD',
  kind: 'FACT',
  text,
  scope: 'workspace',
  sourceMessages,
});

describe('reading a memory capture answer', () => {
  it('keeps the sound operations when one fact runs over the limit', () => {
    const read = readDeltaAnswer({
      operations: [
        add('Northwind ships on Thursdays only.'),
        add('x'.repeat(MEMORY_FACT_MAX_CHARS + 7)),
        { op: 'CONFIRM', memoryId: 'mem_1', sourceMessages: [2] },
      ],
    });
    expect(read).toEqual({
      ok: true,
      dropped: 1,
      operations: [
        {
          op: 'ADD',
          kind: 'FACT',
          text: 'Northwind ships on Thursdays only.',
          scope: 'workspace',
          sourceMessages: [1],
        },
        { op: 'CONFIRM', memoryId: 'mem_1', sourceMessages: [2] },
      ],
    });
  });

  it('keeps the first five citations instead of refusing a sixth', () => {
    const read = readDeltaAnswer({
      operations: [add('Reports go out in English.', [3, 4, 11, 12, 13, 14])],
    });
    expect(read.ok && read.operations[0]).toMatchObject({ sourceMessages: [3, 4, 11, 12, 13] });
  });

  it('stops at eight operations and counts the rest as dropped', () => {
    const operations = Array.from({ length: 11 }, (_, i) => add(`Fact number ${String(i)}.`));
    const read = readDeltaAnswer({ operations });
    expect(read.ok && read.operations).toHaveLength(8);
    expect(read.ok && read.dropped).toBe(3);
  });

  it('ignores keys an operation does not define and nulls in optional fields', () => {
    const read = readDeltaAnswer({
      reasoning: 'talked about shipping',
      operations: [
        { ...add('Ops lead is Claire.'), confidence: 0.9, scope: null },
        {
          op: 'ADD_LESSON',
          toolName: null,
          domain: 'email',
          triggerPattern: 'SMTP 421 during send',
          failureClass: 'outage',
          suggestedAlternative: 'Queue the email and retry after ten minutes.',
          sourceMessages: [5],
          note: 'extra',
        },
      ],
    });
    expect(read.ok && read.operations).toEqual([
      { op: 'ADD', kind: 'FACT', text: 'Ops lead is Claire.', scope: 'bot', sourceMessages: [1] },
      {
        op: 'ADD_LESSON',
        domain: 'email',
        triggerPattern: 'SMTP 421 during send',
        failureClass: 'outage',
        suggestedAlternative: 'Queue the email and retry after ten minutes.',
        sourceMessages: [5],
      },
    ]);
  });

  it('drops operations with an unknown kind, no citation or no text', () => {
    const read = readDeltaAnswer({
      operations: [
        { op: 'ADD', kind: 'GOSSIP', text: 'x', sourceMessages: [1] },
        add('Uncited.', []),
        add(''),
        { op: 'DELETE', memoryId: 'mem_2' },
        'ADD this',
      ],
    });
    expect(read).toEqual({ ok: true, operations: [], dropped: 5 });
  });

  it('calls an answer without an operations list unreadable', () => {
    expect(readDeltaAnswer({ ops: [] })).toEqual({ ok: false, problem: 'no operations list' });
    expect(readDeltaAnswer([add('a')])).toEqual({ ok: false, problem: 'not an object' });
    expect(readDeltaAnswer('SKIP')).toEqual({ ok: false, problem: 'not an object' });
  });
});
