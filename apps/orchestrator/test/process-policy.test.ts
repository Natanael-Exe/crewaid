import { describe, expect, it } from 'vitest';
import { defaultShutdownTimeoutMs, readDbPoolMax, resolveProcessPolicy } from '../src/common/process-policy.js';
import { producerRedisConnection, redisConnection, workerRedisConnection } from '../src/common/queue-config.js';

const REDIS_URL = 'redis://127.0.0.1:6379';
const worker = { REDIS_URL, CREWAID_PROCESS_ROLE: 'worker', CREWAID_WORKER_GROUPS: 'skills' };

describe('combined process policy', () => {
  it('keeps Redis-free fallbacks and the existing prefixes by default', () => {
    expect(resolveProcessPolicy({})).toMatchObject({
      role: 'combined',
      redisUrl: null,
      bullPrefix: 'bull',
      redisBusPrefix: 'crewaid',
      httpEnabled: true,
      ownsSchedules: true,
      ownsMaintenance: true,
      consumerGroups: new Set(),
      disabledGroups: new Set(),
    });
  });

  it('consumes all configured queues when Redis is present', () => {
    expect(resolveProcessPolicy({ REDIS_URL }).consumerGroups).toEqual(
      new Set(['skills', 'artifacts', 'work', 'memory', 'interbot', 'routines', 'proactive']),
    );
  });

  it('preserves the shared routines/work switch and zero-interval opt-outs', () => {
    const policy = resolveProcessPolicy({
      REDIS_URL,
      ROUTINE_WORKER: 'false',
      ARTIFACT_REAP_INTERVAL_MS: '0',
      PROACTIVE_SWEEP_INTERVAL_MS: '0',
      AGENT_MEMORY_DISTILL_INTERVAL_MS: '0',
    });
    expect(policy.consumerGroups).toEqual(new Set(['skills', 'interbot']));
    expect(policy.disabledGroups.size).toBe(0);
  });

  it('respects skill, delivery and configured Telegram worker switches', () => {
    const env = {
      REDIS_URL,
      SKILL_COMPILE_WORKER: 'false',
      BOT_MESSAGE_WORKER: 'false',
      TELEGRAM_PUBLIC_URL: 'https://example.org',
      CREDENTIAL_KEY: '1'.repeat(64),
    };
    expect(resolveProcessPolicy(env).consumerGroups).toEqual(
      new Set(['artifacts', 'work', 'memory', 'routines', 'proactive', 'telegram']),
    );
    expect(
      resolveProcessPolicy({ ...env, TELEGRAM_WORKER: 'false' }).consumerGroups.has('telegram'),
    ).toBe(false);
  });

  it('keeps schedules on the API after an ops handoff and honors explicit opt-outs', () => {
    const split = { REDIS_URL, CREWAID_DISABLED_WORKER_GROUPS: 'artifacts,work' };
    const server = resolveProcessPolicy(split);
    expect(server.consumerGroups.has('work')).toBe(false);
    expect(server.consumerGroups.has('artifacts')).toBe(false);
    expect(server.routineSchedulesEnabled).toBe(true);
    expect(resolveProcessPolicy({ ...split, ROUTINE_WORKER: 'false' }).routineSchedulesEnabled).toBe(false);
    expect(resolveProcessPolicy({ ...worker, CREWAID_WORKER_GROUPS: 'work' }).routineSchedulesEnabled).toBe(false);
  });

  it('hands off skills over Redis and retains the other consumers and schedules', () => {
    const split = { CREWAID_DISABLED_WORKER_GROUPS: 'skills' };
    expect(() => resolveProcessPolicy(split)).toThrow(/REDIS_URL/);
    const policy = resolveProcessPolicy({ ...split, REDIS_URL });
    expect(policy.disabledGroups).toEqual(new Set(['skills']));
    expect(policy.consumerGroups).toEqual(
      new Set(['artifacts', 'work', 'memory', 'interbot', 'routines', 'proactive']),
    );
    expect(policy.ownsSchedules).toBe(true);
    expect(policy.ownsMaintenance).toBe(true);
  });
});

