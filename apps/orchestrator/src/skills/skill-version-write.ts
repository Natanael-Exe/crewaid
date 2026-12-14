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

/** P2002 (the version key) and P2034 (serialization): both "someone else wrote first". */
export function isVersionWriteConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return error.code === 'P2002' || error.code === 'P2034';
}
