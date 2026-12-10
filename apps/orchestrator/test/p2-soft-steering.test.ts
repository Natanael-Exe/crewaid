import { describe, expect, it, vi } from 'vitest';
import type { ChatMiddlewareConfig, ChatMiddlewareContext, ModelMessage } from '@tanstack/ai';
import {
  buildLifecycleMiddleware,
  holdPastParkedCall,
  TURN_STEERED_EVENT,
} from '../src/agent/execution/run-lifecycle-middleware.js';
import {
  RunExecutionState,
  type TanStackExecutionPersistence,
} from '../src/agent/execution/run-execution-state.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import type { RunCheckpointer } from '../src/agent/execution/run-checkpoint.js';
import { createTurnLimitAccount } from '../src/agent/turn-limits.js';
import { toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { ChatSendService, REDIRECTED_APPROVAL_RESULT } from '../src/chat/chat-send.service.js';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import { TanStackTurns } from '../src/agent/tanstack-turns.js';
import type { RunLease } from '../src/agent/persistence/run-lease.js';
import type { TurnBot } from '../src/agent/turn-assembly.js';
import type { StoredTriggerStarter } from '../src/chat/chat-run.types.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import type { RunProducerService } from '../src/chat/run-producer.service.js';
import type { RunRecoveryService } from '../src/chat/run-recovery.service.js';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';

function baseExecutionRequest(): ExecutionRequest {
  return {
    model: { userId: 'u1', modelRef: 'claude-sonnet' },
    botId: 'b1',
    threadId: 't1',
    runId: 'run-1',
    triggerMessageId: 'm1',
    tools: {},
    policy: {
      authorize: vi.fn(),
      invalidateCache: vi.fn(),
    } as unknown as ExecutionRequest['policy'],
    instructions: { botPrompt: 'Be helpful.' },
  };
}

function makeMiddlewareContext(
  overrides: Partial<ChatMiddlewareContext> = {},
): ChatMiddlewareContext & { readonly emitted: Array<{ name: string; value: unknown }> } {
  const emitted: Array<{ name: string; value: unknown }> = [];
  return {
    requestId: 'req-1',
    streamId: 'stream-1',
    runId: 'run-1',
    threadId: 't1',
    phase: 'beforeModel',
    iteration: 1,
    chunkIndex: 0,
    abort: vi.fn(),
    emitCustomEvent: (name: string, value: Record<string, unknown>) => {
      emitted.push({ name, value });
    },
    context: undefined,
    defer: vi.fn(),
    activity: 'chat',
    provider: 'anthropic',
    model: 'claude-sonnet',
    source: 'server',
    streaming: true,
    systemPrompts: [],
    messageCount: 1,
    hasTools: true,
    currentMessageId: null,
    accumulatedContent: '',
    messages: [],
    createId: (p: string) => `${p}-1`,
    capabilities: {} as ChatMiddlewareContext['capabilities'],
    get: vi.fn(),
    getOptional: vi.fn(),
    provide: vi.fn(),
    emitted,
    ...overrides,
  };
}

describe('PR 2.1 (D-248): Live Soft-Steering Inbox & Approval-Text Steering', () => {
  describe('buildLifecycleMiddleware step-boundary soft-steering', () => {
    function makeMiddleware(opts: {
      drained: readonly ModelMessage[];
      maxSteps?: number;
      startingSteps?: number;
    }) {
      const request = baseExecutionRequest();
      const state = new RunExecutionState(request);
      const drainSteeredMessages = vi.fn(async () => opts.drained);
      const persistence = {
        assertLive: vi.fn(async () => undefined),
        budget: {
          steps: opts.startingSteps ?? 0,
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
        drainSteeredMessages,
      } as unknown as TanStackExecutionPersistence;
      const limits = createTurnLimitAccount(
        {
          maxSteps: opts.maxSteps ?? 10,
          maxTurnTokens: 1_000_000,
          maxTurnMs: 600_000,
        },
        () => 1000,
        { steps: opts.startingSteps ?? 0, tokens: 0, elapsedMs: 0 },
      );
      const checkpointer = {
        persistCarriedResumeStep: vi.fn(async () => undefined),
        persistBeforeTools: vi.fn(async () => undefined),
        checkpointStep: vi.fn(async () => undefined),
      } as unknown as RunCheckpointer;
      const controller = new AbortController();
      const middleware = buildLifecycleMiddleware({
        request,
        ports: {
          status: vi.fn(async () => undefined),
          releaseForApproval: vi.fn(async () => undefined),
        },
        persistence,
        resolved: { kind: 'anthropic', upstreamModelId: 'claude-sonnet' } as ResolvedTextModel,
        state,
        limits,
        maxStepsLimit: opts.maxSteps ?? 10,
        wrapUp: true,
        checkpointer,
        controller,
        logger: { warn: vi.fn(), info: vi.fn() },
        now: () => 1000,
        telemetry: undefined,
        costResolver: undefined,
      });
      return { middleware, drainSteeredMessages, controller };
    }

    it('appends drained steered messages strictly at the tail of config.messages and emits crewaid.turn.steered', async () => {
      const prefix: ModelMessage[] = [
        { id: 'm1', role: 'user', content: 'Research React 19' },
        { id: 'a1', role: 'assistant', content: 'Searching now.' },
      ];
      const steered: ModelMessage[] = [
        { id: 'm2', role: 'user', content: 'Focus only on server actions.' },
      ];
      const { middleware } = makeMiddleware({ drained: steered });
      const ctx = makeMiddlewareContext({ phase: 'beforeModel', iteration: 1 });
      const config: ChatMiddlewareConfig = {
        messages: prefix,
        systemPrompts: [],
        tools: [],
      };

      const patch = await middleware.onConfig?.(ctx, config);

      expect(patch?.messages).toEqual([...prefix, ...steered]);
      // Prefix elements remain reference-identical so KV-cache prefixes are never disturbed.
      expect(patch?.messages?.[0]).toBe(prefix[0]);
      expect(patch?.messages?.[1]).toBe(prefix[1]);
      expect(ctx.emitted).toEqual([
        {
          name: TURN_STEERED_EVENT,
          value: { messageIds: ['m2'], count: 1 },
        },
      ]);
    });

    it('deduplicates steered messages already present in config.messages while still emitting the steered event', async () => {
      const existing: ModelMessage[] = [
        { id: 'm1', role: 'user', content: 'First' },
        { id: 'm2', role: 'user', content: 'Arrived before loadForModel' },
      ];
      const { middleware } = makeMiddleware({ drained: [existing[1]!] });
      const ctx = makeMiddlewareContext({ phase: 'beforeModel', iteration: 0 });
      const config: ChatMiddlewareConfig = {
        messages: existing,
        systemPrompts: [],
        tools: [],
      };

      const patch = await middleware.onConfig?.(ctx, config);

      // Held once, where it already was: last.
      expect(patch?.messages?.map((message) => message.id)).toEqual(['m1', 'm2']);
      expect(ctx.emitted).toEqual([
        {
          name: TURN_STEERED_EVENT,
          value: { messageIds: ['m2'], count: 1 },
        },
      ]);
    });

    it('moves a held steered message after the tool result a continuation appended', async () => {
      // A continuation loads the parked run's rows, where the message sorts
      // straight after the tool call; the engine then appends the call's result.
      const call: ModelMessage = {
        id: 'a1',
        role: 'assistant',
        content: 'checking',
        toolCalls: [
          { id: 'call-1', type: 'function', function: { name: 'send_email', arguments: '{}' } },
        ],
      };
      const steer: ModelMessage = { id: 'm2', role: 'user', content: 'and copy the team' };
      const result: ModelMessage = { role: 'tool', toolCallId: 'call-1', content: 'sent' };
      const { middleware } = makeMiddleware({ drained: [steer] });
      const ctx = makeMiddlewareContext({ phase: 'beforeModel', iteration: 0 });
      const config: ChatMiddlewareConfig = {
        messages: [{ id: 'm1', role: 'user', content: 'gated please' }, call, steer, result],
        systemPrompts: [],
        tools: [],
      };

      const patch = await middleware.onConfig?.(ctx, config);

      expect(patch?.messages?.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'user',
      ]);
      expect(patch?.messages?.at(-1)).toBe(steer);
    });

    it('does not drain steered messages when the execution budget is already exhausted', async () => {
      const { middleware, drainSteeredMessages } = makeMiddleware({
        drained: [{ id: 'm2', role: 'user', content: 'Should stay unconsumed' }],
        maxSteps: 1,
        startingSteps: 1,
      });
      const ctx = makeMiddlewareContext({ phase: 'beforeModel', iteration: 1 });
      const config: ChatMiddlewareConfig = {
        messages: [{ id: 'm1', role: 'user', content: 'Start' }],
        systemPrompts: [],
        tools: [],
      };

      const patch = await middleware.onConfig?.(ctx, config);

      expect(patch).toBeUndefined();
      expect(drainSteeredMessages).not.toHaveBeenCalled();
      expect(ctx.abort).toHaveBeenCalledOnce();
      expect(ctx.emitted).toEqual([]);
    });
  });

  describe('RunSettlementService soft-steering awareness', () => {
    it('skips consumed steered messages in answerWaitingTrigger, answers late unconsumed ones, and includes consumed ids in run.settled', async () => {
      const rows = [
        {
          id: 'u1',
          sequence: 1,
          author: 'USER' as const,
          fromBotId: null,
          expectReply: true,
          runId: null,
          chainId: null,
          hopCount: 0,
          content: 'initial',
          steeredByRunId: null,
          steeredAt: null,
        },
        {
          id: 'u_steered_consumed',
          sequence: 2,
          author: 'USER' as const,
          fromBotId: null,
          expectReply: true,
          runId: null,
          chainId: null,
          hopCount: 0,
          content: 'folded mid-run',
          steeredByRunId: 'run-1',
          steeredAt: new Date('2026-12-02T00:00:01Z'),
        },
        {
          id: 'u_steered_late',
          sequence: 3,
          author: 'USER' as const,
          fromBotId: null,
          expectReply: true,
          runId: null,
          chainId: null,
          hopCount: 0,
          content: 'arrived after final step',
          steeredByRunId: 'run-1',
          steeredAt: null,
        },
      ];
      const started: string[] = [];
      const emitRunSettled = vi.fn();

      const prisma = {
        message: {
          findFirst: async ({ where }: { where: Record<string, unknown> }) => {
            if (typeof where['id'] === 'string') {
              return rows.find((row) => row.id === where['id']) ?? null;
            }
            return null;
          },
          findMany: async ({ where }: { where: Record<string, unknown> }) => {
            // Query for steered rows in announceSettled: the run and the runs it resumes.
            const target = where['steeredByRunId'] as { in?: unknown } | undefined;
            if (Array.isArray(target?.in) && target.in.includes('run-1')) {
              return rows.filter((row) => row.steeredByRunId === 'run-1' && row.steeredAt !== null);
            }
            const seqFilter = where['sequence'] as { gt?: number } | undefined;
            const orBranches = Array.isArray(where['OR'])
              ? (where['OR'] as Array<Record<string, unknown>>)
              : [];
            const requiresUnsteeredUser = orBranches.some(
              (branch) => branch['author'] === 'USER' && branch['steeredAt'] === null,
            );
            return rows
              .filter((row) => row.runId === null)
              .filter((row) => seqFilter?.gt === undefined || row.sequence > seqFilter.gt)
              .filter((row) => !requiresUnsteeredUser || row.steeredAt === null)
              .sort((a, b) => b.sequence - a.sequence);
          },
        },
        agentTurn: {
          findFirst: async () => ({ priorityTriggerId: null }),
          findMany: async () => [{ triggerMessageId: 'u1' }],
        },
        workflowChainState: { findMany: async () => [] },
        // `steeringTargets` walks the resume chain in a transaction; this run resumes none.
        $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(prisma),
        // No run of the thread waits on a display decision.
        $queryRaw: async () => [],
      } as unknown as PrismaService;

      const service = new RunSettlementService(
        prisma,
        { emitRunSettled } as unknown as TurnEventBus,
        {} as MessagesService,
      );
      const runStored: StoredTriggerStarter = async (_u, _b, _t, trig) => {
        started.push(trig.id);
        return { settled: Promise.resolve() };
      };
      const lease: RunLease = {
        userId: 'u1',
        botId: 'b1',
        threadId: 't1',
        runId: 'run-1',
        workerId: 'w1',
        epoch: 1,
      };
      const bot = { id: 'b1', name: 'Bot', conversation: { id: 't1' } } as unknown as TurnBot;

      await service.settle(
        lease,
        bot,
        { triggerMessageId: 'u1', triggerContent: 'initial', chainId: null, hopCount: 0 },
        { status: 'completed' },
        { info: vi.fn(), warn: vi.fn() } as unknown as StructuredLogger,
        runStored,
      );

      // Consumed steered message is NOT re-answered; late unconsumed steered message IS answered.
      expect(started).toEqual(['u_steered_late']);
      // Settled announcement includes both the original trigger and the consumed steered message.
      expect(emitRunSettled).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'run-1',
          messageIds: expect.arrayContaining(['u1', 'u_steered_consumed']),
        }),
      );
    });
  });

  describe('ChatSendService.admit soft-steering and approval-text steering', () => {
    function makeSendHarness(opts: {
      runningRunId: string | null;
      pendingInterrupts?: Array<{ id: string; runId: string }>;
      parkedAssistantToolCallId?: string;
      storedRow?: {
        id: string;
        content: string;
        steeredByRunId: string | null;
        steeredAt: Date | null;
      };
    }) {
      const createdMessages: Array<Record<string, unknown>> = [];
      const interruptUpdates: Array<{ where: unknown; data: unknown }> = [];
      const turnUpdates: Array<{ where: unknown; data: unknown }> = [];
      const events = {
        emitCreated: vi.fn(),
        emitRunStarted: vi.fn(),
        emitBotStatus: vi.fn(),
        emitApprovalResolved: vi.fn(),
      };
      const assistantWithToolCall =
        opts.parkedAssistantToolCallId === undefined
          ? null
          : toTranscriptRow(
              {
                id: 'a_parked',
                role: 'assistant',
                content: '',
                toolCalls: [
                  {
                    id: opts.parkedAssistantToolCallId,
                    type: 'function',
                    function: { name: 'shell_exec', arguments: '{"cmd":"rm -rf tmp"}' },
                  },
                ],
              },
              { threadBotId: 'b1', runId: opts.pendingInterrupts?.[0]?.runId ?? 'run-parked' },
            );

      let pendingRemaining = (opts.pendingInterrupts ?? []).length;
      let createdRun:
        | {
            id: string;
            triggerMessageId: string;
            status: string;
            activeKey: string | null;
            workerId: string | null;
            driverEpoch: number;
            leaseExpiresAt: Date | null;
            cancelRequested: boolean;
          }
        | undefined;

      const tx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('clock_timestamp')) {
            return [{ now: new Date('2026-12-02T00:00:00Z') }];
          }
          if (sql.includes('"AgentTurn"')) {
            return createdRun === undefined ? [] : [createdRun];
          }
          return [{ id: 'ok' }];
        }),
        agentTurn: {
          findFirst: vi.fn(async () =>
            opts.runningRunId === null ? null : { id: opts.runningRunId },
          ),
          updateMany: vi.fn(async (args: { where: unknown; data: unknown }) => {
            turnUpdates.push(args);
            return { count: 1 };
          }),
          createMany: vi.fn(
            async ({ data }: { data: Array<{ id: string; triggerMessageId: string }> }) => {
              const first = data[0];
              if (first !== undefined) {
                createdRun = {
                  id: first.id,
                  triggerMessageId: first.triggerMessageId,
                  status: 'running',
                  activeKey: null,
                  workerId: null,
                  driverEpoch: 0,
                  leaseExpiresAt: null,
                  cancelRequested: false,
                };
              }
              return { count: data.length };
            },
          ),
          create: vi.fn(async ({ data }: { data: { id?: string } }) => ({
            id: data.id ?? 'run-new',
          })),
        },
        runInterrupt: {
          count: vi.fn(async () => pendingRemaining),
          findMany: vi.fn(async () => opts.pendingInterrupts ?? []),
          updateMany: vi.fn(async (args: { where: unknown; data: unknown }) => {
            interruptUpdates.push(args);
            pendingRemaining = 0;
            return { count: (opts.pendingInterrupts ?? []).length };
          }),
        },
        message: {
          findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
            const match = createdMessages.find((msg) => msg['id'] === where['id']);
            if (match === undefined) return null;
            return {
              id: match['id'],
              author: match['author'],
              fromBotId: null,
              runId: null,
              parts: match['parts'],
              createdAt: new Date(),
            };
          }),
          findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
            if (where['author'] === 'BOT' && assistantWithToolCall?.ok) {
              return [
                {
                  id: 'a_parked',
                  author: 'BOT',
                  fromBotId: 'b1',
                  runId: opts.pendingInterrupts?.[0]?.runId ?? 'run-parked',
                  parts: assistantWithToolCall.value.parts,
                  createdAt: new Date(),
                },
              ];
            }
            return [];
          }),
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            createdMessages.push(data);
            return {
              id: data['id'] ?? 'msg-1',
              conversationId: 't1',
              author: data['author'] ?? 'USER',
              content: data['content'] ?? '',
              ...data,
            };
          }),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        attachment: {
          findMany: vi.fn(async () => []),
          updateMany: vi.fn(async () => ({ count: 0 })),
        },
      };

      const prisma = {
        bot: {
          findFirst: vi.fn(async () => ({
            id: 'b1',
            name: 'Bot',
            modelId: 'claude-sonnet',
            reasoningEffort: null,
            conversation: { id: 't1' },
          })),
        },
        message: {
          findMany: vi.fn(async () => (opts.storedRow ? [{ id: opts.storedRow.id }] : [])),
          findFirst: vi.fn(async () => opts.storedRow ?? null),
        },
        agentTurn: {
          findFirst: vi.fn(async () => null),
          updateMany: vi.fn(async () => ({ count: 0 })),
          findMany: vi.fn(async () => []),
        },
        $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      } as unknown as PrismaService;

      const producer = {
        execute: vi.fn(async () => ({
          status: 'completed',
          runId: 'run-new',
          finishReason: 'stop',
          workingMs: 1,
          usage: {
            modelId: 'm',
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            reportedCalls: 0,
            unreportedCalls: 0,
          },
        })),
      } as unknown as RunProducerService;
      const settlement = {
        settle: vi.fn(async () => undefined),
        postSystemMessage: vi.fn(async () => undefined),
      } as unknown as RunSettlementService;

      const service = new ChatSendService(
        prisma,
        {
          warn: vi.fn(),
          info: vi.fn(),
          error: vi.fn(),
          child: vi.fn(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() })),
        } as unknown as StructuredLogger,
        events as unknown as TurnEventBus,
        new TanStackTurns(),
        producer,
        settlement,
        { stop: vi.fn(async () => undefined) } as unknown as RunRecoveryService,
      );
      return { service, createdMessages, interruptUpdates, turnUpdates, events };
    }

    it('soft-steers a mid-run message without cancelling the active run when interruptRunId is omitted', async () => {
      const h = makeSendHarness({ runningRunId: 'run-active' });
      const params = await h.service.parse({
        threadId: 't1',
        runId: 'run-client-2',
        messages: [{ id: 'msg-steer-1', role: 'user', content: 'Switch to TypeScript' }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      });

      const result = await h.service.admit('u1', 'b1', params);

      expect(result).toEqual({
        kind: 'steered',
        messageId: 'msg-steer-1',
        targetRunId: 'run-active',
      });
      expect(h.createdMessages).toHaveLength(1);
      expect(h.createdMessages[0]?.['steeredByRunId']).toBe('run-active');
      // Must NOT set cancelRequested or priorityTriggerId on soft steer.
      expect(h.turnUpdates).toHaveLength(0);
    });

    it('still performs Stop-and-send (deferred + cancelRequested) when interruptRunId matches the active run', async () => {
      const h = makeSendHarness({ runningRunId: 'run-active' });
      const params = await h.service.parse({
        threadId: 't1',
        runId: 'run-client-2',
        messages: [{ id: 'msg-stop-1', role: 'user', content: 'Stop and do X instead' }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: { interruptRunId: 'run-active' },
      });

      const result = await h.service.admit('u1', 'b1', params);

      expect(result).toEqual({ kind: 'deferred' });
      expect(h.createdMessages).toHaveLength(1);
      expect(h.createdMessages[0]?.['steeredByRunId']).toBeUndefined();
      expect(h.turnUpdates).toContainEqual(
        expect.objectContaining({
          data: { priorityTriggerId: 'msg-stop-1', cancelRequested: true },
        }),
      );
    });

    it('declines pending approvals, settles tool calls BEFORE inserting the new USER row, and starts the new run on approval-text steering', async () => {
      const h = makeSendHarness({
        runningRunId: null,
        pendingInterrupts: [{ id: 'int-1', runId: 'run-parked' }],
        parkedAssistantToolCallId: 'tc-1',
      });
      const params = await h.service.parse({
        threadId: 't1',
        runId: 'run-redirect',
        messages: [
          { id: 'msg-redirect', role: 'user', content: 'Skip deleting tmp, just list it' },
        ],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      });

      const result = await h.service.admit('u1', 'b1', params);

      expect(result).toEqual({ kind: 'started', runId: 'run-redirect' });
      // Both private and native pending interrupt rows are cancelled.
      expect(h.interruptUpdates).toHaveLength(2);
      // Parked run is moved from interrupted -> aborted.
      expect(h.turnUpdates).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'aborted', activeKey: null }),
        }),
      );
      // CRITICAL sequence invariant: TOOL denial row MUST be created BEFORE the new USER row.
      expect(h.createdMessages).toHaveLength(2);
      expect(h.createdMessages[0]?.['author']).toBe('TOOL');
      // The declined call says what happened to it; the user's words are the next row, said once.
      expect(h.createdMessages[0]?.['content']).toBe(REDIRECTED_APPROVAL_RESULT);
      expect(String(h.createdMessages[0]?.['content'])).not.toContain('Skip deleting tmp');
      expect(h.createdMessages[1]?.['author']).toBe('USER');
      expect(h.createdMessages[1]?.['id']).toBe('msg-redirect');
      // WebSocket clients are notified that the pending approval was resolved with user guidance.
      expect(h.events.emitApprovalResolved).toHaveBeenCalledWith('b1', {
        turnId: 'run-parked',
        toolCallId: 'int-1',
        approved: false,
        reason: 'Skip deleting tmp, just list it',
      });
    });

    it('returns steered without duplicating when an already-consumed steered message is retried idempotently', async () => {
      const h = makeSendHarness({
        runningRunId: null,
        storedRow: {
          id: 'msg-steer-1',
          content: 'Already consumed',
          steeredByRunId: 'run-prev',
          steeredAt: new Date('2026-12-02T00:00:05Z'),
        },
      });
      const params = await h.service.parse({
        threadId: 't1',
        runId: 'run-retry',
        messages: [{ id: 'msg-steer-1', role: 'user', content: 'Already consumed' }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      });

      const result = await h.service.admit('u1', 'b1', params);

      expect(result).toEqual({
        kind: 'steered',
        messageId: 'msg-steer-1',
        targetRunId: 'run-prev',
      });
      expect(h.createdMessages).toHaveLength(0);
    });
  });
});

