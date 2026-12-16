import { z } from 'zod';
import { tool, type ToolSet } from './tool-contract.js';
import { OBSERVING_BUILTIN, type RegisteredTool } from './tool-registry.js';

export const DISCOVER_TOOLS_NAME = 'discover_tools' as const;

/**
 * Core high-frequency tools offered eagerly on Step 1 when authorized for the bot.
 * `use_plugin_tool` stays paired with `find_plugin_tools` (only present when
 * plugins are connected, and named directly in `pluginInstructions`) so plugin
 * turns do not pay an extra discovery round-trip. Everything else in the bot's
 * authorized catalog is listed by name inside `discover_tools` and loaded on
 * demand for subsequent steps.
 */
export const EAGER_CORE_TOOLS: ReadonlySet<string> = new Set([
  'task_list',
  'task_read',
  'update_plan',
  'delegate_task',
  'send_message',
  'memory_search',
  'remember',
  'browser_navigate',
  'browser_read',
  'browser_click',
  'fs_read',
  'fs_grep',
  'attach_file',
  'list_skills',
  'find_plugin_tools',
  'use_plugin_tool',
]);

const DiscoverToolsInputSchema = z.object({
  names: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .max(8)
    .describe('Exact names of deferred tools to load for the next step (1 to 8 unique names).'),
});

type DiscoverToolsInput = z.infer<typeof DiscoverToolsInputSchema>;

const MAX_HINT_SUGGESTIONS = 5;
const MAX_SUMMARY_CHARS = 180;

function firstLineSummary(description: string | undefined): string {
  const line = (description ?? '').split('\n', 1)[0]?.trim() ?? '';
  if (line === '') return 'Available on the next step.';
  return line.length <= MAX_SUMMARY_CHARS
    ? line
    : `${line.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function suggestDeferred(unknown: string, deferredSorted: readonly string[]): readonly string[] {
  const needle = unknown.toLowerCase();
  const tokens = needle.split(/[_\s-]+/).filter((t) => t.length >= 2);
  const scored: Array<{ readonly name: string; readonly score: number }> = [];
  for (const candidate of deferredSorted) {
    const lower = candidate.toLowerCase();
    let score = 0;
    if (lower === needle) score = 100;
    else if (lower.startsWith(needle) || needle.startsWith(lower)) score = 60;
    else if (lower.includes(needle) || needle.includes(lower)) score = 40;
    else if (tokens.length > 0) {
      const hits = tokens.filter((token) => lower.includes(token)).length;
      if (hits > 0) score = hits * 10;
    }
    if (score > 0) scored.push({ name: candidate, score });
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.name.localeCompare(b.name)));
  return scored.slice(0, MAX_HINT_SUGGESTIONS).map((item) => item.name);
}

export interface ToolDiscoveryController {
  /** Observing built-in registered through `ToolRegistry` so policy/telemetry apply normally. */
  readonly registeredTool: RegisteredTool;
  /** Deferred tool names in deterministic sorted order. */
  readonly deferredNames: readonly string[];
  /** Current set of tool names permitted on the next model call. */
  readonly visibleNames: () => ReadonlySet<string>;
}

/**
 * Builds a per-run deferred tool controller over an already-authorized tool set.
 *
 * Returns `null` when the catalog is empty or every authorized tool is already
 * in `EAGER_CORE_TOOLS` (or `resumeToolNames`), so small/restricted catalogs
 * never pay for an unused discovery tool.
 */
export function createToolDiscovery(input: {
  readonly authorizedTools: ToolSet;
  readonly resumeToolNames?: ReadonlySet<string> | undefined;
}): ToolDiscoveryController | null {
  const entries = Object.entries(input.authorizedTools);
  if (entries.length === 0) return null;
  if (Object.hasOwn(input.authorizedTools, DISCOVER_TOOLS_NAME)) {
    throw new Error(
      `Reserved tool name collision: "${DISCOVER_TOOLS_NAME}" is already authorized.`,
    );
  }

  const descriptions = new Map<string, string | undefined>();
  const initialActive = new Set<string>();
  const deferredList: string[] = [];

  for (const [name, definition] of entries) {
    descriptions.set(name, definition.description);
    if (EAGER_CORE_TOOLS.has(name) || input.resumeToolNames?.has(name) === true) {
      initialActive.add(name);
    } else {
      deferredList.push(name);
    }
  }

  if (deferredList.length === 0) return null;
  deferredList.sort();
  const deferredSet = new Set(deferredList);
  const discovered = new Set<string>();

  const description = [
    'Load full schemas for deferred tools so you can call them on your next step.',
    `Deferred tools available: ${deferredList.join(', ')}.`,
  ].join(' ');

  const registeredTool: RegisteredTool = {
    name: DISCOVER_TOOLS_NAME,
    behavior: OBSERVING_BUILTIN,
    build: () =>
      tool({
        description,
        inputSchema: DiscoverToolsInputSchema,
        execute: (args: DiscoverToolsInput): string => {
          const unique = [...new Set(args.names)];
          const loaded: string[] = [];
          const already: string[] = [];
          const unknown: string[] = [];

          for (const requested of unique) {
            if (initialActive.has(requested) || discovered.has(requested)) {
              already.push(requested);
            } else if (deferredSet.has(requested)) {
              discovered.add(requested);
              loaded.push(`- ${requested}: ${firstLineSummary(descriptions.get(requested))}`);
            } else {
              const hints = suggestDeferred(requested, deferredList);
              unknown.push(
                hints.length > 0
                  ? `"${requested}" (not available; similar: ${hints.join(', ')})`
                  : `"${requested}" (not available)`,
              );
            }
          }

          const lines: string[] = [];
          if (loaded.length > 0) {
            lines.push('Loaded for your next step:', ...loaded);
          }
          if (already.length > 0) {
            lines.push(`Already available: ${already.join(', ')}.`);
          }
          if (unknown.length > 0) {
            lines.push(`Unknown or unauthorized: ${unknown.join('; ')}.`);
          }
          return lines.join('\n');
        },
      }),
  };

  const visibleNames = (): ReadonlySet<string> =>
    new Set([DISCOVER_TOOLS_NAME, ...initialActive, ...discovered]);

  return {
    registeredTool,
    deferredNames: deferredList,
    visibleNames,
  };
}
