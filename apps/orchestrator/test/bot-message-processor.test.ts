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
import { ChainNoticeService } from '../src/interbot/chain-notice.service.js';
import { deliveryFailedNotice, turnNotStartedNotice } from '../src/interbot/chain.js';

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

/**
 * The real notice service over a fake store. Its own error handling decides
 * whether the processor ever sees a failed write, so a fake of the service
 * would hide exactly what these cases are about.
 */
function harness(options?: {
  readonly failWrites?: number;
  readonly failWakes?: number;
  readonly landed?: boolean;
  /** The model's notice is stored, but the writer is told it failed. */
  readonly loseWriteAnswer?: boolean;
  readonly drain?: unknown;
}) {
  const notices: Array<{ botId: string; content: string }> = [];
  const modelNotices: Array<{
    id: string;
    botId: string;
    content: string;
    deliveryKey?: string;
  }> = [];
  const woken: string[] = [];
  let writesToFail = options?.failWrites ?? 0;
  let wakesToFail = options?.failWakes ?? 0;
  let writeAttempts = 0;
  const write = () => {
    writeAttempts++;
    if (writesToFail > 0) {
      writesToFail--;
      throw new Error('database still restarting');
    }
  };
  const messages = {
    createSystemMessage: async (input: { botId: string; content: string }) => {
      write();
      notices.push(input);
      return { id: `sys_${notices.length}`, ...input };
    },
    createSystemEventMessage: async (input: {
      botId: string;
      content: string;
      deliveryKey?: string;
    }) => {
      write();
      const row = { id: `evt_${modelNotices.length + 1}`, ...input };
      modelNotices.push(row);
      if (options?.loseWriteAnswer === true) throw new Error('connection reset');
      return row;
    },
    findInboundBotMessage: async (_botId: string, deliveryKey: string) =>
      modelNotices.find((row) => row.deliveryKey === deliveryKey) ?? null,
  };
  const turns = {
    dispatchStored: async (_userId: string, _botId: string, trigger: { id: string }) => {
      if (wakesToFail > 0) {
        wakesToFail--;
        throw new Error('admission blip');
      }
      woken.push(trigger.id);
    },
  };
  const logger = { child: () => ({ warn: () => undefined }) };
  const processor = new BotMessageProcessor(
    {
      deliver: async () => ({ kind: 'delivered', messageId: 'm1' }),
      landedMessageId: async () => {
        write();
        return options?.landed === true ? 'msg_1' : null;
      },
    } as never,
    new ChainNoticeService(
      messages as never,
      { emitCreated: () => undefined } as never,
      logger as never,
      turns as never,
    ),
    undefined,
    options?.drain as never,
  );
  return { notices, modelNotices, woken, processor, writeAttempts: () => writeAttempts };
}

function job(
  attemptsMade: number,
  data: BotMessageJobData = JOB_DATA,
  attempts = DELIVERY_ATTEMPTS,
) {
  return { id: 'job1', data, attemptsMade, opts: { attempts } } as never;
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
    expect(notices[0]?.content).toBe(deliveryFailedNotice('Quill', 'database is away'));
  });

  it('goes by the attempts the job was queued with, which an older version may have set', async () => {
    const { notices, processor } = harness();

    await processor.onFailed(job(3, JOB_DATA, 3), new Error('database is away'));

    expect(notices).toHaveLength(1);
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
      const { notices, modelNotices, woken, processor } = harness({ failWrites: 2 });

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS);
      expect(notices).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS * 2);
      await pending;

      expect(notices).toHaveLength(1);
      expect(notices[0]?.botId).toBe('bot_sender');
      expect(modelNotices).toHaveLength(1);
      expect(woken).toEqual([modelNotices[0]?.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries waking the sender without telling its model twice', async () => {
    vi.useFakeTimers();
    try {
      const { notices, modelNotices, woken, processor } = harness({ failWakes: 2 });

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));
      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS * 3);
      await pending;

      expect(notices).toHaveLength(1);
      expect(modelNotices).toHaveLength(1);
      expect(woken).toEqual([modelNotices[0]?.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes the sender on the stored notice when only the answer to the write was lost', async () => {
    const { modelNotices, woken, processor } = harness({ landed: true, loseWriteAnswer: true });

    await processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

    expect(modelNotices).toHaveLength(1);
    expect(woken).toEqual([modelNotices[0]?.id]);
  });

  it('does not claim a message was lost when its row landed and later attempts failed earlier', async () => {
    // The outage began between the row and the admission, so every later
    // attempt failed before it reached the admission: the last error is a
    // plain database error about a message that is in the transcript.
    const { notices, processor } = harness({ landed: true });

    await processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

    expect(notices.map((row) => row.content)).toEqual([turnNotStartedNotice('Quill')]);
  });

  it('logs, and does not throw, when the notice can never be written', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const { notices, processor, writeAttempts } = harness({ failWrites: Infinity });

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(pending).resolves.toBeUndefined();

      expect(notices).toEqual([]);
      expect(writeAttempts()).toBe(FAILURE_NOTICE_ATTEMPTS);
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
      let settled = false;
      const drain = {
        followOn: (_id: string, run: () => Promise<unknown>) =>
          run().finally(() => {
            settled = true;
          }),
      };
      const { notices, processor } = harness({ failWrites: 2, drain });

      const pending = processor.onFailed(job(DELIVERY_ATTEMPTS), new Error('database is away'));

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(FAILURE_NOTICE_FIRST_DELAY_MS * 2);
      await pending;
      expect(settled).toBe(true);
      expect(notices).toHaveLength(1);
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
