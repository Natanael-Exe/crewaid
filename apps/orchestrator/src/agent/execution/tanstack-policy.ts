import { z } from 'zod';
import {
  DISCOVERY_TOOL_NAME,
  type ChatMiddleware,
  type GenericInterruptResolution,
  type ModelMessage,
} from '@tanstack/ai';
import { JsonSchema, ToolApprovalRequestSchema, type Json } from '@crewaid/shared';
import type { PendingToolApproval, TurnApprovalPolicy } from '../tool-approval.js';
import type { PolicyPrompt } from '../policy/runtime.js';
import { formatZodIssues, parseToolInput, type ToolSet } from '../tool-contract.js';
import type { PrivacyVault } from './privacy-vault.js';
import { toolApproval } from './tool-approval-interrupt.js';

export type AuthorizedToolResolution =
  | { readonly toolCallId: string; readonly approved: true; readonly dispatchArgs: Json }
  | { readonly toolCallId: string; readonly approved: false; readonly reason: string };
export type ToolResumeAuthorizer = (input: {
  readonly runId: string;
  readonly parentRunId: string | undefined;
  readonly threadId: string;
  readonly resolutions: ReadonlyArray<GenericInterruptResolution<typeof toolApproval>>;
}) => Promise<ReadonlyArray<AuthorizedToolResolution>>;

type PreparedCall = { args: Json } | { reason: string };

/**
 * Names already returned by a completed lazy-discovery result in history.
 *
 * `@tanstack/ai` snapshots `ctx.toolNames` before `LazyToolManager.rescan()`
 * restores discovered lazy tools on resume or recovery; consulting completed
 * discovery outputs keeps pending sibling/recovered calls allowed without
 * permitting same-batch calls before discovery has produced a result.
 */
function discoveredToolNames(messages: readonly ModelMessage[]): Set<string> {
  const discoveryCallIds = new Set<string>();
  const discovered = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        if (call.function.name === DISCOVERY_TOOL_NAME) discoveryCallIds.add(call.id);
      }
      continue;
    }
    if (
      message.role !== 'tool' ||
      message.toolCallId === undefined ||
      !discoveryCallIds.has(message.toolCallId) ||
      typeof message.content !== 'string'
    ) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(message.content);
      if (typeof parsed !== 'object' || parsed === null || !('tools' in parsed)) continue;
      const tools = (parsed as { readonly tools?: unknown }).tools;
      if (!Array.isArray(tools)) continue;
      for (const item of tools) {
        if (typeof item === 'object' && item !== null && 'name' in item) {
          const name = (item as { readonly name?: unknown }).name;
          if (typeof name === 'string' && name !== '') discovered.add(name);
        }
      }
    } catch {
      /* Ignore malformed historical discovery outputs. */
    }
  }
  return discovered;
}

