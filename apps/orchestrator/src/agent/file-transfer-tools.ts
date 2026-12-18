import { posix } from 'node:path';
import { NativeToolInputs } from '@crewaid/shared';

import type { BotFileRead } from '../attachments/attachments.service.js';
import { tool } from './tool-contract.js';
import { CONTAINED_BUILTIN, type RegisteredTool, type ToolContext } from './tool-registry.js';
import { quoteAttachmentPath } from './workspace-attachment-file.js';
import { uploadsDirFor } from './workspace-paths.js';

/**
 * Putting a conversation file on the bot's computer: the reverse of
 * `attach_file`.
 *
 * Uploads live in the artifact store (R2 in the cloud, a disk folder
 * otherwise), not on any computer. A bot asked to work on an uploaded deck
 * with its computer used to answer that it could not reach the attachment,
 * then open an older copy it found on disk. Here the orchestrator reads the
 * file and writes the bytes through the bot's sandbox session, so the
 * computer never sees a storage key, a credential or a signed URL.
 */

/** How the tool finds a conversation file — `AttachmentsService.readForBot`. */
export interface ConversationFilePort {
  readForBot(userId: string, botId: string, filename: string): Promise<BotFileRead>;
}

const DESCRIPTION =
  'Copy a file from this conversation (something the person uploaded, a teammate sent, or you ' +
  'attached earlier) onto your computer and get its path. Use it when the work needs the file ' +
  'itself on the machine: opening it in an app, converting or editing it, uploading it to a ' +
  'website. You do not need it to read a file: uploaded documents are already in the ' +
  'conversation as text, and images as pictures. The copy goes in your uploads folder and ' +
  'replaces an earlier copy with the same name.';

/**
 * A file name that stays inside the uploads folder: the last path segment
 * only, no control characters, never empty or hidden.
 */
export function safeUploadName(filename: string): string {
  const base = posix
    .basename(filename.replaceAll('\\', '/'))
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .trim();
  if (base === '' || base === '.' || base === '..') return 'upload';
  return base.startsWith('.') ? `upload-${base}` : base;
}

function failure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `copy_file_to_computer failed: ${detail}`;
}

export function fileTransferTools(deps: { files: ConversationFilePort }): RegisteredTool[] {
  return [
    {
      name: 'copy_file_to_computer',
      // It writes only into the bot's own uploads folder.
      behavior: CONTAINED_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description: DESCRIPTION,
          inputSchema: NativeToolInputs.copy_file_to_computer,
          execute: async (input, options) => {
            try {
              const file = await deps.files.readForBot(
                context.userId,
                context.botId,
                input.filename,
              );
              if (file.kind === 'missing') {
                return file.available.length === 0
                  ? 'There are no files in this conversation.'
                  : `No file named ${JSON.stringify(input.filename)} in this conversation. ` +
                      `Files here: ${file.available.map((name) => JSON.stringify(name)).join(', ')}.`;
              }
              if (file.kind === 'gone') {
                return `${JSON.stringify(file.filename)} is no longer in storage, so it cannot be copied.`;
              }
              const dir = uploadsDirFor(context.botId);
              const target = `${dir}/${safeUploadName(file.filename)}`;
              const session = await context.session();
              // Replace, never follow: a folder that resolves elsewhere, or a
              // link left at the target name, would carry the write into
              // another bot's area. The check and the removal run before the
              // write so the write lands on a fresh file in a real folder.
              const prepared = await session.run({
                command:
                  `mkdir -p ${quoteAttachmentPath(dir)} && ` +
                  `[ "$(realpath -e -- ${quoteAttachmentPath(dir)})" = ${quoteAttachmentPath(dir)} ] || exit 1; ` +
                  `[ ! -d ${quoteAttachmentPath(target)} ] || exit 2; ` +
                  `rm -f -- ${quoteAttachmentPath(target)}`,
                ...(options?.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
              });
              if (prepared.exitCode === 2) {
                return `copy_file_to_computer failed: ${target} already exists as a folder.`;
              }
              if (prepared.exitCode !== 0) {
                return `copy_file_to_computer failed: ${dir} is not a plain folder on this computer.`;
              }
              // Deliberately not recorded as written this turn: the copy is
              // the person's file, not work the bot made.
              await session.writeBinaryFile({ path: target, content: file.data });
              return (
                `Copied ${JSON.stringify(file.filename)} ` +
                `(${file.data.byteLength.toLocaleString('en-US')} bytes) to ${target}.`
              );
            } catch (error) {
              return failure(error);
            }
          },
        }),
    },
  ];
}