describe('D-248 a continuation holds a steered message past the parked call', () => {
  const call = {
    id: 'call-1',
    type: 'function' as const,
    function: { name: 'send', arguments: '{}' },
  };
  const parked: ModelMessage = { id: 'a1', role: 'assistant', content: null, toolCalls: [call] };
  const steer: ModelMessage = { id: 'u2', role: 'user', content: 'and copy the team' };

  it('holds user messages that sort after a call with no result, and nothing else', () => {
    const before: ModelMessage = { id: 'u1', role: 'user', content: 'send it' };
    const { kept, held } = holdPastParkedCall([before, parked, steer]);
    expect(kept).toEqual([before, parked]);
    expect(held).toEqual([steer]);
  });

  it('holds nothing once the call has its result', () => {
    const result: ModelMessage = { role: 'tool', toolCallId: 'call-1', content: 'sent' };
    const { kept, held } = holdPastParkedCall([parked, result, steer]);
    expect(kept).toEqual([parked, result, steer]);
    expect(held).toEqual([]);
  });

  it('holds nothing when an earlier unanswered call was closed by a later assistant turn', () => {
    const followUp: ModelMessage = { id: 'a2', role: 'assistant', content: 'Moving on.' };
    const nextUser: ModelMessage = { id: 'u3', role: 'user', content: 'thanks' };
    const history = [parked, steer, followUp, nextUser];
    const { kept, held } = holdPastParkedCall(history);
    expect(kept).toEqual(history);
    expect(held).toEqual([]);
  });

  // The same turns TanStack AI's getPendingToolCallsFromMessages never resumes.
  it.each([
    ['aborted', { stopReason: 'aborted' }],
    ['errored', { stopReason: 'error' }],
    ['cut by the output limit', { finishReason: 'length' }],
  ])('ignores an unanswered call on an %s assistant message', (_label, tanstack) => {
    const closed: ModelMessage = { ...parked, metadata: { tanstack } };
    const history = [closed, steer];
    const { kept, held } = holdPastParkedCall(history);
    expect(kept).toEqual(history);
    expect(held).toEqual([]);
  });
});