/** Per-call assessment and interrupt framing. Owned resume validation is mandatory. */
export function tanstackPolicy(deps: {
  readonly botId: string;
  readonly tools: ToolSet;
  readonly refusingTools?: () => boolean;
  readonly policy: Pick<TurnApprovalPolicy, 'decide'> & {
    readonly prompt: (pending: PendingToolApproval) => PolicyPrompt;
    readonly restore: () => Promise<void>;
  };
  readonly authorizeResume: ToolResumeAuthorizer;
  /** Resolves privacy vault tokens back to real values before validation, approval, and dispatch. */
  readonly vault?: PrivacyVault;
  /** Tool names that must never receive unmasked SECRET/OTP/CARD/SSN values. */
  readonly secretMaskedTools?: ReadonlySet<string>;
}): ChatMiddleware<unknown, typeof toolApproval> {
  const prepared = new Map<string, PreparedCall>();
  return {
    name: 'crewaid-tool-policy',
    async onInterruptBoundary(ctx) {
      if (ctx.phase !== 'beforeTools' || deps.refusingTools?.()) return;
      const assistant = [...ctx.messages].reverse().find((message) => message.role === 'assistant');
      const completed = new Set(
        ctx.messages
          .filter((message) => message.role === 'tool')
          .map((message) => message.toolCallId),
      );
      // The SDK rejects unloaded calls before dispatch. In mixed batches the
      // full assistant message still includes them, so never ask for approval.
      const sent =
        ctx.toolNames === undefined
          ? undefined
          : new Set([...ctx.toolNames, ...discoveredToolNames(ctx.messages)]);
      const interrupts = [];
      const calls = assistant?.toolCalls ?? [];
      // Calls in one model step can execute independently. A legacy
      // forget + remember pair must never erase the original on a failed save.
      const savingMemory = calls.some((call) => call.function.name === 'remember');
      for (const call of calls) {
        if (completed.has(call.id) || prepared.has(call.id)) continue;
        if (
          call.function.name !== DISCOVERY_TOOL_NAME &&
          sent !== undefined &&
          !sent.has(call.function.name)
        ) {
          prepared.set(call.id, { reason: 'POLICY_DENIED: this tool is not offered.' });
          continue;
        }
        if (savingMemory && call.function.name === 'forget') {
          prepared.set(call.id, {
            reason:
              'forget refused: no removal was made alongside remember. For corrections use remember with replaces. For an independent removal, call forget separately.',
          });
          continue;
        }
        try {
          let rawInput: unknown;
          try {
            rawInput = JSON.parse(call.function.arguments);
          } catch (error) {
            const detail = error instanceof Error ? error.message : 'invalid JSON';
            throw new Error(`INVALID_ARGUMENTS: malformed JSON arguments (${detail}).`, {
              cause: error,
            });
          }
          if (call.function.name === DISCOVERY_TOOL_NAME) {
            // Search only reads the authorized catalogue. Never resolve secrets into a query.
            prepared.set(call.id, { args: JsonSchema.parse(rawInput) });
            continue;
          }
          const definition = deps.tools[call.function.name];
          if (definition === undefined || !Object.hasOwn(deps.tools, call.function.name))
            throw new Error('POLICY_DENIED: this tool is not offered.');
          const maskSecrets = deps.secretMaskedTools?.has(call.function.name) === true;
          const resolvedInput =
            deps.vault === undefined
              ? rawInput
              : deps.vault.resolveValue(rawInput, maskSecrets ? { maskSecrets: true } : undefined);
          let args: Json;
          try {
            args = JsonSchema.parse(await parseToolInput(definition.inputSchema, resolvedInput));
          } catch (error) {
            if (error instanceof z.ZodError) {
              throw new Error(`INVALID_ARGUMENTS: ${formatZodIssues(error)}`, { cause: error });
            }
            throw error;
          }
          const decision = await deps.policy.decide({
            toolCall: { toolCallId: call.id, toolName: call.function.name, input: args },
          });
          if (typeof decision === 'object') {
            prepared.set(call.id, { reason: decision.reason });
            continue;
          }
          prepared.set(call.id, { args });
          if (decision !== 'user-approval') continue;
          const prompt = deps.policy.prompt({
            approvalId: call.id,
            toolCallId: call.id,
            toolName: call.function.name,
            args,
          });
          const payload = ToolApprovalRequestSchema.parse({
            proposalId: prompt.toolCallId,
            toolCallId: call.id,
            botId: deps.botId,
            runId: ctx.runId,
            definitionName: call.function.name,
            toolName: prompt.toolName,
            args: prompt.args,
            binding: prompt.binding,
          });
          // A prepared ASK call remains non-executable until the owned authorizer answers it.
          prepared.set(call.id, { reason: 'APPROVAL_REQUIRED: no action was dispatched.' });
          interrupts.push(
            toolApproval.interrupt({
              key: payload.proposalId,
              reason: 'policy',
              message: `Allow ${payload.toolName}?`,
              payload,
            }),
          );
        } catch (error) {
          prepared.set(call.id, {
            reason:
              error instanceof Error
                ? error.message
                : 'POLICY_UNAVAILABLE: no action was dispatched.',
          });
        }
      }
      return interrupts.length === 0 ? undefined : { interrupts };
    },
    async onInterruptResolution(ctx, resolutions) {
      const authorized = await deps.authorizeResume({
        runId: ctx.runId,
        parentRunId: ctx.parentRunId,
        threadId: ctx.threadId,
        resolutions: resolutions.for(toolApproval),
      });
      // A resumed run is a new policy runtime: the dispatch port can only run
      // what it rebuilds from durable rows, never what this process remembers.
      await deps.policy.restore();
      for (const answer of authorized)
        prepared.set(
          answer.toolCallId,
          answer.approved ? { args: answer.dispatchArgs } : { reason: answer.reason },
        );
      return { toolResume: 'continue' };
    },
    onBeforeToolCall(ctx, hook) {
      if (ctx.signal?.aborted)
        return { type: 'skip', result: 'TOOL_CANCELLED: no action was dispatched.' };
      const call = prepared.get(hook.toolCallId);
      if (call === undefined)
        return { type: 'skip', result: 'POLICY_UNAVAILABLE: this call has no owned assessment.' };
      if ('reason' in call) return { type: 'skip', result: call.reason };
      return { type: 'transformArgs', args: call.args };
    },
  };
}
