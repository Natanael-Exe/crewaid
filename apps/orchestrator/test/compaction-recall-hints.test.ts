import type { ModelMessage } from '@tanstack/ai';
import { describe, expect, it } from 'vitest';
import {
  estimateTokens,
  providerCompaction,
  type SessionSummarizer,
} from '../src/agent/execution/context-compaction.js';
import { renderTranscript } from '../src/agent/execution/session-summary.js';
import { dedupeToolHistory } from '../src/agent/execution/tool-history-dedupe.js';
import { toolResultMessageId } from '../src/agent/persistence/transcript.js';
import { RECALL_TOOL_NAME } from '../src/agent/tool-output-recall.js';
import { compactionBudget } from '../src/models/context-budget.js';

const budget = compactionBudget(1_050_000, 60_000, 15_000);
const request: ModelMessage = { role: 'user', id: 'trigger', content: 'Gather evidence.' };
const tools = new Set([
  'browser_navigate',
  'browser_read',
  'fs_read',
  'shell',
  'screenshot',
  'capture_screen',
  RECALL_TOOL_NAME,
]);
const ref = (index: number, run = 'run') => toolResultMessageId('thread', run, 'call_' + index);
const timeout = async () => {
  throw new Error('timeout');
};

function history(
  start = 0,
  count = 16,
  name = 'browser_read',
  args: object = {},
  content = 'x'.repeat(18_000),
): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let i = start; i < start + count; i++) {
    const id = 'call_' + i;
    messages.push(
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
      { role: 'tool', toolCallId: id, content },
    );
  }
  return messages;
}

async function compact(
  messages: ModelMessage[],
  summarize: SessionSummarizer = timeout,
  enabled: boolean | 'stalled' = true,
) {
  const middleware = providerCompaction({
    ...budget,
    pinMessageId: 'trigger',
    summarize,
    ...(enabled && { recall: { runId: 'run', tools } }),
  });
  const result = await middleware.onConfig?.(
    { phase: 'beforeModel', threadId: 'thread' } as never,
    {
      messages,
      providerMessages: dedupeToolHistory(messages).messages,
      ...(enabled === 'stalled' && { toolChoice: 'none' }),
    } as never,
  );
  const sent = (result as { providerMessages: ModelMessage[] }).providerMessages;
  expect(sent.reduce((n, m) => n + estimateTokens(m), 0)).toBeLessThanOrEqual(budget.targetTokens);
  return sent;
}
const output = (messages: ModelMessage[], index: number) =>
  messages.find((m) => m.toolCallId === 'call_' + index)?.content;

