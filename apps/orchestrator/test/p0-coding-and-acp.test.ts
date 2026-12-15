import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_REVIEW_RULES } from '@crewaid/shared';

import { BuiltInCodingRunner } from '../src/agent/execution/builtin-coding-runner.js';
import { codeTaskTool } from '../src/agent/code-task-tool.js';
import type { ToolContext } from '../src/agent/tool-registry.js';
import { ConnectorWsHost } from '../src/connectors/connector-ws.host.js';
import {
  MockLanguageModelV4,
  resolvedTextModelOf,
  simulateReadableStream,
} from './model-resolution-fake.js';

describe('P0 Commit 7: BuiltInCodingRunner process_start policy, code_task token accounting, and ConnectorWsHost zero-timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('BuiltInCodingRunner process_start policy', () => {
    it('allows benign process_start commands under DEFAULT_AUTO_REVIEW_RULES while blocking destructive ones', async () => {
      const startedCommands: string[] = [];
      let stepIndex = 0;
      const model = new MockLanguageModelV4({
        doStream: () => {
          const idx = stepIndex++;
          if (idx === 0) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallId: 'tc-1',
                    toolName: 'process_start',
                    input: JSON.stringify({ command: 'pnpm dev' }),
                  },
                  {
                    type: 'tool-call',
                    toolCallId: 'tc-2',
                    toolName: 'process_start',
                    input: JSON.stringify({ command: 'rm -rf /home/bot/work' }),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { inputTokens: 100, outputTokens: 20 },
                  },
                ],
              }),
            };
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'tc-3',
                  toolName: 'finish_task',
                  input: JSON.stringify({ summary: 'Done', tests: { status: 'not_run' } }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 100, outputTokens: 20 },
                },
              ],
            }),
          };
        },
      });

      const runner = new BuiltInCodingRunner({
        resolveModel: async () => resolvedTextModelOf(model),
        policyState: {
          read: async () => ({
            snapshot: {
              mode: 'AUTO',
              rules: DEFAULT_AUTO_REVIEW_RULES,
              grantRevision: '0'.repeat(64),
              grantValid: true,
              seat: null,
              resourceRevision: null,
            },
          }),
        } as never,
        machines: {
          ensureSeatFor: async () => ({
            display: ':10',
            widthPx: 1280,
            heightPx: 720,
            rfbPort: 5901,
            cdpPort: 9301,
          }),
        },
        processes: {
          start: async (input) => {
            startedCommands.push(input.command);
            return {
              id: 'proc_1',
              label: input.label ?? 'dev-server',
              command: input.command,
              cwd: input.cwd,
              logPath: '/tmp/proc_1.log',
              pid: 1234,
              startedAt: Date.now(),
              running: true,
              exitCode: null,
            };
          },
          output: async () => ({ running: true, exitCode: null, output: '' }),
          stop: async () => ({ stopped: true, running: false, exitCode: 0 }),
        },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      });

      const result = await runner.run(
        { goal: 'Start dev server', cwd: '/home/bot/agents/b1' },
        {
          sessionId: 's1',
          userId: 'u1',
          botId: 'b1',
          groupId: null,
          parentModelRef: 'fake',
          codingModelRef: null,
          maxSteps: 5,
          maxDurationMs: 30_000,
          maxTokens: 0,
          language: null,
          session: async () =>
            ({
              run: async () => ({ exitCode: 0, stdout: '1700000000', stderr: '' }),
              readTextFile: async () => null,
              writeTextFile: async () => undefined,
            }) as never,
        },
      );

      expect(startedCommands).toEqual(['pnpm dev']);
      expect(result.blockedActions).toHaveLength(1);
      expect(result.blockedActions[0]?.toolName).toBe('process_start');
      expect(result.blockedActions[0]?.reason).toBe('APPROVAL_REQUIRED');
    });
  });

  describe('code_task parent turn token accounting', () => {
    it('reports delegated coding token usage to context.reportDelegatedUsage', async () => {
      const reported: Array<{
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens?: number;
        cacheCreationTokens?: number;
      }> = [];

      const registered = codeTaskTool({
        runner: {
          id: 'builtin',
          kind: 'builtin',
          run: async () => ({
            status: 'completed',
            runnerKind: 'builtin',
            runnerId: 'builtin',
            sessionId: 's1',
            summary: 'Fixed bug',
            filesChanged: ['src/app.ts'],
            tests: { status: 'passed', command: 'pnpm test' },
            commandsRun: [],
            blockedActions: [],
            steps: 3,
            durationMs: 2_000,
            usage: {
              modelKey: 'anthropic:claude-sonnet-4',
              modelLabel: 'Claude Sonnet 4',
              inputTokens: 12_500,
              outputTokens: 1_800,
              cachedInputTokens: 4_000,
              cacheCreationTokens: 500,
              calls: 3,
            },
          }),
        },
      });

      const built = registered.build({
        userId: 'u1',
        botId: 'b1',
        groupId: null,
        session: async () => ({}) as never,
        reportDelegatedUsage: (usage) => {
          reported.push(usage);
        },
      } as unknown as ToolContext) as unknown as {
        execute: (args: unknown, opts: unknown) => Promise<string>;
      };

      const output = await built.execute({ goal: 'Fix bug' }, { toolCallId: 'tc_1' });
      expect(output).toContain('code_task · completed');
      expect(reported).toEqual([
        {
          modelKey: 'anthropic:claude-sonnet-4',
          separatelyBilled: false,
          inputTokens: 12_500,
          outputTokens: 1_800,
          cachedInputTokens: 4_000,
          cacheCreationTokens: 500,
        },
      ]);
    });
  });

  describe('ConnectorWsHost zero maxDurationMs unlimited behavior', () => {
    it('does not arm a 30s kill deadline timer when maxDurationMs is 0 (unlimited)', async () => {
      vi.useFakeTimers();
      const sent: string[] = [];
      const host = new ConnectorWsHost(
        { notifyBusy: vi.fn(), attachHost: vi.fn() } as never,
        { warn: vi.fn(), info: vi.fn() } as never,
      );

      // Register a connected fake socket on the host.
      (
        host as unknown as {
          connections: Map<string, unknown>;
        }
      ).connections.set('conn_1', {
        connectorId: 'conn_1',
        userId: 'u1',
        reportMode: 'summary',
        socket: {
          readyState: 1,
          send: (raw: string) => {
            sent.push(raw);
          },
          close: vi.fn(),
        },
        heartbeatTimer: setInterval(() => undefined, 60_000),
        superseded: false,
      });

      let settled = false;
      const promise = host
        .dispatchTask({
          connectorId: 'conn_1',
          userId: 'u1',
          sessionId: 'sess_unlimited',
          payloadHash: 'hash_1',
          botId: 'b1',
          botName: 'Coder',
          relativeCwd: '.',
          harness: 'claude_code',
          prompt: 'Long refactor',
          maxDurationMs: 0,
        })
        .then((res) => {
          settled = true;
          return res;
        });

      // Advance well past 30s (e.g. 120s); task must NOT be timed out!
      await vi.advanceTimersByTimeAsync(120_000);
      expect(settled).toBe(false);
      expect(sent.filter((frame) => frame.includes('"task.cancel"'))).toHaveLength(0);

      // Clean up host onModuleDestroy so promise settles.
      host.onModuleDestroy();
      await promise;
      expect(settled).toBe(true);
    });
  });
});
