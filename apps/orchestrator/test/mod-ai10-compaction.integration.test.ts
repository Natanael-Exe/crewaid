/**
 * D-195: a thread longer than the history budget, through the real send route.
 * The model is sent a compacted copy under the budget; the thread keeps every
 * message it ever had.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo, Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { DISCOVERY_TOOL_NAME } from '@tanstack/ai';
import { z } from 'zod';
import { PersistedCompactionStateSchema } from '../src/agent/execution/compaction-state.js';
import { tool } from '../src/agent/tool-contract.js';
import { OBSERVING_BUILTIN, ToolRegistry } from '../src/agent/tool-registry.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ModelResolutionService } from '../src/models/model-resolution.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { AI_TELEMETRY, type AiTelemetryEvent } from '../src/telemetry/ai-telemetry.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { ScriptedAdapter } from './mod-02-tanstack-harness.js';
import { MockLanguageModelV4, resolvedTextModelOf, scriptModel } from './model-resolution-fake.js';
import { estimateTokens } from '../src/agent/execution/context-compaction.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];

describe.skipIf(!DATABASE_URL)('MOD-AI-10 compaction on a real thread (real app, real db)', () => {
  let app: INestApplication<Server>;
  let prisma: PrismaService;
  let base = '';
  let owner: SignedInUser;
  let stranger: SignedInUser;
  const adapter = new ScriptedAdapter();
  const recorded: AiTelemetryEvent[] = [];

  beforeAll(async () => {
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(new FakeProvider())
      .overrideProvider(ModelResolutionService)
      .useValue({
        resolveUtility: () => Promise.reject(new Error('No utility model configured')),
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
      .useValue({ record: (event: AiTelemetryEvent) => void recorded.push(event) })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}/api/v1`;
    prisma = app.get(PrismaService);
    owner = await signIn(prisma, { label: 'compaction' });
    stranger = await signIn(prisma, { label: 'compactionx' });
  });
  afterAll(async () => {
    await signOutAndDelete(prisma, owner.userId);
    await signOutAndDelete(prisma, stranger.userId);
    await app.close();
  });

  async function thread(user = owner) {
    const bot = await prisma.bot.create({
      data: {
        userId: user.userId,
        name: `send-${randomUUID()}`,
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
        approvalMode: 'ASK',
      },
    });
    const conversation = await prisma.conversation.create({
      data: { botId: bot.id },
    });
    return { bot, threadId: conversation.id };
  }

  function body(
    threadId: string,
    message: { id: string; content: string },
    extra: Record<string, unknown> = {},
  ) {
    return {
      threadId,
      runId: `run-${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      messages: [{ id: message.id, role: 'user', content: message.content }],
      tools: [],
      context: [],
      // What `@tanstack/ai-client` puts in every body, so every case here is
      // the request the renderer actually makes.
      state: {},
      forwardedProps: {},
      ...extra,
    };
  }

  const send = (botId: string, payload: unknown, user = owner) =>
    fetch(`${base}/bots/${botId}/chat`, {
      method: 'POST',
      headers: { ...user.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  it('sends a long thread compacted under the budget and keeps every message', async () => {
    const previous = process.env['AGENT_CONTEXT_TRIM_TOKENS'];
    process.env['AGENT_CONTEXT_TRIM_TOKENS'] = '1500';
    try {
      const f = await thread();
      const filler = Array.from({ length: 120 }, (_, i) => `word${String(i)}`).join(' ');
      const sends = 20;
      for (let i = 0; i < sends; i += 1) {
        const payload = body(f.threadId, {
          id: `u-${randomUUID()}`,
          content: `note ${String(i)} ${filler}`,
        });
        const response = await send(f.bot.id, payload);
        expect(response.status).toBe(200);
        await response.text();
      }
      const last = adapter.calls.at(-1)?.messages ?? [];
      const estimate = last.reduce((sum, message) => sum + estimateTokens(message), 0);
      expect(estimate).toBeLessThanOrEqual(1500);
      expect(JSON.stringify(last[0]?.content)).toContain('earlier message(s) omitted');
      // The newest question is what the model answers.
      expect(JSON.stringify(last.at(-1)?.content)).toContain(`note ${String(sends - 1)}`);
      // Nothing was removed from the thread itself.
      const stored = await prisma.message.count({ where: { conversationId: f.threadId } });
      expect(stored).toBe(sends * 2);
    } finally {
      if (previous === undefined) delete process.env['AGENT_CONTEXT_TRIM_TOKENS'];
      else process.env['AGENT_CONTEXT_TRIM_TOKENS'] = previous;
    }
  }, 120_000);

  it('recovers a split tool batch on the next send without editing the stored thread', async () => {
    const { bot, threadId } = await thread();
    const boundary = await prisma.message.create({
      data: {
        conversationId: threadId,
        author: 'USER',
        content: 'Start',
        parts: { role: 'user', content: 'Start' },
      },
    });
    const checkpoint = {
      version: 1,
      topicStartSequence: 0,
      throughSequence: boundary.sequence,
      throughMessageId: boundary.id,
      compacted: [
        { role: 'user', content: 'Start' },
        {
          role: 'assistant',
          content: null,
          toolCalls: [
            { type: 'function', id: 'read', function: { name: 'shell', arguments: '{}' } },
          ],
        },
        { role: 'user', content: 'An update arrived' },
      ],
    };
    await prisma.conversation.update({
      where: { id: threadId },
      data: { compactionState: checkpoint },
    });
    for (const [toolCallId, content] of [
      ['read', 'Saved output'],
      ['lost', 'Orphan'],
    ] as const) {
      await prisma.message.create({
        data: {
          conversationId: threadId,
          author: 'TOOL',
          fromBotId: bot.id,
          content,
          parts: { role: 'tool', toolCallId, content },
        },
      });
    }

    const response = await send(bot.id, body(threadId, { id: randomUUID(), content: 'Status?' }));
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('RUN_ERROR');
    const sent = adapter.calls.at(-1)?.messages ?? [];
    expect(sent.slice(0, 5)).toMatchObject([
      { role: 'user', content: 'Start' },
      { role: 'assistant', toolCalls: [{ id: 'read' }] },
      { role: 'tool', toolCallId: 'read', content: 'Saved output' },
      { role: 'user', content: 'An update arrived' },
      { role: 'user', content: 'Status?' },
    ]);
    expect(sent.filter((m) => m.role === 'tool')).toHaveLength(1);
    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: threadId } });
    expect(stored.compactionState).toEqual(checkpoint);
    expect(
      await prisma.message.count({ where: { conversationId: threadId, author: 'TOOL' } }),
    ).toBe(2);
  });

  it('recalls a detail omitted from the saved handoff without rerunning the original tool', async () => {
    const { bot, threadId } = await thread();
    const ask = async (content: string) => {
      const response = await send(bot.id, body(threadId, { id: `u-${randomUUID()}`, content }));
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain('RUN_ERROR');
    };

    const detail = 'Assigned berth: Indigo West';
    const readManifest = vi.fn(() => `Cargo manifest\n${'crate '.repeat(2_100)}\n${detail}`);
    app.get(ToolRegistry).register({
      name: 'read_manifest',
      behavior: OBSERVING_BUILTIN,
      build: () => tool({ inputSchema: z.object({}), execute: readManifest }),
    });

    const invoke = (toolName: string, input: object) => ({
      content: [{ type: 'tool-call', toolName, input }],
      finishReason: 'tool-calls',
    });
    const generate = vi
      .fn<MockLanguageModelV4['doGenerate']>()
      .mockResolvedValueOnce(invoke(DISCOVERY_TOOL_NAME, { toolNames: ['read_manifest'] }))
      .mockResolvedValueOnce(invoke('read_manifest', {}))
      .mockResolvedValue({ content: [{ type: 'text', text: 'Done.' }] });
    const model = new MockLanguageModelV4({ doGenerate: generate });
    const summary = 'Findings: The manifest lists a shipment of crates.';
    const utility = new MockLanguageModelV4({
      doGenerate: { content: [{ type: 'text', text: summary }] },
    });
    const resolveText = scriptModel(app, () => model);
    const resolveUtility = vi
      .spyOn(app.get(ModelResolutionService), 'resolveUtility')
      .mockResolvedValue(resolvedTextModelOf(utility));
    try {
      vi.stubEnv('AGENT_DEFERRED_TOOLS', 'true');
      vi.stubEnv('AGENT_CONTEXT_TRIM_TOKENS', '10000');
      await ask('Read the cargo manifest.');
      const offered = model.doGenerateCalls[0]?.tools.map(({ name }) => name);
      expect(offered).toContain(DISCOVERY_TOOL_NAME);
      expect(offered).not.toContain('read_manifest');
      expect(readManifest).toHaveBeenCalledOnce();
      expect(JSON.stringify(model.doGenerateCalls.at(-1)?.prompt)).toContain(detail);

      // Compact the completed turn, including the result beyond the summary input limit.
      vi.stubEnv('AGENT_CONTEXT_TRIM_TOKENS', '1500');
      await ask('Keep the shipment in mind.');
      const transcript = JSON.stringify(utility.doGenerateCalls[0]?.prompt);
      expect(transcript).toContain('Cargo manifest');
      expect(transcript).not.toContain(detail);
      const row = await prisma.conversation.findUniqueOrThrow({
        where: { id: threadId },
        select: { compactionState: true },
      });
      const state = PersistedCompactionStateSchema.parse(row.compactionState);
      const source = /read_manifest \[ref: (tr_[0-9a-f]{40})\]/;
      const handoff = state.compacted[0]?.content;
      expect(handoff).toContain(summary);
      expect(handoff).toMatch(source);
      expect(JSON.stringify(state.compacted)).not.toContain(detail);

      // The bot must obtain the reference from its own provider request on a fresh run.
      generate.mockImplementationOnce(({ prompt }) => {
        const record = prompt.find((message) => message.role === 'user');
        const ref = source.exec(JSON.stringify(record))?.[1];
        return Promise.resolve(invoke('recall_tool_output', { ref, offset: 12_000 }));
      });
      const start = model.doGenerateCalls.length;
      await ask('Which berth was assigned?');
      const [before, after] = model.doGenerateCalls.slice(start);
      expect(before?.tools.map(({ name }) => name)).toContain('recall_tool_output');
      expect(before?.prompt.find((message) => message.role === 'user')).toMatchObject({
        content: [{ text: handoff }],
      });
      expect(JSON.stringify(before?.prompt)).not.toContain(detail);
      const page = after?.prompt.findLast((message) => message.role === 'tool');
      expect(page).toMatchObject({
        content: [
          { toolName: 'recall_tool_output', output: { value: expect.stringContaining(detail) } },
        ],
      });
      expect(JSON.stringify(page)).not.toContain('Cargo manifest');
      expect(utility.doGenerateCalls).toHaveLength(1);
      expect(readManifest).toHaveBeenCalledOnce();
    } finally {
      resolveUtility.mockRestore();
      resolveText.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 30_000);
});
