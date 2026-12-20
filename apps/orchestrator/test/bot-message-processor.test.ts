import { Logger } from '@nestjs/common';
import { isolatedProducer } from './isolated-producer.js';
import { describe, expect, it, vi } from 'vitest';

import { TurnAdmissionError } from '../src/interbot/bot-message.delivery.service.js';
import {
  BotMessageProcessor,
  FAILURE_NOTICE_ATTEMPTS,
  FAILURE_NOTICE_FIRST_DELAY_MS,
} from '../src/interbot/bot-message.processor.js';
import {
  BullBotMessageQueue,
  DELIVERY_ATTEMPTS,
  DELIVERY_BACKOFF,
  type BotMessageJobData,
} from '../src/interbot/bot-message.queue.js';
import { turnNotStartedNotice } from '../src/interbot/chain.js';

/**
 * The worker's failure handler is the last place a dead delivery can say
 * anything, so the two things it decides get cases of their own: WHICH
 * attempt is the ending worth telling the sender about, and WHO gets told.
 *
 * Instantiated by hand rather than through Nest: what is under test is the
 * handler's own logic, and the constructor's `@Inject`s are only there for
 * the module graph.
 */

const JOB_DATA: BotMessageJobData = {
  userId: 'usr_1',
  fromBotId: 'bot_sender',
  toBotId: 'bot_quill',
  toBotName: 'Quill',
  content: 'please check the invoice',
  chainId: 'chain_x',
  hopCount: 1,
};

function harness() {
  const notices: Array<{ botId: string; chainId: string; content: string }> = [];
  const processor = new BotMessageProcessor(
    { deliver: async () => ({ kind: 'delivered', messageId: 'm1' }) } as never,
    { post: async (botId, chainId, content) => notices.push({ botId, chainId, content }) } as never,
  );
  return { notices, processor };
}

function job(attemptsMade: number, data: BotMessageJobData = JOB_DATA) {
  return { id: 'job1', data, attemptsMade } as never;
}

describe('a dead delivery reaches the sender, once, on the last attempt', () => {
  it('stays quiet while retries remain, because the job may still land', () => {
    // `failed` fires on EVERY attempt, and BullMQ counts them in
    // `attemptsMade` as they happen: after the first two failures of a
    // three-attempt job it reads 1 and 2. Telling the sender at either would
    // report a failure a retry then walks back, and two notices — "failed",
    // then a receipt — read as a system that cannot keep its story straight.
    const { notices, processor } = harness();
    for (let attemptsMade = 1; attemptsMade < DELIVERY_ATTEMPTS; attemptsMade++) {
      void processor.onFailed(job(attemptsMade), new Error('database is away'));
    }
    expect(notices).toEqual([]);
  });

  it('tells the sender which bot never got the message, on the attempt that used up the retries', async () => {
    const { notices, processor } = harness();

    await processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

    expect(notices).toHaveLength(1);
    expect(notices[0]?.botId).toBe('bot_sender');
    expect(notices[0]?.content).toContain('Quill');
    expect(notices[0]?.content).toContain('could not be delivered');
    expect(notices[0]?.content).toContain('database is away');
  });

  it('tells the sender the receiver has the message but could not start, on the last attempt', async () => {
    const { notices, processor } = harness();

    await processor.onFailed(
      job(DELIVERY_ATTEMPTS, { ...JOB_DATA, toBotName: 'B' }),
      new TurnAdmissionError('msg_1', 'redis down'),
    );

    expect(notices).toHaveLength(1);
    expect(notices[0]?.botId).toBe('bot_sender');
    expect(notices[0]?.content).toBe(turnNotStartedNotice('B'));
    expect(notices[0]?.content).not.toContain('could not be delivered');
  });

  it('says nothing when there is no job to say it about', async () => {
    // A worker-level error with no job attached has no sender to inform.
    const { notices, processor } = harness();

    await processor.onFailed(undefined, new Error('connection lost'));

    expect(notices).toEqual([]);
  });

  it('posts the failure notice once the database is back', async () => {
    vi.useFakeTimers();
    try {
      const notices: Array<{ botId: string; chainId: string; content: string }> = [];
      let calls = 0;
      const post = vi.fn(async (botId: string, chainId: string, content: string) => {
        calls++;
        if (calls <= 2) throw new Error('database still restarting');
        notices.push({ botId, chainId, content });
      });
      const processor = new BotMessageProcessor(
        { deliver: async () => ({ kind: 'delivered', messageId: 'm1' }) } as never,
        { post } as never,
      );

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS);
      expect(notices).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS * 2);
      await pending;

      expect(post).toHaveBeenCalledTimes(3);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.botId).toBe('bot_sender');
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs, and does not throw, when the notice can never be written', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const post = vi.fn(async () => {
        throw new Error('database unreachable');
      });
      const processor = new BotMessageProcessor(
        { deliver: async () => ({ kind: 'delivered', messageId: 'm1' }) } as never,
        { post } as never,
      );

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

      await vi.advanceTimersByTimeAsync(31_000);
      await expect(pending).resolves.toBeUndefined();

      expect(post).toHaveBeenCalledTimes(FAILURE_NOTICE_ATTEMPTS);
      const lostLogs = errorSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes('interbot.delivery.notice-lost'));
      expect(lostLogs).toHaveLength(1);
      expect(lostLogs[0]).toContain('job1');
      expect(lostLogs[0]).toContain('chain_x');
      expect(lostLogs[0]).toContain('bot_sender');
      expect(lostLogs[0]).not.toContain(JOB_DATA.content);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('a drain waits for the notice retries', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const post = vi.fn(async () => {
        calls++;
        if (calls <= 2) throw new Error('database still restarting');
      });
      let recorded: Promise<unknown> | undefined;
      let settled = false;
      const drain = {
        followOn: (_id: string, run: () => Promise<unknown>) => {
          recorded = run().finally(() => {
            settled = true;
          });
          return recorded;
        },
      };
      const processor = new BotMessageProcessor(
        { deliver: async () => ({ kind: 'delivered', messageId: 'm1' }) } as never,
        { post } as never,
        undefined,
        drain as never,
      );

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));
      expect(recorded).toBeDefined();

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS * 2);
      await pending;
      await recorded;
      expect(settled).toBe(true);
      expect(post).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the delivery queue retries the machinery, not the refusals', () => {
  it('bounds attempts so a blip recovers and a real failure still ends', async () => {
    // `attempts: 1` made every transient failure a vanished message; an
    // unbounded queue would make every real failure a message that lands
    // twice. The bound is the whole design.
    const options: Array<Record<string, unknown>> = [];
    const queue = new BullBotMessageQueue(
      isolatedProducer({
        add: async (_name: string, _data: unknown, opts: Record<string, unknown>) => {
          options.push(opts);
        },
        getJob: async () => undefined,
      } as never),
    );

    await queue.enqueue(JOB_DATA);
    await queue.scheduleDeadline(JOB_DATA.userId, JOB_DATA.chainId, 5_000);

    expect(options).toHaveLength(2);
    expect(DELIVERY_ATTEMPTS).toBe(8);
    expect(DELIVERY_BACKOFF).toEqual({ type: 'exponential', delay: 500 });
    expect(options[0]?.attempts).toBe(8);
    expect(options[0]?.backoff).toEqual({ type: 'exponential', delay: 500 });
    expect(options[1]?.attempts).toBe(8);
    expect(options[1]?.backoff).toEqual({ type: 'exponential', delay: 500 });
  });
});
