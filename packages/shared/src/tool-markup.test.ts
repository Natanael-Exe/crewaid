import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hasToolMarkup, stripToolMarkup } from './tool-markup.js';

const NATIVE =
  'fs_write|fs_read|fs_edit|fs_grep|fs_glob|process_[a-z_]+|code_task|local_code_task|list_local_connectors|send_message|attach_file|copy_file_to_computer|recall_tool_output|__lazy__tool__discovery__|shell|board_read|board_add|board_update|present_visual|ask_user|use_plugin_tool|find_plugin_tools|browser_[a-z_]+|task_[a-z_]+|goal_[a-z_]+|deliverable_[a-z_]+|memory_[a-z_]+';

/**
 * What counts as tool markup, written as one regular expression.
 *
 * This is the definition; it is not what runs, because it starts over from every
 * unclosed opener and so takes time in the square of the text. The scanner must
 * agree with it on every text.
 */
const DEFINITION = new RegExp(
  [
    '<tool_call(?:\\s[^>]*)?>[\\s\\S]*?<\\/tool_call\\s*>',
    '<tool_call(?:\\s[^>]*)?>\\s*[\\{\\[]',
    '<tool_use(?:\\s[^>]*)?>[\\s\\S]*?<\\/tool_use\\s*>',
    '<tool_use(?:\\s[^>]*)?>\\s*[\\{\\[]',
    '<function_calls(?:\\s[^>]*)?>[\\s\\S]*?(?:<\\/function_calls\\s*>|$)',
    '<invoke\\s+[^>]*>[\\s\\S]*?(?:<\\/invoke\\s*>|$)',
    '<function=[a-z0-9_.-]+[^>]*>[\\s\\S]*?(?:<\\/function\\s*>|$)',
    '<\\|tool_call\\|>[\\s\\S]*',
    '<\\|python_tag\\|>[\\s\\S]*',
    '<｜tool▁calls▁begin｜>[\\s\\S]*',
    '<\\|tool_calls_begin\\|>[\\s\\S]*',
    '<[｜|]DSML[｜|][\\s\\S]*',
    '<atem:(?:function_calls|invoke)\\b[\\s\\S]*',
    '<\\|start\\|>assistant\\s+to=[\\s\\S]*',
    '\\[TOOL_CALLS\\]\\s*[\\{\\[][\\s\\S]*',
    `<(?:${NATIVE})\\s+[^>]*\\/>`,
    `<(?:${NATIVE})\\s+[^>]*>[\\s\\S]*?(?:<\\/(?:${NATIVE})\\s*>|$)`,
    `<(${NATIVE})>[\\s\\S]*?<\\/\\1\\s*>`,
  ].join('|'),
  'gi',
);

/** Openers, closers, near misses, and the characters that decide between them. */
const PARTS = [
  ...['<tool_call', '<tool_call>', '</tool_call>', '</tool_call >', '<TOOL_CALL x="1">'],
  ...['<tool_use', '<tool_use>', '</tool_use\n>', '<tool_calls>', '<tool_call/>'],
  ...['<function_calls>', '<function_calls ', '</function_calls>', '<invoke', '<invoke>'],
  ...['<invoke name="a">', '</invoke>', '<function=', '<function=run>', '<function=a.b x>'],
  ...['</function>', '<|tool_call|>', '<|python_tag|>', '<｜tool▁calls▁begin｜>'],
  ...['<|tool_calls_begin|>', '<｜DSML｜', '<|DSML|', '<atem:function_calls>', '<atem:invoke ', '<|start|>assistant to=', '[TOOL_CALLS]', '[tool_calls] {'],
  ...['<shell>', '<shell ', '</shell>', '<SHELL>', '</Shell >', '<shell x/>', '<shell/>'],
  ...['<task_add>', '<task_add ', '</task_add>', '<task_>', '</task_other>', '<fs_read\n'],
  ...['<browser_open_tab url="x"/>', '</browser_open_tab>', '<shells>', '<process_a1>'],
  ...['>', '/>', '/', '<', '{', '[', ' ', '\n', '\t', '\u00a0', 'a', '="', 'text', '<b>'],
] as const;

const text = fc.array(fc.constantFrom(...PARTS), { maxLength: 14 }).map((parts) => parts.join(''));

describe('finding tool markup', () => {
  it('agrees with its definition on every text', () => {
    fc.assert(
      fc.property(text, (sample) => {
        DEFINITION.lastIndex = 0;
        expect(hasToolMarkup(sample)).toBe(DEFINITION.test(sample));
        DEFINITION.lastIndex = 0;
        expect(stripToolMarkup(sample)).toBe(sample.replace(DEFINITION, ''));
      }),
      { numRuns: 20_000 },
    );
  }, 30_000);
});
