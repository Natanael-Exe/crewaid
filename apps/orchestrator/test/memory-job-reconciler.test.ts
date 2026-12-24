import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { MemoryDistillService } from '../src/memory/memory-distill.service.js';
import type { MemoryJobService } from '../src/memory/memory-job.service.js';
import { MemoryJobReconciler } from '../src/memory/memory-job-reconciler.service.js';

const BACKLOG_SCAN_MS = 15 * 60_000;

/**
 * The server installs no `unhandledRejection` handler, so a rejection that
 * escapes a timer ends the process. Vitest reports one as a failed run too, but
 * only after the fact; these tests catch it by name.
 */
describe('MemoryJobReconciler timers', () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => void unhandled.push(reason);

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', record);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.stubEnv('AGENT_MEMORY_DISTILL_INTERVAL_MS', '60000');
  });

  afterEach(() => {
    process.off('unhandledRejection', record);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('survives a backlog scan that cannot reach the database', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const listDueBots = vi.fn(async () => {
      throw new Error('connection terminated');
    });
    const reconciler = new MemoryJobReconciler(
      { $queryRaw: async () => [] } as unknown as PrismaService,
      { listDueBots } as unknown as MemoryDistillService,
      {} as unknown as MemoryJobService,
    );

    reconciler.start();
    vi.advanceTimersByTime(BACKLOG_SCAN_MS);
    // Node reports an unhandled rejection once the microtask queue has drained.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await reconciler.onModuleDestroy();

    expect(listDueBots).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection terminated'));
  });
});
