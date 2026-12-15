import { describe, expect, it, vi } from 'vitest';
import type { ChatMiddleware } from '@tanstack/ai';
import {
  RunExecutionState,
  type TanStackExecutionPersistence,
} from '../src/agent/execution/run-execution-state.js';
import { buildPersistenceCommitMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import {
  createRunCheckpointer,
  CrashCheckpointTracker,
} from '../src/agent/execution/run-checkpoint.js';
import { createTurnLimitAccount } from '../src/agent/turn-limits.js';
import { costOfTurn } from '../src/usage/usage.service.js';
import { modelKeyOf } from '../src/telemetry/ai-telemetry.js';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';

describe('Wave A Task 1 — AgentTurn.modelId & delegated usage preservation', () => {
  it('records provider:upstreamModelId billing key on RunExecutionState and forwards it via progress()', async () => {
    const progress = vi.fn().mockResolvedValue(undefined);
    const saveThread = vi.fn().mockResolvedValue(undefined);
    const persistence = {
      persistence: {
        stores: { messages: { saveThread }, runs: { update: vi.fn() }, interrupts: {} },
      },
      assertLive: vi.fn().mockResolvedValue(undefined),
      progress,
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
    } as unknown as TanStackExecutionPersistence;

    const req = {
      model: { userId: 'u1', modelRef: 'cm_row_cuid' },
      runId: 'r1',
      threadId: 't1',
      botId: 'b1',
    } as ExecutionRequest;
    const state = new RunExecutionState(req);
    const resolved = {
      modelId: 'cm_row_cuid',
      kind: 'anthropic',
      upstreamModelId: 'claude-haiku-4-5',
      label: 'Claude Haiku 4.5',
      capabilities: { tools: true, vision: true, reasoning: true },
      included: true,
      connectionName: 'Included',
    } as unknown as ResolvedTextModel;
    state.attachResolvedModel(persistence, resolved);

    expect(state.billingModelId).toBe(modelKeyOf('anthropic', 'claude-haiku-4-5'));
    expect(
      costOfTurn({
        modelId: state.billingModelId ?? null,
        inputTokens: 1_000,
        outputTokens: 500,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
      }),
    ).toBeGreaterThan(0);

    state.checkpointable.add(0);
    state.recordUsage(0, {
      inputTokens: 1_000,
      outputTokens: 200,
      cachedInputTokens: 400,
      cacheCreationTokens: 0,
    });
    const limits = createTurnLimitAccount({ maxSteps: 25, maxTurnTokens: 0, maxTurnMs: 0 });
    const checkpointer = createRunCheckpointer({
      state,
      persistence,
      limits,
      crashCheckpoint: new CrashCheckpointTracker(),
      ports: { checkpoint: vi.fn().mockResolvedValue(undefined) },
      threadId: 't1',
    });

    await checkpointer.checkpointStep({ iteration: 0, messages: [] } as never, 'stop');
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'anthropic:claude-haiku-4-5',
      }),
    );
  });

  it('re-applies authoritative cumulative usage (including delegated tokens) after persistenceMiddleware.onFinish', async () => {
    const callOrder: string[] = [];
    const progress = vi.fn(async (arg: { usage?: { inputTokens: number }; modelId?: string }) => {
      callOrder.push(`progress:${String(arg.usage?.inputTokens ?? 0)}:${arg.modelId ?? ''}`);
    });
    const runsUpdate = vi.fn(async (_id: string, patch: { usage?: { promptTokens?: number } }) => {
      callOrder.push(`runs.update:${String(patch.usage?.promptTokens ?? 0)}`);
    });
    const saveThread = vi.fn().mockResolvedValue(undefined);
    const persistence = {
      persistence: {
        stores: {
          messages: { saveThread, loadThread: vi.fn().mockResolvedValue([]) },
          runs: { update: runsUpdate, createOrResume: vi.fn(), get: vi.fn() },
          interrupts: {
            create: vi.fn(),
            resolve: vi.fn(),
            listPending: vi.fn().mockResolvedValue([]),
          },
        },
      },
      assertLive: vi.fn().mockResolvedValue(undefined),
      progress,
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
    } as unknown as TanStackExecutionPersistence;

    const req = {
      model: { userId: 'u1', modelRef: 'm1' },
      runId: 'r1',
      threadId: 't1',
      botId: 'b1',
    } as ExecutionRequest;
    const state = new RunExecutionState(req);
    state.attachResolvedModel(persistence, {
      modelId: 'm1',
      kind: 'openrouter',
      upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
      label: 'DeepSeek',
      capabilities: { tools: true, vision: false, reasoning: true },
      included: true,
      connectionName: 'Included',
    } as unknown as ResolvedTextModel);
    state.recordUsage(0, {
      inputTokens: 2_000,
      outputTokens: 300,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    });
    state.recordDelegatedUsage({
      inputTokens: 15_000,
      outputTokens: 1_200,
      cachedInputTokens: 5_000,
      cacheCreationTokens: 0,
    });

    const limits = createTurnLimitAccount({ maxSteps: 25, maxTurnTokens: 0, maxTurnMs: 0 });
    const middleware: ChatMiddleware = buildPersistenceCommitMiddleware({
      request: req,
      persistence,
      state,
      limits,
      checkpointer: {
        checkpointStep: vi.fn().mockResolvedValue(undefined),
        persistBeforeTools: vi.fn().mockResolvedValue(undefined),
        persistCarriedResumeStep: vi.fn().mockResolvedValue(undefined),
      },
      close: async (_next, op) => op(),
      signal: new AbortController().signal,
    });

    await middleware.onFinish?.(
      { runId: 'r1', threadId: 't1', messages: [], iteration: 0 } as never,
      {
        finishReason: 'stop',
        duration: 100,
        content: 'done',
        usage: { promptTokens: 2_000, completionTokens: 300, totalTokens: 2_300 },
      } as never,
    );

    const lastCall = callOrder.at(-1);
    expect(lastCall).toBe('progress:17000:openrouter:deepseek/deepseek-v4.1-flash-1214');
  });
});
