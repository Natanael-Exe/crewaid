import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { NativeToolInputs } from './native-tools.js';

const pairs = z
  .record(z.string(), z.object({ valid: z.unknown(), invalid: z.unknown() }))
  .parse(
    JSON.parse(
      readFileSync(new URL('../test-fixtures/native-tools.json', import.meta.url), 'utf8'),
    ),
  );
describe('D-175 shared native tool contracts', () => {
  it('requires a fixture pair for every catalog entry, with no orphan fixtures', () => {
    expect(Object.keys(pairs).sort()).toEqual(Object.keys(NativeToolInputs).sort());
  });
  for (const [name, schema] of Object.entries(NativeToolInputs)) {
    it(`${name} accepts its native arguments and rejects malformed input`, () => {
      expect(schema.safeParse(pairs[name]?.valid).success).toBe(true);
      expect(schema.safeParse(pairs[name]?.invalid).success).toBe(false);
    });
  }
});

describe('Work status and calendar contracts', () => {
  it('keeps list selectors out of mutations and accepts existing lowercase callers', () => {
    for (const status of ['open', 'any']) {
      expect(NativeToolInputs.task_list.parse({ status, assignee: 'Atlas' }).status).toBe(status);
      expect(NativeToolInputs.task_update.safeParse({ taskId: 't', status }).success).toBe(false);
    }
    expect(
      NativeToolInputs.task_update.parse({ taskId: 't', status: 'done', dueOn: null }),
    ).toEqual({ taskId: 't', status: 'done', dueOn: null });
    const schema = z.toJSONSchema(NativeToolInputs.task_update);
    expect(schema.properties?.['status']).toMatchObject({
      enum: expect.arrayContaining(['IN_REVIEW']),
    });
  });
  it('rejects impossible dates while retaining leap days', () => {
    expect(
      NativeToolInputs.task_create.safeParse({ title: 'Ship', dueOn: '2025-02-29' }).success,
    ).toBe(false);
    expect(NativeToolInputs.task_list.safeParse({ occursFrom: '2028-02-29' }).success).toBe(true);
  });
  it('accepts revise_skill with runId and failureCategory and rejects unknown categories', () => {
    expect(
      NativeToolInputs.revise_skill.safeParse({
        name: 'export_csv',
        runId: 'run-123',
        failureCategory: 'wrong_result',
        failureSummary: 'Expected 12 rows; observed 0.',
        updatedScript: 'export default async function() {}',
      }).success,
    ).toBe(true);
    expect(
      NativeToolInputs.revise_skill.safeParse({
        name: 'export_csv',
        failureCategory: 'invented_category',
        failureSummary: 'Expected 12 rows; observed 0.',
        updatedScript: 'export default async function() {}',
      }).success,
    ).toBe(false);
  });
});

describe('Desktop tool captureAfter and mouse_drag contracts', () => {
  it('accepts captureAfter boolean on mouse_click, mouse_scroll, and keyboard and rejects non-booleans', () => {
    expect(NativeToolInputs.mouse_click.parse({ x: 100, y: 40, captureAfter: true })).toEqual({
      x: 100,
      y: 40,
      captureAfter: true,
    });
    expect(
      NativeToolInputs.mouse_click.safeParse({ x: 100, y: 40, captureAfter: 'yes' }).success,
    ).toBe(false);

    expect(
      NativeToolInputs.mouse_scroll.parse({ direction: 'down', captureAfter: true }),
    ).toEqual({
      direction: 'down',
      captureAfter: true,
    });
    expect(
      NativeToolInputs.mouse_scroll.safeParse({ direction: 'down', captureAfter: 'yes' }).success,
    ).toBe(false);

    expect(NativeToolInputs.keyboard.parse({ text: 'hello', captureAfter: true })).toEqual({
      text: 'hello',
      captureAfter: true,
    });
    expect(
      NativeToolInputs.keyboard.safeParse({ text: 'hello', captureAfter: 'yes' }).success,
    ).toBe(false);
  });
});
