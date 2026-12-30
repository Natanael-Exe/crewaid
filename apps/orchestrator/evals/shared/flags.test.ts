import { describe, expect, it } from 'vitest';

import { parseEvalFlags } from './flags.js';

const cwd = '/repo/apps/orchestrator';

describe('evals/shared/flags', () => {
  it('reads both spellings of an option and drops a leading separator', () => {
    const flags = parseEvalFlags('memory', ['--', '--only=dream', '--suite', 'distill'], {}, cwd);
    expect(flags).toMatchObject({ only: 'dream', suite: 'distill', updateBaseline: false });
  });

  it('refuses a misspelled option instead of running the whole paid suite', () => {
    expect(() => parseEvalFlags('memory', ['--ony', 'dream'], {}, cwd)).toThrow(/--ony/);
    expect(() => parseEvalFlags('memory', ['dream'], {}, cwd)).toThrow(/dream/);
    // What `--only "$CASE"` becomes when the variable is unset.
    expect(() => parseEvalFlags('memory', ['--only', ''], {}, cwd)).toThrow(/--only/);
  });

  it('refuses an option the command does not have', () => {
    expect(() => parseEvalFlags('proactive', ['--deferred'], {}, cwd)).toThrow(/--deferred/);
    expect(parseEvalFlags('all', ['--deferred', '--suite', 'dream'], {}, cwd)).toMatchObject({
      deferred: true,
      suite: 'dream',
    });
  });

  it('refuses an unknown memory suite', () => {
    expect(() => parseEvalFlags('memory', ['--suite', 'dreams'], {}, cwd)).toThrow(/dreams/);
  });

  it('refuses a baseline update that would record nothing or only part of a suite', () => {
    expect(() => parseEvalFlags('memory', ['--update-baseline'], {}, cwd)).toThrow(/--baseline/);
    expect(() =>
      parseEvalFlags(
        'memory',
        ['--baseline', 'b.json', '--update-baseline', '--only', 'dream'],
        {},
        cwd,
      ),
    ).toThrow(/--only/);
  });

  it('resolves paths from where the command was typed, not from the package pnpm runs it in', () => {
    const argv = ['--baseline', '.artifacts/evals/memory.json', '--report-dir', 'out'];
    expect(parseEvalFlags('memory', argv, { INIT_CWD: '/repo' }, cwd)).toMatchObject({
      baselinePath: '/repo/.artifacts/evals/memory.json',
      reportDir: '/repo/out',
    });
    expect(parseEvalFlags('memory', [], { INIT_CWD: '/repo' }, cwd).reportDir).toBe(
      '/repo/.artifacts/evals',
    );
    expect(parseEvalFlags('memory', argv, {}, cwd).reportDir).toBe(`${cwd}/out`);
  });

  it('takes deferred mode from the flag or the production environment variable', () => {
    expect(parseEvalFlags('tool-choice', [], {}, cwd).deferred).toBe(false);
    expect(parseEvalFlags('tool-choice', [], { AGENT_DEFERRED_TOOLS: 'true' }, cwd).deferred).toBe(
      true,
    );
  });
});
