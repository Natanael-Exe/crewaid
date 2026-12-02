import { EventType, type ModelMessage } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';

import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import {
  TanStackExecutionBackend,
  type TanStackExecutionPersistence,
} from '../src/agent/execution/tanstack-execution-backend.js';
import { toolFixture, ToolScriptAdapter } from './mod-ai02-harness.js';

/**
 * D-246 — the saved compaction is stored like the transcript.
 *
 * With `AGENT_PRIVACY_MASK_SECRETS=true` the transcript keeps a secret the
 * user typed masked rather than raw. The saved compaction holds the same
 * conversation, so it must keep the same promise.
 */
const SECRET = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234';

describe('PR 1.2b — the saved compaction honours AGENT_PRIVACY_MASK_SECRETS', () => {
  it('stores a secret masked, as the transcript does', async () => {
    const previous = {
      mask: process.env['AGENT_PRIVACY_MASK_SECRETS'],
      trim: process.env['AGENT_CONTEXT_TRIM_TOKENS'],
    };
    process.env['AGENT_PRIVACY_MASK_SECRETS'] = 'true';
    // A budget the history is over, so the run compacts and saves a checkpoint.
    process.env['AGENT_CONTEXT_TRIM_TOKENS'] = '50';
    try {
      const f = toolFixture([], [], { mode: 'FULL' });
      const adapter = new ToolScriptAdapter([], f.resolved.toolSet, false);
      adapter.chatStream = async function* (options) {
        const runId = options.runId ?? 'run-mask';
        const threadId = options.threadId ?? f.threadId;
        yield { type: EventType.RUN_STARTED, runId, threadId, timestamp: 1 };
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'a1',
          role: 'assistant',
          timestamp: 2,
        };
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: 'a1',
          delta: 'Noted.',
          timestamp: 3,
        };
        yield { type: EventType.TEXT_MESSAGE_END, messageId: 'a1', timestamp: 4 };
        yield { type: EventType.RUN_FINISHED, runId, threadId, finishReason: 'stop', timestamp: 5 };
      };
      const saveCompactionState = vi.fn<
        NonNullable<TanStackExecutionPersistence['saveCompactionState']>
      >(async () => undefined);

      const backend = new TanStackExecutionBackend({
        resolveModel: vi.fn(async () => ({
          adapter,
          kind: 'custom' as const,
          modelId: 'fixture-model',
          connectionId: 'connection',
          connectionName: 'Owned',
          upstreamModelId: 'fixture',
          label: 'Fixture',
          contextWindow: 128_000,
          capabilities: { tools: true, vision: false, reasoning: false },
          included: false,
        })),
        openPersistence: vi.fn(
          async (input: ExecutionRequest): Promise<TanStackExecutionPersistence> => {
            await f.persistence.stores.runs.createOrResume({
              runId: input.runId,
              threadId: input.threadId,
              startedAt: Date.now(),
            });
            return {
              persistence: f.persistence,
              reserve: vi.fn(async () => undefined),
              withdraw: vi.fn(async () => undefined),
              assertLive: vi.fn(async () => undefined),
              boundary: async (_next, op) => op(),
              progress: async () => undefined,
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
              readCompactionState: () => null,
              saveCompactionState,
            };
          },
        ),
        loadAttachments: vi.fn(async () => new Map()),
        logger: { warn: vi.fn() },
      });

      const filler = Array.from({ length: 200 }, (_, i) => `word${String(i)}`).join(' ');
      await f.persistence.stores.messages.saveThread(f.threadId, [
        { id: 'u1', role: 'user', content: `Deploy with ${SECRET}. ${filler}` },
      ]);

      const outcome = await backend.execute(
        {
          model: { userId: 'owner', modelRef: 'fixture-model' },
          botId: 'owned-bot',
          threadId: f.threadId,
          runId: 'run-mask',
          triggerMessageId: 'u1',
          tools: f.resolved.toolSet,
          policy: f.policy,
          instructions: { botPrompt: 'Be helpful.' },
        },
        {
          appendEvent: vi.fn(async () => undefined),
          checkpoint: vi.fn(async () => undefined),
          releaseForApproval: vi.fn(async () => undefined),
          persistUsage: vi.fn(async () => undefined),
          status: vi.fn(async () => undefined),
        },
      );

      expect(outcome.status).toBe('completed');
      expect(saveCompactionState).toHaveBeenCalledTimes(1);
      const saved: readonly ModelMessage[] = saveCompactionState.mock.calls[0]?.[0].compacted ?? [];
      const stored = JSON.stringify(saved);
      expect(stored).toContain('Deploy with');
      expect(stored).not.toContain(SECRET);
      expect(stored).toContain('sk-p••••');
    } finally {
      for (const [key, value] of [
        ['AGENT_PRIVACY_MASK_SECRETS', previous.mask],
        ['AGENT_CONTEXT_TRIM_TOKENS', previous.trim],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
