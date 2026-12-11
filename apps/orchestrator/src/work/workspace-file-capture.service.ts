import { posix } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { ATTACHMENT_MAX_BYTES, extractWorkspacePaths } from '@crewaid/shared';
import type { Prisma } from '@prisma/client';
import type { ToolSandboxSession } from '@crewaid/sandbox-core';
import { AgentAttachmentService, MIME_BY_EXTENSION } from '../agent/agent-attachment.service.js';
import type { ToolContext } from '../agent/tool-registry.js';
import { IMPLICIT_FILE_LIMIT, type TurnFileTracker } from '../agent/turn-file-tracker.js';
import { MACHINE_HOME } from '../agent/workspace-paths.js';
import {
  quoteAttachmentPath,
  resolveAttachmentPath,
  statWorkspaceAttachment,
  type AttachmentWorkspace,
} from '../agent/workspace-attachment-file.js';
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
const SHARED_FOLDER = /\b(?:shared folder|shared directory|in shared)\b|\/home\/bot\/shared\b/i;

export type CaptureCandidate = { path: string; mode: 'cited' | 'written' };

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
    (mode === 'cited' || WRITTEN_EXTENSIONS.has(ext)) &&
    !SCRATCH_NAME.test(posix.basename(path)) &&
    !path.split('/').some((segment) => segment.startsWith('.') || segment === 'node_modules')
  );
}

function isSharedOrGroupPath(path: string, groupId: string | null | undefined): boolean {
  if (path.startsWith(`${MACHINE_HOME}/shared/`)) return true;
  return Boolean(groupId) && path.startsWith(`${MACHINE_HOME}/groups/${groupId}/`);
}

function mentionsFilename(text: string, filename: string): boolean {
  if (filename === '') return false;
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9_.-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`, 'i').test(text);
}

/** Turn text and write evidence in the priority order used by implicit capture. */
export async function captureCandidates(
  capture: WorkspaceFileCaptureService,
  text: string,
  tracker: TurnFileTracker,
  scope: AttachmentWorkspace,
  session: () => Promise<ToolSandboxSession>,
  options: { readonly includeWritten?: boolean; readonly signal?: AbortSignal | undefined } = {},
): Promise<CaptureCandidate[]> {
  const { includeWritten = false, signal } = options;
  const candidates: CaptureCandidate[] = extractWorkspacePaths(text).map((path) => ({
    path,
    mode: 'cited',
  }));
  const outputReady = tracker.touchedTaskIds.size > 0 || SHARED_FOLDER.test(text);
  const allowUnmentionedSweep = tracker.attachedPaths.size === 0 && (includeWritten || outputReady);
  for (const path of tracker.writtenPaths) {
    if (
      mentionsFilename(text, posix.basename(path)) ||
      (allowUnmentionedSweep && isSharedOrGroupPath(path, scope.groupId))
    ) {
      candidates.push({ path, mode: 'written' });
    }
  }
  if (
    outputReady &&
    tracker.usedShell &&
    tracker.attachedPaths.size === 0 &&
    tracker.implicitCount < IMPLICIT_FILE_LIMIT
  ) {
    const discovered = await capture.discoverRecentSharedFiles(await session(), {
      botId: scope.botId,
      groupId: scope.groupId ?? null,
      startedAtSec: tracker.startedAtSec,
      signal,
    });
    candidates.push(...discovered.map((path) => ({ path, mode: 'written' as const })));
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
      if (seen.has(path) || tracker.attachedPaths.has(path) || tracker.pendingPaths.has(path))
        continue;
      seen.add(path);
      tracker.pendingPaths.add(path);
      try {
        scope ??= await resolveFiling(this.prisma, input.userId, input.filing);
        const alreadyFiled = await this.hasActiveFile(input, scope, path);
        if (!input.computerWasRequested() && (alreadyFiled || !input.allowWakeIfUnfiled)) continue;
        session ??= await input.session();
        const file = await statWorkspaceAttachment(session, input, path, input.signal);
        if (
          file === null ||
          file.size <= 0 ||
          file.size > ATTACHMENT_MAX_BYTES ||
          !implicitPath(file.path, candidate.mode) ||
          (alreadyFiled && file.mtime < tracker.startedAtSec)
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

  async discoverRecentSharedFiles(
    session: ToolSandboxSession,
    input: {
      botId: string;
      groupId: string | null;
      startedAtSec: number;
      signal?: AbortSignal | undefined;
    },
  ): Promise<string[]> {
    const roots = [`${MACHINE_HOME}/shared`];
    if (input.groupId !== null) {
      const group = `${MACHINE_HOME}/groups/${input.groupId}`;
      const verdict = resolveAttachmentPath(input, group);
      if (verdict.ok && verdict.path === group) roots.push(group);
    }
    const extensions = [...WRITTEN_EXTENSIONS].map((ext) => `-iname '*${ext}'`).join(' -o ');
    const result = await session.run({
      command:
        `timeout 5s find ${roots.map(quoteAttachmentPath).join(' ')} -maxdepth 3 ` +
        `\\( -name '.*' -o -name node_modules \\) -prune -o ` +
        `-type f ! -iname BOARD.md -newermt '@${Math.floor(input.startedAtSec)}' ` +
        `\\( ${extensions} \\) -printf '%T@ %p\\0' 2>/dev/null | sort -zrn | head -z -n 16`,
      ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
    });
    return result.stdout
      .split('\0')
      .flatMap((line) => {
        const path = /^\S+ (\/home\/bot\/[\s\S]+)$/.exec(line)?.[1];
        return path === undefined ? [] : [path];
      })
      .slice(0, 16);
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
