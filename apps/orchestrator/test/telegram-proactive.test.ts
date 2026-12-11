import { describe, expect, it, vi } from 'vitest';
import type { TelegramButton } from '../src/telegram/telegram.protocol.js';
import { TelegramMessagingService } from '../src/telegram/telegram-messaging.service.js';

function createTelegramHarness(options?: {
  selectedBotId?: string;
  messages?: Array<{
    id: string;
    content: string;
    parts: unknown;
    runId: string | null;
    sequence: number;
    initiativeId: string | null;
    run: null;
  }>;
  proposedInitiatives?: Array<{ id: string; kind: 'SUGGESTION' | 'PREPARED_BRIEF' | 'CHECK_IN' }>;
  respondResult?: (action: string, initiativeId: string) => Promise<Record<string, unknown>>;
}) {
  const sentMessages: Array<{ chatId: string; body: string; buttons?: TelegramButton[][] }> = [];
  const answers: Array<{ callbackId: string; text: string }> = [];
  const clearedMarkups: Array<{ chatId: string; messageId: number; buttons?: TelegramButton[][] }> =
    [];

  const api = {
    me: vi.fn(),
    text: vi.fn(async (chatId: string, body: string, buttons?: TelegramButton[][]) => {
      sentMessages.push({ chatId, body, ...(buttons !== undefined && { buttons }) });
    }),
    answer: vi.fn(async (callbackId: string, text: string) => {
      answers.push({ callbackId, text });
    }),
    editMessageReplyMarkup: vi.fn(
      async (chatId: string, messageId: number, buttons?: TelegramButton[][]) => {
        clearedMarkups.push({ chatId, messageId, ...(buttons !== undefined && { buttons }) });
      },
    ),
    download: vi.fn(),
    document: vi.fn(),
    setWebhook: vi.fn(),
    deleteWebhook: vi.fn(),
    setCommands: vi.fn(),
  };

  const connection = {
    id: 'conn-1',
    userId: 'user-1',
    selectedBotId: options?.selectedBotId ?? 'bot-main',
    chatId: '42',
    lastMessageSequence: 0,
    lastRunSequence: 0,
    selectedAt: new Date('2026-12-01T00:00:00Z'),
    botCursorsSince: new Date('2026-12-01T00:00:00Z'),
    notifiedInterruptIds: [],
  };

  const prisma = {
    bot: {
      findMany: vi.fn(async () => [
        { id: 'bot-main', name: 'Crewaid', kind: 'MAIN', conversation: { id: 'conv-main' } },
      ]),
    },
    message: {
      findMany: vi.fn(async () => options?.messages ?? []),
    },
    initiative: {
      findMany: vi.fn(async () => options?.proposedInitiatives ?? []),
    },
    telegramConnection: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    attachment: { findMany: vi.fn(async () => []) },
    agentTurn: { findMany: vi.fn(async () => []) },
    runInterrupt: { findMany: vi.fn(async () => []) },
  };

  const accounts = {
    owned: vi.fn(async () => connection),
    resolve: vi.fn(async () => connection),
  };

  const bots = {
    clientForConnection: vi.fn(() => api),
  };

  const respond = vi.fn(async (_userId: string, initiativeId: string, body: { action: string }) => {
    if (options?.respondResult) return options.respondResult(body.action, initiativeId);
    return { ok: true, status: 'ACCEPTED', idempotent: false };
  });

  const service = new TelegramMessagingService(
    prisma as never,
    accounts as never,
    bots as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    { respond } as never,
  );

  return {
    service,
    api,
    sentMessages,
    answers,
    clearedMarkups,
    respond,
    prisma,
  };
}

describe('Telegram proactive inline actions (Review Focus #5 part 2)', () => {
  it('attaches bounded inline action buttons on MAIN proactive deliveries plus Reply switch when unselected', async () => {
    const idLong = 'cminitiative123456789012345';
    const h = createTelegramHarness({
      selectedBotId: 'bot-other',
      messages: [
        {
          id: 'm-1',
          content: 'Competitor X changed pricing. Want me to send the brief?',
          parts: [],
          runId: 'run-1',
          sequence: 5,
          initiativeId: idLong,
          run: null,
        },
        {
          id: 'm-2',
          content: 'Quick mid-week check-in: what is top of mind?',
          parts: [],
          runId: 'run-2',
          sequence: 6,
          initiativeId: 'init_chk',
          run: null,
        },
      ],
      proposedInitiatives: [
        { id: idLong, kind: 'PREPARED_BRIEF' },
        { id: 'init_chk', kind: 'CHECK_IN' },
      ],
    });

    await h.service.deliver('user-1', 'conn-1');

    expect(h.sentMessages).toHaveLength(2);
    const briefButtons = h.sentMessages[0]!.buttons!;
    const flatBrief = briefButtons.flat();
    expect(flatBrief.map((b) => b.callback_data)).toEqual([
      `p:a:${idLong}`,
      `p:s:${idLong}`,
      `p:d:${idLong}`,
      'b:bot-main',
    ]);
    for (const btn of flatBrief) {
      expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
    }

    const checkInButtons = h.sentMessages[1]!.buttons!.flat();
    expect(checkInButtons.map((b) => b.callback_data)).toEqual([
      'p:s:init_chk',
      'p:d:init_chk',
      'b:bot-main',
    ]);
  });

  it('routes p:a:, p:s:, p:d: callbacks, clears inline markup, and handles second click idempotently', async () => {
    let resolved = false;
    const h = createTelegramHarness({
      respondResult: async (action, _id) => {
        if (resolved) {
          return { ok: true, status: 'ACCEPTED', idempotent: true };
        }
        resolved = true;
        return {
          ok: true,
          status:
            action === 'accept' ? 'ACCEPTED' : action === 'skip' ? 'SKIPPED' : 'DISMISSED_ANGLE',
          idempotent: false,
        };
      },
    });

    const sender = { id: 42, is_bot: false, first_name: 'Pat' };
    const makeJob = (cbId: string, data: string) => ({
      telegramBotId: 'tg-1',
      connectionId: 'conn-1',
      update: {
        update_id: 1,
        callback_query: {
          id: cbId,
          from: sender,
          data,
          message: { message_id: 777, chat: { id: 42, type: 'private' }, text: 'Pitch' },
        },
      },
    });

    await h.service.handle(makeJob('cb-1', 'p:a:init_1') as never);
    expect(h.respond).toHaveBeenCalledWith('user-1', 'init_1', { action: 'accept' });
    expect(h.answers[0]).toEqual({ callbackId: 'cb-1', text: 'Green-lit' });
    expect(h.clearedMarkups).toEqual([{ chatId: '42', messageId: 777, buttons: [] }]);

    // Clicking p:s: routes to skip
    resolved = false;
    await h.service.handle(makeJob('cb-s', 'p:s:init_2') as never);
    expect(h.respond).toHaveBeenCalledWith('user-1', 'init_2', { action: 'skip' });
    expect(h.answers[1]).toEqual({ callbackId: 'cb-s', text: 'Skipped' });

    // Clicking a second time answers idempotently without throwing
    await h.service.handle(makeJob('cb-2', 'p:d:init_1') as never);
    expect(h.respond).toHaveBeenCalledWith('user-1', 'init_1', { action: 'dismiss_angle' });
    expect(h.answers[2]).toEqual({ callbackId: 'cb-2', text: 'Already handled' });
  });
});
