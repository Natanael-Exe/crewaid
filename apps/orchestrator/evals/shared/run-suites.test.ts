import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EvalFlags } from './flags.js';
import { EvalTelemetryCollector } from './model-env.js';
import { EMPTY_USAGE_SUMMARY, type EvalCaseResult } from './report.js';
import { runCases, runLiveSuites, type LiveSuite } from './run-suites.js';
import { scriptedModel } from './scripted-model.js';

const HAIKU = scriptedModel([], { kind: 'anthropic', id: 'claude-haiku-4-5' }).spec;
const GPT = scriptedModel([], { kind: 'openai', id: 'gpt-5-mini' }).spec;

function result(id: string, passed: boolean, error?: string): EvalCaseResult {
  return {
    id,
    category: 'unit',
    passed,
    score: passed ? 1 : 0,
    checks: [],
    usage: EMPTY_USAGE_SUMMARY,
    ...(error === undefined ? {} : { error }),
  };
}

function suite(name: string, results: readonly EvalCaseResult[]): LiveSuite {
  return {
    name,
    caseIds: results.map((r) => r.id),
    run: vi.fn<LiveSuite['run']>((_spec, selected) =>
      Promise.resolve(results.filter((r) => selected(r.id))),
    ),
  };
}

describe('evals/shared/run-suites', () => {
  let dir: string;
  let baselinePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crewaid-eval-run-'));
    baselinePath = join(dir, 'baselines', 'all.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (
    suites: readonly LiveSuite[],
    flags: Partial<EvalFlags> = {},
    models = [HAIKU],
  ): Promise<number> =>
    runLiveSuites({
      suites,
      models,
      flags: { updateBaseline: false, deferred: false, context: false, reportDir: dir, ...flags },
      write: () => undefined,
    });

  it('exits 1 on a failed case when there is no baseline to judge it by', async () => {
    expect(await run([suite('s', [result('a', true)])])).toBe(0);
    expect(await run([suite('s', [result('a', true), result('b', false)])])).toBe(1);
  });

  it('refuses a filter that matches no case instead of reporting a clean run', async () => {
    const s = suite('s', [result('a', true)]);
    await expect(run([s], { only: 'typo' })).rejects.toThrow(/typo/);
    expect(s.run).not.toHaveBeenCalled();
  });

  it('skips only the suites a filter does not reach', async () => {
    const first = suite('first', [result('dream-a', true)]);
    const second = suite('second', [result('tc-b', false)]);
    expect(await run([first, second], { only: 'dream' })).toBe(0);
    expect(second.run).not.toHaveBeenCalled();
  });

  it('records every suite and model in one baseline file and compares each with its own', async () => {
    const both = [suite('s1', [result('a', true)]), suite('s2', [result('b', false)])];
    expect(await run(both, { baselinePath, updateBaseline: true }, [HAIKU, GPT])).toBe(0);
    const file: unknown = JSON.parse(readFileSync(baselinePath, 'utf8'));
    expect(file).toMatchObject({ reports: { length: 4 } });

    // The known failure in s2 is not a regression.
    expect(await run(both, { baselinePath }, [HAIKU, GPT])).toBe(0);
    expect(await run([suite('s1', [result('a', false)])], { baselinePath }, [HAIKU])).toBe(1);
  });

  it('replaces only the entry it re-recorded', async () => {
    await run([suite('s1', [result('a', true)])], { baselinePath, updateBaseline: true }, [
      HAIKU,
      GPT,
    ]);
    await run([suite('s1', [result('a', false)])], { baselinePath, updateBaseline: true }, [GPT]);
    expect(await run([suite('s1', [result('a', true)])], { baselinePath }, [HAIKU])).toBe(0);
    expect(await run([suite('s1', [result('a', false)])], { baselinePath }, [HAIKU])).toBe(1);
    expect(await run([suite('s1', [result('a', false)])], { baselinePath }, [GPT])).toBe(0);
  });

  it('checks the baseline before it spends anything', async () => {
    const s = suite('s', [result('a', true)]);
    await expect(run([s], { baselinePath })).rejects.toThrow(/does not exist/);

    await run([suite('other', [result('a', true)])], { baselinePath, updateBaseline: true });
    await expect(run([s], { baselinePath })).rejects.toThrow(/no entry for s/);

    writeFileSync(baselinePath, '{"suite":"s"}');
    await expect(run([s], { baselinePath })).rejects.toThrow(/not an eval baseline/);
    await expect(run([s], { baselinePath, updateBaseline: true })).rejects.toThrow(
      /not an eval baseline/,
    );
    expect(s.run).not.toHaveBeenCalled();
  });

  it('never records a baseline from a run that did not finish every case', async () => {
    const s = suite('s', [result('a', true), result('b', false, 'HTTP 529')]);
    expect(await run([s], { baselinePath, updateBaseline: true })).toBe(1);
    expect(existsSync(baselinePath)).toBe(false);
  });

  it('exits 1 when a case errored, even if the baseline has it failing', async () => {
    await run([suite('s', [result('a', false)])], { baselinePath, updateBaseline: true });
    expect(await run([suite('s', [result('a', false, 'HTTP 529')])], { baselinePath })).toBe(1);
  });

  it('turns a thrown case into an error result and carries on', async () => {
    const results = await runCases(
      [
        { id: 'a', category: 'unit' },
        { id: 'b', category: 'unit' },
      ],
      () => true,
      new EvalTelemetryCollector(),
      (evalCase) =>
        evalCase.id === 'a'
          ? Promise.reject(new Error('HTTP 529'))
          : Promise.resolve(result('b', true)),
    );
    expect(results.map((r) => [r.id, r.passed, r.error])).toEqual([
      ['a', false, 'HTTP 529'],
      ['b', true, undefined],
    ]);
  });
});
