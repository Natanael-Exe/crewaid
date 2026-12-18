import { posix } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { ATTACHMENT_MAX_BYTES, extractWorkspacePaths } from '@crewaid/shared';
import type { Prisma } from '@prisma/client';
import type { ToolSandboxSession } from '@crewaid/sandbox-core';
import { AgentAttachmentService, MIME_BY_EXTENSION } from '../agent/agent-attachment.service.js';
import type { ToolContext } from '../agent/tool-registry.js';
import { IMPLICIT_FILE_LIMIT, type TurnFileTracker } from '../agent/turn-file-tracker.js';
import {
  quoteAttachmentPath,
  resolveAttachmentPath,
  statWorkspaceAttachment,
  type AttachmentWorkspace,
} from '../agent/workspace-attachment-file.js';
import { uploadsDirFor } from '../agent/workspace-paths.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { resolveFiling, type Filing } from './deliverable-filing.js';
import type { DeliverableFiling } from './file-deliverable.js';

const WRITTEN_EXTENSIONS = new Set([
  '.md',
  '.csv',
  '.pdf',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp4',
  '.webm',
]);
const SCRATCH_NAME =
  /^(?:board\.md|package(?:-lock)?\.json|[tj]sconfig\.json|composer\.json)$|\.(?:log|lock)$/i;
/**
 * Words that name a working file rather than something made for a person:
 * `applications_log.csv`, `seen-jobs.json`, `dedupe_cache.md`. Bots keep
 * these every run and mention them in passing ("logged in applications_log.csv"),
 * and filing each mention as a deliverable is how a routine buried the
 * person's real files. Matched as whole words of the name, so `catalog.md` or
 * `template.md` still count. A bot can still publish one with attach_file.
 */
const WORKING_WORD =
  /^(?:log|logs|tracker|tracking|dedupe|dedup|seen|cache|tmp|temp|scratch|debug|checkpoint)$/i;

function workingName(basename: string): boolean {
  const stem = basename.replace(/\.[^.]*$/, '');
  return stem.split(/[^a-z0-9]+/i).some((word) => WORKING_WORD.test(word));
}

/**
 * Why a file is a candidate for publishing.
 *
 * - `replied`: a finished reply or delegation summary cites its path. Published
 *   only if the file changed during this request and is not a copy of a
 *   conversation file.
 * - `cited`: a task note cites its path. Closing a task is how a file made in
 *   an earlier turn is handed over, so its age does not matter.
 * - `written`: written this request with fs_write/fs_edit and named in the text.
 */
export type CaptureCandidate = { path: string; mode: 'replied' | 'cited' | 'written' };

type CaptureHost = AttachmentWorkspace & {
  userId: string;
  session: () => Promise<ToolSandboxSession>;
  messageId: () => Promise<string>;
  filing: DeliverableFiling;
  toolCallId?: string | undefined;
  tracker?: TurnFileTracker | undefined;
  signal?: AbortSignal | undefined;
  stageAttachment?: ToolContext['stageAttachment'];
};

type CaptureRequest = CaptureHost & { paths: readonly string[] };
type ImplicitCaptureRequest = CaptureHost & {
  candidates: readonly CaptureCandidate[];
  tracker: TurnFileTracker;
  computerWasRequested: () => boolean;
  allowWakeIfUnfiled?: boolean;
};

export type CaptureOutcome =
  | { path: string; filename: string; deliverableId: string | null; attachmentId?: string }
  | { path: string; error: string };

function extension(path: string): string {
  return posix.extname(path).toLowerCase();
}

function implicitPath(path: string, mode: CaptureCandidate['mode']): boolean {
  const ext = extension(path);
  return (
    MIME_BY_EXTENSION.has(ext) &&
    (mode !== 'written' || WRITTEN_EXTENSIONS.has(ext)) &&
    !SCRATCH_NAME.test(posix.basename(path)) &&
    !workingName(posix.basename(path)) &&
    !path.split('/').some((segment) => segment.startsWith('.') || segment === 'node_modules')
  );
}

function insideUploads(path: string, botId: string): boolean {
  return path.startsWith(`${uploadsDirFor(botId)}/`);
}

