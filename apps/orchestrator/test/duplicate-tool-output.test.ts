import type { ChatMiddleware, ModelMessage } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';

import { resolveCoveredMessageIds } from '../src/agent/execution/compaction-state.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { providerContext } from '../src/agent/execution/provider-context.js';
import {
  dedupeToolHistory,
  disambiguateReusedCallIds,
} from '../src/agent/execution/tool-history-dedupe.js';
import { createPrismaMessageStore } from '../src/agent/persistence/prisma-message-store.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

const ctx = { phase: 'beforeModel' } as Parameters<NonNullable<ChatMiddleware['onConfig']>>[0];

async function sendThrough(
  middleware: ChatMiddleware,
  messages: ModelMessage[],
): Promise<ModelMessage[]> {
  const config = { messages, systemPrompts: [], tools: [] } as Parameters<
    NonNullable<ChatMiddleware['onConfig']>
  >[1];
  const result = await middleware.onConfig?.(ctx, config);
  return (result as { providerMessages?: ModelMessage[] } | undefined)?.providerMessages ?? [];
}

function call(id: string, name = 'shell', args: Record<string, unknown> | string = {}) {
  return {
    id,
    type: 'function' as const,
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  };
}

function assistant(id: string, ...calls: string[]): ModelMessage {
  return { id, role: 'assistant', content: '', toolCalls: calls.map((c) => call(c)) };
}

function user(content: string): ModelMessage {
  return { role: 'user', content };
}

function assistantCalls(
  calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> | string }>,
): ModelMessage {
  return {
    role: 'assistant',
    content: '',
    toolCalls: calls.map((entry) => call(entry.id, entry.name, entry.args)),
  };
}

function result(toolCallId: string, content: string): ModelMessage {
  return { role: 'tool', toolCallId, content };
}

function roleAndId(message: ModelMessage): [ModelMessage['role'], string | undefined] {
  if (message.role === 'assistant') return ['assistant', message.toolCalls?.[0]?.id];
  if (message.role === 'tool') return ['tool', message.toolCallId];
  return [message.role, undefined];
}

function outputsFor(messages: readonly ModelMessage[], toolCallId: string): ModelMessage[] {
  return messages.filter((m) => m.role === 'tool' && m.toolCallId === toolCallId);
}

