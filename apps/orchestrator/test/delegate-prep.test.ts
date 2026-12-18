import { DISCOVERY_TOOL_NAME } from '@tanstack/ai';
import { mcpToolBehavior } from '../src/mcp/mcp-tool-binding.js';
import { runDelegatedTurn } from '../src/agent/execution/delegated-turn-runner.js';
import { PluginPlanAdapter } from './plugin-plan-adapter.js';
import { describe, expect, it, vi } from 'vitest';
import { ToolPolicyStateService } from '../src/agent/policy/state.service.js';
import {
  CONTAINED_BUILTIN,
  OBSERVING_BUILTIN,
  ToolRegistry,
  type ToolContext,
} from '../src/agent/tool-registry.js';
import { tool } from '../src/agent/tool-contract.js';
import { AgentAttachmentService } from '../src/agent/agent-attachment.service.js';
import { DelegateTaskService } from '../src/interbot/delegate-task.service.js';
import { z } from 'zod';

describe('DelegateTaskService.runBackgroundPrep & AgentAttachmentService staging (Review Focus #2)', () => {
  it('never lets discovery reach a tool prep filtered out, even in FULL mode', async () => {
    const registry = new ToolRegistry();
    const dummySchema = z.object({ q: z.string().optional() });
    const shellExec = vi.fn(async () => 'ran shell');
    const mcpWriteExec = vi.fn(async () => 'sent email via mcp');
    const mcpReadExec = vi.fn(async () => 'read email via mcp');

    registry.register({
      name: 'shell',
      behavior: CONTAINED_BUILTIN,
      build: () => tool({ description: 'shell', inputSchema: dummySchema, execute: shellExec }),
    });
    registry.register({
      name: 'memory_read',
      behavior: OBSERVING_BUILTIN,
      build: () =>
        tool({ description: 'mem', inputSchema: dummySchema, execute: async () => 'ok' }),
    });
    registry.register({
      name: 'fs_write',
      behavior: CONTAINED_BUILTIN,
      build: () =>
        tool({ description: 'write', inputSchema: dummySchema, execute: async () => 'wrote' }),
    });
    registry.register({
      name: 'attach_file',
      behavior: CONTAINED_BUILTIN,
      build: () =>
        tool({
          description: 'attach',
          inputSchema: dummySchema,
          execute: async (_args, _opts) => 'attached',
        }),
    });
    const tools = [
      {
        name: 'gmail__send_email',
        behavior: mcpToolBehavior('gmail', false),
        build: () =>
          tool({ description: 'Send mail', inputSchema: dummySchema, execute: mcpWriteExec }),
      },
      {
        name: 'gmail__search_threads',
        behavior: mcpToolBehavior('gmail', true),
        build: () =>
          tool({ description: 'Search mail', inputSchema: dummySchema, execute: mcpReadExec }),
      },
    ];
    const adapter = new PluginPlanAdapter();
    adapter.plan = [
      { call: DISCOVERY_TOOL_NAME, args: { query: 'gmail' } },
      { call: 'gmail__send_email', args: {} },
      { call: 'gmail__search_threads', args: {} },
      { text: 'Prepared brief.md with competitor notes.' },
    ];

    // FULL approval mode + explicit allow-all rule for shell MUST still be overridden by prep policy
    const policyState = {
      read: vi.fn(async () => ({
        snapshot: {
          mode: 'FULL' as const,
          rules: [{ toolPattern: 'shell', decision: 'allow' as const }],
          grantRevision: '0'.repeat(64),
          grantValid: true,
          seat: null,
          resourceRevision: null,
        },
      })),
    } as unknown as ToolPolicyStateService;

    let capturedContext: ToolContext | undefined;
    let capturedToolSetKeys: string[] = [];
    const executeTurn = vi.fn(async (input) => {
      capturedToolSetKeys = Object.keys(input.toolSet);
      const outcome = await runDelegatedTurn({ ...input, maxSteps: 5 });
      expect(adapter.sent[0]?.tools).toContain(DISCOVERY_TOOL_NAME);
      expect(adapter.sent[0]?.tools).not.toContain('gmail__search_threads');
      expect(adapter.sent[1]?.tools).toContain('gmail__search_threads');
      expect(adapter.sent[1]?.prompt).toContain('Gmail (1 tool)');
      expect(adapter.sent[1]?.prompt).not.toContain('gmail__send_email');
      expect(adapter.sent[2]?.prompt).toContain('Unknown tool');
      expect(mcpReadExec).toHaveBeenCalledTimes(1);
      expect(mcpWriteExec).not.toHaveBeenCalled();

      const writeRes = await capturedContext?.policy?.execute(
        'gmail__send_email',
        {},
        'tc-mcp-write',
        mcpWriteExec,
      );
      expect(String(writeRes)).toContain('PREP_READ_ONLY');
      expect(mcpWriteExec).not.toHaveBeenCalled();

      // Even if someone calls policy dispatch directly for `shell`, prep ceiling blocks it before policyState.read
      const directShellRes = await capturedContext?.policy?.execute(
        'shell',
        { command: 'rm -rf /' },
        'tc-shell',
        shellExec,
      );
      expect(String(directShellRes)).toContain('PREP_READ_ONLY');
      expect(shellExec).not.toHaveBeenCalled();

      // Stage an attachment using context.stageAttachment
      await capturedContext?.stageAttachment?.({
        filename: 'brief.md',
        bytes: Buffer.from('# Competitor Notes\nPricing diff'),
        sourcePath: '/home/bot/agents/bot-spec/brief.md',
        summary: 'Pricing diff draft',
      });

      return outcome;
    });

    const spyResolveFor = vi.spyOn(registry, 'resolveFor');
    spyResolveFor.mockImplementation((ctx, extras) => {
      capturedContext = ctx;
      return ToolRegistry.prototype.resolveFor.call(registry, ctx, extras);
    });

    const stageFromBot = vi.fn(async (input: { filename: string; bytes: Buffer }) => ({
      attachmentId: 'att-staged-1',
      filename: input.filename,
      sizeBytes: input.bytes.length,
      sourcePath: '/home/bot/agents/bot-spec/brief.md',
      summary: 'Pricing diff draft',
      searchText: 'Competitor Notes Pricing diff',
      fingerprint: 'sha256-abc',
    }));

    const botRow = {
      id: 'bot-spec',
      userId: 'user-1',
      name: 'Nova',
      role: 'Marketing',
      kind: 'STANDARD',
      modelId: 'default',
      codingModelId: null,
      reasoningEffort: null,
      systemPrompt: 'You are Nova.',
      sandboxId: null,
      group: null,
      approvalMode: 'FULL',
      user: { settings: { language: 'en', timezone: 'UTC', codingModelId: null } },
    };

    const prisma = {
      bot: {
        findFirst: vi.fn(async () => botRow),
        findMany: vi.fn(async () => []),
      },
      conversation: { findFirst: vi.fn(async () => ({ id: 'conv-spec' })) },
      agentTurn: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: 'run-prep-1', startedAt: new Date() })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      runInterrupt: { count: vi.fn(async () => 0) },
      toolDispatch: { create: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(async () => null) },
    };

    const service = new DelegateTaskService(
      prisma as never,
      {
        resolveText: vi.fn(async () => ({
          modelId: 'm1',
          adapter,
          kind: 'custom',
          upstreamModelId: 'fixture',
          contextWindow: 32000,
          capabilities: { vision: false, tools: true, reasoning: false },
        })),
      } as never,
      { candidatesForInjection: vi.fn(async () => []), search: vi.fn(async () => []) } as never,
      registry,
      {
        toolsForBot: vi.fn(async () => ({
          servers: [{ name: 'Gmail', serverId: 'gmail', toolCount: 2 }],
          tools,
          lazyNames: new Set(tools.map((t) => t.name)),
        })),
      } as never,
      { ensureReady: vi.fn() } as never,
      { connect: vi.fn() } as never,
      { restrictedFor: vi.fn() } as never,
      { grant: vi.fn() } as never,
      { releaseSeatForBot: vi.fn() } as never,
      policyState,
      { peers: vi.fn(async () => []) } as never,
      { spentTokens: vi.fn(async () => 0) } as never,
      { maxHops: 4, maxTokens: 0, maxRepeatSends: 0 },
      { record: vi.fn() } as never,
      {
        child: vi.fn(() => ({ log: vi.fn(), warn: vi.fn(), info: vi.fn() })),
        warn: vi.fn(),
      } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      executeTurn,
      undefined,
      { stageFromBot, discardStaged: vi.fn() } as never,
    );

    const txClient = {
      $queryRaw: vi.fn(async () => [{ id: 'bot-spec' }]),
      conversation: { findFirst: vi.fn(async () => ({ id: 'conv-spec' })) },
      agentTurn: {
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          if (where['id'] === 'run-prep-1') {
            return { id: 'run-prep-1', resumesRunId: null };
          }
          return null;
        }),
        create: vi.fn(async () => ({ id: 'run-prep-1', startedAt: new Date() })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      runInterrupt: {
        count: vi.fn(async () => 0),
        findMany: vi.fn(async () => []),
      },
      toolDispatch: {
        createMany: vi.fn(async () => ({ count: 1 })),
        findFirstOrThrow: vi.fn(async () => ({ id: 'td-1', status: 'DISPATCHED' })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      bot: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    (
      prisma as unknown as {
        agentTurn: typeof txClient.agentTurn;
        runInterrupt: typeof txClient.runInterrupt;
        toolDispatch: typeof txClient.toolDispatch;
        $transaction: (fn: (tx: typeof txClient) => Promise<unknown>) => Promise<unknown>;
      }
    ).agentTurn = txClient.agentTurn;
    (prisma as unknown as { runInterrupt: typeof txClient.runInterrupt }).runInterrupt =
      txClient.runInterrupt;
    (prisma as unknown as { toolDispatch: typeof txClient.toolDispatch }).toolDispatch =
      txClient.toolDispatch;
    (
      prisma as unknown as {
        $transaction: (fn: (tx: typeof txClient) => Promise<unknown>) => Promise<unknown>;
      }
    ).$transaction = vi.fn(async (fn) => fn(txClient));

    const result = await service.runBackgroundPrep({
      userId: 'user-1',
      targetBotId: 'bot-spec',
      goal: 'Research Competitor X pricing and draft brief.md',
      goalId: 'goal-1',
    });

    expect(capturedToolSetKeys).not.toContain('shell');
    expect(capturedToolSetKeys).toContain('memory_read');
    expect(capturedToolSetKeys).toContain('fs_write');
    expect(capturedToolSetKeys).toContain('attach_file');
    expect(capturedToolSetKeys).toContain('gmail__search_threads');
    expect(capturedToolSetKeys).not.toContain('gmail__send_email');

    expect(result.status).toBe('completed');
    expect(result.stagedAttachments).toHaveLength(1);
    expect(result.stagedAttachments[0]?.attachmentId).toBe('att-staged-1');
    expect(result.blockedActions).toEqual(
      expect.arrayContaining([
        expect.stringContaining('gmail__send_email'),
        expect.stringContaining('shell'),
      ]),
    );
  });

  it('stages unclaimed blobs with zero deliverables and discards/commits cleanly on AgentAttachmentService', async () => {
    const attachmentsPort = {
      store: vi.fn(async () => ({
        id: 'att-1',
        filename: 'report.md',
        sizeBytes: 12,
        mimeType: 'text/markdown',
      })),
      removeUnclaimed: vi.fn(async () => undefined),
    };
    const events = {
      emitMessageAttachments: vi.fn(),
      emitWorkChanged: vi.fn(),
    };
    const tx = {
      attachment: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => [
          {
            id: 'att-1',
            messageId: 'reply-main-1',
            filename: 'report.md',
            mimeType: 'text/markdown',
            sizeBytes: 12,
            storageKey: 'key-1',
          },
        ]),
        findUnique: vi.fn(async () => ({
          id: 'att-1',
          messageId: 'reply-main-1',
          filename: 'report.md',
          mimeType: 'text/markdown',
          sizeBytes: 12,
          storageKey: 'key-1',
        })),
      },
      message: {
        findFirst: vi.fn(async () => ({
          conversation: { bot: { id: 'bot-main', name: 'Crewaid' } },
        })),
      },
      bot: {
        findFirst: vi.fn(async () => ({ id: 'bot-spec', name: 'Nova' })),
      },
      goal: {
        findFirst: vi.fn(async () => ({ id: 'goal-1', projectId: null })),
      },
      $executeRaw: vi.fn(async () => undefined),
      deliverable: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: 'deliv-1' })),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      attachment: tx.attachment,
      message: {
        findFirst: vi.fn(async () => ({ conversation: { botId: 'bot-main' } })),
      },
    };

    const svc = new AgentAttachmentService(
      attachmentsPort as never,
      prisma as never,
      events as never,
      { error: vi.fn(), warn: vi.fn(), log: vi.fn() } as never,
    );

    const staged = await svc.stageFromBot({
      userId: 'user-1',
      filename: 'report.md',
      bytes: Buffer.from('hello world!'),
      sourcePath: '/home/bot/agents/bot-spec/report.md',
      summary: 'Draft report',
    });

    expect(staged.attachmentId).toBe('att-1');
    expect(staged.searchText).toContain('hello world!');
    expect(events.emitWorkChanged).not.toHaveBeenCalled();

    const committed = await svc.commitStagedToReply({
      userId: 'user-1',
      replyId: 'reply-main-1',
      triggerMessageId: 'trig-1',
      publisherBotId: 'bot-spec',
      goalId: 'goal-1',
      staged: [staged],
    });
    expect(committed.deliverableIds).toEqual(['deliv-1']);
    expect(committed.attachmentIds).toEqual(['att-1']);
    expect(events.emitMessageAttachments).toHaveBeenCalledTimes(1);
    expect(events.emitWorkChanged).toHaveBeenCalledWith('user-1', 'deliverable.changed', {
      deliverableId: 'deliv-1',
    });

    await svc.discardStaged('user-1', [staged]);
    expect(attachmentsPort.removeUnclaimed).toHaveBeenCalledWith(
      'user-1',
      'att-1',
      expect.any(Number),
    );
  });

  it('marks background prep blocked when only blocked tools ran and zero deliverables or staged files were produced even with apology prose', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'shell',
      behavior: CONTAINED_BUILTIN,
      build: () =>
        tool({
          description: 'shell',
          inputSchema: z.object({ command: z.string() }),
          execute: async () => 'should not execute',
        }),
    });

    const policyState = {
      read: vi.fn(async () => ({
        snapshot: {
          mode: 'FULL' as const,
          rules: [],
          grantRevision: '0'.repeat(64),
          grantValid: true,
          seat: null,
          resourceRevision: null,
        },
      })),
    } as unknown as ToolPolicyStateService;

    let capturedContext: ToolContext | undefined;
    const executeTurn = vi.fn(async () => {
      await capturedContext?.policy?.execute(
        'shell',
        { command: 'ls' },
        'tc-shell-only',
        async () => 'never',
      );
      return {
        status: 'completed' as const,
        summary: 'I tried to run shell but PREP_READ_ONLY prevented it.',
        steps: 1,
        usage: { inputTokens: 10, outputTokens: 12, cachedInputTokens: 0, cacheCreationTokens: 0 },
      };
    });
    const spyResolveFor = vi.spyOn(registry, 'resolveFor');
    spyResolveFor.mockImplementation((ctx, extras) => {
      capturedContext = ctx;
      return ToolRegistry.prototype.resolveFor.call(registry, ctx, extras);
    });

    const botRow = {
      id: 'bot-spec',
      userId: 'user-1',
      name: 'Nova',
      role: 'Marketing',
      kind: 'STANDARD',
      modelId: 'default',
      codingModelId: null,
      reasoningEffort: null,
      systemPrompt: 'You are Nova.',
      sandboxId: null,
      group: null,
      approvalMode: 'FULL',
      user: { settings: { language: 'en', timezone: 'UTC', codingModelId: null } },
    };
    const txClient = {
      $queryRaw: vi.fn(async () => [{ id: 'bot-spec' }]),
      conversation: { findFirst: vi.fn(async () => ({ id: 'conv-spec' })) },
      agentTurn: {
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
          where['id'] === 'run-prep-blocked'
            ? { id: 'run-prep-blocked', resumesRunId: null }
            : null,
        ),
        create: vi.fn(async () => ({ id: 'run-prep-blocked', startedAt: new Date() })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      runInterrupt: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
      toolDispatch: {
        createMany: vi.fn(async () => ({ count: 1 })),
        findFirstOrThrow: vi.fn(async () => ({ id: 'td-1', status: 'DISPATCHED' })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      bot: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const prisma = {
      bot: { findFirst: vi.fn(async () => botRow), findMany: vi.fn(async () => []) },
      conversation: txClient.conversation,
      agentTurn: txClient.agentTurn,
      runInterrupt: txClient.runInterrupt,
      toolDispatch: txClient.toolDispatch,
      $transaction: vi.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient)),
    };

    const service = new DelegateTaskService(
      prisma as never,
      { resolveText: vi.fn(async () => ({ modelId: 'm1' })) } as never,
      { candidatesForInjection: vi.fn(async () => []), search: vi.fn(async () => []) } as never,
      registry,
      { toolsForBot: vi.fn(async () => ({ servers: [], tools: [] })) } as never,
      { ensureReady: vi.fn() } as never,
      { connect: vi.fn() } as never,
      { restrictedFor: vi.fn() } as never,
      { grant: vi.fn() } as never,
      { releaseSeatForBot: vi.fn() } as never,
      policyState,
      { peers: vi.fn(async () => []) } as never,
      { spentTokens: vi.fn(async () => 0) } as never,
      { maxHops: 4, maxTokens: 0, maxRepeatSends: 0 },
      { record: vi.fn() } as never,
      {
        child: vi.fn(() => ({ log: vi.fn(), warn: vi.fn(), info: vi.fn() })),
        warn: vi.fn(),
      } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      executeTurn,
      undefined,
      { stageFromBot: vi.fn(), discardStaged: vi.fn() } as never,
    );

    const res = await service.runBackgroundPrep({
      userId: 'user-1',
      targetBotId: 'bot-spec',
      goal: 'Run shell check',
    });
    expect(res.status).toBe('blocked');
    expect(res.blockedActions).toEqual(['shell (PREP_READ_ONLY)']);
  });
});
