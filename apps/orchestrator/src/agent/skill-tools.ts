import { posix } from 'node:path';
import { tool } from './tool-contract.js';
import { NativeToolInputs } from '@crewaid/shared';

import { ATTACHMENT_MAX_BYTES } from '@crewaid/shared';

import { SEAT_BUILTIN, CONTAINED_BUILTIN } from './tool-registry.js';
import type { RegisteredTool, ToolContext } from './tool-registry.js';
import { filingIds, type DeliverableFiling } from '../work/file-deliverable.js';
import { MIME_BY_EXTENSION } from './agent-attachment.service.js';
import { resolveAttachmentPath, statWorkspaceAttachment } from './workspace-attachment-file.js';

/**
 * `run_skill` and `attach_file`.
 *
 * `send_message` was here too, as a stub. M7-BE-01 made it real and moved it
 * to `interbot/send-message.tool.ts`, which is where its delivery queue lives
 * — the same rule that put these two here rather than in `BotsModule`: a tool
 * group registers itself from wherever its dependencies already are.
 *
 * ONE `run_skill`, NOT ONE TOOL PER SKILL
 *
 * §6/M5 spells it `run_skill(name, params)`, and that spelling settles a
 * question M5-BE-03 left open. A registry keyed on tool name, holding one
 * entry per skill, would put every bot's skills in every bot's tool set —
 * `Skill.botId` is per-bot, so that leaks a private skill sideways. One
 * built-in whose ARGUMENT is the name moves the reachability question to
 * where it can be answered correctly: a scoped query, per call, against the
 * calling bot.
 *
 * Failures are results
 *
 * Same rule the browser tools follow, and the words: a denial "returns a
 * tool result the model can react to, not an exception". A DRAFT skill, a
 * name that is not there, a script that threw — the model can choose
 * differently when told, and cannot when the turn dies.
 *
 * The outcome is data (D-252)
 *
 * `{ status, result, logs, error }`: the script's return value is the point
 * of running most skills (the total it read, the rows it scraped), and a
 * prose summary that dropped it made the run's answer unreachable. The failed
 * half keeps the error and the logs together, because that pair is what
 * `revise_skill` repairs a skill from.
 */

/** What one run came to, as the model reads it. */
export interface SkillRunOutcome {
  readonly status: string;
  /** The script's return value as JSON carried it; null for a run that failed. */
  readonly result: unknown;
  readonly logs: string | null;
  readonly error: string | null;
}

export interface SkillRunPort {
  runForBot(
    userId: string,
    botId: string,
    name: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    permit?: (revision: string, params: unknown) => Promise<void>,
  ): Promise<SkillRunOutcome>;
}

export interface AttachmentPort {
  /** Store bytes as an attachment owned by `userId`, claimed by `messageId`. */
  storeFromBot(input: {
    userId: string;
    messageId: string;
    toolCallId?: string | undefined;
    filename: string;
    bytes: Buffer;
    /** Files it as a deliverable. */
    filing?: DeliverableFiling;
  }): Promise<{
    id: string;
    filename: string;
    sizeBytes: number;
    deliverableId?: string | null;
    version?: number;
    supersededDeliverableId?: string | null;
    reused?: boolean;
  }>;
}

function failure(action: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `${action} failed: ${detail}`;
}

/** Tool results are persisted verbatim; a whole log is not a tool result. */
const MAX_LOG_CHARS = 4_000;

/**
 * The same bound for the run's value. The bridge allows a result up to
 * 256 KB; past this the model gets the head of its JSON and a flag, which is
 * enough to see the shape and ask for less.
 */
const MAX_RESULT_CHARS = 16_000;

function boundedResult(result: unknown): { result: unknown; resultTruncated?: true } {
  const encoded = JSON.stringify(result ?? null);
  if (encoded.length <= MAX_RESULT_CHARS) return { result: result ?? null };
  return { result: `${encoded.slice(0, MAX_RESULT_CHARS)}…`, resultTruncated: true };
}

