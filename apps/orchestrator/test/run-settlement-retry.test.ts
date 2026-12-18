import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelErrorCode } from '@crewaid/shared';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import type { RunLease } from '../src/agent/persistence/run-lease.js';
import type { TurnBot } from '../src/agent/turn-assembly.js';
import type { ProducedTrigger, StoredTriggerStarter } from '../src/chat/chat-run.types.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import type { TurnLimitStop } from '../src/agent/turn-limits.js';
import { MAX_RUN_RETRIES } from '../src/agent/turn-retry.js';

/**
 * The retry between runs comes after the run's own retries failed, so it
 * waits before starting again, and it gives way to anything the person
 * started in the meantime.
 */

const lease: RunLease = {
  userId: 'user_1',
  botId: 'bot_a',
  threadId: 'thread_a',
  runId: 'run_failed',
  workerId: 'worker',
  epoch: 1,
};
const bot = { id: 'bot_a' } as TurnBot;
const trigger: ProducedTrigger = {
  triggerMessageId: 'msg_1',
  triggerContent: 'apply to the job',
  chainId: null,
  hopCount: 0,
};

function harness(runs: readonly string[] = ['failed']) {
  const started: string[] = [];
  const notices: string[] = [];
  const latestRunId = vi.fn(() => lease.runId);
  const prisma = {
    agentTurn: {
      count: async ({ where }: { where: { status?: string } }) =>
        runs.filter((status) => where.status === undefined || status === where.status).length,
      // Newest first, as `consecutiveFailedRuns` asks for them.
      findMany: async ({ take }: { take: number }) =>
        runs.slice(0, take).map((status, index) => ({
          id: index === 0 ? lease.runId : `older_run_${index}`,
          status,
        })),
      findFirst: async () => ({ id: latestRunId() }),
    },
    workflowChainState: { findFirst: async () => null },
  } as unknown as PrismaService;
  const messages = {
    createSystemMessage: async ({ content }: { content: string }) => {
      notices.push(content);
      return { id: `notice_${notices.length}`, content };
    },
  } as unknown as MessagesService;
  const events = { emitCreated: () => undefined } as unknown as TurnEventBus;
  const service = new RunSettlementService(prisma, events, messages);
  const runStored: StoredTriggerStarter = async (_userId, _bot, _thread, next) => {
    started.push(next.continuation ?? '');
    return { settled: Promise.resolve() };
  };
  const logger = { info: vi.fn(), warn: vi.fn() } as unknown as StructuredLogger;
  const retry = (code: ModelErrorCode): Promise<boolean> =>
    (
      service as unknown as {
        continueAfterRetryableFailure: (
          lease: RunLease,
          bot: TurnBot,
          trigger: ProducedTrigger,
          error: { code: ModelErrorCode; message: string },
          logger: StructuredLogger,
          runStored: StoredTriggerStarter,
        ) => Promise<boolean>;
      }
    ).continueAfterRetryableFailure(lease, bot, trigger, { code, message: '' }, logger, runStored);
  const carryOn = (): Promise<boolean> =>
    (
      service as unknown as {
        continueAfterLimit: (
          lease: RunLease,
          bot: TurnBot,
          trigger: ProducedTrigger,
          stop: TurnLimitStop,
          logger: StructuredLogger,
          runStored: StoredTriggerStarter,
        ) => Promise<boolean>;
      }
    ).continueAfterLimit(
      lease,
      bot,
      trigger,
      { kind: 'steps', limit: 25, observed: 25 },
      logger,
      runStored,
    );
  return { retry, carryOn, started, notices, logger, latestRunId };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('the retry between runs', () => {
  it('tells the person first, then waits before starting the run again', async () => {
    vi.useFakeTimers();
    const h = harness();
    const retried = h.retry('RATE_LIMITED');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.notices).toEqual([
      'The connection to the model was interrupted. Retrying automatically.',
    ]);
    expect(h.started).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(retried).resolves.toBe(true);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toContain('RATE_LIMITED');
    expect(h.logger.info).toHaveBeenCalledWith(
      'turn.retry.scheduled',
      expect.objectContaining({ code: 'RATE_LIMITED', attempt: 1, delayMs: expect.any(Number) }),
    );
  });

  it('waits as for a first failure after runs that only carried on past a ceiling', async () => {
    vi.useFakeTimers();
    // Many continuations past the step ceiling, then the run that failed.
    const h = harness(['failed', ...Array.from({ length: 39 }, () => 'completed')]);
    const retried = h.retry('RATE_LIMITED');
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(retried).resolves.toBe(true);
    expect(h.logger.info).toHaveBeenCalledWith(
      'turn.retry.scheduled',
      expect.objectContaining({ attempt: 1, delayMs: expect.any(Number) }),
    );
    const scheduled = vi
      .mocked(h.logger.info)
      .mock.calls.find(([event]) => event === 'turn.retry.scheduled')?.[1];
    expect(scheduled?.['delayMs']).toBeLessThanOrEqual(6_000);
  });

  it('stops once the provider has failed every retry in a row', async () => {
    const h = harness(Array.from({ length: MAX_RUN_RETRIES + 1 }, () => 'failed'));
    await expect(h.retry('PROVIDER_UNAVAILABLE')).resolves.toBe(false);
    expect(h.started).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(h.logger.info).toHaveBeenCalledWith('turn.retry.exhausted', {
      code: 'PROVIDER_UNAVAILABLE',
      retries: MAX_RUN_RETRIES,
    });
  });

  it('keeps retrying past the default when AGENT_MAX_RUN_RETRIES allows more', async () => {
    vi.stubEnv('AGENT_MAX_RUN_RETRIES', String(MAX_RUN_RETRIES + 3));
    vi.useFakeTimers();
    const h = harness(Array.from({ length: MAX_RUN_RETRIES + 1 }, () => 'failed'));
    const retried = h.retry('PROVIDER_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(retried).resolves.toBe(true);
    expect(h.started).toHaveLength(1);
    expect(h.logger.info).toHaveBeenCalledWith(
      'turn.retry.started',
      expect.objectContaining({ attempt: MAX_RUN_RETRIES + 1, of: MAX_RUN_RETRIES + 3 }),
    );
  });

  it('does not retry at all when AGENT_MAX_RUN_RETRIES is 0', async () => {
    vi.stubEnv('AGENT_MAX_RUN_RETRIES', '0');
    const h = harness(['failed']);
    await expect(h.retry('PROVIDER_UNAVAILABLE')).resolves.toBe(false);
    expect(h.started).toEqual([]);
  });

  it('gives way to a run the person started while it waited', async () => {
    vi.useFakeTimers();
    const h = harness();
    const retried = h.retry('PROVIDER_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(1_000);
    h.latestRunId.mockReturnValue('run_newer');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(retried).resolves.toBe(false);
    expect(h.started).toEqual([]);
    expect(h.logger.info).toHaveBeenCalledWith('turn.retry.superseded', {
      code: 'PROVIDER_UNAVAILABLE',
    });
  });
});

describe('carrying on past a step ceiling', () => {
  it('continues past the former four-continuation default', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', undefined);
    const h = harness(Array.from({ length: 200 }, () => 'completed'));
    vi.unstubAllEnvs();
    await expect(h.carryOn()).resolves.toBe(true);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toContain('Continue the work from where it stopped');
    expect(h.notices).toEqual([]);
    expect(h.logger.info).toHaveBeenCalledWith('turn.continuation.started', {
      limit: 'steps',
      continuation: 200,
    });
  });

  it('closes once after the fourth automatic continuation when configured', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '4');
    const h = harness(Array.from({ length: 5 }, () => 'completed'));
    await expect(h.carryOn()).resolves.toBe(true);
    expect(h.started).toEqual([expect.stringContaining('Do not call tools')]);
    expect(h.notices).toHaveLength(1);
  });

  it('still obeys an explicit AGENT_MAX_CONTINUATIONS ceiling when configured', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '2');
    try {
      const h = harness(['completed', 'completed', 'completed']);
      // The ceiling stops the work; the one run that follows only writes the
      // closing summary, so the person is not left without a reply.
      await expect(h.carryOn()).resolves.toBe(true);
      expect(h.started).toEqual([expect.stringContaining('Do not call tools')]);
      expect(h.notices).toEqual([
        expect.stringContaining('the most times it may keep going on its own'),
      ]);
      expect(h.logger.info).toHaveBeenCalledWith('turn.continuation.exhausted', {
        limit: 'steps',
        continuations: 2,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not spend the ceiling continuation budget on failed or interrupted runs', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    try {
      const h = harness(['completed', 'failed', 'interrupted']);
      await expect(h.carryOn()).resolves.toBe(true);
      expect(h.started).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stops immediately when AGENT_MAX_CONTINUATIONS=0', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '0');
    try {
      const h = harness(['completed']);
      await expect(h.carryOn()).resolves.toBe(true);
      expect(h.started).toEqual([expect.stringContaining('Do not call tools')]);
      expect(h.notices).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