describe('worker process policy', () => {
  it('runs only explicitly selected consumers without server responsibilities', () => {
    expect(resolveProcessPolicy(worker)).toMatchObject({
      role: 'worker',
      redisUrl: REDIS_URL,
      consumerGroups: new Set(['skills']),
      disabledGroups: new Set(),
      shutdownTimeoutMs: 600_000,
      httpEnabled: false,
      ownsSchedules: false,
      ownsMaintenance: false,
    });
  });

  it('allows isolated prefixes and positive capacity and drain limits', () => {
    expect(
      resolveProcessPolicy({
        ...worker,
        CREWAID_BULL_PREFIX: 'jobs-test',
        CREWAID_REDIS_BUS_PREFIX: 'events-test',
        CREWAID_WORKER_MAX_ACTIVE_RUNS: '3',
        WORKER_SHUTDOWN_TIMEOUT_MS: '30000',
      }),
    ).toMatchObject({
      bullPrefix: 'jobs-test',
      redisBusPrefix: 'events-test',
      maxActiveDetachedRuns: 3,
      shutdownTimeoutMs: 30_000,
    });
  });

  it('gives operations workers two minutes, memory workers three minutes, and extends the drain when compiling', () => {
    expect(defaultShutdownTimeoutMs(new Set(['work', 'artifacts']))).toBe(120_000);
    expect(defaultShutdownTimeoutMs(new Set(['memory']))).toBe(180_000);
    expect(defaultShutdownTimeoutMs(new Set(['skills', 'work']))).toBe(600_000);
  });

  it('leaves five seconds for the watchdog before Node overflows its timer', () => {
    const max = 2_147_483_647 - 5_000;
    const policy = (ms: number) =>
      resolveProcessPolicy({ ...worker, WORKER_SHUTDOWN_TIMEOUT_MS: String(ms) });
    expect(policy(max).shutdownTimeoutMs).toBe(max);
    expect(() => policy(max + 1)).toThrow(/WORKER_SHUTDOWN_TIMEOUT_MS/);
  });

  it.each(['interbot', 'routines', 'proactive', 'telegram'] as const)(
    'allows time for the longest running group including %s',
    (group) => {
      expect(defaultShutdownTimeoutMs(new Set([group, 'skills']))).toBe(660_000);
    },
  );

  it.each([
    [{ ...worker, REDIS_URL: '  ' }, /REDIS_URL/],
    [{ REDIS_URL, CREWAID_PROCESS_ROLE: 'worker' }, /CREWAID_WORKER_GROUPS/],
    [{ ...worker, CREWAID_WORKER_GROUPS: 'skills,unknown' }, /CREWAID_WORKER_GROUPS/],
    [{ ...worker, CREWAID_WORKER_GROUPS: 'skills,' }, /CREWAID_WORKER_GROUPS/],
    [{ ...worker, CREWAID_WORKER_GROUPS: 'skills,skills' }, /CREWAID_WORKER_GROUPS/],
    [{ ...worker, CREWAID_DISABLED_WORKER_GROUPS: 'skills' }, /CREWAID_DISABLED_WORKER_GROUPS/],
    [{ REDIS_URL, CREWAID_WORKER_GROUPS: 'skills' }, /CREWAID_WORKER_GROUPS/],
    [{ REDIS_URL, CREWAID_PROCESS_ROLE: 'other' }, /CREWAID_PROCESS_ROLE/],
    [{ REDIS_URL, CREWAID_PROCESS_ROLE: 'api' }, /not yet enabled/i],
    [{ ...worker, CREWAID_WORKER_GROUPS: 'skills,interbot' }, /not yet enabled/i],
    [{ REDIS_URL, CREWAID_DISABLED_WORKER_GROUPS: 'routines' }, /not yet enabled/i],
    [{ REDIS_URL, ROUTINE_WORKER: 'no' }, /ROUTINE_WORKER/],
    [{ ...worker, CREWAID_WORKER_MAX_ACTIVE_RUNS: '0' }, /CREWAID_WORKER_MAX_ACTIVE_RUNS/],
    [{ ...worker, WORKER_SHUTDOWN_TIMEOUT_MS: '1.5' }, /WORKER_SHUTDOWN_TIMEOUT_MS/],
    [{ ...worker, WORKER_SHUTDOWN_TIMEOUT_MS: '2147483648' }, /WORKER_SHUTDOWN_TIMEOUT_MS/],
  ] as const)('rejects invalid or conflicting process settings %j', (env, message) => {
    expect(() => resolveProcessPolicy(env)).toThrow(message);
  });
});

it('defaults the database pool to ten connections and requires a positive integer', () => {
  expect(readDbPoolMax(undefined)).toBe(10);
  expect(readDbPoolMax('5')).toBe(5);
  for (const value of ['0', '-1', '2.5', 'many', '9007199254740992']) {
    expect(() => readDbPoolMax(value)).toThrow(/DATABASE_POOL_MAX/);
  }
});

it('bounds producer retries and keeps blocking workers connected through reconnects', () => {
  expect(producerRedisConnection(REDIS_URL)).toEqual({
    url: REDIS_URL,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
  });
  expect(workerRedisConnection(REDIS_URL)).toEqual({ url: REDIS_URL, maxRetriesPerRequest: null });
  expect(redisConnection(REDIS_URL)).toEqual(workerRedisConnection(REDIS_URL));
});
