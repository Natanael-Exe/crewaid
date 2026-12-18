// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bot } from '@crewaid/shared';
import { WorkReceipt } from '../src/renderer/components/transcript/WorkReceipt';
import { Transcript } from '../src/renderer/components/Transcript';
import type { WorkReceiptPart } from '../src/renderer/state/transcriptRows';
import type { TranscriptMessage } from '../src/renderer/state/viewTypes';

const BOT_ID = 'clx1a2b3c4d5e6f7g8h9i0j1';

const BOT = {
  id: BOT_ID,
  userId: 'clx1a2b3c4d5e6f7g8h9i0j2',
  name: 'Ada',
  role: 'Assistant',
  avatarColor: '#8B6F47',
  systemPrompt: '',
  modelId: 'default',
  autoReviewRules: [],
  status: 'IDLE',
  createdAt: '2026-09-01T12:00:00.000Z',
  updatedAt: '2026-09-01T12:00:00.000Z',
} as unknown as Bot;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

function slimReceipt(over: Partial<WorkReceiptPart> = {}): WorkReceiptPart {
  return {
    type: 'work-receipt',
    triggerId: 'trig-1',
    runIds: ['run-1'],
    startedAt: 1_700_000_000_000,
    workingMs: 12_000,
    steps: 2,
    failed: 0,
    live: false,
    stepMessageIds: [],
    stepRows: [],
    ...over,
  };
}

