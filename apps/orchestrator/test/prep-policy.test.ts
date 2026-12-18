import { describe, expect, it } from 'vitest';
import {
  AUTHORITY_BUILTIN,
  CONTAINED_BUILTIN,
  LOCAL_CONNECTOR_BUILTIN,
  OBSERVING_BUILTIN,
  SEAT_BUILTIN,
  type ToolBehavior,
} from '../src/agent/tool-registry.js';
import { isPrepToolAllowed } from '../src/interbot/prep-policy.js';

function mcpBehavior(effect: ToolBehavior['effect'], authority = false): ToolBehavior {
  return {
    origin: { kind: 'mcp', serverId: 'srv-1' },
    failure: { kind: 'isolate-remote', callTimeoutMs: 30_000, strikeLimit: 3 },
    effect,
    authority,
  };
}

describe('isPrepToolAllowed (Review Focus #2)', () => {
  it('blocks shell, external sends, interactive seat actions, mutations, skills, and non-read MCP', () => {
    const blockedCases: Array<[string, ToolBehavior | undefined]> = [
      ['shell', CONTAINED_BUILTIN],
      ['process_start', CONTAINED_BUILTIN],
      ['process_stop', CONTAINED_BUILTIN],
      ['run_skill', SEAT_BUILTIN],
      ['code_task', CONTAINED_BUILTIN],
      ['local_code_task', LOCAL_CONNECTOR_BUILTIN],
      ['send_email', AUTHORITY_BUILTIN],
      ['reply_email', AUTHORITY_BUILTIN],
      ['use_identity', AUTHORITY_BUILTIN],
      ['browser_click', SEAT_BUILTIN],
      ['browser_type', SEAT_BUILTIN],
      ['browser_select', SEAT_BUILTIN],
      ['browser_press_key', SEAT_BUILTIN],
      ['task_create', CONTAINED_BUILTIN],
      ['remember', CONTAINED_BUILTIN],
      ['schedule_followup', CONTAINED_BUILTIN],
      ['board_add', CONTAINED_BUILTIN],
      ['delegate_task', CONTAINED_BUILTIN],
      ['send_message', CONTAINED_BUILTIN],
      ['gmail__read_sensitive', { ...mcpBehavior('read'), alwaysAsk: true }],
      ['gmail__send_email', mcpBehavior('unknown', true)],
      ['gmail__create_draft', mcpBehavior('draft', false)],
      [
        'custom_skill_tool',
        {
          origin: { kind: 'skill', skillId: 'sk-1' },
          failure: { kind: 'isolate' },
          effect: 'draft',
          authority: false,
        },
      ],
      ['unknown_tool', undefined],
    ];

    for (const [name, behavior] of blockedCases) {
      const verdict = isPrepToolAllowed(name, behavior);
      expect(verdict.allowed, `expected ${name} to be blocked`).toBe(false);
    }
  });

  it('allows read-only builtins, read-only MCP tools, safe browser inspection, workspace drafting, staged attach_file, and present_visual', () => {
    const allowedCases: Array<[string, ToolBehavior]> = [
      ['memory_read', OBSERVING_BUILTIN],
      ['memory_search', OBSERVING_BUILTIN],
      ['goal_list', OBSERVING_BUILTIN],
      ['task_list', OBSERVING_BUILTIN],
      ['list_skills', OBSERVING_BUILTIN],
      ['read_skill', OBSERVING_BUILTIN],
      ['list_email_threads', OBSERVING_BUILTIN],
      ['read_email_thread', OBSERVING_BUILTIN],
      ['gmail__search_threads', mcpBehavior('read', false)],
      ['fs_read', OBSERVING_BUILTIN],
      ['fs_grep', OBSERVING_BUILTIN],
      ['fs_glob', OBSERVING_BUILTIN],
      ['browser_navigate', SEAT_BUILTIN],
      ['browser_read', SEAT_BUILTIN],
      ['browser_scroll', SEAT_BUILTIN],
      ['browser_wait', SEAT_BUILTIN],
      ['browser_tabs', SEAT_BUILTIN],
      ['screenshot', OBSERVING_BUILTIN],
      ['fs_write', CONTAINED_BUILTIN],
      ['fs_edit', CONTAINED_BUILTIN],
      ['attach_file', CONTAINED_BUILTIN],
      ['present_visual', OBSERVING_BUILTIN],
      ['preview_email', OBSERVING_BUILTIN],
    ];

    for (const [name, behavior] of allowedCases) {
      const verdict = isPrepToolAllowed(name, behavior);
      expect(verdict, `expected ${name} to be allowed`).toEqual({ allowed: true });
    }
  });
});
