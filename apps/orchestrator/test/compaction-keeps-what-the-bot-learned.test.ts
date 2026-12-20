/**
 * A bot that "forgets mid-work" is a bot whose provider copy lost something
 * the rest of the turn still needed. These pin the three ways compaction did
 * that: tool output cleared with nothing carried forward, a summary written
 * from the already-cleared stubs, and the turn's own request evicted when the
 * summary call failed.
 */
import type { ModelMessage } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';
import {
  estimateTokens,
  providerCompaction,
  SESSION_STATE_ID,
  type SessionSummarizer,
} from '../src/agent/execution/context-compaction.js';
import { renderTranscript, SESSION_STATE_PROMPT } from '../src/agent/execution/session-summary.js';
import { compactionBudget } from '../src/models/context-budget.js';

const COMPETITORS = Array.from({ length: 16 }, (_, i) => ({
  name: `Vendor${String(i + 1).padStart(2, '0')}`,
  price: 20 + i * 3,
}));

/** A research turn: one request, then a page read per competitor. */
function researchTurn(): ModelMessage[] {
  const messages: ModelMessage[] = [
    {
      role: 'user',
      id: 'msg_trigger',
      content:
        'Research the per-seat price of each vendor on the list and give me one table. Quote every price in EUR, never USD.',
    },
  ];
  COMPETITORS.forEach(({ name, price }, i) => {
    const id = `call_${String(i)}`;
    messages.push(
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id,
            type: 'function',
            function: {
              name: 'browser_read',
              arguments: JSON.stringify({ url: `https://${name.toLowerCase()}.example/pricing` }),
            },
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: id,
        // ~4.5k tokens of page, with the one fact the turn needs in the middle.
        content: `${'navigation and marketing copy. '.repeat(280)}\nPRICING: ${name} Pro costs €${String(price)} per seat per month.\n${'footer links and legal text. '.repeat(280)}`,
      },
    );
  });
  return messages;
}

/**
 * A turn whose bulk is the bot's own prose, so clearing tool output alone
 * cannot bring it under budget and the head has to be summarized or evicted.
 */
function proseHeavyTurn(): ModelMessage[] {
  const messages: ModelMessage[] = [
    { role: 'user', content: 'Earlier topic.' },
    { role: 'assistant', content: 'Earlier answer.' },
    {
      role: 'user',
      id: 'msg_trigger',
      content: 'Draft the launch plan. Quote every price in EUR, never USD.',
    },
  ];
  for (let i = 0; i < 16; i += 1) {
    messages.push(
      { role: 'assistant', content: `Section ${String(i)}: ${'plan detail. '.repeat(1_400)}` },
      { role: 'user', content: `Keep going (${String(i)}).` },
    );
  }
  return messages;
}

/** The production budget for the included 1.05M-window model. */
const BUDGET = compactionBudget(1_050_000, 60_000, 15_000);

async function compactWith(
  messages: ModelMessage[],
  options: {
    maxTokens: number;
    targetTokens?: number;
    summarize?: SessionSummarizer;
    pinMessageId?: string;
  },
): Promise<ModelMessage[]> {
  const middleware = providerCompaction(options);
  const result = await middleware.onConfig?.(
    { phase: 'beforeModel', threadId: 't' } as never,
    { messages } as never,
  );
  return (
    (result as { providerMessages?: ModelMessage[] } | undefined)?.providerMessages ?? messages
  );
}

async function compact(
  messages: ModelMessage[],
  options: { summarize?: SessionSummarizer; pinMessageId?: string },
): Promise<ModelMessage[]> {
  return compactWith(messages, {
    maxTokens: BUDGET.maxTokens,
    targetTokens: BUDGET.targetTokens,
    ...options,
  });
}

function textOf(messages: readonly ModelMessage[]): string {
  return messages
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (p.type === 'text' ? p.content : '')).join('\n')
          : '',
    )
    .join('\n');
}

