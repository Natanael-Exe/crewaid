import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import type { RunLease } from '../src/agent/persistence/run-lease.js';
import type { TurnBot } from '../src/agent/turn-assembly.js';
import type { ProducedTrigger, StoredTriggerStarter } from '../src/chat/chat-run.types.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import type { MemoryReflectService, ReflectCause } from '../src/memory/memory-reflect.service.js';
import { noReplySummaryInstruction, type TurnLimitStop } from '../src/agent/turn-limits.js';

/**
 * D-259: a request that stops for good without a reply ends with a short
 * summary from the bot, asked for once in a run with no tools, so the person
 * reads what got done and what is left instead of a wall of steps and a notice.
 */

const lease: RunLease = {
  userId: 'user_1',
  botId: 'bot_a',
  threadId: 'thread_a',
  runId: 'run_cut',
  workerId: 'worker',
  epoch: 1,
};
const bot = { id: 'bot_a' } as TurnBot;
const trigger: ProducedTrigger = {
  triggerMessageId: 'msg_1',
  triggerContent: 'apply to 100 jobs',
  chainId: null,
  hopCount: 0,
};
const stop: TurnLimitStop = { kind: 'steps', limit: 25, observed: 25 };

type Started = Parameters<StoredTriggerStarter>[3];

function harness(
  options: {
    runs?: readonly string[];
    free?: (next: Started) => boolean;
    halted?: boolean;
    superseded?: boolean;
  } = {},
) {
  const runs = options.runs ?? ['completed'];
  const started: Started[] = [];
  const notices: string[] = [];
  const prisma = {
    agentTurn: {
      count: async ({ where }: { where: { status?: string } }) =>
        runs.filter((status) => where.status === undefined || status === where.status).length,
      findFirst: async () => ({ id: options.superseded ? 'run_newer' : lease.runId }),
      findMany: async () =>
        runs.map((status, index) => ({ id: index === 0 ? lease.runId : `run_${index}`, status })),
    },
    workflowChainState: { findFirst: async () => (options.halted ? { chainId: 'chain_1' } : null) },
  } as unknown as PrismaService;
  const messages = {
    createSystemMessage: async ({ content }: { content: string }) => {
      notices.push(content);
      return { id: `notice_${notices.length}`, content };
    },
  } as unknown as MessagesService;
  const events = { emitCreated: () => undefined } as unknown as TurnEventBus;
  const reflections: Array<{ runId: string; cause: ReflectCause }> = [];
  const reflection = {
    scheduleForRun: async (input: { runId: string; cause: ReflectCause }) => {
      reflections.push({ runId: input.runId, cause: input.cause });
      return 'job_1';
    },
  } as unknown as MemoryReflectService;
  const service = new RunSettlementService(
    prisma,
    events,
    messages,
    undefined,
    undefined,
    undefined,
    reflection,
  );
  const runStored: StoredTriggerStarter = async (_userId, _bot, _thread, next) => {
    started.push(next);
    return (options.free ?? (() => true))(next) ? { settled: Promise.resolve() } : null;
  };
  const logger = { info: vi.fn(), warn: vi.fn() } as unknown as StructuredLogger;
  const carryOn = (from: ProducedTrigger = trigger, signal?: AbortSignal): Promise<boolean> =>
    (
      service as unknown as {
        continueAfterLimit: (
          lease: RunLease,
          bot: TurnBot,
          trigger: ProducedTrigger,
          stop: TurnLimitStop,
          logger: StructuredLogger,
          runStored: StoredTriggerStarter,
          signal?: AbortSignal,
        ) => Promise<boolean>;
      }
    ).continueAfterLimit(lease, bot, from, stop, logger, runStored, signal);
  const retryFailed = (from: ProducedTrigger = trigger, signal?: AbortSignal): Promise<boolean> =>
    (
      service as unknown as {
        continueAfterRetryableFailure: (
          lease: RunLease,
          bot: TurnBot,
          trigger: ProducedTrigger,
          error: { readonly code: string; readonly message: string },
          logger: StructuredLogger,
          runStored: StoredTriggerStarter,
          signal?: AbortSignal,
        ) => Promise<boolean>;
      }
    ).continueAfterRetryableFailure(
      lease,
      bot,
      from,
      { code: 'PROVIDER_UNAVAILABLE', message: 'temporarily unavailable' },
      logger,
      runStored,
      signal,
    );
  return {
    carryOn,
    retryFailed,
    started,
    notices,
    reflections,
    restore: (from: ProducedTrigger) => service.restoreContinuation(lease, bot, from),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a request that ends without a reply', () => {
  it.each([1, 4])('flags only the final working segment at cap %i', async (cap) => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', String(cap));
    for (let used = 0; used < cap; used++) {
      const h = harness({ runs: Array.from({ length: used + 1 }, () => 'completed') });
      await expect(h.carryOn()).resolves.toBe(true);
      expect(h.started[0]?.isFinalContinuation).toBe(used + 1 === cap ? true : undefined);
      expect(h.started[0]?.closing).toBeUndefined();
      // Work still carrying on has not failed; nothing to reflect on yet.
      expect(h.reflections).toEqual([]);
    }
  });

  it('retains the wrap-up instruction on a transient retry of the final segment', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ runs: ['failed'] });
      const retry = h.retryFailed({ ...trigger, isFinalContinuation: true });
      await vi.runAllTimersAsync();
      await expect(retry).resolves.toBe(true);
      expect(h.started).toEqual([expect.objectContaining({ isFinalContinuation: true })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores wrap-up on approval and a tool-free closing summary after lease recovery', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    const segment = harness({ runs: ['completed', 'interrupted'] });
    await expect(segment.restore({ ...trigger, resume: [] })).resolves.toMatchObject({
      isFinalContinuation: true,
    });
    const summary = harness({ runs: ['completed', 'completed'] });
    const restored = await summary.restore(trigger);
    expect(restored).toMatchObject({ closing: true, continuation: noReplySummaryInstruction() });
    await expect(summary.carryOn(restored)).resolves.toBe(false);
    expect(summary.started).toEqual([]);
  });

  it('an exhausted request asks for one tool-less summary run', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    const h = harness({ runs: ['completed', 'completed'] });
    // A run took the work over, so this settlement does not announce it.
    await expect(h.carryOn()).resolves.toBe(true);
    expect(h.notices).toEqual([expect.stringContaining('the most times it may keep going')]);
    expect(h.started).toEqual([
      expect.objectContaining({
        id: 'msg_1',
        continuation: noReplySummaryInstruction(),
        closing: true,
      }),
    ]);
    // Running out is worth one reflection on what the runs did.
    expect(h.reflections).toEqual([
      { runId: 'run_cut', cause: { kind: 'exhausted', limit: 'steps', continuations: 1 } },
    ]);
  });

  it('a server with carrying on turned off also asks for the summary', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '0');
    const h = harness();
    await expect(h.carryOn()).resolves.toBe(true);
    expect(h.notices).toHaveLength(1);
    expect(h.started).toEqual([expect.objectContaining({ closing: true })]);
  });

  it('no summary after Stop or busy', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    const stopped = harness({ runs: ['completed', 'completed'] });
    const controller = new AbortController();
    controller.abort();
    await expect(stopped.carryOn(trigger, controller.signal)).resolves.toBe(false);
    expect(stopped.started).toEqual([]);

    vi.unstubAllEnvs();
    // Another run holds the conversation: the continuation cannot start, and
    // the work is not over, so nothing is summarised.
    const busy = harness({ free: () => false });
    await expect(busy.carryOn()).resolves.toBe(false);
    expect(busy.started).toHaveLength(1);
    expect(busy.started[0]).not.toHaveProperty('closing');
  });

  it('a summary that cannot start leaves the announcement to this settlement', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    const h = harness({ runs: ['completed', 'completed'], free: () => false });
    await expect(h.carryOn()).resolves.toBe(false);
    expect(h.started).toEqual([expect.objectContaining({ closing: true })]);
  });

  it('a summary run never asks for another summary or retries after a provider error', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    const h = harness({ runs: ['completed', 'completed', 'completed'] });
    await expect(h.carryOn({ ...trigger, closing: true })).resolves.toBe(false);
    expect(h.started).toEqual([]);
    expect(h.notices).toEqual([]);

    const failed = harness({ runs: ['failed'] });
    await expect(failed.retryFailed({ ...trigger, closing: true })).resolves.toBe(false);
    expect(failed.started).toEqual([]);
    expect(failed.notices).toEqual([]);
  });

  it('AGENT_MAX_CONTINUATIONS=0 respects halted chains and superseded runs before summarising', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '0');
    const halted = harness({ halted: true });
    await expect(halted.carryOn({ ...trigger, chainId: 'chain_1' })).resolves.toBe(false);
    expect(halted.started).toEqual([]);
    expect(halted.notices).toEqual([]);

    const superseded = harness({ superseded: true });
    await expect(superseded.carryOn()).resolves.toBe(false);
    expect(superseded.started).toEqual([]);
    expect(superseded.notices).toEqual([]);
  });

  it('the instruction asks for a short tool-less summary', () => {
    expect(noReplySummaryInstruction()).toBe(
      'Your work on this request has stopped. In 1–3 short lines tell the person what got done and what is left. Do not call tools.',
    );
  });
});
