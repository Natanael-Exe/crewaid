import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentValidationPool } from '../src/agent/policy/argument-validation-pool.js';
import { pluginArgumentValidator } from '../src/agent/policy/validate-arguments.js';
import { inlineJsonSchemaRefs } from '../src/agent/tool-contract.js';

/**
 * A plugin's argument schema is written by whoever runs the plugin's server, and
 * it decides how much work checking a call takes. These are schemas written to
 * take all of it.
 */

/** Backtracks through 2^n ways to split n letters before it can say no. */
const BACKTRACKING = { type: 'string', pattern: '^(a+)+$' };
const BACKTRACKING_INPUT = `${'a'.repeat(48)}!`;

/** Each definition names the next twice, so checking one value visits 2^n of them. */
function doublingSchema(depth: number) {
  const definitions: Record<string, object> = { [`d${depth}`]: { type: 'object' } };
  for (let n = 0; n < depth; n += 1) {
    const next = { $ref: `#/definitions/d${n + 1}` };
    definitions[`d${n}`] = { allOf: [next, next] };
  }
  return { definitions, $ref: '#/definitions/d0' };
}

describe('checking arguments against a hostile schema', () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    rejections.length = 0;
  });

  it.each([
    ['a pattern that backtracks', BACKTRACKING, BACKTRACKING_INPUT],
    ['references that double', doublingSchema(40), {}],
  ])('refuses %s while the server keeps answering', async (_name, schema, input) => {
    let ticks = 0;
    const heartbeat = setInterval(() => (ticks += 1), 10);
    try {
      const verdict = await pluginArgumentValidator(schema)(input);
      expect(verdict).toEqual({ ok: false, reason: expect.stringContaining('too long') });
      // The check gave up after about a second, all of which stayed usable.
      expect(ticks).toBeGreaterThan(20);
    } finally {
      clearInterval(heartbeat);
    }
  });

  it('refuses a schema that refers to itself without end', async () => {
    const endless = { definitions: { a: { $ref: '#/definitions/a' } }, $ref: '#/definitions/a' };
    expect((await pluginArgumentValidator(endless)({})).ok).toBe(false);
  });

  it('refuses an asynchronous schema, whose answer would always read as yes', async () => {
    process.on('unhandledRejection', onRejection);
    const verdict = await pluginArgumentValidator({
      $async: true,
      type: 'object',
      properties: { to: { type: 'string' } },
      required: ['to'],
    })({ wrong: 1 });
    expect(verdict.ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rejections).toEqual([]);
  });

  it('still enforces ordinary patterns, including ones that look ahead', async () => {
    const validate = pluginArgumentValidator({
      type: 'object',
      properties: { id: { type: 'string', pattern: '^(?!0)[0-9]{1,6}$' } },
    });
    expect((await validate({ id: '42' })).ok).toBe(true);
    expect((await validate({ id: '042' })).ok).toBe(false);
  });

  it('gives each of many calls at once its own answer', async () => {
    const validate = pluginArgumentValidator({ type: 'integer', maximum: 20 });
    const verdicts = await Promise.all(Array.from({ length: 40 }, (_, n) => validate(n)));
    expect(verdicts.map((verdict) => verdict.ok)).toEqual(
      Array.from({ length: 40 }, (_, n) => n <= 20),
    );
  });
});

describe('ArgumentValidationPool', () => {
  const pools: ArgumentValidationPool[] = [];
  const pool = (options: ConstructorParameters<typeof ArgumentValidationPool>[0]) => {
    const made = new ArgumentValidationPool(options);
    pools.push(made);
    return made;
  };
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(pools.splice(0).map((made) => made.close()));
  });
  const slow = { key: 'slow', schema: BACKTRACKING, input: BACKTRACKING_INPUT };
  const fine = { key: 'fine', schema: { type: 'string' }, input: 'x' };

  it('refuses a schema that ran out of time at once, for a while', async () => {
    let now = 0;
    const checks = pool({ size: 1, timeoutMs: 100, refuseForMs: 60_000, now: () => now });
    expect((await checks.check(slow)).ok).toBe(false);

    // Otherwise repeating the call would hold the workers everyone shares.
    // Answered before the event loop turns, so no worker can have been asked.
    const turned = new Promise<'turned'>((resolve) => setImmediate(() => resolve('turned')));
    expect(await Promise.race([checks.check(slow), turned])).toMatchObject({ ok: false });

    // Only for a while: a busy machine can make an honest schema late once.
    now = 60_001;
    expect(await checks.check({ ...slow, input: 'aaa' })).toEqual({ ok: true });
  });

  it('answers calls queued behind one that ran out of time', async () => {
    const checks = pool({ size: 1, timeoutMs: 100 });
    const [first, second] = await Promise.all([checks.check(slow), checks.check(fine)]);
    expect(first.ok).toBe(false);
    expect(second).toEqual({ ok: true });
  });

  it('refuses, rather than waits forever, when its worker cannot start', async () => {
    const checks = pool({ size: 1, worker: new URL('./no-such-worker.js', import.meta.url) });
    expect(await checks.check(fine)).toEqual({
      ok: false,
      reason: expect.stringContaining('could not be checked'),
    });
  });
});

describe('inlining a remote schema’s references', () => {
  it('stops multiplying a definition that names the next one many times', () => {
    const naming = (next: string) => ({
      anyOf: Array.from({ length: 150 }, () => ({ $ref: `#/definitions/${next}` })),
    });
    const inlined = inlineJsonSchemaRefs({
      properties: { a: { $ref: '#/definitions/a', description: 'kept' } },
      ...naming('a'),
      definitions: { a: naming('b'), b: naming('c'), c: { type: 'string' } },
    } as never);
    const text = JSON.stringify(inlined);
    expect(text.length).toBeLessThan(2 * 1024 * 1024);
    expect(text).not.toContain('$ref');
    expect(text).toContain('kept');
  });

  it('still inlines a definition used many times', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 200 }, (_, n) => [`p${n}`, { $ref: '#/$defs/Money' }]),
    );
    const money = { type: 'object', properties: { amount: { type: 'number' } } };
    const inlined = inlineJsonSchemaRefs({
      type: 'object',
      properties,
      $defs: { Money: money },
    } as never);
    expect(inlined['properties']).toEqual(
      Object.fromEntries(Object.keys(properties).map((name) => [name, money])),
    );
  });
});
