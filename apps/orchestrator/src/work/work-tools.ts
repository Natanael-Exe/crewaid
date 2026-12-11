import { tool } from '../agent/tool-contract.js';
import { extractWorkspacePaths, NativeToolInputs } from '@crewaid/shared';

import { CONTAINED_BUILTIN, OBSERVING_BUILTIN } from '../agent/tool-registry.js';
import { createTurnFileTracker, isReviewOrDone } from '../agent/turn-file-tracker.js';
import { resolveAttachmentPath } from '../agent/workspace-attachment-file.js';
import type { WorkspaceFileCaptureService } from './workspace-file-capture.service.js';
import type { RegisteredTool, ToolContext } from '../agent/tool-registry.js';
import {
  refusalText,
  type GoalListInput,
  type GoalUpdateInput,
  type ProjectListInput,
  type TaskCreateInput,
  type TaskListInput,
  type TaskUpdateInput,
  type WorkToolsService,
} from './work-tools.service.js';

/**
 * The Work tools: list, read, create and update the user's tasks, list and
 * create projects, and list, read and update goals. The reads are observing
 * and the writes `contained`, so the shipped rules run them without asking —
 * they read and write records, and none of them starts anything.
 *
 * Why the definitions are this short
 *
 * They are sent with every step of every turn of every bot, whether or not
 * that bot ever touches a task, so PRD-WORK §8 caps all of them together
 * (860 estimated tokens with file publishing), which `m10-work-tools.test.ts` measures.
 * The tool guidance follows §6.1: these are the user's tasks, use them when asked or when your
 * work came from one, suggest a split before making one, and a note on a
 * status change helps whoever reads the task later.
 */

type Port = Pick<
  WorkToolsService,
  | 'actor'
  | 'list'
  | 'read'
  | 'create'
  | 'update'
  | 'createProject'
  | 'listProjects'
  | 'listGoals'
  | 'readGoal'
  | 'updateGoal'
>;

function contained(name: string, build: RegisteredTool['build']): RegisteredTool {
  return { name, behavior: CONTAINED_BUILTIN, build };
}

/** A Work tool that only reads the record: "Ask for approval" never asks about it. */
function observing(name: string, build: RegisteredTool['build']): RegisteredTool {
  return { name, behavior: OBSERVING_BUILTIN, build };
}

async function answer(run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (error) {
    return refusalText(error);
  }
}

export function workTools(
  port: Port,
  capture?: Pick<WorkspaceFileCaptureService, 'captureExplicit' | 'captureImplicit'>,
): RegisteredTool[] {
  // The message a change is logged against is this call's own host —
  // the reply being composed, or the call's tool result row.
  const actor = async (context: ToolContext, toolCallId: string) =>
    port.actor(context.userId, context.botId, await context.attachmentHost(toolCallId));
  return [
    observing('task_list', (context) =>
      tool({
        description:
          "The user's tasks, default your open ones. assignee: me/any/none/a bot. " +
          'status: one/open/any. Dates YYYY-MM-DD.',
        inputSchema: NativeToolInputs.task_list,
        execute: (input: TaskListInput) =>
          answer(() => port.list(context.userId, context.botId, input)),
      }),
    ),
    observing('task_read', (context) =>
      tool({
        description: 'A task in full.',
        inputSchema: NativeToolInputs.task_read,
        execute: ({ taskId }: { taskId: string }) =>
          answer(() => port.read(context.userId, taskId)),
      }),
    ),
    contained('task_create', (context) =>
      tool({
        description:
          "Add a task to the user's To do; starts nothing. Only when asked; suggest big " +
          "splits first. repeat: 'cron zone'.",
        inputSchema: NativeToolInputs.task_create,
        execute: (input: TaskCreateInput, options) =>
          answer(async () =>
            port.create(context.userId, await actor(context, options.toolCallId), input),
          ),
      }),
    ),
    contained('task_update', (context) =>
      tool({
        description:
          'Update a task; pass files only for finished user deliverables, add a note on status change. repeat: null stops it.',
        inputSchema: NativeToolInputs.task_update,
        execute: (input: TaskUpdateInput, options) =>
          answer(async () => {
            const host = await context.attachmentHost(options.toolCallId);
            const updated = await port.update(
              context.userId,
              await port.actor(context.userId, context.botId, host),
              input,
            );
            if (isReviewOrDone(input.status)) context.fileTracker?.recordTouchedTask(input.taskId);
            const files = input.files ?? [];
            const cited = extractWorkspacePaths(input.note ?? '');
            if (capture === undefined || (files.length === 0 && cited.length === 0)) return updated;

            const tracker = context.fileTracker ?? createTurnFileTracker();
            const request = {
              userId: context.userId,
              botId: context.botId,
              groupId: context.groupId,
              workingDirectory: context.workingDirectory,
              session: context.session,
              messageId: () => Promise.resolve(host),
              filing: {
                triggerMessageId: context.trigger.id,
                taskId: input.taskId,
                publisherBotId: context.publisherBotId,
              },
              toolCallId: context.announceToolCallId ?? options.toolCallId,
              tracker,
              signal: options.abortSignal,
            };
            const explicit = new Set(
              files.map((path) => {
                const verdict = resolveAttachmentPath(context, path);
                return verdict.ok ? verdict.path : path;
              }),
            );
            const candidates = cited
              .filter((path) => !explicit.has(path))
              .map((path) => ({ path, mode: 'cited' as const }));
            const outcomes = await capture.captureExplicit({ ...request, paths: files });
            if (candidates.length > 0) {
              const implicit = await capture
                .captureImplicit({
                  ...request,
                  candidates,
                  computerWasRequested: context.computerWasRequested ?? (() => false),
                  allowWakeIfUnfiled: true,
                })
                .catch(() => []);
              outcomes.push(...implicit);
            }
            return [
              updated,
              ...outcomes.map((file) => {
                if ('error' in file) return `Could not attach ${file.path}: ${file.error}`;
                const filed =
                  file.deliverableId === null ? '' : ` (deliverableId=${file.deliverableId})`;
                return `Attached ${file.filename}${filed}`;
              }),
            ].join('\n');
          }),
      }),
    ),
    observing('project_list', (context) =>
      tool({
        description: "List the user's projects.",
        inputSchema: NativeToolInputs.project_list,
        execute: (input: ProjectListInput) =>
          answer(() => port.listProjects(context.userId, input)),
      }),
    ),
    contained('project_create', (context) =>
      tool({
        description: 'New project, optionally with a goal.',
        inputSchema: NativeToolInputs.project_create,
        execute: (input: { name: string; goal?: string | undefined }) =>
          answer(() => port.createProject(context.userId, input)),
      }),
    ),
    observing('goal_list', (context) =>
      tool({
        description: "List the user's goals.",
        inputSchema: NativeToolInputs.goal_list,
        execute: (input: GoalListInput) => answer(() => port.listGoals(context.userId, input)),
      }),
    ),
    observing('goal_read', (context) =>
      tool({
        description: 'A goal in full.',
        inputSchema: NativeToolInputs.goal_read,
        execute: ({ goalId }: { goalId: string }) =>
          answer(() => port.readGoal(context.userId, goalId)),
      }),
    ),
    contained('goal_update', (context) =>
      tool({
        description: 'Update a goal.',
        inputSchema: NativeToolInputs.goal_update,
        execute: (input: GoalUpdateInput) => answer(() => port.updateGoal(context.userId, input)),
      }),
    ),
  ];
}