function mentionsFilename(text: string, filename: string): boolean {
  if (filename === '') return false;
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9_.-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`, 'i').test(text);
}

/**
 * The files a finished turn's text presents to the person, in the order it names them.
 *
 * Only files the text names: a workspace path it cites, or a file written this
 * turn whose exact name appears. Publishing is the bot's call — attach_file and
 * task_update files are how it makes one — and this is the safety net for a
 * reply that says "report.md is ready" without attaching it. It used to also
 * sweep every unnamed file the turn left in the shared or group folders, and
 * search those folders for anything recent once a task closed. Those are where
 * bots hand work to each other, so the sweep filed teammates' inputs, raw
 * exports and other bots' files as the person's deliverables.
 *
 * A cited path is a `replied` candidate, which publishes only a file changed
 * during this request: a reply that named an older deck it found on disk
 * published that deck as if it were new work. The file's own modification time
 * is the test, so a file the bot made with `shell` still counts, and the
 * tracker's `startedAtSec` marks the request's first run across continuations.
 */
export function captureCandidates(text: string, tracker: TurnFileTracker): CaptureCandidate[] {
  const candidates: CaptureCandidate[] = extractWorkspacePaths(text).map((path) => ({
    path,
    mode: 'replied',
  }));
  for (const path of tracker.writtenPaths) {
    if (mentionsFilename(text, posix.basename(path))) {
      candidates.push({ path, mode: 'written' });
    }
  }
  return candidates;
}

@Injectable()
export class WorkspaceFileCaptureService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AgentAttachmentService) private readonly attachments: AgentAttachmentService,
  ) {}

  async captureExplicit(input: CaptureRequest): Promise<CaptureOutcome[]> {
    const outcomes: CaptureOutcome[] = [];
    const seen = new Set<string>();
    let session: ToolSandboxSession | undefined;
    for (const requested of input.paths.slice(0, 10)) {
      const verdict = resolveAttachmentPath(input, requested);
      if (!verdict.ok) {
        outcomes.push({ path: requested, error: verdict.reason });
        continue;
      }
      const { path } = verdict;
      if (seen.has(path)) continue;
      seen.add(path);
      if (!MIME_BY_EXTENSION.has(extension(path))) {
        outcomes.push({ path, error: 'unsupported attachment type' });
        continue;
      }
      try {
        session ??= await input.session();
        const file = await statWorkspaceAttachment(session, input, path, input.signal);
        if (file === null) throw new Error('no accessible regular file');
        if (!MIME_BY_EXTENSION.has(extension(file.path)))
          throw new Error('unsupported attachment type');
        if (file.size <= 0 || file.size > ATTACHMENT_MAX_BYTES) {
          throw new Error(`size must be between 1 and ${ATTACHMENT_MAX_BYTES} bytes`);
        }
        const outcome = await this.snapshot(input, session, path, file.path, input.stageAttachment);
        if (outcome === null) throw new Error('file disappeared or exceeded the attachment limit');
        outcomes.push(outcome);
      } catch (error) {
        outcomes.push({ path, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return outcomes;
  }

  async captureImplicit(input: ImplicitCaptureRequest): Promise<CaptureOutcome[]> {
    const outcomes: CaptureOutcome[] = [];
    const { tracker } = input;
    const seen = new Set<string>();
    const repoChecks = new Map<string, boolean>();
    let scope: Filing | undefined;
    let session: ToolSandboxSession | undefined;
    for (const candidate of input.candidates) {
      if (
        tracker.implicitCount + tracker.pendingPaths.size >= IMPLICIT_FILE_LIMIT ||
        input.signal?.aborted
      )
        break;
      const verdict = resolveAttachmentPath(input, candidate.path);
      if (!verdict.ok || !implicitPath(verdict.path, candidate.mode)) continue;
      const { path } = verdict;
      // A copy of the person's own file is never handed back to them as work.
      if (candidate.mode === 'replied' && insideUploads(path, input.botId)) continue;
      if (seen.has(path) || tracker.attachedPaths.has(path) || tracker.pendingPaths.has(path))
        continue;
      tracker.pendingPaths.add(path);
      try {
        scope ??= await resolveFiling(this.prisma, input.userId, input.filing);
        const alreadyFiled = await this.hasActiveFile(input, scope, path);
        if (!input.computerWasRequested() && (alreadyFiled || !input.allowWakeIfUnfiled)) continue;
        session ??= await input.session();
        const file = await statWorkspaceAttachment(session, input, path, input.signal);
        const writtenThisRequest =
          file !== null && (tracker.writtenPaths.has(path) || tracker.writtenPaths.has(file.path));
        if (
          file === null ||
          file.size <= 0 ||
          file.size > ATTACHMENT_MAX_BYTES ||
          !implicitPath(file.path, candidate.mode) ||
          (alreadyFiled && !writtenThisRequest && file.mtime < tracker.startedAtSec) ||
          (candidate.mode === 'replied' &&
            ((!writtenThisRequest && file.mtime < tracker.startedAtSec) ||
              insideUploads(file.path, input.botId)))
        )
          continue;
        if (candidate.mode === 'written') {
          const dirs = new Set([posix.dirname(path), posix.dirname(file.path)]);
          let outsideRepos = true;
          for (const dir of dirs) {
            let allowed = repoChecks.get(dir);
            if (allowed === undefined) {
              allowed = await this.outsideGitRepository(session, dir, input.signal);
              repoChecks.set(dir, allowed);
            }
            if (!allowed) outsideRepos = false;
          }
          if (!outsideRepos) continue;
        }
        seen.add(path);
        const outcome = await this.snapshot(input, session, path, file.path, input.stageAttachment);
        if (outcome !== null) {
          outcomes.push(outcome);
          tracker.implicitCount += 1;
        }
      } catch (error) {
        // A file that grew past the cap mid-read, or a store that refused it,
        // must not cost the candidates after it — nor hide the ones already stored.
        outcomes.push({ path, error: error instanceof Error ? error.message : String(error) });
      } finally {
        tracker.pendingPaths.delete(path);
      }
    }
    return outcomes;
  }

  private async hasActiveFile(input: CaptureHost, filing: Filing, path: string): Promise<boolean> {
    const { userId } = input;
    const scope: Prisma.DeliverableWhereInput =
      filing.taskId !== null
        ? { taskId: filing.taskId }
        : filing.goalId !== null
          ? { taskId: null, goalId: filing.goalId }
          : { taskId: null, goalId: null, botId: input.filing.publisherBotId ?? input.botId };
    const active = await this.prisma.deliverable.findFirst({
      where: { userId, kind: 'FILE', sourcePath: path, supersededById: null, ...scope },
      select: { id: true },
    });
    return active !== null;
  }

  private async outsideGitRepository(
    session: ToolSandboxSession,
    directory: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const result = await session.run({
      command:
        `d=${quoteAttachmentPath(directory)}; ` +
        `while [ "$d" != /home ] && [ "$d" != / ]; do ` +
        `[ ! -e "$d/.git" ] || exit 1; d=${'${d%/*}'}; done`,
      ...(signal === undefined ? {} : { abortSignal: signal }),
    });
    return result.exitCode === 0;
  }

  private async snapshot(
    input: CaptureHost,
    session: ToolSandboxSession,
    path: string,
    canonicalPath: string,
    stageAttachment?: ToolContext['stageAttachment'],
  ): Promise<Exclude<CaptureOutcome, { error: string }> | null> {
    const bytes = await session.readBinaryFile({
      path: canonicalPath,
      maxBytes: ATTACHMENT_MAX_BYTES,
      ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
    });
    if (bytes === null || bytes.length === 0 || bytes.length > ATTACHMENT_MAX_BYTES) return null;
    if (stageAttachment !== undefined) {
      const staged = await stageAttachment({
        filename: posix.basename(path),
        bytes: Buffer.from(bytes),
        sourcePath: path,
        ...(input.filing.summary !== undefined && { summary: input.filing.summary }),
      });
      input.tracker?.recordAttached(path);
      return {
        path,
        filename: staged.filename,
        deliverableId: null,
        attachmentId: staged.attachmentId,
      };
    }
    const stored = await this.attachments.storeFromBot({
      userId: input.userId,
      messageId: await input.messageId(),
      toolCallId: input.toolCallId,
      filename: posix.basename(path),
      bytes: Buffer.from(bytes),
      filing: { ...input.filing, sourcePath: path },
    });
    input.tracker?.recordAttached(path);
    return { path, filename: stored.filename, deliverableId: stored.deliverableId };
  }
}
