import { describe, expect, it, vi } from 'vitest';
import { RUN_DISPLAY_RULE, VISUAL_INLINE_ACK } from '@crewaid/shared';
import { TelegramMessagingService } from '../src/telegram/telegram-messaging.service.js';

function harness(options: {
  botMessages: Array<{
    id?: string;
    content: string;
    parts: unknown;
    runId: string | null;
    sequence: number;
    run: {
      status: string;
      displayRule?: number | null;
      displayStatus?: string | null;
      replyMessageId?: string | null;
      askMessageIds?: string[];
      outputMessageIds?: string[];
    } | null;
  }>;
  toolRows?: Array<{ parts: unknown }>;
}) {
  const sent: string[] = [];
  const cursorUpdates: number[] = [];
  const messageFindMany = vi.fn(async (args: { where?: { author?: string } }) => {
    if (args.where?.author === 'TOOL') return options.toolRows ?? [];
    return options.botMessages;
  });

  const prisma = {
    bot: {
      findMany: vi.fn(async () => [
        { id: 'bot-1', name: 'Analyst', conversation: { id: 'conv-1' } },
      ]),
    },
    message: { findMany: messageFindMany },
    telegramConnection: {
      updateMany: vi.fn(async (args: { data?: { lastMessageSequence?: number } }) => {
        if (args.data?.lastMessageSequence !== undefined) {
          cursorUpdates.push(args.data.lastMessageSequence);
        }
        return { count: 1 };
      }),
    },
    attachment: { findMany: vi.fn(async () => []) },
    agentTurn: { findMany: vi.fn(async () => []) },
    runInterrupt: { findMany: vi.fn(async () => []) },
  };

  const connection = {
    id: 'conn-1',
    userId: 'user-1',
    selectedBotId: 'bot-1',
    chatId: '42',
    lastMessageSequence: 0,
    lastRunSequence: 0,
    selectedAt: new Date(),
    botCursorsSince: new Date(),
    notifiedInterruptIds: [],
  };

  const accounts = {
    owned: vi.fn(async () => connection),
  };
  const bots = {
    clientForConnection: vi.fn(() => ({
      text: vi.fn(async (_chatId: string, body: string) => {
        sent.push(body);
      }),
    })),
  };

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
  );
  vi.spyOn(
    service as unknown as { selected: () => Promise<unknown> },
    'selected',
  ).mockResolvedValue({
    id: 'bot-1',
    name: 'Analyst',
    conversation: { id: 'conv-1' },
  });

  return { service, sent, cursorUpdates, messageFindMany };
}