describe('duplicate tool outputs', () => {
  it('reunites parallel results across interruptions without moving the intervening conversation', () => {
    const batch = assistant('a1', 'one', 'two');
    const followUp = user('An update while the tools were running');
    const next = assistant('a2', 'three');
    const history = [
      user('start'),
      batch,
      result('two', 'pending'),
      followUp,
      next,
      result('three', 'third'),
      result('one', 'first'),
      result('two', 'second'),
    ];
    const stored = structuredClone(history);
    const repaired = dedupeToolHistory(history);
    expect(repaired.messages).toEqual([
      user('start'),
      batch,
      result('two', 'second'),
      result('one', 'first'),
      followUp,
      next,
      result('three', 'third'),
    ]);
    expect(repaired.droppedResults).toBe(1);
    expect(history).toEqual(stored);
    expect(dedupeToolHistory(repaired.messages).messages).toEqual(repaired.messages);
  });

  it('never binds a stray result to a future call or loses its real answer', () => {
    const valid = [assistant('a', 'one'), result('one', 'real')];
    const repaired = dedupeToolHistory([
      result('one', 'too early'),
      user('start'),
      ...valid,
      result('unknown', 'wrong id'),
      { role: 'tool', content: 'missing id' },
      result('', 'empty id'),
    ]);
    expect(repaired.messages).toEqual([user('start'), ...valid]);
    expect(repaired.droppedResults).toBe(4);
  });

  it('matches a delayed result to the right reuse of an id', () => {
    const history = [
      user('first run'),
      assistant('a1', 'call_0'),
      result('call_0', 'first observation'),
      user('second run'),
      assistant('a2', 'call_0'),
      user('follow-up'),
      result('call_0', 'second observation'),
    ];
    expect(dedupeToolHistory(history).messages).toEqual([
      ...history.slice(0, 4),
      assistant('a2', 'call_0_r1'),
      result('call_0_r1', 'second observation'),
      user('follow-up'),
    ]);
  });

  it('preserves interrupted and provider-executed calls when removing stray results', () => {
    const search = { ...call('search'), metadata: { providerExecuted: true } };
    const history: ModelMessage[] = [
      { ...assistant('a', 'missing'), content: 'Checking' },
      { ...assistant('a-segment-1'), toolCalls: [search, call('done'), call('lost')] },
      result('done', 'saved'),
      user('status?'),
    ];
    const { messages, droppedCalls } = dedupeToolHistory([
      result('missing', 'unrelated earlier result'),
      ...history,
    ]);
    expect(droppedCalls).toBe(0);
    expect(messages).toEqual(history);
  });

  it('folds a second result for one call into the first, keeping its place and the latest content', () => {
    const { messages, droppedResults, droppedCalls } = dedupeToolHistory([
      { id: 'u1', role: 'user', content: 'go' },
      assistant('a1', 'call_a', 'call_b'),
      result('call_a', '{"pendingExecution":true}'),
      result('call_b', 'b done'),
      result('call_a', 'a done'),
      { id: 'a2', role: 'assistant', content: 'both finished' },
    ]);
    expect(droppedResults).toBe(1);
    expect(droppedCalls).toBe(0);
    expect(messages.map((m) => (m.role === 'tool' ? `tool:${m.toolCallId}` : m.id))).toEqual([
      'u1',
      'a1',
      'tool:call_a',
      'tool:call_b',
      'a2',
    ]);
    expect(outputsFor(messages, 'call_a')[0]?.content).toBe('a done');
  });

  it('drops a repeated call, and the assistant message it leaves empty', () => {
    const { messages, droppedCalls } = dedupeToolHistory([
      { id: 'u1', role: 'user', content: 'go' },
      assistant('a1', 'call_a'),
      result('call_a', 'a done'),
      assistant('a1-again', 'call_a'),
      { id: 'a3', role: 'assistant', content: 'note', toolCalls: [call('call_a'), call('call_c')] },
      result('call_c', 'c done'),
    ]);
    expect(droppedCalls).toBe(2);
    expect(messages.map((m) => m.id ?? `tool:${m.role === 'tool' ? m.toolCallId : ''}`)).toEqual([
      'u1',
      'a1',
      'tool:call_a',
      'a3',
      'tool:call_c',
    ]);
    expect(messages[3]?.toolCalls?.map((c) => c.id)).toEqual(['call_c']);
  });

  it('leaves a clean history untouched', () => {
    const clean: ModelMessage[] = [
      { id: 'u1', role: 'user', content: 'go' },
      assistant('a1', 'call_a'),
      result('call_a', 'a done'),
    ];
    const { messages, droppedCalls, droppedResults } = dedupeToolHistory(clean);
    expect(messages).toEqual(clean);
    expect(droppedCalls + droppedResults).toBe(0);
  });

  it('keeps both observations when a later turn reuses a call id for a different call', () => {
    const deduped = dedupeToolHistory([
      user('u1'),
      assistantCalls([{ id: 'call_0', name: 'fs_read', args: { path: 'a' } }]),
      result('call_0', 'FILE A: secret fact alpha'),
      user('u2'),
      assistantCalls([{ id: 'call_0', name: 'shell', args: { cmd: 'cat b' } }]),
      result('call_0', 'FILE B'),
    ]);
    expect(deduped.droppedCalls).toBe(0);
    expect(deduped.droppedResults).toBe(0);
    expect(deduped.messages.map(roleAndId)).toEqual([
      ['user', undefined],
      ['assistant', 'call_0'],
      ['tool', 'call_0'],
      ['user', undefined],
      ['assistant', 'call_0_r1'],
      ['tool', 'call_0_r1'],
    ]);
    expect(JSON.stringify(deduped.messages)).toContain('secret fact alpha');
    expect(JSON.stringify(deduped.messages)).toContain('FILE B');
  });

  it('keeps new observations from the same command in separate turns', () => {
    const history = [
      user('Check the status'),
      assistant('a1', 'call_0'),
      result('call_0', 'pending'),
      user('Check again'),
      assistant('a2', 'call_0'),
      result('call_0', 'ready'),
    ];
    const { messages } = dedupeToolHistory(history);
    expect(outputsFor(messages, 'call_0')[0]?.content).toBe('pending');
    expect(outputsFor(messages, 'call_0_r1')[0]?.content).toBe('ready');
  });

  it.each(['before', 'after'])('drops an unanswered reuse %s a complete pair', (position) => {
    const complete = [assistant('a1', 'call_0'), result('call_0', 'ready')];
    const orphan = assistantCalls([{ id: 'call_0', name: 'fs_read', args: { path: 'report' } }]);
    const history = position === 'before' ? [orphan, ...complete] : [...complete, orphan];
    const { messages, droppedCalls } = dedupeToolHistory(history);
    expect(droppedCalls).toBe(1);
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'tool']);
    expect(messages[0]?.toolCalls?.[0]?.function.name).toBe('shell');
    expect(messages[1]?.toolCallId).toBe(messages[0]?.toolCalls?.[0]?.id);
    expect(messages[1]?.content).toBe('ready');
  });

  it('still folds a true repeat of the same call across an overlap', () => {
    const deduped = dedupeToolHistory([
      user('u1'),
      assistantCalls([{ id: 'call_0', name: 'fs_read', args: '{"path":"a","endLine":20}' }]),
      result('call_0', '{"pendingExecution":true}'),
      assistantCalls([{ id: 'call_0', name: 'fs_read', args: '{"endLine":20,"path":"a"}' }]),
      result('call_0', 'FILE A: final content'),
    ]);
    expect(deduped.droppedCalls).toBe(1);
    expect(deduped.droppedResults).toBe(1);
    expect(deduped.messages.map(roleAndId)).toEqual([
      ['user', undefined],
      ['assistant', 'call_0'],
      ['tool', 'call_0'],
    ]);
    expect(outputsFor(deduped.messages, 'call_0')[0]?.content).toBe('FILE A: final content');
  });

  it('renames deterministically across three reuses', () => {
    const history: ModelMessage[] = [
      user('u1'),
      assistantCalls([{ id: 'call_0', name: 'fs_read', args: { path: 'a' } }]),
      result('call_0', 'RES A'),
      user('u2'),
      assistantCalls([{ id: 'call_0', name: 'fs_grep', args: { pattern: 'foo' } }]),
      result('call_0', 'RES B'),
      user('u3'),
      assistantCalls([{ id: 'call_0', name: 'shell', args: { cmd: 'ls' } }]),
      result('call_0', 'RES C'),
    ];
    const first = disambiguateReusedCallIds(history);
    const second = disambiguateReusedCallIds(history);
    expect(first).toEqual(second);
    expect(first.map(roleAndId)).toEqual([
      ['user', undefined],
      ['assistant', 'call_0'],
      ['tool', 'call_0'],
      ['user', undefined],
      ['assistant', 'call_0_r1'],
      ['tool', 'call_0_r1'],
      ['user', undefined],
      ['assistant', 'call_0_r2'],
      ['tool', 'call_0_r2'],
    ]);
    expect(dedupeToolHistory(history).messages).toEqual(first);
  });

  it('sends a bot whose compacted head overlaps its loaded tail each output once', async () => {
    // The stuck shape: the stored head already ends with call_b's result, and
    // the rows loaded after the checkpoint boundary hold it again.
    const head: ModelMessage[] = [
      { role: 'user', content: '<session_state>\nGoal: deploy\n</session_state>' },
      assistant('a1', 'call_a', 'call_b'),
      result('call_b', 'b done'),
      result('call_a', 'a done'),
    ];
    const tail: ModelMessage[] = [
      result('call_b', 'b done'),
      { id: 'u2', role: 'user', content: 'and now?' },
    ];
    const request = {
      tools: {},
      instructions: { botPrompt: 'You are Clara.' },
    } as ExecutionRequest;
    const sent = await sendThrough(
      providerContext(
        request,
        { kind: 'openai', vision: false },
        (_request, ids) => Promise.resolve(new Map(ids.map((id) => [id, []] as const))),
        undefined,
        undefined,
        () => head,
      ),
      tail,
    );
    expect(outputsFor(sent, 'call_a')).toHaveLength(1);
    expect(outputsFor(sent, 'call_b')).toHaveLength(1);
    expect(sent.at(-1)?.content).toBe('and now?');
  });

  it('takes the compaction boundary at the latest covered row, not the last message in memory', async () => {
    // An approval resume appends call_a's result after call_b's, but call_a's
    // row was reserved first. The boundary must be call_b's row, or call_b's
    // result would load again after a head that already holds it.
    const covered: ModelMessage[] = [
      { id: 'u1', role: 'user', content: 'go' },
      { ...assistant('a1', 'call_a', 'call_b'), metadata: { tanstack: { run: { id: 'run_1' } } } },
      result('call_b', 'b done'),
      result('call_a', 'a done'),
    ];
    const ids = resolveCoveredMessageIds(covered, { threadId: 'conv_1', runId: 'run_2' });
    expect(ids).toHaveLength(4);
    const [, , rowB, rowA] = ids;
    const sequences = new Map([
      ['u1', 1],
      ['a1', 2],
      [rowA ?? '', 3],
      [rowB ?? '', 4],
    ]);

    const findFirst = vi.fn(
      async (args: {
        where: { startsTopic?: boolean; id?: string | { in: string[] } };
        orderBy?: { sequence: 'desc' };
      }) => {
        if (args.where.startsTopic === true) return null;
        const wanted = typeof args.where.id === 'string' ? [args.where.id] : args.where.id?.in;
        const rows = (wanted ?? [])
          .filter((id) => sequences.has(id))
          .map((id) => ({ id, sequence: sequences.get(id) ?? 0 }))
          .sort((x, y) => y.sequence - x.sequence);
        return rows[0] ?? null;
      },
    );
    const update = vi.fn().mockResolvedValue({});
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ botId: 'bot_1' }]),
      agentTurn: {
        findFirst: vi.fn().mockResolvedValue({ id: 'run_2', workerId: null, driverEpoch: null }),
      },
      message: { findFirst },
      conversation: { update },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;

    const store = createPrismaMessageStore(prisma, { userId: 'user_1', runId: 'run_2' });
    await store.saveCompactionState('conv_1', {
      throughMessageId: rowA ?? '',
      coveredMessageIds: ids,
      compacted: [{ role: 'user', content: '<session_state>\nGoal\n</session_state>' }],
    });

    expect(update).toHaveBeenCalledTimes(1);
    const saved = (
      update.mock.calls[0]?.[0] as {
        data: { compactionState: { throughMessageId: string; throughSequence: number } };
      }
    ).data.compactionState;
    expect(saved.throughMessageId).toBe(rowB);
    expect(saved.throughSequence).toBe(4);
  });
});