describe('WorkReceipt & Transcript interactive D-259 guarantees', () => {
  it('stays hidden with showWork off, loads slim steps when it turns on, recovers on retry, expands cut tool results, and hides again without refetching', async () => {
    let attempt = 0;
    const loadSteps = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('network error');
      return {
        messages: [
          {
            id: 's1',
            role: 'assistant',
            content: 'Fetching page text…',
            toolCalls: [
              { id: 'c1', type: 'function', function: { name: 'browser_read', arguments: '{}' } },
            ],
            metadata: {
              crewaid: {
                author: 'BOT',
                fromBotId: BOT_ID,
                runId: 'run-1',
                sequence: 1,
                stopReason: null,
                taskId: null,
                routineId: null,
                chainId: null,
                hopCount: 0,
                startsTopic: false,
                attachments: [],
                display: 'step',
              },
            },
          },
          {
            id: 't1',
            role: 'tool',
            toolCallId: 'c1',
            content: 'preview…',
            metadata: {
              crewaid: {
                author: 'TOOL',
                fromBotId: BOT_ID,
                runId: 'run-1',
                sequence: 2,
                stopReason: null,
                taskId: null,
                routineId: null,
                chainId: null,
                hopCount: 0,
                startsTopic: false,
                attachments: [],
              },
            },
          },
        ],
        cut: [{ messageId: 't1', bytes: 20_000 }],
      };
    });
    const loadToolResult = vi.fn(async () => ({
      message: { id: 't1', role: 'tool', toolCallId: 'c1', content: 'FULL TOOL RESULT TEXT' },
    }));

    const receiptSteps = { botId: BOT_ID, slim: true, loadSteps, loadToolResult };

    // "Show thinking and actions" off: nothing to open, and nothing fetched.
    await act(async () => {
      root.render(<WorkReceipt part={slimReceipt()} context={{ showWork: false, receiptSteps }} />);
    });
    expect(container.querySelector('[data-work-receipt]')).toBeNull();
    expect(loadSteps).toHaveBeenCalledTimes(0);

    // Turning it on opens the receipt and triggers fetch #1 (fails -> Retry button).
    await act(async () => {
      root.render(<WorkReceipt part={slimReceipt()} context={{ showWork: true, receiptSteps }} />);
    });
    expect(loadSteps).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-receipt-error]')).not.toBeNull();

    // Clicking Retry loads steps + shows "Show all" for the cut tool result.
    const retry = container.querySelector<HTMLButtonElement>('[data-receipt-retry]')!;
    await act(async () => {
      retry.click();
    });
    expect(loadSteps).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Fetching page text…');
    const showAll = container.querySelector<HTMLButtonElement>('[data-receipt-show-all="t1"]')!;
    expect(showAll).not.toBeNull();

    // Clicking "Show all" fetches and renders full result text.
    await act(async () => {
      showAll.click();
    });
    expect(loadToolResult).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-receipt-full-result="t1"]')?.textContent).toBe(
      'FULL TOOL RESULT TEXT',
    );

    // Steps already held locally outside slim view need no fetch.
    await act(async () => {
      root.render(
        <WorkReceipt
          part={slimReceipt({
            stepMessageIds: ['s1'],
            stepRows: [
              {
                id: 's1',
                author: 'BOT',
                parts: [{ type: 'text', text: 'Local step' }],
                timeLabel: '10:00 AM',
                createdAt: 1000,
              },
            ],
          })}
          context={{ showWork: true, receiptSteps: { ...receiptSteps, slim: false } }}
        />,
      );
    });
    expect(loadSteps).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Local step');

    // Turning it off hides the receipt without triggering extra fetches.
    await act(async () => {
      root.render(<WorkReceipt part={slimReceipt()} context={{ showWork: false, receiptSteps }} />);
    });
    expect(loadSteps).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-work-receipt]')).toBeNull();
  });

  it('shows readable labels instead of raw internal tool names on Show all buttons', async () => {
    const loadSteps = vi.fn(async () => ({
      messages: [
        {
          id: 's1',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: '__lazy__tool__discovery__', arguments: '{"query":"mail"}' },
            },
            {
              id: 'c2',
              type: 'function',
              function: { name: 'recall_tool_output', arguments: '{"ref":"tr_1"}' },
            },
          ],
          metadata: {
            crewaid: {
              author: 'BOT',
              fromBotId: BOT_ID,
              runId: 'run-1',
              sequence: 1,
              stopReason: null,
              taskId: null,
              routineId: null,
              chainId: null,
              hopCount: 0,
              startsTopic: false,
              attachments: [],
              display: 'step',
            },
          },
        },
        {
          id: 't1',
          role: 'tool',
          toolCallId: 'c1',
          content: 'tools…',
          metadata: {
            crewaid: {
              author: 'TOOL',
              fromBotId: BOT_ID,
              runId: 'run-1',
              sequence: 2,
              stopReason: null,
              taskId: null,
              routineId: null,
              chainId: null,
              hopCount: 0,
              startsTopic: false,
              attachments: [],
            },
          },
        },
        {
          id: 't2',
          role: 'tool',
          toolCallId: 'c2',
          content: 'recalled…',
          metadata: {
            crewaid: {
              author: 'TOOL',
              fromBotId: BOT_ID,
              runId: 'run-1',
              sequence: 3,
              stopReason: null,
              taskId: null,
              routineId: null,
              chainId: null,
              hopCount: 0,
              startsTopic: false,
              attachments: [],
            },
          },
        },
      ],
      cut: [
        { messageId: 't1', bytes: 12_000 },
        { messageId: 't2', bytes: 12_000 },
      ],
    }));
    const receiptSteps = {
      botId: BOT_ID,
      slim: true,
      loadSteps,
      loadToolResult: vi.fn(),
    };
    await act(async () => {
      root.render(<WorkReceipt part={slimReceipt()} context={{ showWork: true, receiptSteps }} />);
    });
    const showAllDiscovery =
      container.querySelector<HTMLButtonElement>('[data-receipt-show-all="t1"]')?.textContent ?? '';
    const showAllRecall =
      container.querySelector<HTMLButtonElement>('[data-receipt-show-all="t2"]')?.textContent ?? '';
    expect(showAllDiscovery).not.toContain('__lazy__tool__discovery__');
    expect(showAllDiscovery).toContain('Search available tools');
    expect(showAllRecall).not.toContain('recall_tool_output');
    expect(showAllRecall).toContain('Re-read earlier output');
  });

  it('does not render UnreadDivider above live replies arriving after initial hydrate', async () => {
    const baseProps = {
      bot: BOT,
      connection: { status: 'connected' as const },
      pending: [],
      onSend: vi.fn(),
      onStop: vi.fn(),
      onFiles: vi.fn(),
      onRemovePending: vi.fn(),
      onRetryPending: vi.fn(),
      historyLoaded: true,
      liveHydrated: true,
      lastReadAt: new Date(2000),
    };
    const initial: TranscriptMessage[] = [
      {
        id: 'u1',
        author: 'USER',
        parts: [{ type: 'text', text: 'Hello' }],
        timeLabel: '10:00 AM',
        createdAt: 1000,
      },
      {
        id: 'r1',
        author: 'BOT',
        display: 'reply',
        parts: [{ type: 'text', text: 'Hi there' }],
        timeLabel: '10:00 AM',
        createdAt: 1500,
      },
    ];
    await act(async () => {
      root.render(<Transcript {...baseProps} messages={initial} />);
    });
    expect(container.querySelector('[data-unread-divider]')).toBeNull();

    // A live reply arrives while watching the thread (createdAt > lastReadAt).
    const withLiveReply: TranscriptMessage[] = [
      ...initial,
      {
        id: 'r2',
        author: 'BOT',
        display: 'reply',
        parts: [{ type: 'text', text: 'Fresh live reply' }],
        timeLabel: '10:01 AM',
        createdAt: 3000,
      },
    ];
    await act(async () => {
      root.render(<Transcript {...baseProps} messages={withLiveReply} />);
    });
    expect(container.querySelector('[data-unread-divider]')).toBeNull();
  });
});
