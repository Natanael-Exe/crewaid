import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  currentTurn,
  MockLanguageModelV4,
  simulateReadableStream,
} from './model-resolution-fake.js';
import type { ScriptPart as LanguageModelV4StreamPart } from './model-resolution-fake.js';

import { BotMessageDeliveryService } from '../src/interbot/bot-message.delivery.service.js';
import { WorkflowControlService } from '../src/interbot/workflow-control.service.js';
import { SPECIFIED_MAX_CHAIN_TOKENS } from '../src/interbot/chain.config.js';
import { StructuredLogger } from '../src/logging/structured-logger.js';
import { startChainHarness, USER_ID, type ChainHarness } from './m7-qa-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'];

/**
 * M7-QA-04 — §6/M7's budget criterion, with an inflated-usage stub.
 *
 * "A chain exhausting its token budget terminates and reports actual tokens
 * spent."
 *
 * ── WHY THE USAGE IS INFLATED RATHER THAN THE BUDGET TINY ───────────────────
 *
 * A budget of 1 would terminate the chain on any spend at all, which passes
 * whether or not the meter reads the four D-009(3) counters, whether or not
 * it is scoped to this chain, and whether or not it counts anything. Setting
 * §6/M7's real 200,000 and making one turn cost more than that means the
 * number in the notice has to be a real measurement of a real turn — and the
 * assertions below check it against what the stub actually reported.
 */

const PER_CALL_INPUT = 150_000;
const PER_CALL_OUTPUT = 60_000;

/** What the stub does for one model call, chosen from the current turn's text. */
type Scripted =
  | { readonly reply: string }
  | { readonly silent: true }
  | { readonly send: { readonly toBot: string; readonly content: string } };