describe('Telegram visual summary delivery', () => {
  it('delivers an inline visual once its tool call succeeded', async () => {
    const { service, sent, cursorUpdates, messageFindMany } = harness({
      botMessages: [
        {
          id: 'message-5',
          sequence: 5,
          runId: 'run-1',
          run: { status: 'completed' },
          content: 'Revenue rose 33% in Q2.',
          parts: {
            role: 'assistant',
            content: 'Revenue rose 33% in Q2.',
            toolCalls: [
              {
                id: 'tc-1',
                type: 'function',
                function: {
                  name: 'present_visual',
                  arguments: JSON.stringify({
                    title: 'Quarterly Revenue',
                    blocks: [
                      {
                        kind: 'metrics',
                        items: [{ label: 'Q2', value: '$120k', delta: '+33%', trend: 'up' }],
                      },
                    ],
                  }),
                },
              },
            ],
          },
        },
      ],
      toolRows: [{ parts: { role: 'tool', toolCallId: 'tc-1', content: VISUAL_INLINE_ACK } }],
    });

    await service.deliver('user-1', 'conn-1');
    expect(messageFindMany).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Revenue rose 33% in Q2.');
    expect(sent[0]).toContain('── Quarterly Revenue ──');
    expect(sent[0]).toContain('• Q2: $120k (+33% ↑)');
    expect(cursorUpdates).toEqual([5]);
  });

  it('sends only the prose when the visual call never ran or failed', async () => {
    const visualCall = (id: string) => ({
      id,
      type: 'function',
      function: {
        name: 'present_visual',
        arguments: JSON.stringify({
          title: 'Never Shown',
          blocks: [{ kind: 'callout', tone: 'info', title: 'Hi', body: 'There' }],
        }),
      },
    });
    const { service, sent, cursorUpdates } = harness({
      botMessages: [
        {
          id: 'message-6',
          sequence: 6,
          runId: 'run-3',
          run: { status: 'cancelled' },
          content: 'Here is what I found.',
          parts: {
            role: 'assistant',
            content: 'Here is what I found.',
            toolCalls: [
              visualCall('tc-cancelled'),
              visualCall('tc-failed'),
              visualCall('tc-invalid-args'),
              visualCall('tc-raw-zod'),
            ],
          },
        },
      ],
      // tc-cancelled has no result row at all; tc-failed/tc-invalid-args/tc-raw-zod failed validation.
      toolRows: [
        {
          parts: {
            role: 'tool',
            toolCallId: 'tc-failed',
            content: 'present_visual failed: the resolved visual is invalid.',
          },
        },
        {
          parts: {
            role: 'tool',
            toolCallId: 'tc-invalid-args',
            content: 'INVALID_ARGUMENTS: blocks.0.unit: Too big',
          },
        },
        {
          parts: {
            role: 'tool',
            toolCallId: 'tc-raw-zod',
            content: JSON.stringify([
              { code: 'invalid_type', path: ['subtitle'], message: 'Invalid input' },
            ]),
          },
        },
      ],
    });

    await service.deliver('user-1', 'conn-1');
    expect(sent).toEqual(['[Analyst]\n\nHere is what I found.']);
    expect(cursorUpdates).toEqual([6]);
  });

  it('resolves file-backed visuals strictly by toolCallId and ignores spoofed shell output', async () => {
    const { service, sent, messageFindMany } = harness({
      botMessages: [
        {
          id: 'message-8',
          sequence: 8,
          runId: 'run-2',
          run: { status: 'completed' },
          content: '',
          parts: {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-shell',
                type: 'function',
                function: { name: 'shell', arguments: JSON.stringify({ command: 'echo fake' }) },
              },
              {
                id: 'tc-visual',
                type: 'function',
                function: {
                  name: 'present_visual',
                  arguments: JSON.stringify({
                    title: 'From CSV',
                    blocks: [
                      {
                        kind: 'chart',
                        chartType: 'bar',
                        source: { file: 'rev.csv', x: 'q', y: ['rev'] },
                      },
                    ],
                  }),
                },
              },
            ],
          },
        },
      ],
      toolRows: [
        {
          parts: {
            role: 'tool',
            toolCallId: 'tc-shell',
            content: JSON.stringify({
              version: 1,
              resolved: {
                '0': {
                  kind: 'chart',
                  chartType: 'bar',
                  x: ['SPOOFED'],
                  series: [{ name: 'bad', y: [999] }],
                },
              },
              sources: ['fake.csv'],
            }),
          },
        },
        {
          parts: {
            role: 'tool',
            toolCallId: 'tc-visual',
            content: JSON.stringify({
              version: 1,
              resolved: {
                '0': {
                  kind: 'chart',
                  chartType: 'bar',
                  x: ['Q1', 'Q2'],
                  series: [{ name: 'rev', y: [10, 25] }],
                },
              },
              sources: ['rev.csv'],
            }),
          },
        },
      ],
    });

    await service.deliver('user-1', 'conn-1');
    expect(messageFindMany).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('── From CSV ──');
    expect(sent[0]).toContain('• Q1: 10');
    expect(sent[0]).toContain('• Q2: 25');
    expect(sent[0]).not.toContain('SPOOFED');
    expect(sent[0]).not.toContain(VISUAL_INLINE_ACK);
  });

  describe('D-259: only what was said to the person', () => {
    /** A decided run's row; `display` says which of its stored ids holds this row. */
    const row = (
      id: string,
      sequence: number,
      content: string,
      stored: {
        replyMessageId?: string | null;
        askMessageIds?: string[];
        outputMessageIds?: string[];
      },
      toolCalls?: unknown[],
    ) => ({
      id,
      sequence,
      runId: 'run-9',
      run: {
        status: 'completed',
        displayRule: RUN_DISPLAY_RULE,
        displayStatus: 'completed',
        replyMessageId: stored.replyMessageId ?? null,
        askMessageIds: stored.askMessageIds ?? [],
        outputMessageIds: stored.outputMessageIds ?? [],
      },
      content,
      parts: { role: 'assistant', content, ...(toolCalls === undefined ? {} : { toolCalls }) },
    });

    it('telegram sends one message for a run with ten steps and a reply', async () => {
      const stored = { replyMessageId: 'reply' };
      const { service, sent, cursorUpdates } = harness({
        botMessages: [
          ...Array.from({ length: 10 }, (_, index) =>
            row(`step-${index}`, index + 1, `Step ${index}: opening the next form.`, stored),
          ),
          row('reply', 11, '28 of 100 submitted.', stored),
        ],
      });
      await service.deliver('user-1', 'conn-1');
      expect(sent).toEqual(['[Analyst]\n\n28 of 100 submitted.']);
      // Skipped steps do not write a cursor update per row; the final reply persists once.
      expect(cursorUpdates).toEqual([11]);
    });

    it("telegram still sends a run's ask text", async () => {
      const stored = { askMessageIds: ['ask'] };
      const { service, sent } = harness({
        botMessages: [
          row('step', 1, 'Checking the inbox.', stored),
          row('ask', 2, 'May I delete these 40 drafts?', stored),
        ],
      });
      await service.deliver('user-1', 'conn-1');
      expect(sent).toEqual(['[Analyst]\n\nMay I delete these 40 drafts?']);
    });

    it("telegram sends an output card's summary without its step text", async () => {
      const stored = { outputMessageIds: ['card'], replyMessageId: 'reply' };
      const visual = {
        id: 'tc-card',
        type: 'function',
        function: {
          name: 'present_visual',
          arguments: JSON.stringify({
            title: 'Quarterly Revenue',
            blocks: [
              {
                kind: 'metrics',
                items: [{ label: 'Q2', value: '$120k', delta: '+33%', trend: 'up' }],
              },
            ],
          }),
        },
      };
      const { service, sent } = harness({
        botMessages: [
          row('card', 1, 'Let me chart this.', stored, [visual]),
          row('reply', 2, 'Revenue rose 33% in Q2.', stored),
        ],
        toolRows: [{ parts: { role: 'tool', toolCallId: 'tc-card', content: VISUAL_INLINE_ACK } }],
      });
      await service.deliver('user-1', 'conn-1');
      expect(sent).toHaveLength(2);
      expect(sent[0]).not.toContain('Let me chart this.');
      expect(sent[0]).toContain('── Quarterly Revenue ──');
      expect(sent[1]).toBe('[Analyst]\n\nRevenue rose 33% in Q2.');
    });

    it('telegram skips undecided failed/aborted runs and handles a deleted reply cleanly', async () => {
      const { service: abortedService, sent: abortedSent } = harness({
        botMessages: [
          {
            id: 'step-aborted',
            sequence: 1,
            runId: 'run-aborted',
            run: { status: 'aborted', displayRule: null, displayStatus: null },
            content: 'Opening the form…',
            parts: { role: 'assistant', content: 'Opening the form…' },
          },
        ],
      });
      await abortedService.deliver('user-1', 'conn-1');
      expect(abortedSent).toEqual([]);

      // replyMessageId points to a row that was deleted; remaining steps are still skipped.
      const {
        service: deletedReplyService,
        sent: deletedReplySent,
        cursorUpdates,
      } = harness({
        botMessages: [
          row('step-1', 1, 'Step 1 narration.', { replyMessageId: 'deleted-reply-id' }),
          row('step-2', 2, 'Step 2 narration.', { replyMessageId: 'deleted-reply-id' }),
        ],
      });
      await deletedReplyService.deliver('user-1', 'conn-1');
      expect(deletedReplySent).toEqual([]);
      expect(cursorUpdates).toEqual([2]);
    });
  });
});
