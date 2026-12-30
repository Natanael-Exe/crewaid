import { resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';

export type EvalCommand = 'memory' | 'proactive' | 'tool-choice' | 'all';

const MEMORY_SUB_SUITES = ['all', 'dream', 'distill', 'reflect'] as const;
export type MemorySubSuite = (typeof MEMORY_SUB_SUITES)[number];

export interface EvalFlags {
  /** Case-insensitive part of a case id. */
  readonly only?: string | undefined;
  readonly baselinePath?: string | undefined;
  readonly updateBaseline: boolean;
  readonly reportDir: string;
  readonly suite?: MemorySubSuite | undefined;
  /** Defer built-in tools too, as `AGENT_DEFERRED_TOOLS=true` does in production. */
  readonly deferred: boolean;
  /** Print the offline tool budget instead of running the suite. */
  readonly context: boolean;
}

type Options = NonNullable<ParseArgsConfig['options']>;

const COMMON_OPTIONS = {
  only: { type: 'string' },
  baseline: { type: 'string' },
  'update-baseline': { type: 'boolean' },
  'report-dir': { type: 'string' },
} as const satisfies Options;
const SUITE_OPTION = { suite: { type: 'string' } } as const satisfies Options;
const DEFERRED_OPTION = { deferred: { type: 'boolean' } } as const satisfies Options;

const OPTIONS: Readonly<Record<EvalCommand, Options>> = {
  memory: { ...COMMON_OPTIONS, ...SUITE_OPTION },
  proactive: COMMON_OPTIONS,
  'tool-choice': { ...COMMON_OPTIONS, ...DEFERRED_OPTION, context: { type: 'boolean' } },
  all: { ...COMMON_OPTIONS, ...SUITE_OPTION, ...DEFERRED_OPTION },
};

/**
 * Reads one eval command's flags. Anything unrecognized is an error, because a
 * misspelled `--only` would otherwise run, and bill, every case.
 */
export function parseEvalFlags(
  command: EvalCommand,
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): EvalFlags {
  // `pnpm eval:memory -- --only x` hands the separator through.
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const { values } = parseArgs({
    args,
    options: OPTIONS[command],
    strict: true,
    allowPositionals: false,
  });
  const text = (name: string): string | undefined => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };

  // pnpm runs a package script inside the package; INIT_CWD is where it was typed.
  const from = env['INIT_CWD'] ?? cwd;
  const only = text('only');
  const baseline = text('baseline');
  const updateBaseline = values['update-baseline'] === true;
  if (updateBaseline && baseline === undefined) {
    throw new Error('--update-baseline needs --baseline <file> to say where to record it.');
  }
  if (only?.trim() === '') throw new Error('--only needs part of a case id.');
  if (updateBaseline && only !== undefined) {
    throw new Error('--update-baseline records whole suites; run it without --only.');
  }

  const suite = text('suite');
  const subSuite = MEMORY_SUB_SUITES.find((name) => name === suite);
  if (suite !== undefined && subSuite === undefined) {
    throw new Error(
      `Invalid --suite "${suite}". Expected one of: ${MEMORY_SUB_SUITES.join(', ')}.`,
    );
  }

  return {
    only,
    baselinePath: baseline === undefined ? undefined : resolve(from, baseline),
    updateBaseline,
    reportDir: resolve(from, text('report-dir') ?? '.artifacts/evals'),
    suite: subSuite,
    deferred: values['deferred'] === true || env['AGENT_DEFERRED_TOOLS'] === 'true',
    context: values['context'] === true,
  };
}
