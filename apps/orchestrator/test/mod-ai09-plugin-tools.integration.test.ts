import { ComposioService } from '../src/integrations/composio/composio.service.js';
import { FakeComposio, gmailMessageSchema } from './composio-fixture.js';
/**
 * The real application and the real send route (`POST /bots/:id/chat`), a real
 * MCP server on loopback, and a model that follows a script and records the
 * tools each call was sent.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { DISCOVERY_TOOL_NAME } from '@tanstack/ai';
import { PluginPlanAdapter, type Step } from './plugin-plan-adapter.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ModelResolutionService } from '../src/models/model-resolution.service.js';
import { McpServersService } from '../src/mcp/mcp-servers.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { startStubMcpServer, stubFetchTo, type StubMcpServer } from './mcp-stub.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const STUB_HOST = 'plugins.mod-ai09.test';

const READ_TOOL = {
  name: 'list_invoices',
  description: 'List the invoices',
  inputSchema: { type: 'object', properties: { since: { type: 'string' } } },
  annotations: { readOnlyHint: true },
};
const WRITE_TOOL = {
  name: 'send_invoice',
  description: 'Send one invoice to a customer',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  annotations: { readOnlyHint: false },
};

describe.skipIf(!DATABASE_URL)(
  'MOD-AI-09 plugin tools on a TanStack run (real app, real db)',
  () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let base = '';
    let owner: SignedInUser;
    let stub: StubMcpServer;
    const adapter = new PluginPlanAdapter();
    let seed = 0;
    const composio = new FakeComposio();

    beforeAll(async () => {
      vi.stubEnv('COMPOSIO_API_KEY', 'test-key');
      vi.stubEnv('COMPOSIO_AUTH_CONFIG_GMAIL', 'ac-gmail');
      process.env['CREDENTIAL_KEY'] = '44'.repeat(32);
      stub = await startStubMcpServer();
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
              modelId: 'plan:test',
              connectionId: 'fixture',
              connectionName: 'Fixture',
              upstreamModelId: 'plan',
              label: 'Plan',
              contextWindow: 100000,
              capabilities: { tools: true, vision: false, reasoning: false },
            }),
        })
        .compile();
      app = moduleRef.createNestApplication();
      configureApp(app);
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
      prisma = app.get(PrismaService);
      app.get(ComposioService).setPortForTests(composio);
      const servers = app.get(McpServersService);
      servers.setAddressResolverForTests(() => Promise.resolve(['93.184.216.34']));
      servers.setMcpFetchForTests(stubFetchTo(stub, new Set([STUB_HOST])));
      owner = await signIn(prisma, { label: 'modai09' });
    }, 60_000);
    afterAll(async () => {
      await signOutAndDelete(prisma, owner.userId);
      await app.close();
      await stub.close();
      vi.unstubAllEnvs();
    });

    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { ...owner.headers, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    /** A connected plugin on a fresh TanStack bot, with writes asked about. */
    /**
     * A bot with the stub as its one plugin. A directory entry unless
     * `addedByUrl`: only a directory server's own claims make a tool a read
     * (D-244), and most cases here are about the read/write split.
     */
    async function botWithPlugin(
      tools: Record<string, unknown>[] = [READ_TOOL, WRITE_TOOL],
      { addedByUrl = false }: { readonly addedByUrl?: boolean } = {},
    ) {
      seed += 1;
      stub.tools = tools;
      const installed = (await (
        await call('POST', '/mcp/servers', {
          name: `Invoices ${String(seed)} ${randomUUID().slice(0, 6)}`,
          url: `https://${STUB_HOST}/mcp/${String(seed)}`,
          transport: 'HTTP',
        })
      ).json()) as { id: string; slug: string };
      if (!addedByUrl) {
        await prisma.mcpServer.update({ where: { id: installed.id }, data: { isPrivate: false } });
      }
      expect((await call('POST', `/mcp/servers/${installed.id}/connect`)).status).toBe(200);
      const bot = await prisma.bot.create({
        data: {
          userId: owner.userId,
          name: `plugins-${randomUUID()}`,
          role: 'fixture',
          avatarColor: '#8B6F47',
          systemPrompt: '',
          approvalMode: 'ASK',
        },
      });
      const thread = await prisma.conversation.create({
        data: { botId: bot.id },
      });
      expect(
        (await call('PUT', `/bots/${bot.id}/plugins`, { serverIds: [installed.id] })).status,
      ).toBe(200);
      stub.clear();
      return { botId: bot.id, threadId: thread.id, serverId: installed.id, slug: installed.slug };
    }

    async function say(botId: string, threadId: string, content: string) {
      const runId = `run-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const response = await call('POST', `/bots/${botId}/chat`, {
        threadId,
        runId,
        messages: [{ id: `u-${randomUUID()}`, role: 'user', content }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      });
      expect(response.status).toBe(200);
      await response.text();
      return runId;
    }

    async function botWithComposio(mode: 'ASK' | 'AUTO' | 'FULL' = 'ASK', rules: unknown = []) {
      const existing = await prisma.mcpServer.findFirst({
        where: { userId: owner.userId, slug: 'gmail' },
      });
      if (existing) await app.get(McpServersService).remove(owner.userId, existing.id);
      const response = await call('POST', '/mcp/servers', { slug: 'gmail' });
      expect(response.status).toBe(201);
      const installed = (await response.json()) as { id: string };
      const connect = await call('POST', `/mcp/servers/${installed.id}/connect`);
      expect(connect.status).toBe(200);
      const pending = await prisma.composioConnection.findUniqueOrThrow({
        where: { serverId: installed.id },
      });
      composio.activate(pending.pendingAccountId!);
      const summaries = await call('GET', '/mcp/servers');
      expect(summaries.status).toBe(200);
      expect(await summaries.json()).toContainEqual(
        expect.objectContaining({
          id: installed.id,
          backend: 'COMPOSIO',
          status: 'CONNECTED',
          url: null,
          transport: null,
        }),
      );
      const bot = await prisma.bot.create({
        data: {
          userId: owner.userId,
          name: `composio-${randomUUID()}`,
          role: 'test',
          avatarColor: '#123456',
          systemPrompt: '',
          approvalMode: mode,
          autoReviewRules: rules as never,
        },
      });
      const thread = await prisma.conversation.create({ data: { botId: bot.id } });
      expect(
        (await call('PUT', `/bots/${bot.id}/plugins`, { serverIds: [installed.id] })).status,
      ).toBe(200);
      composio.execute.mockClear();
      adapter.sent.length = 0;
      return { botId: bot.id, threadId: thread.id, serverId: installed.id };
    }

    async function approveComposio(f: { botId: string; threadId: string }, parentRunId: string) {
      const proposal = await prisma.runInterrupt.findFirstOrThrow({
        where: { runId: parentRunId },
      });
      adapter.plan = [{ text: 'finished' }];
      const runId = `run-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const response = await call('POST', `/bots/${f.botId}/chat`, {
        threadId: f.threadId,
        runId,
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
        parentRunId,
        resume: [
          {
            interruptId: proposal.nativeInterruptId,
            status: 'resolved',
            payload: { approved: true },
          },
        ],
      });
      await response.text();
      return { response, runId };
    }

    const use = (call: string, args: Record<string, unknown>): Step[] => [
      { call: DISCOVERY_TOOL_NAME, args: { toolNames: [call] } },
      { call, args },
    ];

    it('runs a Composio read and executes only the selected account', async () => {
      const f = await botWithComposio();
      const read = 'gmail__GMAIL_GET_PROFILE';
      adapter.plan = [...use(read, { id: 'me' }), { text: 'read' }];
      const runId = await say(f.botId, f.threadId, 'read my profile');
      expect(adapter.sent[0]?.tools).toContain(DISCOVERY_TOOL_NAME);
      expect(adapter.sent[0]?.tools).not.toContain(read);
      expect(adapter.sent[1]?.tools).toContain(read);
      expect(await prisma.runInterrupt.count({ where: { runId } })).toBe(0);
      const connection = await prisma.composioConnection.findUniqueOrThrow({
        where: { serverId: f.serverId },
      });
      expect(composio.execute).toHaveBeenCalledWith(
        connection.sessionId,
        connection.accountId,
        'GMAIL_GET_PROFILE',
        { id: 'me' },
        expect.any(AbortSignal),
      );
    });

    it('routes a Composio write through ASK approval before SDK dispatch', async () => {
      const f = await botWithComposio();
      // Verify the stored schema through direct dispatch, the approval
      // check and the resumed call, including existing connections.
      await prisma.mcpTool.update({
        where: { serverId_name: { serverId: f.serverId, name: 'GMAIL_SEND_EMAIL' } },
        data: { inputSchema: gmailMessageSchema },
      });
      const message = { recipient_email: 'person@example.com', subject: 'Hello', body: 'test' };
      adapter.plan = [...use('gmail__GMAIL_SEND_EMAIL', message)];
      const parent = await say(f.botId, f.threadId, 'send this message');
      expect(composio.execute).not.toHaveBeenCalled();
      expect((await prisma.agentTurn.findUniqueOrThrow({ where: { id: parent } })).status).toBe(
        'interrupted',
      );
      const { response } = await approveComposio(f, parent);
      expect(response.status).toBe(200);
      expect(composio.execute).toHaveBeenCalledTimes(1);
      expect(composio.execute.mock.calls[0]?.[3]).toEqual(message);
    });

    it('invalidates a pending approval after an ALL-mode exclusion is added', async () => {
      const f = await botWithComposio();
      const all = await call('PUT', `/mcp/servers/${f.serverId}/access`, {
        mode: 'ALL',
        excludedBotIds: [],
      });
      expect(all.status).toBe(200);
      adapter.plan = [...use('gmail__GMAIL_SEND_EMAIL', { id: 'write' })];
      const parent = await say(f.botId, f.threadId, 'send this message');
      expect(composio.execute).not.toHaveBeenCalled();
      const excluded = await call('PUT', `/mcp/servers/${f.serverId}/access`, {
        mode: 'ALL',
        excludedBotIds: [f.botId],
      });
      expect(excluded.status).toBe(200);
      await approveComposio(f, parent);
      expect(composio.execute).not.toHaveBeenCalled();
    });

    it('invalidates a pending Composio approval after reconnecting the account', async () => {
      const f = await botWithComposio();
      const write = 'gmail__GMAIL_SEND_EMAIL';
      adapter.plan = [...use(write, { id: 'draft-2' })];
      const parent = await say(f.botId, f.threadId, 'send this message');
      expect(composio.execute).not.toHaveBeenCalled();
      expect((await call('POST', `/mcp/servers/${f.serverId}/connect`)).status).toBe(200);
      const pending = await prisma.composioConnection.findUniqueOrThrow({
        where: { serverId: f.serverId },
      });
      composio.activate(pending.pendingAccountId!);
      await call('GET', '/mcp/servers');
      await approveComposio(f, parent);
      expect(composio.execute).not.toHaveBeenCalled();
    });

    it.each([
      { mode: 'AUTO' as const, decision: 'deny' },
      { mode: 'AUTO' as const, decision: 'allow' },
      { mode: 'FULL' as const, decision: 'allow' },
    ])(
      'uses $mode rules with decision $decision for Composio writes',
      async ({ mode, decision }) => {
        const f = await botWithComposio(mode, [{ toolPattern: 'gmail__*', decision }]);
        const write = 'gmail__GMAIL_SEND_EMAIL';
        adapter.plan = [...use(write, { id: '1' }), { text: 'done' }];
        const run = await say(f.botId, f.threadId, 'send');
        expect(composio.execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
        expect(await prisma.runInterrupt.count({ where: { runId: run } })).toBe(0);
      },
    );

    it('rejects an unauthenticated connection poll', async () => {
      const response = await fetch(`${base}/mcp/servers`);
      expect(response.status).toBe(401);
    });

    it('runs a discovered read without asking and sends the real schema', async () => {
      const f = await botWithPlugin();
      const read = `${f.slug}__list_invoices`;
      adapter.sent.length = 0;
      adapter.plan = [
        { call: DISCOVERY_TOOL_NAME, args: { query: 'invoices' } },
        { call: read, args: { since: '2026-01-01' } },
        { text: 'listed' },
      ];
      const runId = await say(f.botId, f.threadId, 'list my invoices');

      const [first, second, third] = adapter.sent;
      expect(first?.tools).toContain(DISCOVERY_TOOL_NAME);
      expect(first?.tools.filter((name) => name.startsWith(`${f.slug}__`))).toEqual([]);
      expect(first?.descriptions.get(DISCOVERY_TOOL_NAME)).not.toContain(read);
      expect(first?.prompt).toContain('Invoices ');
      expect(first?.prompt).toContain('tool search');
      expect(first?.prompt).not.toContain(read);
      expect(second?.tools).toContain(read);
      expect(second?.schemas.get(read)).toMatchObject(READ_TOOL.inputSchema);
      expect(third?.tools).toEqual(second?.tools);
      expect(stub.calls).toEqual([{ name: 'list_invoices', args: { since: '2026-01-01' } }]);
      // D-197: a read reserves nothing in the dispatch ledger.
      expect(await prisma.toolDispatch.count({ where: { conversationId: f.threadId } })).toBe(0);
      const run = await prisma.agentTurn.findUniqueOrThrow({ where: { id: runId } });
      expect(run.status).toBe('completed');
      expect(await prisma.runInterrupt.count({ where: { runId } })).toBe(0);
    });

    it('asks before even a read from a server added by URL (D-244)', async () => {
      const f = await botWithPlugin(undefined, { addedByUrl: true });
      adapter.plan = [...use(`${f.slug}__list_invoices`, {})];
      const runId = await say(f.botId, f.threadId, 'list my invoices');
      expect(stub.calls).toEqual([]);
      expect((await prisma.agentTurn.findUniqueOrThrow({ where: { id: runId } })).status).toBe(
        'interrupted',
      );
    });

    it('resumes an approved plugin call without rediscovery, with its edited arguments', async () => {
      const f = await botWithPlugin();
      const write = `${f.slug}__send_invoice`;
      adapter.plan = [...use(write, { id: 'inv-1' })];
      const parkedRunId = await say(f.botId, f.threadId, 'send invoice 1');
      expect(
        (await prisma.agentTurn.findUniqueOrThrow({ where: { id: parkedRunId } })).status,
      ).toBe('interrupted');
      expect(stub.calls).toEqual([]);
      const proposal = await prisma.runInterrupt.findFirstOrThrow({
        where: { runId: parkedRunId },
        select: { id: true, nativeInterruptId: true, payload: true },
      });
      expect(proposal.nativeInterruptId).not.toBe(proposal.id);
      expect(proposal.payload).toMatchObject({ definitionName: write, toolName: write });

      // Compact both the transcript and snapshot copies. A pending write has
      // a reserved result row with no parts, which must remain untouched.
      const toolRows = await prisma.message.findMany({
        where: { conversationId: f.threadId, author: 'TOOL', runId: parkedRunId },
      });
      const discoveries = toolRows.filter((row) => row.content.includes(write));
      expect(discoveries.length).toBeGreaterThan(0);
      for (const row of discoveries) {
        if (!row.parts || typeof row.parts !== 'object' || Array.isArray(row.parts))
          throw new Error('Expected the discovery result');
        await prisma.message.update({
          where: { id: row.id },
          data: { content: 'compacted', parts: { ...row.parts, content: 'compacted' } },
        });
      }
      adapter.sent.length = 0;
      adapter.plan = [{ text: 'sent' }];
      const continuation = `run-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const response = await call('POST', `/bots/${f.botId}/chat`, {
        threadId: f.threadId,
        runId: continuation,
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
        parentRunId: parkedRunId,
        resume: [
          {
            interruptId: proposal.nativeInterruptId,
            status: 'resolved',
            payload: { approved: true, editedArgs: { id: 'inv-1-edited' } },
          },
        ],
      });
      expect(response.status).toBe(200);
      await response.text();

      // A new engine with nothing remembered ran the pending call, with the edit.
      expect(stub.calls).toEqual([{ name: 'send_invoice', args: { id: 'inv-1-edited' } }]);
      // D-197: the write was reserved before it ran and settled after.
      expect(await prisma.toolDispatch.findMany({ where: { conversationId: f.threadId } })).toEqual(
        [expect.objectContaining({ toolName: write, status: 'COMMITTED', runId: continuation })],
      );
      expect(adapter.sent).toHaveLength(1);
      expect(adapter.sent[0]?.tools).toContain(write);
      expect(adapter.sent[0]?.prompt).toContain('compacted');
      expect(
        (await prisma.agentTurn.findUniqueOrThrow({ where: { id: continuation } })).status,
      ).toBe('completed');
    });

    it('never asks about a tool it was not offered, whether unknown or unloaded', async () => {
      const f = await botWithPlugin();
      adapter.plan = [
        { call: `${f.slug}__send_invoice`, args: { id: 'inv-2' } },
        { call: `${f.slug}__no_such_tool`, args: { id: 'inv-2' } },
        { text: 'oh' },
      ];
      const runId = await say(f.botId, f.threadId, 'send invoice 2 without looking');
      expect(stub.calls).toEqual([]);
      expect(await prisma.runInterrupt.count({ where: { runId } })).toBe(0);
      expect((await prisma.agentTurn.findUniqueOrThrow({ where: { id: runId } })).status).toBe(
        'completed',
      );
    });

    it('grants nothing once the plugin is taken away', async () => {
      const f = await botWithPlugin();
      const read = `${f.slug}__list_invoices`;
      adapter.plan = [...use(read, {}), { text: 'listed' }];
      await say(f.botId, f.threadId, 'list');
      expect(stub.calls).toHaveLength(1);

      expect((await call('PUT', `/bots/${f.botId}/plugins`, { serverIds: [] })).status).toBe(200);
      stub.clear();
      adapter.sent.length = 0;
      adapter.plan = [...use(read, {}), { text: 'gone' }];
      const runId = await say(f.botId, f.threadId, 'list once more');
      expect(adapter.sent[0]?.tools).not.toContain(read);
      expect(adapter.sent[0]?.tools).not.toContain(DISCOVERY_TOOL_NAME);
      expect(stub.calls).toEqual([]);
      expect(await prisma.runInterrupt.count({ where: { runId } })).toBe(0);
    });

    it('offers no plugin tool definitions or listing until one is discovered', async () => {
      const catalogue = Array.from({ length: 300 }, (_, index) => ({
        name: `action_${String(index).padStart(3, '0')}`,
        description: `Perform administrative action number ${String(index)} on the workspace, with care.`,
        inputSchema: {
          type: 'object',
          properties: { target: { type: 'string', description: 'What to act on' } },
        },
        annotations: { readOnlyHint: true },
      }));
      const f = await botWithPlugin(catalogue);
      const wanted = `${f.slug}__action_042`;
      adapter.sent.length = 0;
      adapter.plan = [...use(wanted, { target: 'x' }), { text: 'acted' }];
      await say(f.botId, f.threadId, 'do action 42');

      const [first, second] = adapter.sent;
      expect(first?.tools).toContain(DISCOVERY_TOOL_NAME);
      expect(first?.tools.filter((name) => name.startsWith(`${f.slug}__`))).toEqual([]);
      expect(first?.prompt).not.toContain('action_');
      expect(first?.descriptions.get(DISCOVERY_TOOL_NAME)).not.toContain('action_');
      expect(second?.tools.filter((name) => name.startsWith(`${f.slug}__`))).toEqual([wanted]);
      expect(stub.calls).toEqual([{ name: 'action_042', args: { target: 'x' } }]);
    });
  },
);
