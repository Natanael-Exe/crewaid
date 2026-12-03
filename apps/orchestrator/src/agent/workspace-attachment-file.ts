import type { ToolSandboxSession } from '@crewaid/sandbox-core';
import { MACHINE_HOME, resolveWorkspacePath, type PathVerdict } from './workspace-paths.js';

export type AttachmentWorkspace = {
  readonly botId: string;
  readonly groupId?: string | null | undefined;
  readonly workingDirectory?: string | undefined;
};

export function resolveAttachmentPath(scope: AttachmentWorkspace, path: string): PathVerdict {
  const verdict = resolveWorkspacePath(
    scope.botId,
    path,
    scope.groupId ?? null,
    scope.workingDirectory,
  );
  if (!verdict.ok) return verdict;
  // The browser-profile exception in the general file tools is private machine state.
  if (verdict.path.startsWith(`${MACHINE_HOME}/.`)) {
    return { ok: false, reason: 'machine state cannot be attached' };
  }
  return verdict;
}

export function quoteAttachmentPath(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function statWorkspaceAttachment(
  session: ToolSandboxSession,
  scope: AttachmentWorkspace,
  path: string,
  signal?: AbortSignal,
): Promise<{ path: string; size: number; mtime: number } | null> {
  const result = await session.run({
    command:
      `p=$(realpath -e -- ${quoteAttachmentPath(path)}) && [ -f "$p" ] && ` +
      `stat -L -c '%s %Y' -- "$p" && printf '%s\\n' "$p"`,
    ...(signal === undefined ? {} : { abortSignal: signal }),
  });
  const match = /^(\d+) (-?\d+)\n(\/[\s\S]+)\n?$/.exec(result.stdout);
  if (result.exitCode !== 0 || match === null || match[3] === undefined) return null;
  const canonical = match[3].replace(/\n$/, '');
  const verdict = resolveAttachmentPath(scope, canonical);
  if (!verdict.ok || verdict.path !== canonical) return null;
  return { path: canonical, size: Number(match[1]), mtime: Number(match[2]) };
}
