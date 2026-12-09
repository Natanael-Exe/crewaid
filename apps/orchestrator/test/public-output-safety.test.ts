import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { EventType, type ModelMessage, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { projectPublicSpeech, TEXT_WITHDRAWN_EVENT, type Json } from '@crewaid/shared';
import { TanStackExecutionBackend } from '../src/agent/execution/tanstack-execution-backend.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { createPrismaMessageStore } from '../src/agent/persistence/prisma-message-store.js';
import {
  fromTranscriptRow,
  fromTranscriptRowForOperator,
} from '../src/agent/persistence/transcript.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { toolFixture } from './mod-ai02-harness.js';

class ScriptedStreamAdapter extends BaseTextAdapter<string> {
  readonly kind = 'text' as const;
  readonly name = 'scripted-stream';
  constructor(private readonly chunks: readonly StreamChunk[]) {
    super({}, 'scripted-model');
  }
  async *chatStream(_options: TextOptions<Record<string, never>>) {
    for (const chunk of this.chunks) yield chunk;
  }
  async structuredOutput(): Promise<{ data: unknown; rawText: string }> {
    return { data: {}, rawText: '{}' };
  }
}

/** Runs one scripted model stream through the real execution backend. */
async function runScripted(runId: string, script: (threadId: string) => readonly StreamChunk[]) {
  const f = toolFixture([], [], { mode: 'FULL', initialRunId: runId });
  const chunks = script(f.threadId);
  await f.persistence.stores.messages.saveThread(f.threadId, [
    { id: 'user-1', role: 'user', content: 'Wrap up.' },
  ]);
  const withdrawn: string[] = [];
  const adapter = new ScriptedStreamAdapter(chunks);
  const backend = new TanStackExecutionBackend({
    resolveModel: async () => ({
      adapter,
      modelId: 'scripted-model',
      connectionId: 'fixture',
      connectionName: 'Fixture',
      kind: 'custom',
      upstreamModelId: 'scripted',
      label: 'Fixture',
      contextWindow: 10000,
      capabilities: { tools: true, vision: false, reasoning: false },
    }),
    openPersistence: async (input) => {
      await f.persistence.stores.runs.createOrResume({
        runId: input.runId,
        threadId: input.threadId,
        startedAt: Date.now(),
      });
      return {
        persistence: f.persistence,
        reserve: async () => {},
        withdraw: async (_tid, id) => {
          withdrawn.push(id);
        },
        assertLive: async () => {},
        boundary: async (_next, operation) => operation(),
        progress: async () => {},
        authorizeResume: f.authorizeResume,
        budget: {
          steps: 0,
          workingMs: 0,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            reportedCalls: 0,
            unreportedCalls: 0,
          },
        },
      };
    },
    loadAttachments: async () => new Map(),
    logger: { warn: () => {} },
  });

  const request: ExecutionRequest = {
    model: { userId: 'owner', modelRef: 'scripted-model' },
    botId: 'owned-bot',
    threadId: f.threadId,
    runId,
    triggerMessageId: 'user-1',
    tools: f.resolved.toolSet,
    policy: f.policy,
    instructions: {
      identity: { name: 'Gideon', role: 'PM' },
      botPrompt: '',
      memory: '',
    },
  };

  const events: Json[] = [];
  const outcome = await backend.execute(request, {
    appendEvent: async (event) => {
      events.push(event);
    },
    checkpoint: async () => {},
    persistUsage: async () => {},
    status: () => {},
    releaseForApproval: async () => {},
  });
  return { f, outcome, events, withdrawn };
}

