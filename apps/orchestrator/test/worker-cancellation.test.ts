import 'reflect-metadata';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { ToolApprovalHub } from '../src/agent/policy/approval-hub.js';
import { TanStackTurns } from '../src/agent/tanstack-turns.js';
import { TurnControlService } from '../src/agent/turn-control.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { ChatSendService } from '../src/chat/chat-send.service.js';
import type { RunProducerService } from '../src/chat/run-producer.service.js';
import type { RunRecoveryService } from '../src/chat/run-recovery.service.js';
import type { RunSettlementService } from '../src/chat/run-settlement.service.js';
import { WorkerDrainService } from '../src/common/worker-drain.service.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

it.each(['bot', 'workflow', 'followups'])(
  'keeps Prisma open until %s cancellation finishes',
  async (mode) => {
    const drain = new WorkerDrainService();
    let settle!: () => void;
    let release!: () => void;
    const run = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const write = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const update = vi.fn(async () => {
      if (update.mock.calls.length === 2 && mode !== 'followups') {
        await write;
        order.push('run');
      }
      return { count: 0 };
    });
    const prisma = {
      agentTurn: { updateMany: update, findMany: async () => [] },
      botFollowup: {
        updateMany: async () => {
          if (mode === 'followups') {
            await write;
            order.push('followups');
          }
        },
      },
    } as unknown as PrismaService;
    const turns = new TanStackTurns();
    const chat = new ChatSendService(
      prisma,
      { warn: vi.fn() } as unknown as StructuredLogger,
      {} as TurnEventBus,
      turns,
      {} as RunProducerService,
      {} as RunSettlementService,
      {} as RunRecoveryService,
    );
    turns.use(chat);
    const control = new TurnControlService(
      prisma,
      { cancelBot: () => false } as unknown as ToolApprovalHub,
      turns,
    );
    chat['producing'].set('bot', {
      userId: 'owner',
      runId: 'run',
      controller: new AbortController(),
      settled: drain.track('run', run),
    });
    await drain.followOn('command', async () => {
      const stopped =
        mode === 'workflow'
          ? turns.cancelRun('owner', 'bot', 'run')
          : control.cancelTurn('owner', 'bot');
      expect(stopped).toBe(true);
    });
    const done = drain.shutdown({
      timeoutMs: 1000,
      force: vi.fn(),
      close: async () => {
        order.push('close');
      },
    });
    settle();
    await setImmediate();
    expect(update).toHaveBeenCalledTimes(2);
    release();
    expect(await done).toBe(0);
    expect(order).toEqual([mode === 'followups' ? 'followups' : 'run', 'close']);
  },
);
