import { NativeToolInputs, type Json } from '@crewaid/shared';
import { tool } from '../agent/tool-contract.js';
import {
  CONTAINED_BUILTIN,
  type RegisteredTool,
  type ToolContext,
} from '../agent/tool-registry.js';
import type { DelegateTaskInput, DelegateTaskResult } from './delegate-task.service.js';

export interface DelegateTaskPort {
  run(
    context: ToolContext,
    input: DelegateTaskInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DelegateTaskResult>;
}

/**
 * `delegate_task` — synchronous parallel specialist delegation (D-250).
 *
 * Unlike `send_message` (which posts into the teammate's user-facing chat and
 * returns asynchronously), `delegate_task` runs the specialist in an isolated
 * sub-context and returns a compact structured handoff inside this same turn.
 * Calling `delegate_task` multiple times in one step fans out in parallel.
 */
export function delegateTaskTool(deps: { readonly service: DelegateTaskPort }): RegisteredTool {
  return {
    name: 'delegate_task',
    behavior: CONTAINED_BUILTIN,
    build: (context: ToolContext) =>
      tool({
        description:
          'Delegate a bounded subtask to a specialist teammate and get back a structured ' +
          'handoff summary in this same turn without spamming their user chat. ' +
          'Call delegate_task multiple times in one step to run different specialists in parallel; ' +
          'each specialist takes one task at a time. ' +
          'Use send_message instead when the teammate should own an ongoing conversation or await human approval.',
        inputSchema: NativeToolInputs.delegate_task,
        execute: async (
          input: {
            botId: string;
            goal: string;
            inputs?: Record<string, Json> | undefined;
            outputFormat?: string | undefined;
            maxSteps?: number | undefined;
          },
          options,
        ) => {
          try {
            const result = await deps.service.run(context, input, {
              ...(options.abortSignal === undefined ? {} : { signal: options.abortSignal }),
            });
            if (!result.ok) {
              return `delegate_task refused: ${result.reason}`;
            }
            return JSON.stringify(result.handoff);
          } catch (error: unknown) {
            const detail = error instanceof Error ? error.message : String(error);
            return `delegate_task failed: ${detail}`;
          }
        },
      }),
  };
}