export function skillTools(deps: {
  skills: SkillRunPort;
  attachments: AttachmentPort;
}): RegisteredTool[] {
  return [
    {
      name: 'run_skill',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            "Run one of this bot's approved skills by name (list_skills names them). Only " +
            'APPROVED skills are runnable — a skill still in draft cannot be run. Returns ' +
            '{ status, result, logs, error }: result is what the script returned.',
          inputSchema: NativeToolInputs.run_skill,
          execute: async (
            input: {
              name: string;
              params?: Record<string, unknown> | undefined;
            },
            options,
          ) => {
            const { name, params } = input;
            try {
              const outcome = await deps.skills.runForBot(
                context.userId,
                context.botId,
                name,
                params ?? {},
                options.abortSignal,
                context.policy?.skillPermit(options.toolCallId),
              );
              const logs =
                outcome.logs === null
                  ? null
                  : outcome.logs.length > MAX_LOG_CHARS
                    ? `${outcome.logs.slice(0, MAX_LOG_CHARS)} …(truncated)`
                    : outcome.logs;
              // The failure a skill reports is the interesting half of the
              // result — the model can often fix the params and retry, or
              // repair the script with revise_skill.
              return {
                status: outcome.status,
                ...boundedResult(outcome.result),
                logs,
                error: outcome.error,
              };
            } catch (error) {
              return failure('run_skill', error);
            }
          },
        }),
    },
    {
      name: 'attach_file',
      behavior: CONTAINED_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Publish a file from the computer to chat as a preview card and file it in Deliverables. ' +
            'Use only when the user or the work they set up asks for a file, or the result cannot be read in chat (an image, a recording, a large dataset). ' +
            'Research, summaries, plans and drafts belong in the reply. Use .md for documents and .csv only for structured tabular datasets meant for spreadsheets. ' +
            'Refer to the native card or use its deliverableId in a handoff. Workspace paths and sandbox links are not user-facing.',
          inputSchema: NativeToolInputs.attach_file,
          execute: async (
            input: {
              path: string;
              note?: string | undefined;
              taskId?: string | undefined;
              goalId?: string | undefined;
            },
            options,
          ) => {
            const { path, note } = input;
            const verdict = resolveAttachmentPath(context, path);
            if (!verdict.ok) return `attach_file refused: ${verdict.reason}`;
            const targetPath = verdict.path;
            try {
              const extension = posix.extname(targetPath).toLowerCase();
              if (!MIME_BY_EXTENSION.has(extension)) {
                throw new Error(
                  `${posix.basename(targetPath)} has no attachable type (${extension || 'no extension'})`,
                );
              }
              const session = await context.session();
              const file = await statWorkspaceAttachment(
                session,
                context,
                targetPath,
                options.abortSignal,
              );
              if (file === null) throw new Error(`no file at ${targetPath}`);
              if (file.size <= 0) throw new Error(`${targetPath} is empty`);
              if (file.size > ATTACHMENT_MAX_BYTES) {
                throw new Error(
                  `${targetPath} is ${file.size} bytes, over the ${ATTACHMENT_MAX_BYTES}-byte attachment limit`,
                );
              }
              if (!MIME_BY_EXTENSION.has(posix.extname(file.path).toLowerCase())) {
                throw new Error(`${posix.basename(targetPath)} has no attachable type`);
              }
              const bytes = await session.readBinaryFile({
                path: file.path,
                maxBytes: ATTACHMENT_MAX_BYTES,
                ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
              });
              if (bytes === null) throw new Error(`no file at ${targetPath}`);
              const buffer = Buffer.from(bytes);
              if (context.stageAttachment !== undefined) {
                const staged = await context.stageAttachment({
                  filename: posix.basename(targetPath),
                  bytes: buffer,
                  sourcePath: targetPath,
                  ...(note !== undefined && { summary: note }),
                });
                context.fileTracker?.recordAttached(targetPath);
                return `staged ${staged.filename} (${staged.sizeBytes} bytes, attachmentId=${staged.attachmentId})${
                  note === undefined ? '' : ` — ${note}`
                }`;
              }
              const stored = await deps.attachments.storeFromBot({
                userId: context.userId,
                // The host this call files under: the reply being
                // composed, or this call's own tool result.
                messageId: await context.attachmentHost(options.toolCallId),
                toolCallId: context.announceToolCallId ?? options.toolCallId,
                filename: posix.basename(targetPath),
                bytes: buffer,
                filing: {
                  triggerMessageId: context.trigger.id,
                  sourcePath: targetPath,
                  ...(note !== undefined && { summary: note }),
                  ...filingIds(input, context.defaultFiling),
                  publisherBotId: context.publisherBotId,
                },
              });
              context.fileTracker?.recordAttached(targetPath);
              const metaParts = [
                `attachmentId=${stored.id}`,
                ...(stored.deliverableId !== null && stored.deliverableId !== undefined
                  ? [`deliverableId=${stored.deliverableId}`]
                  : []),
                ...(stored.version !== undefined && stored.version > 1
                  ? [`v${stored.version}`]
                  : []),
                ...(stored.supersededDeliverableId !== null &&
                stored.supersededDeliverableId !== undefined
                  ? [`supersedes=${stored.supersededDeliverableId}`]
                  : []),
              ];
              if (stored.reused) {
                return `Already published ${stored.filename} (${metaParts.join(', ')}). Use its deliverableId in the handoff to link the existing file.`;
              }
              return `attached ${stored.filename} (${stored.sizeBytes} bytes, ${metaParts.join(', ')})${
                note === undefined ? '' : ` — ${note}`
              }`;
            } catch (error) {
              return failure('attach_file', error);
            }
          },
        }),
    },
  ];
}
