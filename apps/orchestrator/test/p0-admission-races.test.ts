import { describe, expect, it, vi } from 'vitest';
import { RunEventWakeups } from '../src/agent/persistence/run-event-log.js';
import {
  TanStackExecutionBackend,
  type TanStackExecutionPersistence,
} from '../src/agent/execution/tanstack-execution-backend.js';
import type {
  ExecutionPorts,
  ExecutionRequest,
} from '../src/agent/execution/execution-backend.port.js';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import type { RunLease } from '../src/agent/persistence/run-lease.js';
import type { TurnBot } from '../src/agent/turn-assembly.js';
import type { StoredTriggerStarter } from '../src/chat/chat-run.types.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import { ChatSendService } from '../src/chat/chat-send.service.js';
import { TanStackTurns } from '../src/agent/tanstack-turns.js';
import type { RunProducerService } from '../src/chat/run-producer.service.js';
import type { RunRecoveryService } from '../src/chat/run-recovery.service.js';
import { toolFixture } from './mod-ai02-harness.js';

describe('P0 Commit 3: atomic admission, cross-replica cancel, and settlement races', () => {
  describe('RunEventWakeups cancel channel', () => {
    it('delivers cancel signals locally and across the bridge', () => {
      const wakeupsA = new RunEventWakeups();
      const wakeupsB = new RunEventWakeups();
      wakeupsA.bridgeCancelTo((payload) => {
        wakeupsB.deliverCancel(payload);
      });

      const receivedA: unknown[] = [];
      const receivedB: unknown[] = [];
      const unsubA = wakeupsA.onCancel((payload) => receivedA.push(payload));
      const unsubB = wakeupsB.onCancel((payload) => receivedB.push(payload));

      wakeupsA.publishCancel({ userId: 'u1', botId: 'b1', targetRunId: 'run-42' });

      expect(receivedA).toEqual([{ userId: 'u1', botId: 'b1', targetRunId: 'run-42' }]);
      expect(receivedB).toEqual([{ userId: 'u1', botId: 'b1', targetRunId: 'run-42' }]);

      unsubA();
      unsubB();
      wakeupsA.publishCancel({ userId: 'u1', botId: 'b1' });
      expect(receivedA).toHaveLength(1);
      expect(receivedB).toHaveLength(1);
    });
  });

  describe('TanStackExecutionBackend pre-start abort closure', () => {
    it('closes the run row to aborted in persistence when signal is already aborted before runPersisted', async () => {
      const f = toolFixture([], [], { mode: 'FULL' });
      const closedUpdates: Array<{ runId: string; status: string }> = [];
      const boundarySpy = vi.fn(async (next: string, op: () => Promise<void>) => {
        await op();
        return next;
      });
      const backend = new TanStackExecutionBackend({
        resolveModel: vi.fn(async () => {
          throw new Error('must not resolve model on pre-aborted run');
        }),
        openPersistence: vi.fn(
          async (input: ExecutionRequest): Promise<TanStackExecutionPersistence> => ({
            persistence: {
              ...f.persistence,
              stores: {
                ...f.persistence.stores,
                runs: {
                  ...f.persistence.stores.runs,
                  update: async (runId, patch) => {
                    closedUpdates.push({ runId, status: String(patch.status) });
                  },
                },
              },
            },
            reserve: vi.fn(async () => undefined),
            withdraw: vi.fn(async () => undefined),
            assertLive: vi.fn(async () => undefined),
            boundary: boundarySpy,
            progress: async () => undefined,
            authorizeResume: f.authorizeResume,
            budget: {
              steps: 0,
              workingMs: 0,
              usage: {
                inputTokens: 0,
                outputTokens: 0,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                reportedCalls: 0,
                unreportedCalls: 0,
              },
            },
          }),
        ),
        loadAttachments: vi.fn(async () => new Map()),
        logger: { warn: vi.fn() },
      });

      const controller = new AbortController();
      controller.abort();

      const ports: ExecutionPorts = {
        signal: controller.signal,
        appendEvent: vi.fn(async () => undefined),
        checkpoint: vi.fn(async () => undefined),
        releaseForApproval: vi.fn(async () => undefined),
        persistUsage: vi.fn(async () => undefined),
        status: vi.fn(async () => undefined),
      };

      const outcome = await backend.execute(
        {
          model: { userId: 'owner', modelRef: 'fixture-model' },
          botId: 'owned-bot',
          threadId: f.threadId,
          runId: 'run-pre-aborted',
          triggerMessageId: 'u1',
          tools: f.resolved.toolSet,
          policy: f.policy,
          instructions: { botPrompt: 'Be helpful.' },
        },
        ports,
      );

      expect(outcome.status).toBe('aborted');
      expect(closedUpdates).toEqual([{ runId: 'run-pre-aborted', status: 'aborted' }]);
    });
  });

  describe('RunSettlementService durable priorityTriggerId, uncapped scan, and failed-run handoff', () => {
    function makeSettlementHarness(opts: {
      rows: Array<{
        id: string;
        sequence: number;
        author: 'USER' | 'BOT' | 'SYSTEM';
        fromBotId: string | null;
        expectReply: boolean;
        runId: string | null;
        chainId: string | null;
        hopCount: number;
        content: string;
      }>;
      claimedTriggers: string[];
      persistedPriorityTriggerId?: string | null;
    }) {
      const started: string[] = [];
      const prisma = {
        message: {
          findFirst: async ({ where }: { where: Record<string, unknown> }) => {
            if (typeof where['id'] === 'string') {
              return opts.rows.find((row) => row.id === where['id']) ?? null;
            }
            return null;
          },
          findMany: async ({
            where,
            take,
          }: {
            where: Record<string, unknown>;
            take?: number;
          }) => {
            const seqFilter = where['sequence'] as { gt?: number } | undefined;
            const filtered = opts.rows
              .filter((row) => row.runId === null)
              .filter((row) => seqFilter?.gt === undefined || row.sequence > seqFilter.gt)
              .sort((a, b) => b.sequence - a.sequence);
            return take === undefined ? filtered : filtered.slice(0, take);
          },
        },
        agentTurn: {
          findFirst: async () =>
            opts.persistedPriorityTriggerId === undefined
              ? null
              : { priorityTriggerId: opts.persistedPriorityTriggerId },
          findMany: async ({ where }: { where: { triggerMessageId: { in: string[] } } }) =>
            opts.claimedTriggers
              .filter((id) => where.triggerMessageId.in.includes(id))
              .map((triggerMessageId) => ({ triggerMessageId })),
        },
        workflowChainState: { findMany: async () => [] },
      } as unknown as PrismaService;

      const events = { emitRunSettled: vi.fn() } as unknown as TurnEventBus;
      const service = new RunSettlementService(prisma, events, {} as MessagesService);
      const runStored: StoredTriggerStarter = async (_u, _b, _t, trig) => {
        started.push(trig.id);
        return { settled: Promise.resolve() };
      };
      const logger = { info: vi.fn(), warn: vi.fn() } as unknown as StructuredLogger;
      const lease: RunLease = {
        userId: 'u1',
        botId: 'bot_a',
        threadId: 'thread_a',
        runId: 'run_1',
        workerId: 'w1',
        epoch: 1,
      };
      const bot = { id: 'bot_a' } as TurnBot;
      return { service, started, lease, bot, logger, runStored };
    }

    it('reads AgentTurn.priorityTriggerId on aborted runs when no in-memory id was passed (cross-replica)', async () => {
      const h = makeSettlementHarness({
        rows: [
          {
            id: 'u1',
            sequence: 1,
            author: 'USER',
            fromBotId: null,
            expectReply: true,
            runId: null,
            chainId: null,
            hopCount: 0,
            content: 'first',
          },
          {
            id: 'u_priority',
            sequence: 2,
            author: 'USER',
            fromBotId: null,
            expectReply: true,
            runId: null,
            chainId: null,
            hopCount: 0,
            content: 'stop and send',
          },
        ],
        claimedTriggers: ['u1'],
        persistedPriorityTriggerId: 'u_priority',
      });

      await h.service.settle(
        h.lease,
        h.bot,
        { triggerMessageId: 'u1', triggerContent: 'first', chainId: null, hopCount: 0 },
        { status: 'aborted' },
        h.logger,
        h.runStored,
      );

      expect(h.started).toEqual(['u_priority']);
    });

    it('answers a waiting trigger after a non-retryable failure instead of orphaning it', async () => {
      const h = makeSettlementHarness({
        rows: [
          {
            id: 'u1',
            sequence: 1,
            author: 'USER',
            fromBotId: null,
            expectReply: true,
            runId: null,
            chainId: null,
            hopCount: 0,
            content: 'first',
          },
          {
            id: 'u2',
            sequence: 2,
            author: 'USER',
            fromBotId: null,
            expectReply: true,
            runId: null,
            chainId: null,
            hopCount: 0,
            content: 'follow-up',
          },
        ],
        claimedTriggers: ['u1'],
      });

      await h.service.settle(
        h.lease,
        h.bot,
        { triggerMessageId: 'u1', triggerContent: 'first', chainId: null, hopCount: 0 },
        {
          status: 'failed',
          error: { code: 'INVALID_REQUEST', message: 'bad input' },
        },
        h.logger,
        h.runStored,
      );

      expect(h.started).toEqual(['u2']);
    });

    it('finds a waiting user message even when more than 10 peer messages arrived after it', async () => {
      const rows = [
        {
          id: 'u1',
          sequence: 1,
          author: 'USER' as const,
          fromBotId: null,
          expectReply: true,
          runId: null,
          chainId: null,
          hopCount: 0,
          content: 'first',
        },
        {
          id: 'u_waiting',
          sequence: 2,
          author: 'USER' as const,
          fromBotId: null,
          expectReply: true,
          runId: null,
          chainId: null,
          hopCount: 0,
          content: 'user follow-up',
        },
        ...Array.from({ length: 15 }, (_, idx) => ({
          id: `peer_${idx}`,
          sequence: 3 + idx,
          author: 'BOT' as const,
          fromBotId: 'bot_b',
          expectReply: true,
          runId: null,
          chainId: 'chain_1',
          hopCount: 1,
          content: `peer ${idx}`,
        })),
      ];
      const h = makeSettlementHarness({ rows, claimedTriggers: ['u1'] });

      await h.service.settle(
        h.lease,
        h.bot,
        { triggerMessageId: 'u1', triggerContent: 'first', chainId: null, hopCount: 0 },
        { status: 'completed' },
        h.logger,
        h.runStored,
      );

      expect(h.started).toEqual(['u_waiting']);
    });
  });

  describe('ChatSendService cross-replica cancel subscription', () => {
    it('aborts a local producing controller when a remote replica publishes a cancel signal', () => {
      const wakeups = new RunEventWakeups();
      const prisma = {
        agentTurn: {
          updateMany: vi.fn(async () => ({ count: 0 })),
          findMany: vi.fn(async () => []),
        },
      } as unknown as PrismaService;
      const service = new ChatSendService(
        prisma,
        { warn: vi.fn(), info: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as StructuredLogger,
        { emitCreated: vi.fn(), emitRunStarted: vi.fn(), emitBotStatus: vi.fn() } as unknown as TurnEventBus,
        new TanStackTurns(),
        {} as RunProducerService,
        {} as RunSettlementService,
        { stop: vi.fn(async () => undefined) } as unknown as RunRecoveryService,
        wakeups,
      );
      service.onModuleInit();

      const controller = new AbortController();
      (
        service as unknown as {
          producing: Map<
            string,
            { userId: string; runId: string; controller: AbortController; settled: Promise<void> }
          >;
        }
      ).producing.set('bot_1', {
        userId: 'user_1',
        runId: 'run_99',
        controller,
        settled: Promise.resolve(),
      });

      // Mismatched targetRunId must NOT abort.
      wakeups.deliverCancel({ userId: 'user_1', botId: 'bot_1', targetRunId: 'other_run' });
      expect(controller.signal.aborted).toBe(false);

      // Matching targetRunId from another replica aborts immediately.
      wakeups.deliverCancel({ userId: 'user_1', botId: 'bot_1', targetRunId: 'run_99' });
      expect(controller.signal.aborted).toBe(true);
    });
  });
});