/** Scripted turns for the relay and closeout cases; the loop case keeps its own branch. */
function scriptFor(text: string): Scripted | undefined {
  if (text.includes('LATE_RESEARCH_REQUEST')) return { reply: 'LATE_WORK_READY' };
  if (text.includes('FAST_RESEARCH_REQUEST')) return { reply: 'FAST_WORK_READY' };
  if (text.includes('Give the user one final handoff'))
    return { reply: 'COORDINATOR_HANDOFF_READY' };
  if (text.includes('ORDINARY_RESEARCH_REQUEST')) return { reply: 'ORDINARY_WORK_READY' };
  if (text.includes('ORDINARY_WORK_READY')) return { reply: 'ORDINARY_COORDINATOR_READY' };
  // A middle bot hands the work on, says so, and finishes once the leaf replies.
  if (text.includes('LEAF_REQUEST')) return { reply: 'LEAF_DONE' };
  const nested = text.match(/NESTED_REQUEST via (\S+?)["\\]/);
  if (nested !== null) {
    return text.includes('Message queued for')
      ? { reply: 'ASKED_LEAF' }
      : { send: { toBot: nested[1] ?? '', content: 'LEAF_REQUEST' } };
  }
  if (text.includes('LEAF_DONE')) return { reply: 'MID_DONE' };
  if (text.includes('MID_DONE')) return { reply: 'NESTED_COORDINATOR_READY' };
  if (text.includes('SILENT_REQUEST')) return { silent: true };
  if (text.includes('Finished without a written reply')) return { reply: 'SILENT_ACK' };
  return undefined;
}

function expensiveModel(names: () => string[], allowLate: Promise<void>): MockLanguageModelV4 {
  const usage = {
    inputTokens: { total: PER_CALL_INPUT, noCache: 10_000, cacheRead: 120_000, cacheWrite: 20_000 },
    outputTokens: { total: PER_CALL_OUTPUT },
  };
  const say = (delta: string): LanguageModelV4StreamPart[] => [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
  ];
  const send = (toBot: string, content: string): LanguageModelV4StreamPart[] => [
    { type: 'stream-start', warnings: [] },
    {
      type: 'tool-call',
      toolCallId: `call-${randomUUID()}`,
      toolName: 'send_message',
      input: JSON.stringify({ toBot, content, expectReply: true }),
    },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
  ];
  return new MockLanguageModelV4({
    provider: 'mock-provider',
    modelId: 'expensive-model',
    doStream: async (options: { prompt?: unknown }) => {
      const text = JSON.stringify(currentTurn(options.prompt));
      if (text.includes('LATE_RESEARCH_REQUEST')) await allowLate;
      const scripted = scriptFor(text);

      const [alpha, bravo] = names();
      const target = text.includes(`from ${alpha ?? ''}`) ? alpha : bravo;
      const stop =
        text.includes('Message queued for') ||
        text.includes('used its token budget') ||
        text.includes('spent its token budget') ||
        text.includes('Closeout queued for') ||
        text.includes('reached its limit');
      const chunks: LanguageModelV4StreamPart[] =
        scripted === undefined
          ? stop
            ? say('sent')
            : send(target ?? '', 'KEEP_GOING')
          : 'reply' in scripted
            ? say(scripted.reply)
            : 'send' in scripted
              ? send(scripted.send.toBot, scripted.send.content)
              : [
                  { type: 'stream-start', warnings: [] },
                  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
                ];
      return { stream: simulateReadableStream({ chunks, initialDelayInMs: 0, chunkDelayInMs: 0 }) };
    },
  });
}

describe.skipIf(
  DATABASE_URL === undefined || DATABASE_URL === '' || REDIS_URL === undefined || REDIS_URL === '',
)('M7-QA-04 a chain that spends its budget (real db, real queue)', () => {
  let harness: ChainHarness;
  let alpha = '';
  let bravo = '';
  const allowLate = Promise.withResolvers<void>();

  beforeAll(async () => {
    harness = await startChainHarness({
      redisUrl: REDIS_URL!,
      prefix: 'qa04',
      model: () => expensiveModel(() => [alpha, bravo], allowLate.promise),
    });
  }, 60_000);

  afterAll(async () => {
    allowLate.resolve();
    await harness?.close();
  }, 60_000);

  it('terminates and reports what it actually spent', async () => {
    harness.limits.maxTokens = SPECIFIED_MAX_CHAIN_TOKENS;
    const a = await harness.makeBot(`Spend-${randomUUID().slice(0, 8)}`);
    const b = await harness.makeBot(`Thrift-${randomUUID().slice(0, 8)}`);
    alpha = a.name;
    bravo = b.name;

    const budgetReached: Array<{ spent: number; limit: number }> = [];
    const logger = harness.app.get(StructuredLogger);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation((event, fields) => {
      if (event === 'workflow.budget.reached' && fields !== undefined) {
        budgetReached.push({
          spent: Number(fields['spent']),
          limit: Number(fields['limit']),
        });
      }
    });

    try {
      const trigger = await harness.messages.createUserMessage(USER_ID, a.id, {
        content: 'work with the other bot until the money runs out',
      });
      await harness.turns.startStored(USER_ID, a.id, {
        id: trigger.id,
        content: trigger.content,
        chainId: trigger.chainId,
        hopCount: 0,
      });

      // Wait for the budget wrap-up to trigger and close the chain.
      await vi.waitFor(
        async () => {
          const state = await harness.prisma.workflowChainState.findUnique({
            where: { chainId: trigger.id },
          });
          expect(state?.budgetWrapUp).toBe(true);
          expect(budgetReached.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 60_000, interval: 250 },
      );

      await vi.waitFor(
        async () => {
          const counts = await harness.queue.getJobCounts('waiting', 'active', 'delayed');
          expect(counts.waiting + counts.active + counts.delayed).toBe(0);
        },
        { timeout: 30_000, interval: 250 },
      );

      const aRows = await harness.messagesOf(a.id);
      const bRows = await harness.messagesOf(b.id);
      // Budget wrap-up no longer inserts noisy token-budget SYSTEM banners in chat.
      expect(
        [...aRows, ...bRows].some(
          (row) => row.author === 'SYSTEM' && row.content.includes('used its token budget'),
        ),
      ).toBe(false);

      // §6/M7: "reports ACTUAL tokens spent". Checked against the turns that
      // actually ran, summed the way `/usage` sums them — not against a
      // constant this test chose, which would pass even if the meter counted
      // the wrong turns or none of them.
      // The chain's runs are the ones its messages triggered.
      const inChain = await harness.prisma.message.findMany({
        where: { OR: [{ id: trigger.id }, { chainId: trigger.id }] },
        select: { id: true },
      });
      const turns = await harness.prisma.agentTurn.findMany({
        where: { triggerMessageId: { in: inChain.map((row) => row.id) } },
        select: {
          inputTokens: true,
          outputTokens: true,
          cachedInputTokens: true,
          cacheCreationTokens: true,
        },
      });
      expect(turns.length).toBeGreaterThan(0);
      const spent = turns.reduce((total, turn) => total + turn.inputTokens + turn.outputTokens, 0);
      expect(turns.some((turn) => turn.cachedInputTokens > 0)).toBe(true);
      expect(turns.some((turn) => turn.cacheCreationTokens > 0)).toBe(true);
      expect(spent).toBeGreaterThanOrEqual(SPECIFIED_MAX_CHAIN_TOKENS);
      // The measurement is of real work: every model call this stub serves costs
      // exactly PER_CALL_INPUT + PER_CALL_OUTPUT, so a sum over real calls is a
      // whole number of them — a meter that dropped or invented a call fails
      // this.
      expect(spent % (PER_CALL_INPUT + PER_CALL_OUTPUT)).toBe(0);
      // The logged budget event carries the real measurement read at the moment
      // the ceiling tripped: at or above the ceiling, and never above the
      // chain's final total.
      const reported = budgetReached[0];
      expect(reported?.limit).toBe(SPECIFIED_MAX_CHAIN_TOKENS);
      expect(reported?.spent).toBeGreaterThanOrEqual(SPECIFIED_MAX_CHAIN_TOKENS);
      expect(reported?.spent).toBeLessThanOrEqual(spent);

      // And the chain really stopped: no further deliveries after wrap-up.
      const counts = await harness.queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
      expect(counts).toMatchObject({ waiting: 0, active: 0, delayed: 0, failed: 0 });
    } finally {
      infoSpy.mockRestore();
    }
  }, 180_000);
  it('relays the final answer from an ordinary request exactly once', async () => {
    harness.limits.maxTokens = 0;
    const coordinator = await harness.makeBot('Relay coordinator');
    const worker = await harness.makeBot('Relay worker');
    const trigger = await harness.messages.createUserMessage(USER_ID, coordinator.id, {
      content: 'Coordinate ordinary work',
    });
    const delivery = harness.app.get(BotMessageDeliveryService);
    const request = {
      userId: USER_ID,
      fromBotId: coordinator.id,
      toBotId: worker.id,
      toBotName: worker.name,
      content: 'ORDINARY_RESEARCH_REQUEST',
      chainId: trigger.id,
      hopCount: 1,
      deliveryKey: 'request:ordinary-result-test',
    };
    await delivery.deliver(request);
    await delivery.deliver(request);

    await vi.waitFor(
      async () => {
        const rows = await harness.messagesOf(coordinator.id);
        expect(rows.filter((row) => row.content === 'ORDINARY_WORK_READY')).toMatchObject([
          { author: 'BOT', fromBotId: worker.id },
        ]);
        expect(rows.filter((row) => row.content === 'ORDINARY_COORDINATOR_READY')).toHaveLength(1);
      },
      { timeout: 30_000, interval: 250 },
    );
  });

  it('holds a middle bot answer until the work it handed on comes back', async () => {
    harness.limits.maxTokens = 0;
    const suffix = randomUUID().slice(0, 8);
    const coordinator = await harness.makeBot(`Nested-coordinator-${suffix}`);
    const middle = await harness.makeBot(`Middle-${suffix}`);
    const leaf = await harness.makeBot(`Leaf-${suffix}`);
    const trigger = await harness.messages.createUserMessage(USER_ID, coordinator.id, {
      content: 'Coordinate nested work',
    });
    await harness.app.get(BotMessageDeliveryService).deliver({
      userId: USER_ID,
      fromBotId: coordinator.id,
      toBotId: middle.id,
      toBotName: middle.name,
      content: `NESTED_REQUEST via ${leaf.name}`,
      chainId: trigger.id,
      hopCount: 1,
      deliveryKey: `request:nested-${suffix}`,
    });

    await vi.waitFor(
      async () => {
        const rows = await harness.messagesOf(coordinator.id);
        expect(rows.filter((row) => row.content === 'MID_DONE')).toMatchObject([
          { author: 'BOT', fromBotId: middle.id },
        ]);
        expect(rows.filter((row) => row.content === 'NESTED_COORDINATOR_READY')).toHaveLength(1);
      },
      { timeout: 30_000, interval: 250 },
    );
    // "I asked the leaf" was the middle bot's first answer, not its result.
    const rows = await harness.messagesOf(coordinator.id);
    expect(rows.some((row) => row.content === 'ASKED_LEAF')).toBe(false);
  });

  it('tells the requester when a teammate finishes without writing anything', async () => {
    harness.limits.maxTokens = 0;
    const suffix = randomUUID().slice(0, 8);
    const coordinator = await harness.makeBot(`Silent-coordinator-${suffix}`);
    const worker = await harness.makeBot(`Silent-worker-${suffix}`);
    const trigger = await harness.messages.createUserMessage(USER_ID, coordinator.id, {
      content: 'Coordinate silent work',
    });
    await harness.app.get(BotMessageDeliveryService).deliver({
      userId: USER_ID,
      fromBotId: coordinator.id,
      toBotId: worker.id,
      toBotName: worker.name,
      content: 'SILENT_REQUEST',
      chainId: trigger.id,
      hopCount: 1,
      deliveryKey: `request:silent-${suffix}`,
    });

    await vi.waitFor(
      async () => {
        const coordinatorRows = await harness.messagesOf(coordinator.id);
        expect(
          coordinatorRows.filter((row) => row.content === 'Finished without a written reply.'),
        ).toMatchObject([{ author: 'BOT', fromBotId: worker.id }]);
        expect(coordinatorRows.filter((row) => row.content === 'SILENT_ACK')).toHaveLength(1);
      },
      { timeout: 30_000, interval: 250 },
    );
  });

  it('keeps a late result after the budget deadline without a second synthesis', async () => {
    harness.limits.maxTokens = 0;
    const coordinator = await harness.makeBot('Budget coordinator');
    const fast = await harness.makeBot('Fast researcher');
    const late = await harness.makeBot('Late researcher');
    const trigger = await harness.messages.createUserMessage(USER_ID, coordinator.id, {
      content: 'Coordinate fast and late research',
    });
    const delivery = harness.app.get(BotMessageDeliveryService);
    const workflows = harness.app.get(WorkflowControlService);
    const request = {
      userId: USER_ID,
      fromBotId: coordinator.id,
      chainId: trigger.id,
      hopCount: 1,
    };

    try {
      await delivery.deliver({
        ...request,
        toBotId: late.id,
        toBotName: late.name,
        content: 'LATE_RESEARCH_REQUEST',
        deliveryKey: 'request:budget-late-test',
      });
      await delivery.deliver({
        ...request,
        toBotId: fast.id,
        toBotName: fast.name,
        expectReply: false,
        content: 'Fast research brief',
        deliveryKey: 'fyi:budget-fast-test',
      });
      await workflows.startBudgetWrapUp(USER_ID, trigger.id, 500_001, 500_000);
      // Simulate a completed peer handoff already in the queue when the threshold was reached.
      await delivery.deliver({
        ...request,
        fromBotId: fast.id,
        toBotId: coordinator.id,
        toBotName: coordinator.name,
        content: 'FAST_WORK_READY',
        deliveryKey: 'result:budget-fast-test',
        wrapUpKind: 'result',
      });
      await workflows.finalizeWrapUp(USER_ID, trigger.id, 'deadline');

      await vi.waitFor(
        async () => {
          const state = await harness.prisma.workflowChainState.findUnique({
            where: { chainId: trigger.id },
          });
          expect(state?.status).toBe('CLOSED');
        },
        { timeout: 30_000, interval: 250 },
      );
    } finally {
      allowLate.resolve();
    }

    await vi.waitFor(
      async () => {
        const rows = await harness.messagesOf(coordinator.id);
        expect(rows.filter((row) => row.content === 'LATE_WORK_READY')).toMatchObject([
          { author: 'BOT', fromBotId: late.id },
        ]);
        expect(rows.filter((row) => row.content === 'COORDINATOR_HANDOFF_READY')).toHaveLength(1);
        expect(
          rows.some(
            (row) => row.author === 'SYSTEM' && row.content.includes('used its token budget'),
          ),
        ).toBe(false);
        const lateResult = await harness.prisma.message.findFirst({
          where: {
            chainId: trigger.id,
            fromBotId: late.id,
            conversation: { botId: coordinator.id },
          },
          select: { expectReply: true },
        });
        expect(lateResult?.expectReply).toBe(false);
      },
      { timeout: 30_000, interval: 250 },
    );
  });
});
