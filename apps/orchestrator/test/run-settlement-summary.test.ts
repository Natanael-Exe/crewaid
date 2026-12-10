import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import type { RunLease } from '../src/agent/persistence/run-lease.js';
import type { TurnBot } from '../src/agent/turn-assembly.js';
import type { ProducedTrigger, StoredTriggerStarter } from '../src/chat/chat-run.types.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { MessagesService } from '../src/messages/messages.service.js';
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

function harness(options: { runs?: readonly string[]; free?: (next: Started) => boolean } = {}) {
  const runs = options.runs ?? ['completed'];
  const started: Started[] = [];
  const notices: string[] = [];
  const prisma = {
    agentTurn: {
      count: async ({ where }: { where: { status?: string } }) =>
        runs.filter((status) => where.status === undefined || status === where.status).length,
      findFirst: async () => ({ id: lease.runId }),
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
  return { carryOn, started, notices };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a request that ends without a reply', () => {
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

  it('a summary run never asks for another summary', async () => {
    vi.stubEnv('AGENT_MAX_CONTINUATIONS', '1');
    const h = harness({ runs: ['completed', 'completed', 'completed'] });
    await expect(h.carryOn({ ...trigger, closing: true })).resolves.toBe(false);
    expect(h.started).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('the instruction asks for a short tool-less summary', () => {
    expect(noReplySummaryInstruction()).toBe(
      'Your work on this request has stopped. In 1–3 short lines tell the person what got done and what is left. Do not call tools.',
    );
  });
});
