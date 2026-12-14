import { setTimeout as delay } from 'node:timers/promises';
import type { Prisma } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * One skill-version write: read the highest version of `[botId, name]`, write
 * the next.
 *
 * WHY SERIALIZABLE, AND WHY RETRY
 *
 * Every writer of a skill version — the compile, an operator's edit, a
 * revision, `save_skill`, `revise_skill` — numbers the new row "highest + 1".
 * Two of them racing on one name read the same highest version and write the
 * same next one, and `@@unique([botId, name, version])` refuses the second
 * with P2002: a 500 for a save that would have succeeded a moment later, and
 * for the compile a recording settled FAILED with Prisma's words on it.
 * Serializable isolation turns the race into a P2034 serialization failure
 * where READ COMMITTED would let the read pass, and both codes mean the same
 * thing here: run the whole read-then-write again against what committed.
 *
 * The work is re-run whole, never resumed, so it must be a pure function of
 * the database (every read inside `work`, nothing carried in from outside).
 */
// Two full compile workers can finish eight same-name drafts together.
// Spread retries out after rollback, without holding a connection or
// repeating a provider call. Cap the total added delay below one second.
const ATTEMPTS = 10;

export async function withVersionWriteRetry<T>(
  prisma: Pick<PrismaService, '$transaction'>,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(work, { isolationLevel: 'Serializable' });
    } catch (error: unknown) {
      if (!isVersionWriteConflict(error)) throw error;
      last = error;
      if (attempt < ATTEMPTS) {
        const windowMs = Math.min(100, 4 * 2 ** (attempt - 1));
        await delay(1 + Math.floor(Math.random() * windowMs));
      }
    }
  }
  throw last;
}

const CONFLICT_SQLSTATES = new Set(['40001', '40P01', '23505']);
const CONFLICT_ADAPTER_KINDS = new Set(['TransactionWriteConflict', 'UniqueConstraintViolation']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function isConflictCause(value: unknown): boolean {
  const cause = asRecord(value);
  if (cause === null) return false;
  return (
    (typeof cause['originalCode'] === 'string' && CONFLICT_SQLSTATES.has(cause['originalCode'])) ||
    (typeof cause['kind'] === 'string' && CONFLICT_ADAPTER_KINDS.has(cause['kind']))
  );
}

/**
 * P2002 (unique key) and P2034 (serialization) from model queries, raw
 * `DriverAdapterError` commit conflicts surfaced directly from `@prisma/adapter-pg`
 * without a Prisma error code, plus P2010 when a raw lease fence (`$executeRaw`)
 * inside the Serializable transaction hits PostgreSQL 40001/40P01/23505.
 */
export function isVersionWriteConflict(error: unknown): boolean {
  const record = asRecord(error);
  if (record === null) return false;
  if (record['code'] === 'P2002' || record['code'] === 'P2034') return true;
  if (isConflictCause(record['cause'])) return true;
  if (record['code'] !== 'P2010') return false;
  const meta = asRecord(record['meta']);
  if (meta === null) return false;
  if (typeof meta['code'] === 'string' && CONFLICT_SQLSTATES.has(meta['code'])) return true;
  const adapterError = asRecord(meta['driverAdapterError']);
  return isConflictCause(adapterError?.['cause']);
}
