import type { ToolBehavior } from '../agent/tool-registry.js';

export type StagedPrepAttachment = {
  readonly attachmentId: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly sourcePath?: string | undefined;
  readonly summary?: string | undefined;
  readonly searchText: string | null;
  readonly fingerprint: string;
};

/**
 * Built-ins explicitly allowed during Stage 2 `HYBRID` background prep.
 *
 * Fail-closed allowlist: everything not listed here (shell, process control,
 * `run_skill`, `code_task`, external messaging, identity switching, interactive
 * click/type browser actions, Work/Memory/Routine/Board/Team mutations, and the
 * unprojected `use_plugin_tool` wrapper) is rejected before `assessPolicy`,
 * regardless of the target bot's `approvalMode` or `autoReviewRules`.
 */
const ALLOWED_PREP_BUILTINS: ReadonlySet<string> = new Set([
  // In-process read & discovery tools
  'memory_read',
  'memory_search',
  'board_read',
  'goal_list',
  'goal_read',
  'project_list',
  'task_list',
  'task_read',
  'list_skills',
  'read_skill',
  'list_email_threads',
  'read_email_thread',
  'search_templates',
  'read_template',
  'find_plugin_tools',
  'list_local_connectors',
  'update_plan',
  // Sandbox read & inspection tools (use_identity stays blocked so shared logins stay untouched)
  'fs_read',
  'fs_grep',
  'fs_glob',
  'process_output',
  'browser_navigate',
  'browser_read',
  'browser_scroll',
  'browser_wait',
  'browser_tabs',
  'screenshot',
  'capture_screen',
  // Safe workspace drafting & staged presentation tools
  'fs_write',
  'fs_edit',
  'attach_file',
  'present_visual',
  'preview_email',
]);

export type PrepToolVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

/**
 * Hard prep-only policy ceiling evaluated BEFORE bot approval rules.
 * For wrapped calls (such as `use_plugin_tool`), callers must pass the projected
 * tool name and behavior from `ResolvedTools.projectCall(name, args)`.
 */
export function isPrepToolAllowed(
  name: string,
  behavior: ToolBehavior | undefined,
): PrepToolVerdict {
  if (behavior === undefined) {
    return {
      allowed: false,
      reason: `PREP_READ_ONLY: ${name} has no registered behavior descriptor.`,
    };
  }
  if (behavior.authority || behavior.alwaysAsk === true) {
    return {
      allowed: false,
      reason: `PREP_READ_ONLY: ${name} requires authority or approval that background prep forbids.`,
    };
  }
  if (behavior.origin.kind === 'mcp') {
    if (behavior.effect === 'read') return { allowed: true };
    return {
      allowed: false,
      reason: `PREP_READ_ONLY: MCP tool ${name} (${behavior.effect}) is not read-only.`,
    };
  }
  if (behavior.origin.kind === 'skill') {
    return {
      allowed: false,
      reason: `PREP_READ_ONLY: recorded skill ${name} cannot run in background prep.`,
    };
  }
  if (ALLOWED_PREP_BUILTINS.has(name)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `PREP_READ_ONLY: ${name} is not permitted during background prep.`,
  };
}
