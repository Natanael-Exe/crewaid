/**
 * Stored times are `timestamp` columns that Prisma fills in UTC, while the
 * database clock in raw SQL follows the session's time zone. A Postgres set to
 * any other zone must not move one against the other.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { MemoryService } from '../src/memory/memory.service.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { ownedThread } from './mod-ai06-owned-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const HOUR_MS = 60 * 60 * 1000;

/** The same database, as a server whose own time zone is `zone` would open it. */
function inZone(url: string, zone: string): string {
  const zoned = new URL(url);
  const options = zoned.searchParams.get('options');
  zoned.searchParams.set('options', [options, `-c TimeZone=${zone}`].filter(Boolean).join(' '));
  return zoned.toString();
}

describe.skipIf(!DATABASE_URL).each(['America/New_York', 'Asia/Tokyo'])(
  'a Postgres whose time zone is %s',
  (zone) => {
    let prisma: PrismaService;
    let owner: SignedInUser;
    let botId: string;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = inZone(DATABASE_URL!, zone);
      try {
        prisma = new PrismaService();
      } finally {
        process.env['DATABASE_URL'] = DATABASE_URL;
      }
      owner = await signIn(prisma, { label: 'time-zone' });
      ({ botId } = await ownedThread(prisma, owner.userId));
    });
    afterAll(async () => {
      await signOutAndDelete(prisma, owner.userId);
      await prisma.$disconnect();
    });

    it('is read in UTC on every connection of the pool', async () => {
      const zones = await Promise.all(
        Array.from(
          { length: 5 },
          () => prisma.$queryRaw<Array<{ zone: string; pid: number }>>`
            SELECT current_setting('TimeZone') AS zone, pg_backend_pid() AS pid FROM pg_sleep(0.1)`,
        ),
      );
      expect(new Set(zones.flat().map((row) => row.pid)).size).toBeGreaterThan(1);
      expect(new Set(zones.flat().map((row) => row.zone))).toEqual(new Set(['UTC']));
    });

    it('keeps the database clock in step with ours', async () => {
      const [clock] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
      expect(Math.abs(clock!.now.getTime() - Date.now())).toBeLessThan(HOUR_MS / 2);
    });

    it('forgets a memory when it expires, neither sooner nor later', async () => {
      for (const [text, left] of [
        ['The wombat report is due', HOUR_MS],
        ['The wombat report was lost', -HOUR_MS],
      ] as const)
        await prisma.memory.create({
          data: {
            userId: owner.userId,
            botId,
            kind: 'TASK_STATE',
            source: 'TOLD',
            text,
            expiresAt: new Date(Date.now() + left),
          },
        });
      const hits = await new MemoryService(prisma).search(owner.userId, botId, 'wombat report', 10);
      expect(hits.map((hit) => hit.text)).toEqual(['The wombat report is due']);
    });
  },
);
