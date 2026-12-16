import { readReapIntervalMs } from '../attachments/attachments.config.js';
import { readMemoryDistillIntervalMs } from '../agent/agent-loop.config.js';
import { readProactiveSweepIntervalMs } from '../proactive/proactive.config.js';
import { queueRedisUrl, readWorkerEnabled } from './queue-config.js';

type Env = Readonly<Record<string, string | undefined>>;

export const PROCESS_ROLES = ['combined', 'api', 'worker'] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];
export const WORKER_GROUPS = [
  'skills',
  'artifacts',
  'work',
  'memory',
  'interbot',
  'routines',
  'proactive',
  'telegram',
] as const;
export type WorkerGroup = (typeof WORKER_GROUPS)[number];

/** A server may only hand off groups that a standalone worker can take over. */
export const ENABLED_EXTERNAL_GROUPS: readonly WorkerGroup[] = [
  'skills',
  'artifacts',
  'work',
  'memory',
];

export interface ProcessPolicy {
  readonly role: ProcessRole;
  readonly redisUrl: string | null;
  readonly bullPrefix: string;
  readonly redisBusPrefix: string;
  readonly httpEnabled: boolean;
  readonly ownsSchedules: boolean;
  readonly routineSchedulesEnabled: boolean;
  readonly ownsMaintenance: boolean;
  readonly consumerGroups: ReadonlySet<WorkerGroup>;
  readonly disabledGroups: ReadonlySet<WorkerGroup>;
  readonly maxActiveDetachedRuns: number;
  readonly shutdownTimeoutMs: number;
}

export function hasTurnConsumers(groups: ReadonlySet<WorkerGroup>): boolean {
  return (
    groups.has('interbot') ||
    groups.has('routines') ||
    groups.has('proactive') ||
    groups.has('telegram')
  );
}

export function defaultShutdownTimeoutMs(groups: ReadonlySet<WorkerGroup>): number {
  if (hasTurnConsumers(groups)) return 660_000;
  // A compile can take three 180s model calls followed by a final write.
  if (groups.has('skills')) return 600_000;
  return groups.has('memory') ? 180_000 : 120_000;
}

function positiveInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = raw?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be a positive integer no greater than ${max}`);
  }
  return parsed;
}

export function readDbPoolMax(raw: string | undefined): number {
  return positiveInteger('DATABASE_POOL_MAX', raw, 10);
}

export function readWorkerMaxActiveRuns(raw: string | undefined): number {
  return positiveInteger('CREWAID_WORKER_MAX_ACTIVE_RUNS', raw, 4);
}

export function readWorkerShutdownTimeoutMs(
  raw: string | undefined,
  groups: ReadonlySet<WorkerGroup> = new Set(),
): number {
  // The watchdog runs five seconds later. Node turns timer overflow into a 1ms delay.
  return positiveInteger(
    'WORKER_SHUTDOWN_TIMEOUT_MS',
    raw,
    defaultShutdownTimeoutMs(groups),
    2_147_483_647 - 5_000,
  );
}

function externalGroups(name: string, raw: string | undefined): Set<WorkerGroup> {
  const groups = new Set<WorkerGroup>();
  if (!raw?.trim()) return groups;
  for (const token of raw.split(',')) {
    const group = WORKER_GROUPS.find((value) => value === token.trim());
    if (!group)
      throw new Error(`${name} must contain only groups from ${WORKER_GROUPS.join(', ')}`);
    if (!ENABLED_EXTERNAL_GROUPS.includes(group)) {
      throw new Error(`${name}: ${group} is not yet enabled for external workers`);
    }
    if (groups.has(group)) throw new Error(`${name} repeats ${group}`);
    groups.add(group);
  }
  return groups;
}

/** Legacy opt-outs only affect combined processes. A worker opts in explicitly. */
function combinedConsumers(env: Env): Set<WorkerGroup> {
  const routines = readWorkerEnabled('ROUTINE_WORKER', env['ROUTINE_WORKER']);
  const enabled: Record<WorkerGroup, boolean> = {
    skills: readWorkerEnabled('SKILL_COMPILE_WORKER', env['SKILL_COMPILE_WORKER']),
    artifacts: readReapIntervalMs(env['ARTIFACT_REAP_INTERVAL_MS']) > 0,
    work: routines,
    memory: readMemoryDistillIntervalMs(env['AGENT_MEMORY_DISTILL_INTERVAL_MS']) > 0,
    interbot: readWorkerEnabled('BOT_MESSAGE_WORKER', env['BOT_MESSAGE_WORKER']),
    routines,
    proactive: readProactiveSweepIntervalMs(env['PROACTIVE_SWEEP_INTERVAL_MS']) > 0,
    telegram:
      Boolean(env['TELEGRAM_PUBLIC_URL']?.trim()) &&
      readWorkerEnabled('TELEGRAM_WORKER', env['TELEGRAM_WORKER']),
  };
  return new Set(WORKER_GROUPS.filter((group) => enabled[group]));
}

export function resolveProcessPolicy(env: Env = process.env): ProcessPolicy {
  const role = env['CREWAID_PROCESS_ROLE']?.trim() || 'combined';
  if (role === 'api') throw new Error('CREWAID_PROCESS_ROLE=api is not yet enabled');
  if (role !== 'combined' && role !== 'worker') {
    throw new Error('CREWAID_PROCESS_ROLE must be combined or worker');
  }

  const redisUrl = queueRedisUrl(env['REDIS_URL']);
  const selected = externalGroups('CREWAID_WORKER_GROUPS', env['CREWAID_WORKER_GROUPS']);
  const disabledGroups = externalGroups(
    'CREWAID_DISABLED_WORKER_GROUPS',
    env['CREWAID_DISABLED_WORKER_GROUPS'],
  );
  if (role !== 'worker' && selected.size) {
    throw new Error('CREWAID_WORKER_GROUPS requires CREWAID_PROCESS_ROLE=worker');
  }
  if (role !== 'combined' && disabledGroups.size) {
    throw new Error('CREWAID_DISABLED_WORKER_GROUPS requires CREWAID_PROCESS_ROLE=combined');
  }
  if (role === 'worker' && !selected.size)
    throw new Error('A worker requires CREWAID_WORKER_GROUPS');
  if (redisUrl === null && (role !== 'combined' || disabledGroups.size)) {
    throw new Error('REDIS_URL is required when splitting queue consumers across processes');
  }

  const consumerGroups =
    role === 'combined' && redisUrl !== null ? combinedConsumers(env) : selected;
  // ROUTINE_WORKER is the legacy opt-out for both routine and series schedules.
  // Capture it before handing a consumer off to a separate process.
  const routineSchedulesEnabled = role === 'combined' && consumerGroups.has('routines');
  for (const group of disabledGroups) consumerGroups.delete(group);
  const httpEnabled = role !== 'worker';
  return {
    role,
    redisUrl,
    bullPrefix: env['CREWAID_BULL_PREFIX']?.trim() || 'bull',
    redisBusPrefix: env['CREWAID_REDIS_BUS_PREFIX']?.trim() || 'crewaid',
    httpEnabled,
    ownsSchedules: httpEnabled,
    routineSchedulesEnabled,
    ownsMaintenance: httpEnabled,
    consumerGroups,
    disabledGroups,
    maxActiveDetachedRuns: readWorkerMaxActiveRuns(env['CREWAID_WORKER_MAX_ACTIVE_RUNS']),
    shutdownTimeoutMs: readWorkerShutdownTimeoutMs(
      env['WORKER_SHUTDOWN_TIMEOUT_MS'],
      consumerGroups,
    ),
  };
}
