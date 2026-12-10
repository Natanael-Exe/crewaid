import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@ag-ui/core';
import { fetchRequestSteps, fetchToolResult } from '../src/renderer/api/chatSteps';
import { toReceiptSteps } from '../src/renderer/chat/uiMessage';
import { MessageGroup } from '../src/renderer/components/transcript/MessageGroup';
import { WorkReceipt } from '../src/renderer/components/transcript/WorkReceipt';
import { renderPart } from '../src/renderer/components/PartRenderer';
import {
  isRowVisible,
  toTranscriptRows,
  type WorkReceiptPart,
} from '../src/renderer/state/transcriptRows';
import type { TranscriptMessage } from '../src/renderer/state/viewTypes';

const BOT_ID = 'clx1a2b3c4d5e6f7g8h9i0j1';

function stepRow(id: string, text: string): TranscriptMessage {
  return {
    id,
    author: 'BOT',
    parts: [
      { type: 'text', text },
      {
        type: 'tool-call',
        toolCallId: `call-${id}`,
        toolName: 'browser_click',
        status: 'ok',
        input: { selector: '#submit' },
        output: 'clicked',
      },
    ],
    timeLabel: '10:01 AM',
    createdAt: 1_700_000_000_000,
  };
}

function receiptPart(over: Partial<WorkReceiptPart> = {}): WorkReceiptPart {
  return {
    type: 'work-receipt',
    triggerId: 'u-1',
    runIds: ['run-1'],
    startedAt: 1_700_000_000_000,
    workingMs: 2 * 3_600_000 + 4 * 60_000,
    steps: 4,
    failed: 2,
    live: false,
    stepMessageIds: ['s1', 's2'],
    stepRows: [stepRow('s1', 'Opening the dropdown…'), stepRow('s2', 'Submitting the form…')],
    ...over,
  };
}

describe('D-259 — WorkReceipt', () => {
  it('folded receipt shows duration and failures', () => {
    const html = renderToStaticMarkup(
      <WorkReceipt part={receiptPart()} context={{ showWork: false }} />,
    );
    expect(html).toContain('Worked for 2h 4m · 2 failed');
    expect(html).toContain('aria-expanded="false"');
  });

  it('no failure suffix when none failed', () => {
    const html = renderToStaticMarkup(
      <WorkReceipt
        part={receiptPart({ workingMs: 95_000, failed: 0 })}
        context={{ showWork: false }}
      />,
    );
    expect(html).toContain('Worked for 1m 35s');
    expect(html).not.toContain('failed');
  });

  it('open receipt renders step text as quiet lines, not bubbles', () => {
    const html = renderToStaticMarkup(
      <WorkReceipt part={receiptPart()} context={{ showWork: true }} />,
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Opening the dropdown…');
    expect(html).toContain('Submitting the form…');
    expect(html).toContain('data-receipt-step-text');
    expect(html).not.toContain('data-bubble');
    expect(html).not.toContain('data-message-bubble');
  });

  it('starts open when showWork is on and renders live steps while working', () => {
    const html = renderToStaticMarkup(
      <WorkReceipt part={receiptPart({ live: true, failed: 0 })} context={{ showWork: true }} />,
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Working');
    expect(html).toContain('Opening the dropdown…');
  });

  it('hides a live receipt when showWork is off because WorkingIndicator is the single live bubble', () => {
    const part = receiptPart({ live: true });
    expect(renderToStaticMarkup(<WorkReceipt part={part} context={{ showWork: false }} />)).toBe(
      '',
    );
    const [row] = toTranscriptRows([part]);
    expect(row).toBeDefined();
    expect(isRowVisible(row!, false)).toBe(false);
    expect(isRowVisible(row!, true)).toBe(true);
  });

  it('registers work-receipt in PartRenderer and never offers copy or actions on the receipt row', () => {
    const part = receiptPart({ failed: 0, workingMs: 12_000 });
    expect(renderToStaticMarkup(<>{renderPart(part, { showWork: false })}</>)).toContain(
      'Worked for 12s',
    );
    const msg: TranscriptMessage = {
      id: 'receipt:u-1',
      author: 'BOT',
      parts: [part],
      timeLabel: '10:01 AM',
      createdAt: 1_700_000_000_000,
      stopReason: 'interrupted',
    };
    const html = renderToStaticMarkup(
      <MessageGroup
        msg={msg}
        showWork={false}
        work={{
          onOpenTask: () => undefined,
          filedTask: () => undefined,
          onMessageAction: () => undefined,
        }}
      />,
    );
    expect(html).toContain('Worked for 12s');
    expect(html).toContain('Interrupted');
    expect(html).not.toContain('data-copy-message');
    expect(html).not.toContain('data-message-menu');
    expect(html).not.toContain('data-message-bubble');
  });

  it('toReceiptSteps folds tool results into steps and skips the reply row', () => {
    const crewaid = (extra: Record<string, unknown>) => ({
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
      ...extra,
    });
    const wire = [
      {
        id: 'a1',
        role: 'assistant',
        content: 'Checking form…',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'browser_click', arguments: '{}' } },
        ],
        metadata: { crewaid: crewaid({ display: 'step' }) },
      },
      {
        id: 't1',
        role: 'tool',
        toolCallId: 'c1',
        content: 'clicked',
        metadata: { crewaid: crewaid({ author: 'TOOL' }) },
      },
      {
        id: 'a2',
        role: 'assistant',
        content: 'Done.',
        metadata: { crewaid: crewaid({ display: 'reply' }) },
      },
    ] as unknown as Message[];
    const steps = toReceiptSteps(wire, BOT_ID);
    expect(steps.map((s) => s.id)).toEqual(['a1']);
    expect(steps[0]?.parts.some((p) => p.type === 'text')).toBe(true);
    expect(steps[0]?.parts.some((p) => p.type === 'tool-call' || p.type === 'tool-activity')).toBe(
      true,
    );
  });

  it('fetchRequestSteps and fetchToolResult resolve subpath URLs and validate responses', async () => {
    const calls: Array<{ url: string; headers: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, headers: init?.headers });
      if (url.includes('/chat/steps')) {
        return new Response(
          JSON.stringify({ messages: [{ id: 'a1', role: 'assistant', content: 'step' }], cut: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ message: { id: 't1', role: 'tool', toolCallId: 'c1', content: 'full' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const endpoint = {
      url: `https://host.example/crewaid/api/v1/bots/${BOT_ID}/chat`,
      headers: { Authorization: 'Bearer tok' },
    };
    const steps = await fetchRequestSteps(endpoint, BOT_ID, 'thread-1', 'trig-1', fetchMock);
    expect(steps.messages).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://host.example/crewaid/api/v1/bots/${BOT_ID}/chat/steps?threadId=thread-1&triggerId=trig-1`,
    );
    const full = await fetchToolResult(endpoint, BOT_ID, 'thread-1', 't1', fetchMock);
    expect(full.message).toEqual({ id: 't1', role: 'tool', toolCallId: 'c1', content: 'full' });
    expect(calls[1]?.url).toBe(
      `https://host.example/crewaid/api/v1/bots/${BOT_ID}/chat/tool-result?threadId=thread-1&messageId=t1`,
    );
  });
});