describe('Phase 0 — server-side public output protection', () => {
  it('excludes provider reasoning from operator hydration while preserving it for model execution', () => {
    const botId = 'clx1a2b3c4d5e6f7g8h9i0j1';
    const row = {
      id: 'msg-1',
      author: 'BOT' as const,
      fromBotId: botId,
      runId: 'run-1',
      content: '<think>internal draft</think>\n\nFinal decision ready.',
      parts: {
        role: 'assistant',
        content: '<think>internal draft</think>\n\nFinal decision ready.',
        thinking: [{ content: 'Private chain of thought', signature: 'sig-1' }],
      },
      createdAt: new Date('2026-11-25T11:36:00.000Z'),
      sequence: 1,
      stopReason: null,
      taskId: null,
      routineId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      run: null,
    };

    const forModel = fromTranscriptRow(row, botId);
    expect(forModel.ok).toBe(true);
    if (forModel.ok) {
      expect(forModel.value?.thinking).toEqual([
        { content: 'Private chain of thought', signature: 'sig-1' },
      ]);
    }

    const forOperator = fromTranscriptRowForOperator(row, botId, []);
    expect(forOperator.ok).toBe(true);
    if (forOperator.ok) {
      expect(forOperator.value.thinking).toBeUndefined();
      expect(forOperator.value.content).toBe('Final decision ready.');
    }
  });

  it('suppresses legacy Gideon meltdown rows on operator read without rewriting storage', () => {
    const botId = 'clx1a2b3c4d5e6f7g8h9i0j1';
    const meltdown =
      'tuple shaped wrong\n\n' +
      Array.from({ length: 40 }, () => 'Produce. Write. Emit. Go. Now. Ok.').join(' ');
    const row = {
      id: 'msg-gideon-1136',
      author: 'BOT' as const,
      fromBotId: botId,
      runId: 'run-legacy',
      content: meltdown,
      parts: { role: 'assistant', content: meltdown },
      createdAt: new Date('2026-11-25T11:36:00.000Z'),
      sequence: 2,
      stopReason: null,
      taskId: null,
      routineId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      run: null,
    };

    const forOperator = fromTranscriptRowForOperator(row, botId, []);
    expect(forOperator.ok).toBe(true);
    if (forOperator.ok) {
      expect(forOperator.value.content).toBe('');
    }
  });

  it('aborts a runaway repetition stream, withdraws the corrupt message, and emits one retryable error', async () => {
    const messageId = 'asst-loop-1';
    const loopDeltas = Array.from({ length: 30 }, () => 'Produce. Write. Emit. Go. Now. Ok. ');
    const script = (threadId: string): StreamChunk[] => [
      { type: EventType.RUN_STARTED, runId: 'run-loop-1', threadId, timestamp: 1 },
      { type: EventType.TEXT_MESSAGE_START, messageId, role: 'assistant', timestamp: 2 },
      ...loopDeltas.map((delta, idx): StreamChunk => ({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
        timestamp: 3 + idx,
      })),
      { type: EventType.TEXT_MESSAGE_END, messageId, timestamp: 100 },
      {
        type: EventType.RUN_FINISHED,
        runId: 'run-loop-1',
        threadId,
        timestamp: 101,
        finishReason: 'stop',
      },
    ];

    const { f, outcome, events, withdrawn } = await runScripted('run-loop-1', script);
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('PROVIDER_UNAVAILABLE');
    expect(withdrawn).toContain(messageId);
    const errorEvents = events.filter(
      (event) =>
        typeof event === 'object' &&
        event !== null &&
        (event as { type?: string }).type === EventType.RUN_ERROR,
    );
    expect(errorEvents).toHaveLength(1);
    const saved = (await f.persistence.stores.messages.loadThread(f.threadId)) as ModelMessage[];
    expect(saved.some((msg) => msg.id === messageId)).toBe(false);
  });

  it('takes back streamed text that a stray reasoning close turns into reasoning, so live matches reload', async () => {
    const messageId = 'asst-think-1';
    // The prompt template sent `<think>`, so the reply starts mid-reasoning;
    // the backtick span is held open until the stream ends, then read again.
    const deltas = ['Let me plan ', 'this first.', '</think>', 'Here is `ls`. ', 'Done `x'];
    const raw = deltas.join('');
    const script = (threadId: string): StreamChunk[] => [
      { type: EventType.RUN_STARTED, runId: 'run-think-1', threadId, timestamp: 1 },
      { type: EventType.TEXT_MESSAGE_START, messageId, role: 'assistant', timestamp: 2 },
      ...deltas.map((delta, idx): StreamChunk => ({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
        timestamp: 3 + idx,
      })),
      { type: EventType.TEXT_MESSAGE_END, messageId, timestamp: 100 },
      {
        type: EventType.RUN_FINISHED,
        runId: 'run-think-1',
        threadId,
        timestamp: 101,
        finishReason: 'stop',
      },
    ];

    const { outcome, events } = await runScripted('run-think-1', script);
    expect(outcome.status).toBe('completed');

    // Apply the events as the desktop does: trim on a withdrawal, then append.
    let shown = '';
    let withdrawals = 0;
    let shownBeforeWithdrawal = '';
    for (const event of events as Array<Record<string, unknown>>) {
      if (event['messageId'] === messageId && event['type'] === EventType.TEXT_MESSAGE_CONTENT) {
        shown += String(event['delta']);
      }
      const value = event['value'] as { messageId?: unknown; length?: unknown } | undefined;
      if (
        event['type'] === EventType.CUSTOM &&
        event['name'] === TEXT_WITHDRAWN_EVENT &&
        value?.messageId === messageId &&
        typeof value.length === 'number'
      ) {
        withdrawals += 1;
        shownBeforeWithdrawal = shown;
        shown = shown.slice(0, shown.length - value.length);
      }
    }
    expect(withdrawals).toBe(1);
    expect(shownBeforeWithdrawal).toBe('Let me plan this first.');
    expect(projectPublicSpeech(shown)).toBe(projectPublicSpeech(raw));
    expect(projectPublicSpeech(shown)).toBe('Here is `ls`. Done `x');
  });

  it('keeps [System Event] rows in model context while omitting them and budget notices from operator history and live frames', async () => {
    const botId = 'clx1a2b3c4d5e6f7g8h9i0j1';
    const threadId = 'conv-1';
    const baseRow = {
      conversationId: threadId,
      fromBotId: null,
      runId: null,
      stopReason: null,
      taskId: null,
      routineId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      expectReply: true,
      deliveryKey: null,
      goalId: null,
      steeredByRunId: null,
      steeredAt: null,
      createdAt: new Date('2026-12-07T07:06:00.000Z'),
      attachments: [],
    };
    const storedRows = [
      {
        ...baseRow,
        id: 'msg-user',
        sequence: 1,
        author: 'USER' as const,
        content: 'Prepare the launch plan.',
        parts: { role: 'user', content: 'Prepare the launch plan.' },
      },
      {
        ...baseRow,
        id: 'msg-budget',
        sequence: 2,
        author: 'SYSTEM' as const,
        content:
          'This workflow used its token budget (1,555,782 of 500,000 tokens), so new delegation is paused. Work already in progress can still finish and report back.',
        parts: null,
      },
      {
        ...baseRow,
        id: 'msg-system-event',
        sequence: 3,
        author: 'USER' as const,
        content: '[System Event] Give the user one final handoff for this workflow.',
        parts: {
          role: 'user',
          content: '[System Event] Give the user one final handoff for this workflow.',
        },
      },
      {
        ...baseRow,
        id: 'msg-reply',
        sequence: 4,
        author: 'BOT' as const,
        fromBotId: botId,
        runId: 'run-1',
        content: 'The launch-day playbook is ready for review.',
        parts: { role: 'assistant', content: 'The launch-day playbook is ready for review.' },
      },
    ];

    const prisma = {
      conversation: {
        findFirst: vi.fn(async () => ({ id: threadId, botId, bot: { userId: 'user-1' } })),
      },
      bot: {
        findUnique: vi.fn(async () => ({ userId: 'user-1' })),
      },
      message: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => storedRows),
      },
    } as unknown as PrismaService;

    const modelStore = createPrismaMessageStore(prisma, {
      userId: 'user-1',
      botId,
      runId: null,
      view: 'model',
    });
    const operatorStore = createPrismaMessageStore(prisma, {
      userId: 'user-1',
      botId,
      runId: null,
      view: 'operator',
    });

    const forModel = (await modelStore.loadThread(threadId)) as ModelMessage[];
    expect(forModel.map((msg) => msg.id)).toEqual(['msg-user', 'msg-system-event', 'msg-reply']);

    const forOperator = (await operatorStore.loadThread(threadId)) as ModelMessage[];
    expect(forOperator.map((msg) => msg.id)).toEqual(['msg-user', 'msg-reply']);

    const bus = new TurnEventBus(prisma);
    const sent: string[] = [];
    const socket = {
      readyState: 1,
      bufferedAmount: 0,
      send: vi.fn((frame: string) => {
        sent.push(frame);
      }),
      once: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
    bus.add(socket, { userId: () => 'user-1' });

    bus.emitCreated(botId, storedRows[1]!);
    bus.emitCreated(botId, storedRows[2]!);
    bus.emitCreated(botId, storedRows[0]!);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('msg-user');
    expect(sent[0]).not.toContain('msg-system-event');
    expect(sent[0]).not.toContain('msg-budget');
  });
});