describe('compaction recall references', () => {
  it('adds a single budgeted hint to a superseded browser snapshot, even after a second compaction', async () => {
    const messages = [request, ...history()];
    const first = await compact(messages);
    expect(output(first, 0)).toContain('superseded by a later page snapshot');
    expect(output(first, 0)).toContain(`recall_tool_output({"ref":"${ref(0)}"})`);
    expect(output(messages, 0)).toHaveLength(18_000);
    expect(await compact(messages)).toEqual(first);
    const second = await compact([...first, ...history(16, 14)]);
    expect(output(second, 0)).toEqual(output(first, 0));
    expect(JSON.stringify(await compact(messages, timeout, false))).not.toContain(RECALL_TOOL_NAME);
  });

  it('keeps file advice and screenshot handling, and ignores unauthorized tools', async () => {
    const messages = [
      request,
      ...history(0, 2, 'fs_read', { path: 'a.txt' }),
      ...history(2, 1, 'screenshot'),
      ...history(3, 1, 'removed'),
      ...history(4, 16, 'shell'),
    ];
    const sent = await compact(messages);
    expect(output(sent, 0)).toContain('re-read or edited later');
    expect(output(sent, 1)).toContain('re-read with fs_read');
    for (let index = 0; index < 4; index++)
      expect(output(sent, index)).not.toContain(RECALL_TOOL_NAME);
    expect(output(sent, 4)).toContain(ref(4));
  });

  it('points a cleared recall page at the original observation and offset', async () => {
    const original = ref(123);
    const sent = await compact([
      request,
      ...history(0, 1, RECALL_TOOL_NAME, { ref: original, offset: 12000 }),
      ...history(1, 16, 'shell'),
    ]);
    expect(output(sent, 0)).toContain(`recall_tool_output({"ref":"${original}","offset":12000})`);
    expect(output(sent, 0)).not.toContain(ref(0));
  });

  it.each([true, false])(
    'keeps both observations paired with their own caller when a call ID is reused (recall first = %s)',
    async (recallFirst) => {
      const page = history(0, 1, RECALL_TOOL_NAME, { ref: ref(123) });
      const observation = history(0, 1);
      const [older, newer] = recallFirst ? [page, observation] : [observation, page];
      older[1]!.id = ref(0, 'previous');
      const messages = [request, ...older, ...newer, ...history(1, 16)];
      const sent = await compact(messages, async () => 'Earlier work.');
      const note = String(sent[0]?.content);
      expect(note).toContain(`${RECALL_TOOL_NAME} [ref: ${ref(123)}]`);
      expect(note).toContain(`browser_read [ref: ${recallFirst ? ref(0) : ref(0, 'previous')}]`);
      // A recall_tool_output row points at its original ref, never its own row id.
      expect(note).not.toContain(recallFirst ? ref(0, 'previous') : ref(0));
    },
  );

  it('keeps separate recall references for the same command in consecutive runs', async () => {
    const older = history(0, 1, 'shell');
    const newer = history(0, 1, 'shell');
    older[0]!.metadata = { tanstack: { run: { id: 'previous' } } };
    older[1]!.id = ref(0, 'previous');
    newer[0]!.metadata = { tanstack: { run: { id: 'run' } } };
    const sent = await compact([request, ...older, ...newer, ...history(1, 16, 'shell')]);
    expect(output(sent, 0)).toContain(ref(0, 'previous'));
    expect(sent.find((m) => m.toolCallId === 'call_0_r1')?.content).toContain(ref(0));
  });

  it('distinguishes pages by host and carries the last offset for one reference through two summaries', async () => {
    const original = ref(0);
    const messages = [
      request,
      ...history(
        0,
        1,
        'browser_read',
        {},
        'Page: https://vendor.example/path?private=abc\n' + 'x'.repeat(18000),
      ),
      ...history(1, 1, RECALL_TOOL_NAME, { ref: original, offset: 12000 }),
      ...history(2, 14),
    ];
    const first = await compact(messages, async () => 'Research complete.');
    const next = await compact([...first, ...history(16, 14)], async () => 'Still working.');
    for (const sent of [first, next]) {
      const note = String(sent[0]?.content);
      expect(note.split(original)).toHaveLength(2);
      expect(note).toContain(`browser_read [ref: ${original}] vendor.example offset 12000`);
      expect(note).not.toContain('private=abc');
    }
  });

  it('keeps a failed shell tail and its reference together', async () => {
    const sent = await compact([
      request,
      ...history(0, 1, 'shell', {}, 'exit 1\n' + 'x'.repeat(18000) + '\nmissing package'),
      ...history(1, 16, 'shell'),
    ]);
    expect(output(sent, 0)).toContain('missing package');
    expect(output(sent, 0)).toContain(ref(0));
  });

  it('resolves a resumed call against its originating run and preserves it through a second handoff', async () => {
    const messages = [request, ...history()];
    messages[1]!.metadata = { tanstack: { run: { id: 'parent' } } };
    const original = ref(0, 'parent');
    let rendered = '';
    const first = await compact(messages, async (head, _signal, pinned, sources) => {
      rendered = renderTranscript(head, pinned, sources);
      return 'Findings omitted.';
    });
    expect(rendered).toContain(`tool result [ref: ${original}]`);
    expect(first[0]?.content).toContain(`browser_read [ref: ${original}]`);
    const next = await compact([...first, ...history(16, 14)], async () => 'Still working.');
    expect(String(next[0]?.content).split(original)).toHaveLength(2);
  });

  it.each([false, 'stalled'] as const)(
    'omits new hints and summary citations when recall is unavailable (%s)',
    async (enabled) => {
      const messages = [request, ...history()];
      let rendered = '';
      const disabled = await compact(
        messages,
        async (head, _signal, pinned, sources) => {
          rendered = renderTranscript(head, pinned, sources);
          return 'Still working.';
        },
        enabled,
      );
      expect(rendered).toContain('tool result');
      expect(rendered).not.toContain('[ref:');
      expect(disabled[0]?.content).not.toContain('[ref:');
      expect(JSON.stringify(await compact(messages, timeout, enabled))).not.toContain(
        RECALL_TOOL_NAME,
      );
    },
  );

  it('bounds the source list even when the summary fills its allowance', async () => {
    const sent = await compact(
      [request, ...history(0, 100, 'shell', {}, 'x'.repeat(4000))],
      async () => 'a'.repeat(25000),
    );
    expect(String(sent[0]?.content).length).toBeLessThan(16_160);
    expect(String(sent[0]?.content)).toContain('shell [ref:');
    expect(String(sent[0]?.content)).not.toContain(ref(0));
  });

  it('does not overwrite persisted checkpoints when recall hints are suppressed on a stalled closing call', async () => {
    const checkpoints: unknown[] = [];
    const middleware = providerCompaction({
      ...budget,
      pinMessageId: 'trigger',
      summarize: async () => 'Stalled closing summary.',
      recall: { runId: 'run', tools },
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
    });
    const messages = [request, ...history()];
    const result = await middleware.onConfig?.(
      { phase: 'beforeModel', threadId: 'thread' } as never,
      {
        messages,
        providerMessages: dedupeToolHistory(messages).messages,
        toolChoice: 'none',
      } as never,
    );
    expect(result).toBeDefined();
    expect(checkpoints).toHaveLength(0);
  });

  it('indexes page hosts for browser_navigate readAfter snapshots and skips failed recall_tool_output refs', async () => {
    const bogusRef = ref(999);
    const navRef = ref(0);
    const messages = [
      request,
      ...history(
        0,
        1,
        'browser_navigate',
        { url: 'https://docs.vendor.example/pricing', readAfter: true },
        'navigated to https://docs.vendor.example/pricing\nPage: https://docs.vendor.example/pricing?token=secret\n' +
          'x'.repeat(18_000),
      ),
      ...history(
        1,
        1,
        RECALL_TOOL_NAME,
        { ref: bogusRef },
        'No earlier tool output with that reference in this topic. Check the reference in the cleared note.',
      ),
      ...history(2, 14),
    ];
    const sent = await compact(messages, async () => 'Summary.');
    const note = String(sent[0]?.content);
    expect(note).toContain(`browser_navigate [ref: ${navRef}] docs.vendor.example`);
    expect(note).not.toContain('token=secret');
    expect(note).not.toContain(bogusRef);
  });
});
