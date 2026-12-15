import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_VARIABLES,
  environmentProblems,
  environmentSchema,
} from '../src/config/environment.js';

const SRC = join(import.meta.dirname, '..', 'src');
const ENV_EXAMPLE = join(import.meta.dirname, '..', '..', '..', 'infra', 'compose', '.env.example');

/** The core's sources: not its tests, not the Enterprise edition, not the CLI scripts. */
function coreSources(dir: string = SRC): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const rel = relative(SRC, path);
    if (rel === 'ee' || rel === 'cli') return [];
    if (statSync(path).isDirectory()) return coreSources(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

/**
 * The ways this codebase names an environment variable: an index or property
 * on `process.env` or an `env` parameter, a `requireEnv('X')`, a `*_VAR`
 * constant, a worker switch, a bounded-integer reader, an OAuth client pair,
 * and the R2 key list.
 */
const PATTERNS: readonly RegExp[] = [
  /(?:process\.env|\benv)\[['"]([A-Z][A-Z0-9_]+)['"]\]/g,
  /(?:process\.env|\benv)\.([A-Z][A-Z0-9_]+)\b/g,
  /\brequireEnv\(['"]([A-Z][A-Z0-9_]+)['"]\)/g,
  /\bconst [A-Z_]*VAR = ['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\breadWorkerEnabled\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\breadBoundedInteger\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\bsocialProvider\(\s*['"]([A-Z][A-Z0-9_]+)['"],\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\bclientEnv: \{ id: ['"]([A-Z][A-Z0-9_]+)['"], secret: ['"]([A-Z][A-Z0-9_]+)['"] \}/g,
  /\breadSwitch\(env, ['"]([A-Z][A-Z0-9_]+)['"]\)/g,
];

function variablesReadBy(files: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const names = PATTERNS.flatMap((pattern) =>
      [...source.matchAll(pattern)].flatMap((match) => match.slice(1).filter(Boolean)),
    );
    const r2 = /\bR2_KEYS = \[([^\]]+)\]/.exec(source)?.[1];
    if (r2 !== undefined)
      names.push(...[...r2.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? ''));
    for (const name of names) if (!found.has(name)) found.set(name, relative(SRC, file));
  }
  return found;
}

describe('the environment schema lists every variable the core reads', () => {
  const listed = new Set<string>(ENVIRONMENT_VARIABLES);

  it('finds reads to check (the scan itself works)', () => {
    const read = variablesReadBy(coreSources());
    expect(read.size).toBeGreaterThan(50);
    expect(read.get('DATABASE_URL')).toBe('prisma/prisma-client.factory.ts');
    expect(read.has('ARTIFACT_R2_BUCKET')).toBe(true);
    expect(read.has('GITHUB_CLIENT_SECRET')).toBe(true);
  });

  it('has an entry for every variable read anywhere in src/', () => {
    const unlisted = [...variablesReadBy(coreSources())]
      .filter(([name]) => !listed.has(name))
      .map(([name, file]) => `${name} (read in ${file})`);
    expect(unlisted).toEqual([]);
  });

  it('lists nothing twice', () => {
    expect(listed.size).toBe(ENVIRONMENT_VARIABLES.length);
  });

  it('documents every listed variable in infra/compose/.env.example', () => {
    const example = readFileSync(ENV_EXAMPLE, 'utf8');
    const documented = new Set(
      [...example.matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]),
    );
    expect(ENVIRONMENT_VARIABLES.filter((name) => !documented.has(name))).toEqual([]);
  });
});

describe('the environment schema checks with the readers', () => {
  const minimal = {
    CREWAID_EDITION: 'selfhosted',
    DATABASE_URL: 'postgresql://crewaid:crewaid@localhost:5432/crewaid',
    BETTER_AUTH_SECRET: 'a-test-secret-that-is-long-enough-000000',
    BETTER_AUTH_URL: 'http://localhost:3000',
  };

  it('accepts the smallest environment a self-hosted server boots with', () => {
    expect(environmentProblems(minimal)).toEqual([]);
  });

  it('accepts every background learning mode, in any case', () => {
    for (const mode of ['off', 'Shadow', 'REVIEW', '']) {
      expect(
        environmentProblems({
          ...minimal,
          AGENT_MEMORY_DREAM_MODE: mode,
          AGENT_MEMORY_REFLECT_MODE: mode === 'REVIEW' ? 'shadow' : mode,
          SKILL_AUTO_REPAIR: mode === '' ? '' : 'true',
        }),
      ).toEqual([]);
    }
    // Reflected lessons are never offered for review, so the mode does not exist.
    expect(
      environmentProblems({ ...minimal, AGENT_MEMORY_REFLECT_MODE: 'review' }).join('\n'),
    ).toContain('AGENT_MEMORY_REFLECT_MODE');
  });

  it('keeps legacy opt-outs independent from split storage and keyring requirements', () => {
    expect(
      environmentProblems({
        ...minimal,
        REDIS_URL: 'redis://localhost:6379',
        SKILL_COMPILE_WORKER: 'false',
      }),
    ).toEqual([]);
  });

  it('validates process settings and the database pool during boot', () => {
    const problems = environmentProblems({
      ...minimal,
      CREWAID_DISABLED_WORKER_GROUPS: 'skills',
      DATABASE_POOL_MAX: '0',
      CREWAID_WORKER_MAX_ACTIVE_RUNS: '0',
      WORKER_SHUTDOWN_TIMEOUT_MS: '-1',
    });
    expect(problems.join('\n')).toContain('REDIS_URL');
    expect(problems.join('\n')).toContain('DATABASE_POOL_MAX');
    expect(problems.join('\n')).toContain('CREWAID_WORKER_MAX_ACTIVE_RUNS');
    expect(problems.join('\n')).toContain('WORKER_SHUTDOWN_TIMEOUT_MS');
    expect(problems.join('\n')).toContain('CREWAID_CREDENTIAL_KEYRING');
    expect(problems.join('\n')).toContain('ARTIFACT_SHARED_FS');
  });

  const shared = {
    CREWAID_EDITION: minimal.CREWAID_EDITION,
    DATABASE_URL: minimal.DATABASE_URL,
    REDIS_URL: 'redis://localhost:6379',
    CREWAID_CREDENTIAL_KEYRING: JSON.stringify({ 1: '1'.repeat(64), 2: '2'.repeat(64) }),
    CREWAID_CREDENTIAL_KEY_ACTIVE: '2',
    ARTIFACT_DIR: '/shared/artifacts',
    ARTIFACT_SHARED_FS: 'true',
  };
  const worker = { ...shared, CREWAID_PROCESS_ROLE: 'worker', CREWAID_WORKER_GROUPS: 'skills' };
  const server = { ...minimal, ...shared, CREWAID_DISABLED_WORKER_GROUPS: 'skills' };

  it('skips HTTP and sandbox checks for a headless skills worker only', () => {
    const invalid = {
      BETTER_AUTH_URL: 'local',
      PORT: 'http',
      RATE_LIMIT_PER_MINUTE: '-1',
      SANDBOX_PROVIDER: 'invalid',
    };
    expect(environmentProblems({ ...worker, ...invalid })).toEqual([]);
    const problems = environmentProblems({ ...server, ...invalid }).join('\n');
    for (const key of Object.keys(invalid)) expect(problems).toContain(key);
  });

  describe.each([
    ['worker', worker],
    ['combined', server],
  ] as const)('%s side of a skills split', (_, env) => {
    it('accepts a shared disk and rotating provider keyring', () => {
      expect(environmentProblems(env)).toEqual([]);
    });

    it.each([
      ['DATABASE_URL', ''],
      ['REDIS_URL', ''],
      ['CREWAID_CREDENTIAL_KEYRING', ''],
      ['CREWAID_CREDENTIAL_KEYRING', 'invalid'],
      ['CREWAID_CREDENTIAL_KEY_ACTIVE', '3'],
      ['ARTIFACT_DIR', '   '],
      ['ARTIFACT_SHARED_FS', 'false'],
      ['ARTIFACT_SHARED_FS', ''],
    ])('rejects missing or invalid %s (%s)', (key, value) => {
      expect(environmentProblems({ ...env, [key]: value }).join('\n')).toContain(key);
    });

    it('rejects incomplete R2 settings even with shared disk', () => {
      const problems = environmentProblems({ ...env, ARTIFACT_R2_BUCKET: 'test' });
      expect(problems.join('\n')).toContain('ARTIFACT_R2_ACCESS_KEY_ID');
    });

    it('requires R2 for production cloud and accepts a complete bucket without disk', () => {
      const cloud = { ...env, NODE_ENV: 'production', CREWAID_EDITION: 'cloud' };
      expect(environmentProblems(cloud).join('\n')).toContain('ARTIFACT_R2_BUCKET');
      expect(
        environmentProblems({
          ...cloud,
          ARTIFACT_DIR: '',
          ARTIFACT_SHARED_FS: '',
          ARTIFACT_R2_ACCOUNT_ID: 'account',
          ARTIFACT_R2_ACCESS_KEY_ID: 'id',
          ARTIFACT_R2_SECRET_ACCESS_KEY: 'secret',
          ARTIFACT_R2_BUCKET: 'test',
        }),
      ).toEqual([]);
    });
  });

  it('reports every problem at once, not only the first', () => {
    const problems = environmentProblems({
      ...minimal,
      CREWAID_EDITION: '',
      BETTER_AUTH_URL: 'crewaid.local',
      PORT: 'http',
      LOG_LEVEL: 'loud',
      RATE_LIMIT_PER_MINUTE: '-1',
      SANDBOX_MAX_RUNNING: 'lots',
      CREWAID_SPEECH_PROVIDER: 'parrot',
      AGENT_MEMORY_DREAM_MODE: 'apply',
      AGENT_MEMORY_REFLECT_MODE: 'yes',
      SKILL_AUTO_REPAIR: 'sometimes',
      AGENT_TURN_CLOCK: 'maybe',
    });
    for (const variable of [
      'CREWAID_EDITION',
      'BETTER_AUTH_URL',
      'PORT',
      'LOG_LEVEL',
      'RATE_LIMIT_PER_MINUTE',
      'SANDBOX_MAX_RUNNING',
      'CREWAID_SPEECH_PROVIDER',
      'AGENT_MEMORY_DREAM_MODE',
      'AGENT_MEMORY_REFLECT_MODE',
      'SKILL_AUTO_REPAIR',
      'AGENT_TURN_CLOCK',
    ]) {
      expect(problems.join('\n')).toContain(variable);
    }
    // An invalid edition is one problem, not one per reader that needs it.
    expect(problems.filter((problem) => problem.includes('CREWAID_EDITION'))).toHaveLength(1);
  });

  it('requires what a boot cannot do without', () => {
    const problems = environmentProblems({ CREWAID_EDITION: 'selfhosted' });
    expect(problems).toEqual(
      expect.arrayContaining([
        'DATABASE_URL is required',
        'BETTER_AUTH_SECRET is required',
        'BETTER_AUTH_URL is required',
      ]),
    );
  });

  it('leaves the credential vaults optional, and never repeats key material back', () => {
    expect(environmentProblems({ ...minimal, CREWAID_CREDENTIAL_KEYRING: '' })).toEqual([]);
    const secret = 'not-json-but-could-be-a-key-0123456789abcdef';
    const problems = environmentProblems({ ...minimal, CREWAID_CREDENTIAL_KEYRING: secret });
    expect(problems.join('\n')).toContain('CREWAID_CREDENTIAL_KEYRING');
    expect(problems.join('\n')).not.toContain(secret);
  });

  it('hands every value back as the string it was, listed or not', () => {
    const parsed = environmentSchema.parse({ ...minimal, PORT: '8080', SOMETHING_ELSE: 'kept' });
    expect(parsed.PORT).toBe('8080');
    expect(parsed['SOMETHING_ELSE']).toBe('kept');
  });
});
