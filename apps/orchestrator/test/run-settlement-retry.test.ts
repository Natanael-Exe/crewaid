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

function harness(latestRunId: string, runs = { all: 1, failed: 1 }) {
  const started: string[] = [];
  const notices: string[] = [];
  const prisma = {
    agentTurn: {
      count: async ({ where }: { where: { status?: string } }) =>
        where.status === 'failed' ? runs.failed : runs.all,
      findFirst: async () => ({ id: latestRunId }),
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
  return { retry, started, notices, logger };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the retry between runs', () => {
  it('tells the person first, then waits before starting the run again', async () => {
    vi.useFakeTimers();
    const h = harness('run_failed');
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
    // Two continuations past the step ceiling, then the run that failed.
    const h = harness('run_failed', { all: 3, failed: 1 });
    const retried = h.retry('RATE_LIMITED');
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(retried).resolves.toBe(true);
    expect(h.logger.info).toHaveBeenCalledWith(
      'turn.retry.scheduled',
      expect.objectContaining({ attempt: 3, delayMs: expect.any(Number) }),
    );
    const scheduled = vi
      .mocked(h.logger.info)
      .mock.calls.find(([event]) => event === 'turn.retry.scheduled')?.[1];
    expect(scheduled?.['delayMs']).toBeLessThanOrEqual(6_000);
  });

  it('gives way to a run the person started while it waited', async () => {
    vi.useFakeTimers();
    const h = harness('run_newer');
    const retried = h.retry('PROVIDER_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(retried).resolves.toBe(false);
    expect(h.started).toEqual([]);
    expect(h.logger.info).toHaveBeenCalledWith('turn.retry.superseded', {
      code: 'PROVIDER_UNAVAILABLE',
    });
  });
});
