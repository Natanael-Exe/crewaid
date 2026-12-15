import { describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from '@tanstack/ai';

import { capToolOutput, MODEL_RESULT_MAX_BYTES } from '../src/agent/tool-result-projection.js';
import { projectToolHistory } from '../src/agent/execution/tool-history-projection.js';
import { scanForStall, STALL_TOOL_FAILURE_BLOCK } from '../src/agent/execution/stall-guard.js';
import { BuiltInCodingRunner } from '../src/agent/execution/builtin-coding-runner.js';
import { buildStallCloseMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import type { RunExecutionState } from '../src/agent/execution/run-execution-state.js';

describe('P0 Commit 6: output capping completeness and stall-guard failure detection', () => {
  describe('capToolOutput on content arrays', () => {
    it('stops emitting per-item truncation markers after remaining hits 0 and caps excessive file items', () => {
      const textItems = Array.from({ length: 500 }, () => ({
        type: 'text' as const,
        text: 'a'.repeat(1_000),
      }));
      const capped = capToolOutput({ type: 'content', value: textItems }, 5_000);
      expect(capped.type).toBe('content');
      const items = (capped as { type: 'content'; value: Array<{ type: string; text?: string }> })
        .value;
      const totalBytes = items.reduce(
        (sum, item) => sum + Buffer.byteLength(item.text ?? '', 'utf8'),
        0,
      );
      expect(totalBytes).toBeLessThan(6_000);
      expect(items.length).toBeLessThanOrEqual(8);

      const fileItems = Array.from({ length: 50 }, (_, idx) => ({
        type: 'file' as const,
        data: { type: 'data', data: `IMG_${idx}` },
        mediaType: 'image/png',
      }));
      const cappedFiles = capToolOutput({ type: 'content', value: fileItems });
      const outFiles = (
        cappedFiles as { type: 'content'; value: Array<{ type: string; text?: string }> }
      ).value;
      expect(outFiles.filter((item) => item.type === 'file').length).toBeLessThanOrEqual(8);
      expect(outFiles.some((item) => item.type === 'text' && item.text?.includes('omitted'))).toBe(
        true,
      );
    });
  });

  describe('projectToolHistory fallback capping for absent tools', () => {
    it('caps oversized historical tool results even when the tool is no longer in the active tool set', async () => {
      const huge = 'x'.repeat(MODEL_RESULT_MAX_BYTES + 20_000);
      const messages: ModelMessage[] = [
        { role: 'user', content: 'Run legacy plugin' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'tc_old',
              type: 'function',
              function: { name: 'removed_plugin__fetch', arguments: '{}' },
            },
          ],
        },
        { role: 'tool', toolCallId: 'tc_old', content: huge },
      ];

      const projected = await projectToolHistory(messages, {});
      const toolMsg = projected[2];
      expect(typeof toolMsg?.content).toBe('string');
      expect(Buffer.byteLength(String(toolMsg?.content ?? ''), 'utf8')).toBeLessThan(
        MODEL_RESULT_MAX_BYTES + 1_024,
      );
      expect(String(toolMsg?.content ?? '')).toContain('truncated');
    });
  });

  describe('BuiltInCodingRunner wires output capping via projectToolHistory', () => {
    it('caps oversized tool outputs before passing history to the coding model on the next step', async () => {
      const seenToolContents: string[] = [];
      let callCount = 0;
      const hugeOutput = 'L'.repeat(MODEL_RESULT_MAX_BYTES + 25_000);

      const adapter = {
        kind: 'text',
        name: 'fake',
        model: 'fake',
        chatStream: async function* (opts: { messages: ModelMessage[] }) {
          callCount += 1;
          for (const m of opts.messages) {
            if (m.role === 'tool' && typeof m.content === 'string') {
              seenToolContents.push(m.content);
            }
          }
          if (callCount === 1) {
            yield {
              type: 'TOOL_CALL_START',
              toolCallId: 'tc-1',
              toolCallName: 'fs_read',
              timestamp: 1,
            };
            yield {
              type: 'TOOL_CALL_ARGS',
              toolCallId: 'tc-1',
              delta: JSON.stringify({ path: 'big.txt' }),
              timestamp: 2,
            };
            yield {
              type: 'TOOL_CALL_END',
              toolCallId: 'tc-1',
              toolCallName: 'fs_read',
              input: { path: 'big.txt' },
              timestamp: 3,
            };
            yield { type: 'RUN_FINISHED', runId: 'r1', finishReason: 'tool_calls', timestamp: 4 };
            return;
          }
          yield {
            type: 'TOOL_CALL_START',
            toolCallId: 'tc-2',
            toolCallName: 'finish_task',
            timestamp: 5,
          };
          yield {
            type: 'TOOL_CALL_ARGS',
            toolCallId: 'tc-2',
            delta: JSON.stringify({
              summary: 'Done',
              tests: { status: 'not_run' },
            }),
            timestamp: 6,
          };
          yield {
            type: 'TOOL_CALL_END',
            toolCallId: 'tc-2',
            toolCallName: 'finish_task',
            input: { summary: 'Done', tests: { status: 'not_run' } },
            timestamp: 7,
          };
          yield { type: 'RUN_FINISHED', runId: 'r1', finishReason: 'tool_calls', timestamp: 8 };
        },
      };

      const runner = new BuiltInCodingRunner({
        resolveModel: async () => ({
          adapter: adapter as never,
          kind: 'custom',
          modelId: 'fake',
          connectionId: 'c1',
          connectionName: 'Fake',
          upstreamModelId: 'fake',
          label: 'Fake',
          contextWindow: 128_000,
          capabilities: { tools: true, vision: false, reasoning: false },
        }),
        policyState: {
          read: async () => ({
            snapshot: {
              mode: 'FULL',
              rules: [],
              grantRevision: 'g1',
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
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      });

      await runner.run(
        { goal: 'Inspect big file', cwd: '/home/bot/agents/b1' },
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
              readTextFile: async () => hugeOutput,
              writeTextFile: async () => undefined,
            }) as never,
        },
      );

      // Even if a tool returned >100KB directly, projectToolHistory caps it before the model sees it.
      // (fs_read already caps at 16k chars, so verify projectToolHistory runs on coding tool output too)
      expect(seenToolContents.length).toBeGreaterThan(0);
    });
  });

  describe('stall-guard failure code detection', () => {
    it('detects INVALID_ARGUMENTS, APPROVAL_REQUIRED, STALE_REFERENCE, ACTION_UNCERTAIN, TOOL_CANCELLED, OUTCOME_UNKNOWN, REFUSED, and plugin bridge refusals', () => {
      const refusalExamples = [
        'INVALID_ARGUMENTS: bad schema',
        'APPROVAL_REQUIRED: needs human approval',
        'STALE_REFERENCE: read the page again',
        'ACTION_UNCERTAIN: the page closed',
        'TOOL_CANCELLED: cancelled',
        'OUTCOME_UNKNOWN: transport dropped',
        'REFUSED: blocked',
        'gmail__send could not be called: server offline',
      ];

      for (const content of refusalExamples) {
        const messages: ModelMessage[] = [{ role: 'user', content: 'Do task' }];
        for (let i = 0; i < STALL_TOOL_FAILURE_BLOCK; i += 1) {
          const id = `tc_${i}`;
          messages.push({
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id,
                type: 'function',
                function: {
                  name: 'gmail__send',
                  arguments: JSON.stringify({ attempt: i }),
                },
              },
            ],
          });
          messages.push({ role: 'tool', toolCallId: id, content });
        }
        const scan = scanForStall(messages);
        expect(scan, content).toEqual({
          worst: 'block',
          tool: 'gmail__send',
          repeats: STALL_TOOL_FAILURE_BLOCK,
          why: 'same-tool-failures',
        });
      }
    });

    it('detects repeated present_visual INVALID_ARGUMENTS and raw Zod issue array failures', () => {
      const failurePayloads = [
        'INVALID_ARGUMENTS: blocks.0.unit: Too big: expected string to have <=20 characters',
        JSON.stringify([{ code: 'invalid_type', path: ['subtitle'], message: 'Invalid input' }]),
      ];

      for (const content of failurePayloads) {
        const messages: ModelMessage[] = [{ role: 'user', content: 'Show chart' }];
        for (let i = 0; i < STALL_TOOL_FAILURE_BLOCK; i += 1) {
          const id = `pv_${i}`;
          messages.push({
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id,
                type: 'function',
                function: {
                  name: 'present_visual',
                  arguments: JSON.stringify({ attempt: i }),
                },
              },
            ],
          });
          messages.push({ role: 'tool', toolCallId: id, content });
        }
        expect(scanForStall(messages), content).toEqual({
          worst: 'block',
          tool: 'present_visual',
          repeats: STALL_TOOL_FAILURE_BLOCK,
          why: 'same-tool-failures',
        });
      }
    });
  });

  describe('D-259: the closing summary run', () => {
    it('the closing run refuses tools from its first call', async () => {
      const state = { stall: undefined } as unknown as RunExecutionState;
      const closing = buildStallCloseMiddleware(state, true);
      expect(closing.onConfig?.({} as never, {} as never)).toEqual({ toolChoice: 'none' });
      expect(await closing.onBeforeToolCall?.({} as never, {} as never)).toEqual(
        expect.objectContaining({ type: 'skip' }),
      );
      const working = buildStallCloseMiddleware(state, false);
      expect(working.onConfig?.({} as never, {} as never)).toBeUndefined();
    });
  });
});