describe('compaction keeps what the bot learned', () => {
  it('preserves the handoff on the next run even if its summary call fails', async () => {
    const prior = await compact(researchTurn(), {
      pinMessageId: 'msg_trigger',
      summarize: async () => 'Findings: Vendor01 costs €20.',
    });
    const next = await compact(
      [
        ...prior,
        ...proseHeavyTurn().slice(3),
        {
          role: 'user',
          id: 'next',
          content: 'Update the price table.',
        },
      ],
      {
        pinMessageId: 'next',
        summarize: async () => {
          throw new Error('timeout');
        },
      },
    );
    expect(next[0]?.id).toBe(SESSION_STATE_ID);
    expect(textOf(next)).toContain('Vendor01 costs €20.');
    expect(next.at(-1)?.id).toBe('next');
  });

  it.each(['summary', 'eviction'])(
    'can drop a huge previous reply before a new request via %s',
    async (mode) => {
      const request: ModelMessage = { role: 'user', id: 'now', content: 'Continue.' };
      const sent = await compact(
        [
          { role: 'user', content: 'Earlier question.' },
          { role: 'assistant', content: 'a'.repeat(BUDGET.maxTokens * 4) },
          request,
        ],
        {
          pinMessageId: 'now',
          summarize: async () => (mode === 'summary' ? 'Earlier answer.' : ''),
        },
      );
      expect(sent.at(-1)).toEqual(request);
      expect(sent.reduce((sum, message) => sum + estimateTokens(message), 0)).toBeLessThanOrEqual(
        BUDGET.targetTokens,
      );
      if (mode === 'summary') expect(textOf(sent)).toContain('Earlier answer.');
    },
  );

  it('folds facts read from tools into the handoff instead of clearing them unrecorded', async () => {
    // A summarizer that writes down every price it is shown, the way the
    // utility model is asked to keep findings.
    const summarize: SessionSummarizer = vi.fn(async (head, _signal, request) =>
      [...renderTranscript(head, request).matchAll(/PRICING: (.+)/g)]
        .map((m) => `- ${m[1] ?? ''}`)
        .join('\n'),
    );
    const sent = await compact(researchTurn(), { summarize, pinMessageId: 'msg_trigger' });
    const visible = textOf(sent);
    for (const { name, price } of COMPETITORS) {
      expect(visible, `${name}'s price was lost`).toContain(`${name} Pro costs €${String(price)}`);
    }
  });

  it('shows the summarizer the tool output itself, not the cleared stubs', async () => {
    const seen: string[] = [];
    const summarize: SessionSummarizer = vi.fn(async (head) => {
      seen.push(renderTranscript(head));
      return 'Goal: price table';
    });
    await compact(researchTurn(), { summarize });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join('\n')).toContain('PRICING: Vendor01 Pro costs €20');
  });

  it('asks the summarizer to keep findings, not only decisions and changes', () => {
    expect(SESSION_STATE_PROMPT).toMatch(/Findings:/);
  });

  it("keeps the turn's request verbatim when the summary call fails", async () => {
    const summarize: SessionSummarizer = vi.fn().mockRejectedValue(new Error('timed out'));
    const sent = await compact(proseHeavyTurn(), { summarize, pinMessageId: 'msg_trigger' });
    expect(sent.some((m) => m.id === 'msg_trigger')).toBe(true);
    expect(textOf(sent)).toContain('Quote every price in EUR, never USD.');
  });

  it("keeps the turn's request verbatim when the summary replaces the head", async () => {
    const summarize: SessionSummarizer = vi.fn(async () => 'Goal: a launch plan');
    const sent = await compact(proseHeavyTurn(), { summarize, pinMessageId: 'msg_trigger' });
    expect(textOf(sent)).toContain('Quote every price in EUR, never USD.');
    // Still in order: the request comes before the latest steps it asked for.
    const at = sent.findIndex((m) => m.id === 'msg_trigger');
    expect(textOf(sent.slice(at + 1))).toContain('Keep going (15).');
  });

  it('leaves a pinned request where it is when it is already in the kept tail', async () => {
    const messages = proseHeavyTurn();
    const late: ModelMessage = { role: 'user', id: 'msg_late', content: 'Late instruction.' };
    messages.push(late, { role: 'assistant', content: 'ok' });
    const sent = await compact(messages, {
      summarize: vi.fn(async () => 'Goal: plan'),
      pinMessageId: 'msg_late',
    });
    expect(sent.at(-2)).toEqual(late);
  });

  it('shows the real summarizer a fact deep inside a long page', () => {
    const page = `${'x'.repeat(9_000)}\nPRICING: deep fact €99\n${'y'.repeat(2_000)}`;
    const rendered = renderTranscript([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'browser_read', arguments: '{}' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', content: page },
    ]);
    expect(rendered).toContain('PRICING: deep fact €99');
  });

  it('bounds one recent result larger than the trigger instead of sending it whole', async () => {
    const page = `Page: https://example.com\n${'row of data. '.repeat(1_700)}`;
    const messages: ModelMessage[] = [
      { role: 'user', id: 'q', content: 'Summarise the page.' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'b1', type: 'function', function: { name: 'browser_read', arguments: '{}' } },
        ],
      },
      { role: 'tool', toolCallId: 'b1', content: page },
    ];
    const out = await compactWith(messages, {
      maxTokens: 4_000,
      targetTokens: 3_000,
      pinMessageId: 'q',
    });
    const tool = out.find((m) => m.role === 'tool');
    expect(String(tool?.content)).toMatch(/^Page: https:\/\/example\.com/);
    expect(String(tool?.content)).toMatch(
      /browser_read output shortened: showing \d+ of \d+ characters/,
    );
    expect(out.reduce((n, m) => n + estimateTokens(m), 0)).toBeLessThanOrEqual(4_000);
    expect(out.some((m) => m.id === 'q')).toBe(true);
  });

  it('previews text parts without cutting a Unicode character in half', async () => {
    const prefix = 'x'.repeat(3_999);
    const messages: ModelMessage[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 's', type: 'function', function: { name: 'shell', arguments: '{}' } }],
      },
      {
        role: 'tool',
        toolCallId: 's',
        content: [
          { type: 'text', content: prefix + '🟢' },
          { type: 'text', content: 'y'.repeat(15_000) },
        ],
      },
    ];
    const out = await compactWith(messages, { maxTokens: 4_000 });
    expect(out.at(-1)?.content).toContain(prefix + '\n[shell output shortened: showing 3999');
    expect(messages.at(-1)?.content).toHaveLength(2);
  });

  it('fits a parallel batch even when each result alone is below half the budget', async () => {
    const toolCalls = ['a', 'b', 'c'].map((id) => ({
      id,
      type: 'function' as const,
      function: { name: 'shell', arguments: '{}' },
    }));
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '', toolCalls },
      ...toolCalls.map(({ id }) => ({
        role: 'tool' as const,
        toolCallId: id,
        content: id.repeat(7_500),
      })),
    ];
    const out = await compactWith(messages, { maxTokens: 4_000 });
    expect(out.reduce((n, m) => n + estimateTokens(m), 0)).toBeLessThanOrEqual(4_000);
    expect(out.filter((m) => m.role === 'tool').map((m) => m.toolCallId)).toEqual(['a', 'b', 'c']);
    expect(textOf(out)).toContain('output shortened');
  });

  it('bounds two oversized results and keeps them in order', async () => {
    const firstOutput = `Header A\n${'alpha line. '.repeat(1_800)}`;
    const secondOutput = `Header B\n${'beta line. '.repeat(1_800)}`;
    const messages: ModelMessage[] = [
      { role: 'user', id: 'q', content: 'Compare both outputs.' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 't1', type: 'function', function: { name: 'shell', arguments: '{}' } }],
      },
      { role: 'tool', toolCallId: 't1', content: firstOutput },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 't2', type: 'function', function: { name: 'browser_read', arguments: '{}' } },
        ],
      },
      { role: 'tool', toolCallId: 't2', content: secondOutput },
    ];
    const out = await compactWith(messages, {
      maxTokens: 4_000,
      targetTokens: 3_000,
      pinMessageId: 'q',
    });
    const tools = out.filter((m) => m.role === 'tool');
    expect(tools.map((m) => m.toolCallId)).toEqual(['t1', 't2']);
    expect(String(tools[0]?.content)).toMatch(/^Header A\n/);
    expect(String(tools[0]?.content)).toMatch(
      /shell output shortened: showing \d+ of \d+ characters/,
    );
    expect(String(tools[1]?.content)).toMatch(/^Header B\n/);
    expect(String(tools[1]?.content)).toMatch(
      /browser_read output shortened: showing \d+ of \d+ characters/,
    );
    expect(out.reduce((n, m) => n + estimateTokens(m), 0)).toBeLessThanOrEqual(4_000);
    expect(out.some((m) => m.id === 'q')).toBe(true);
  });
});
