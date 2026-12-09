/**
 * D-248 through the real application and a real database: a message sent
 * while a bot works steers the run at its next step, a message sent while it
 * waits on an approval redirects it, and a continuation picks up what was sent
 * to the run it resumes.
 */
import 'reflect-metadata';
import {
  crewaidChat,
  createRunAnnouncements,
} from '../../desktop/src/renderer/chat/crewaidChat.js';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { ModelMessage } from '@tanstack/ai';
import { z } from 'zod';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ModelResolutionService } from '../src/models/model-resolution.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { AI_TELEMETRY } from '../src/telemetry/ai-telemetry.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { ToolRegistry, SENSITIVE_BUILTIN } from '../src/agent/tool-registry.js';
import { tool } from '../src/agent/tool-contract.js';
import { toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { ScriptedAdapter } from './mod-02-tanstack-harness.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];

function textOfMessage(message: ModelMessage | undefined): string {
  if (message === undefined) return '';
  if (typeof message.content === 'string') return message.content;
  return (message.content ?? []).map((part) => (part.type === 'text' ? part.content : '')).join('');
}

describe.skipIf(!DATABASE_URL)('D-248 soft steering (real app, real db)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let base = '';
  let owner: SignedInUser;
  const adapter = new ScriptedAdapter();
  /** What the `send_email` fixture does when a run calls it; a case may hold it open. */
  let effect: () => Promise<string> = async () => 'sent';
  const effectCalls = vi.fn();
  let settledFor: (threadId: string) => Array<{ runId: string; messageIds: string[] }> = () => [];

  beforeAll(async () => {
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(new FakeProvider())
      .overrideProvider(ModelResolutionService)
      .useValue({
        resolveText: () =>
          Promise.resolve({
            adapter,
            kind: 'custom',
            modelId: 'scripted:test',
            connectionId: 'fixture',
            connectionName: 'Fixture',
            upstreamModelId: 'scripted',
            label: 'Scripted',
            contextWindow: 100000,
            capabilities: { tools: true, vision: false, reasoning: false },
          }),
      })
      .overrideProvider(AI_TELEMETRY)
      .useValue({ record: () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}/api/v1`;
    prisma = app.get(PrismaService);
    app.get(ToolRegistry).register({
      name: 'send_email',
      behavior: SENSITIVE_BUILTIN,
      build: () =>
        tool({
          inputSchema: z.object({ to: z.string() }),
          execute: async () => {
            effectCalls();
            return effect();
          },
        }),
    });
    const settled = vi.spyOn(app.get(TurnEventBus), 'emitRunSettled');
    settledFor = (threadId) =>
      settled.mock.calls.map(([payload]) => payload).filter((p) => p.threadId === threadId);
    owner = await signIn(prisma, { label: 'steering' });
  });
  afterAll(async () => {
    await signOutAndDelete(prisma, owner.userId);
    await app.close();
  });

  async function thread(approvalMode: 'AUTO' | 'FULL') {
    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: `steer-${randomUUID()}`,
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
        approvalMode,
      },
    });
    const conversation = await prisma.conversation.create({ data: { botId: bot.id } });
    return { botId: bot.id, threadId: conversation.id };
  }

  function body(threadId: string, content: string, extra: Record<string, unknown> = {}) {
    return {
      threadId,
      runId: `run-${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      messages: [{ id: `u-${randomUUID()}`, role: 'user', content }],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
      ...extra,
    };
  }

  const send = (botId: string, payload: unknown) =>
    fetch(`${base}/bots/${botId}/chat`, {
      method: 'POST',
      headers: { ...owner.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  /** Sends a message the scripted model answers with a `send_email` call, and waits for it to park. */
  async function parkOnApproval(f: { botId: string; threadId: string }) {
    const first = body(f.threadId, 'gated please');
    const response = await send(f.botId, first);
    expect(response.status).toBe(200);
    await response.text();
    const interrupt = await prisma.runInterrupt.findFirstOrThrow({
      where: { runId: first.runId, status: 'pending' },
      select: { id: true, nativeInterruptId: true },
    });
    return { first, interrupt };
  }

  it('folds a message sent mid-run into that run’s next model call, and answers it there', async () => {
    const f = await thread('FULL');
    let release: () => void = () => undefined;
    effect = () =>
      new Promise<string>((resolve) => {
        release = () => resolve('sent');
      });
    effectCalls.mockClear();
    const calls = adapter.calls.length;

    const first = body(f.threadId, 'gated please');
    const working = send(f.botId, first);
    // The run is now inside its tool call, between two model calls.
    await vi.waitFor(() => expect(effectCalls).toHaveBeenCalledTimes(1), { timeout: 10_000 });

    const steer = body(f.threadId, 'also copy the team');
    const steered = await send(f.botId, steer);
    expect(steered.status).toBe(202);
    expect(steered.headers.get('x-crewaid-steered-run-id')).toBe(first.runId);

    release();
    const stream = await (await working).text();
    effect = async () => 'sent';
    expect(stream).toContain('crewaid.turn.steered');

    // The second model call of the same run saw the message last, after the tool result.
    const runCalls = adapter.calls.slice(calls);
    expect(runCalls).toHaveLength(2);
    const seen = runCalls[1]?.messages ?? [];
    expect(seen.at(-1)?.role).toBe('user');
    expect(textOfMessage(seen.at(-1))).toBe('also copy the team');
    expect(seen.at(-2)?.role).toBe('tool');

    const row = await prisma.message.findUniqueOrThrow({
      where: { id: steer.messages[0]!.id },
      select: { steeredByRunId: true, steeredAt: true },
    });
    expect(row.steeredByRunId).toBe(first.runId);
    expect(row.steeredAt).not.toBeNull();

    // One run answered both messages; nothing followed it.
    await vi.waitFor(() =>
      expect(settledFor(f.threadId)).toEqual([
        expect.objectContaining({
          runId: first.runId,
          messageIds: expect.arrayContaining([first.messages[0]!.id, steer.messages[0]!.id]),
        }),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await prisma.agentTurn.count({ where: { conversationId: f.threadId } })).toBe(1);
  });

  it('answers a "Stop and send" message even when the bot was in the middle of a tool', async () => {
    const f = await thread('FULL');
    let release: () => void = () => undefined;
    effect = () =>
      new Promise<string>((resolve) => {
        release = () => resolve('sent');
      });
    effectCalls.mockClear();
    const calls = adapter.calls.length;

    const runs = createRunAnnouncements();
    const started = vi.spyOn(app.get(TurnEventBus), 'emitRunStarted');
    const statuses: string[] = [];
    started.mockImplementation((_botId, threadId, runId) => {
      if (threadId !== f.threadId) return;
      statuses.length = 0;
      runs.announce(runId);
    });
    const status = vi.spyOn(app.get(TurnEventBus), 'emitBotStatus');
    status.mockImplementation((botId, next) => {
      if (botId === f.botId) statuses.push(next);
    });
    const chat = crewaidChat({
      endpoint: { url: `${base}/bots/${f.botId}/chat`, headers: owner.headers },
      threadId: f.threadId,
      runs,
    });
    chat.start();
    try {
      await chat.sendMessage('gated please');
      await vi.waitFor(() => expect(effectCalls).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      const stopped = chat.getSnapshot().activeRunId;
      expect(stopped).not.toBeNull();

      const messageId = await chat.sendMessage('do this instead', {
        body: { attachmentIds: [], interruptRunId: stopped },
        quietConflict: true,
      });
      release();

      // The window shows the answer to the new message, below it.
      await vi.waitFor(
        () => {
          const rows = chat.getSnapshot().messages;
          const asked = rows.findIndex((row) => row.id === messageId);
          expect(asked).toBeGreaterThan(-1);
          expect(rows.slice(asked + 1).map((row) => [row.role, row.content])).toEqual([
            ['assistant', 'hello from the script'],
          ]);
          expect(chat.getSnapshot().sessionGenerating).toBe(false);
        },
        { timeout: 10_000 },
      );
      expect(chat.getSnapshot().error).toBeUndefined();

      const turns = await prisma.agentTurn.findMany({
        where: { conversationId: f.threadId },
        orderBy: { sequence: 'asc' },
        select: { id: true, status: true, triggerMessageId: true },
      });
      expect(turns).toEqual([
        expect.objectContaining({ id: stopped, status: 'aborted' }),
        expect.objectContaining({ status: 'completed', triggerMessageId: messageId }),
      ]);
      await vi.waitFor(() =>
        expect(settledFor(f.threadId)).toEqual([
          expect.objectContaining({ runId: stopped, outcome: 'stopped' }),
          expect.objectContaining({ runId: turns[1]?.id, outcome: 'completed' }),
        ]),
      );
      // Recording the stop never calls the bot idle once the next run is working.
      expect(statuses).toEqual(['THINKING', 'IDLE']);
      // The new run still reads a whole conversation: every call has its result.
      const seen = adapter.calls.slice(calls).at(-1)?.messages ?? [];
      expect(textOfMessage(seen.at(-1))).toBe('do this instead');
      const called = seen.flatMap((row) => (row.toolCalls ?? []).map((call) => call.id));
      expect(called).toHaveLength(1);
      expect(seen.flatMap((row) => (row.role === 'tool' ? [row.toolCallId] : []))).toEqual(called);
    } finally {
      release();
      chat.dispose();
      started.mockRestore();
      status.mockRestore();
      effect = async () => 'sent';
    }
  });

  it('rejoins a disconnected desktop stream and steers the same run', async () => {
    const f = await thread('FULL');
    effectCalls.mockClear();
    let release = () => {};
    effect = () =>
      new Promise((resolve) => {
        release = () => resolve('sent');
      });
    const calls = adapter.calls.length;
    const joins: string[] = [];
    let posts = 0;
    const chat = crewaidChat({
      endpoint: { url: `${base}/bots/${f.botId}/chat`, headers: owner.headers },
      threadId: f.threadId,
      runs: createRunAnnouncements(),
      fetchFn: async (input, init) => {
        const url = new URL(String(input));
        const offset = url.searchParams.get('offset');
        if (offset !== null) joins.push(offset);
        const response = await fetch(input, init);
        if (init?.method !== 'POST' || ++posts !== 1) return response;

        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let prefix = '';
        while (!prefix.includes('\n\n')) {
          const { value, done } = await reader.read();
          if (done) throw new Error('The stream ended before its first frame.');
          prefix += decoder.decode(value, { stream: true });
        }
        void reader.cancel();
        return new Response(prefix.slice(0, prefix.indexOf('\n\n') + 2), {
          headers: response.headers,
        });
      },
    });
    chat.start();
    try {
      await chat.sendMessage('gated please');
      await vi.waitFor(() => expect(effectCalls).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(joins).toHaveLength(1));
      const id = await chat.sendMessage('also copy the team');
      release();
      await vi.waitFor(() => expect(chat.getSnapshot().sessionGenerating).toBe(false));
      expect(chat.getSnapshot().error).toBeUndefined();
      expect(joins[0]).not.toBe('-1');
      expect(posts).toBe(2);
      expect(chat.getSnapshot().messages.filter((message) => message.id === id)).toHaveLength(1);
      expect(textOfMessage(adapter.calls.slice(calls)[1]?.messages.at(-1))).toBe(
        'also copy the team',
      );
      expect(await prisma.agentTurn.count({ where: { conversationId: f.threadId } })).toBe(1);
    } finally {
      release();
      chat.dispose();
      effect = async () => 'sent';
    }
  });

  it('redirects a run waiting on an approval when the user writes instead of answering', async () => {
    const f = await thread('AUTO');
    effectCalls.mockClear();
    const { first, interrupt } = await parkOnApproval(f);
    const calls = adapter.calls.length;

    const chat = crewaidChat({
      endpoint: { url: `${base}/bots/${f.botId}/chat`, headers: owner.headers },
      threadId: f.threadId,
      runs: createRunAnnouncements(),
    });
    chat.start();
    try {
      await vi.waitFor(() => expect(chat.getSnapshot().interrupts).toHaveLength(1));
      await chat.sendMessage('never mind, draft it instead');
      await vi.waitFor(() => expect(chat.getSnapshot().sessionGenerating).toBe(false));
      expect(chat.getSnapshot().error).toBeUndefined();
      expect(chat.getSnapshot().interrupts).toHaveLength(0);
    } finally {
      chat.dispose();
    }

    // The approval was declined, not run, and its run closed.
    expect(effectCalls).not.toHaveBeenCalled();
    expect(
      (await prisma.runInterrupt.findUniqueOrThrow({ where: { id: interrupt.id } })).status,
    ).toBe('cancelled');
    expect((await prisma.agentTurn.findUniqueOrThrow({ where: { id: first.runId } })).status).toBe(
      'aborted',
    );

    // The new run read the history in provider order: the call, its declined
    // result, then the user's new message — said once, by the user.
    const seen = adapter.calls.slice(calls)[0]?.messages ?? [];
    const toolAt = seen.findIndex((message) => message.role === 'tool');
    expect(toolAt).toBeGreaterThan(-1);
    expect(seen[toolAt - 1]?.role).toBe('assistant');
    expect(textOfMessage(seen[toolAt])).toMatch(/^APPROVAL_DECLINED:/);
    expect(textOfMessage(seen[toolAt])).not.toContain('never mind');
    expect(seen.at(-1)?.role).toBe('user');
    expect(textOfMessage(seen.at(-1))).toBe('never mind, draft it instead');
    expect(toolAt).toBeLessThan(seen.length - 1);
  });

  it('lets a continuation pick up a message sent to the run it resumes', async () => {
    const f = await thread('AUTO');
    effectCalls.mockClear();
    const { first, interrupt } = await parkOnApproval(f);

    // Admitted while the parked run was still in its last model call: aimed at
    // that run, which stopped for the approval before a step could take it.
    const steerId = `u-${randomUUID()}`;
    const row = toTranscriptRow(
      { id: steerId, role: 'user', content: 'and copy the team' },
      { threadBotId: f.botId, runId: null },
    );
    if (!row.ok) throw new Error('fixture');
    await prisma.message.create({
      data: { conversationId: f.threadId, ...row.value, steeredByRunId: first.runId },
    });
    const calls = adapter.calls.length;

    const answer = {
      threadId: f.threadId,
      runId: `run-${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
      parentRunId: first.runId,
      resume: [
        {
          interruptId: interrupt.nativeInterruptId,
          status: 'resolved',
          payload: { approved: true },
        },
      ],
    };
    const response = await send(f.botId, answer);
    expect(response.status).toBe(200);
    await response.text();
    expect(effectCalls).toHaveBeenCalledTimes(1);

    // The continuation's model call saw the message, and took it.
    const seen = adapter.calls.slice(calls)[0]?.messages ?? [];
    // After the approved call's result, never between the call and its result.
    expect(seen.map((message) => message.role).slice(-3)).toEqual(['assistant', 'tool', 'user']);
    expect(textOfMessage(seen.at(-1))).toBe('and copy the team');
    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: steerId },
      select: { steeredAt: true },
    });
    expect(stored.steeredAt).not.toBeNull();

    // So no further run starts just to answer it.
    await vi.waitFor(() =>
      expect(settledFor(f.threadId)).toEqual([expect.objectContaining({ runId: answer.runId })]),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await prisma.agentTurn.count({ where: { conversationId: f.threadId } })).toBe(2);
  });
});
