import { describe, expect, it } from 'vitest';
import {
  callAsksPerson,
  decideRunDisplay,
  isOutputToolCall,
  messageDisplay,
  openingMessageId,
  toolResultFailed,
  visualAsksPerson,
  type RunStep,
  type RunToolCall,
} from './run-display.js';

const step = (id: string, hasText: boolean, ...toolCalls: RunToolCall[]): RunStep => ({
  id,
  hasText,
  toolCalls,
});
const call = (name: string, over: Partial<RunToolCall> = {}): RunToolCall => ({
  id: `c-${name}`,
  name,
  input: {},
  resultMessageId: `r-${name}`,
  failed: false,
  approvalRequested: false,
  ...over,
});

describe('D-259 — which bot text is the reply', () => {
  it('the reply is the last text of a run that finished on its own', () => {
    expect(
      decideRunDisplay([step('a', true, call('browser_click')), step('b', true)], 'completed')
        .replyMessageId,
    ).toBe('b');
  });

  it('a completed run whose last step calls a tool has no reply', () => {
    expect(
      decideRunDisplay([step('a', true, call('browser_click'))], 'completed').replyMessageId,
    ).toBeNull();
  });

  it('the reply may sit beside a tool call before an empty final step', () => {
    expect(
      decideRunDisplay([step('a', true, call('schedule_followup')), step('b', false)], 'completed')
        .replyMessageId,
    ).toBe('a');
  });

  it('a completed run with no text has no reply', () => {
    expect(decideRunDisplay([step('a', false)], 'completed').replyMessageId).toBeNull();
    expect(decideRunDisplay([], 'completed').replyMessageId).toBeNull();
  });

  it.each(['running', 'interrupted', 'failed', 'aborted'] as const)(
    'a %s run has no reply',
    (status) => {
      expect(decideRunDisplay([step('a', true)], status).replyMessageId).toBeNull();
    },
  );

  it.each(['completed', 'interrupted', 'failed', 'aborted'] as const)(
    'the opening line of a %s run stays a bubble',
    (status) => {
      const opening = openingMessageId('run-1');
      const d = decideRunDisplay(
        [step(opening, true), step('a', true, call('browser_click')), step('b', true)],
        status,
      );
      expect(d.askMessageIds).toEqual([opening]);
      expect(d.replyMessageId).toBe(status === 'completed' ? 'b' : null);
    },
  );

  it('an opening line is never the reply, and a withdrawn one is not shown', () => {
    const opening = openingMessageId('run-1');
    expect(
      decideRunDisplay([step(opening, true), step('b', false)], 'completed').replyMessageId,
    ).toBeNull();
    expect(decideRunDisplay([step(opening, true)], 'completed').replyMessageId).toBeNull();
    const withdrawn = decideRunDisplay([step(opening, false), step('b', true)], 'completed');
    expect(withdrawn.askMessageIds).toEqual([]);
    expect(withdrawn.replyMessageId).toBe('b');
  });

  it('text beside an approval request is an ask, whatever the status', () => {
    const d = decideRunDisplay(
      [step('a', true, call('fs_delete', { approvalRequested: true }))],
      'interrupted',
    );
    expect(d.askMessageIds).toEqual(['a']);
    expect(d.outputMessageIds).toContain('r-fs_delete');
  });

  it('a step with no text beside an approval request is kept for its card, not as an ask', () => {
    const d = decideRunDisplay(
      [step('a', false, call('fs_delete', { approvalRequested: true }))],
      'interrupted',
    );
    expect(d.askMessageIds).toEqual([]);
    expect(d.outputMessageIds).toEqual(['a', 'r-fs_delete']);
  });

  it('text beside a handoff with open decisions is an ask', () => {
    const handoff = {
      blocks: [
        {
          kind: 'handoff',
          outcome: 'Shortlist ready',
          waitingOnYou: [
            {
              id: 'plan',
              question: 'Which plan?',
              options: [{ label: 'Pro', replyText: 'Go with Pro' }],
            },
          ],
        },
      ],
    };
    expect(
      decideRunDisplay(
        [step('a', true, call('present_visual', { input: handoff })), step('b', true)],
        'completed',
      ).askMessageIds,
    ).toEqual(['a']);
  });

  it('the reply is never also listed as an ask', () => {
    const d = decideRunDisplay(
      [step('a', true, call('fs_delete', { approvalRequested: true })), step('b', false)],
      'completed',
    );
    expect(d.replyMessageId).toBe('a');
    expect(d.askMessageIds).toEqual([]);
  });

  it('an output call puts its step and result rows in outputMessageIds; a refused visual does not', () => {
    const handoffInput = {
      title: 'Review',
      blocks: [{ kind: 'handoff', outcome: 'Ready', waitingOnYou: ['Approve send'] }],
    };
    const d = decideRunDisplay(
      [
        step('a', true, call('preview_email')),
        step('b', true, call('present_visual', { failed: true, input: handoffInput })),
        step('c', true),
      ],
      'completed',
    );
    expect(d.outputMessageIds).toEqual(['a', 'r-preview_email']);
    expect(d.askMessageIds).toEqual([]);
  });

  it('a step or tool result carrying an attachment stays in outputMessageIds', () => {
    const d = decideRunDisplay(
      [
        { ...step('a', true, call('browser_click')), hasAttachment: true },
        step('b', true, call('attach_file', { hasAttachment: true })),
        step('c', true),
      ],
      'completed',
    );
    expect(d.replyMessageId).toBe('c');
    expect(d.outputMessageIds).toEqual(['a', 'b', 'r-attach_file']);
  });

  it('failedSteps counts failed tool calls', () => {
    expect(
      decideRunDisplay(
        [
          step('a', true, call('x', { failed: true }), call('y', { failed: true })),
          step('b', true),
        ],
        'completed',
      ).failedSteps,
    ).toBe(2);
  });

  it('messageDisplay maps ids to reply, ask, output and step', () => {
    const d = {
      replyMessageId: 'r',
      askMessageIds: ['a'],
      outputMessageIds: ['o'],
      failedSteps: 0,
    };
    expect(['r', 'a', 'o', 's'].map((id) => messageDisplay(id, d))).toEqual([
      'reply',
      'ask',
      'output',
      'step',
    ]);
  });

  it('visualAsksPerson is false for a handoff with nothing waiting and for input that is not a visual', () => {
    expect(visualAsksPerson({ blocks: [{ kind: 'handoff', outcome: 'Done' }] })).toBe(false);
    expect(visualAsksPerson('not a visual')).toBe(false);
  });

  it.each([
    ['read_template', false, undefined, true],
    ['preview_email', false, undefined, true],
    ['present_visual', false, undefined, true],
    ['present_visual', true, undefined, false],
    ['GMAIL__GMAIL_SEND_EMAIL', false, undefined, true],
    ['use_plugin_tool', false, { tool: 'docs__GOOGLEDOCS_CREATE_DOCUMENT', arguments: {} }, true],
    [
      'use_plugin_tool',
      false,
      { tool: 'sheets__GOOGLESHEETS_CREATE_GOOGLE_SHEET1', arguments: {} },
      true,
    ],
    [
      'use_plugin_tool',
      false,
      { tool: 'slides__GOOGLESLIDES_CREATE_PRESENTATION', arguments: {} },
      true,
    ],
    ['use_plugin_tool', false, { tool: 'github__create_issue', arguments: {} }, false],
    ['use_plugin_tool', false, { notATool: true }, false],
    ['browser_click', false, undefined, false],
    ['fs_write', false, undefined, false],
  ] as const)('isOutputToolCall(%s, refused=%s) is %s', (name, refused, input, expected) => {
    expect(isOutputToolCall(name, refused, input)).toBe(expected);
  });

  it('keeps bridged Workspace plugin outputs in outputMessageIds', () => {
    expect(
      decideRunDisplay(
        [
          step(
            's1',
            false,
            call('use_plugin_tool', {
              input: { tool: 'docs__GOOGLEDOCS_CREATE_DOCUMENT', arguments: { title: 'Notes' } },
              resultMessageId: 'r1',
            }),
          ),
          step('s2', true),
        ],
        'completed',
      ),
    ).toEqual({
      replyMessageId: 's2',
      askMessageIds: [],
      askedMessageId: null,
      outputMessageIds: ['s1', 'r1'],
      failedSteps: 0,
    });
  });

  it('toolResultFailed reads isError and a connected app successful=false', () => {
    expect(toolResultFailed('x', { isError: true })).toBe(true);
    expect(toolResultFailed('GMAIL__GMAIL_SEND_EMAIL', { successful: false })).toBe(true);
    expect(
      toolResultFailed(
        'use_plugin_tool',
        { successful: false },
        { tool: 'GMAIL__GMAIL_SEND_EMAIL', arguments: {} },
      ),
    ).toBe(true);
    expect(
      toolResultFailed('use_plugin_tool', 'The tool reported an error.\nForbidden', {
        tool: 'docs__GOOGLEDOCS_CREATE_DOCUMENT',
        arguments: {},
      }),
    ).toBe(true);
    expect(toolResultFailed('browser_click', { successful: false })).toBe(false);
  });

  it('toolResultFailed reads stored JSON strings and tool adapter failure markers', () => {
    expect(toolResultFailed('x', '{"isError":true}')).toBe(true);
    expect(toolResultFailed('present_visual', '"present_visual failed: bad chart"')).toBe(true);
    expect(toolResultFailed('browser_click', 'click failed: no element')).toBe(true);
    expect(toolResultFailed('browser_click', 'browser_click failed: no element')).toBe(true);
    expect(toolResultFailed('shell', 'exit 1\ncommand not found')).toBe(true);
    expect(toolResultFailed('shell', 'shell "rm" failed: permission denied')).toBe(true);
    expect(toolResultFailed('shell', 'shell: the command was still running after 30s')).toBe(true);
    expect(toolResultFailed('shell', 'shell: the turn was cancelled')).toBe(false);
    expect(toolResultFailed('code_task', 'code_task · failed: compile error')).toBe(true);
    expect(toolResultFailed('code_task', 'code_task · stalled: no output')).toBe(true);
    expect(
      toolResultFailed('local_code_task', {
        outcome: { status: 'refused' },
        output: { text: 'local_code_task refused' },
      }),
    ).toBe(true);
    expect(toolResultFailed('fs_read', 'INVALID_ARGUMENTS: path is required')).toBe(true);
    expect(toolResultFailed('fs_read', 'POLICY_DENIED: blocked by policy')).toBe(true);
    expect(toolResultFailed('fs_read', 'hello')).toBe(false);
  });

  it('toolResultFailed treats INVALID_ARGUMENTS and historical Zod issue arrays as failures and excludes them from outputMessageIds', () => {
    const rawIssues = JSON.stringify([
      { code: 'invalid_type', path: ['subtitle'], message: 'Invalid input' },
    ]);
    expect(toolResultFailed('present_visual', 'INVALID_ARGUMENTS: blocks.0.unit: too long')).toBe(
      true,
    );
    expect(toolResultFailed('present_visual', rawIssues)).toBe(true);
    expect(toolResultFailed('present_visual', JSON.stringify(rawIssues))).toBe(true);
    expect(
      toolResultFailed('present_visual', [
        { code: 'custom', path: ['blocks', 0], message: 'bad block' },
      ]),
    ).toBe(true);
    expect(toolResultFailed('present_visual', '[{"id":1}]')).toBe(false);
    expect(toolResultFailed('present_visual', '[]')).toBe(false);

    const d = decideRunDisplay(
      [
        step('a', true, call('present_visual', { failed: true })),
        step('b', true, call('present_visual', { failed: false })),
        step('c', true),
      ],
      'completed',
    );
    expect(d.failedSteps).toBe(1);
    expect(d.outputMessageIds).toEqual(['b', 'r-present_visual']);
  });
});

describe('which step asked the person a question', () => {
  const input = { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] };
  const handoff = {
    title: 'Ready',
    blocks: [
      {
        kind: 'handoff',
        outcome: 'Draft ready',
        waitingOnYou: [
          { id: 'send', question: 'Send it?', options: [{ label: 'Yes', replyText: 'Send it.' }] },
        ],
      },
    ],
  };
  const ask = (over: Partial<RunToolCall> = {}) => call('ask_user', { input, ...over });

  it('names the step that asked, with or without text', () => {
    expect(decideRunDisplay([step('s1', true, ask())], 'completed')).toMatchObject({
      askedMessageId: 's1',
      askMessageIds: ['s1'],
    });
    expect(decideRunDisplay([step('s1', false, ask())], 'completed')).toMatchObject({
      askedMessageId: 's1',
      askMessageIds: [],
      outputMessageIds: ['s1', 'r-ask_user'],
    });
  });

  it('names a handoff with an open decision', () => {
    const shown = call('present_visual', { input: handoff });
    expect(decideRunDisplay([step('s1', true, shown)], 'completed').askedMessageId).toBe('s1');
  });

  it('names the last of several', () => {
    const steps = [step('s1', true, ask()), step('s2', true, ask()), step('s3', true)];
    expect(decideRunDisplay(steps, 'completed').askedMessageId).toBe('s2');
  });

  it('does not count a refused question or an approval as asking', () => {
    const refused = decideRunDisplay([step('s1', true, ask({ failed: true }))], 'completed');
    expect(refused).toMatchObject({
      askedMessageId: null,
      askMessageIds: [],
      outputMessageIds: [],
    });
    const approval = decideRunDisplay(
      [step('s1', true, call('shell', { approvalRequested: true, resultMessageId: null }))],
      'interrupted',
    );
    expect(approval).toMatchObject({ askedMessageId: null, askMessageIds: ['s1'] });
  });

  it('does not count a question that was never shown', () => {
    const cut = decideRunDisplay([step('s1', true, ask({ resultMessageId: null }))], 'aborted');
    expect(cut).toMatchObject({ askedMessageId: null, askMessageIds: [] });
    const cutHandoff = decideRunDisplay(
      [step('s1', true, call('present_visual', { input: handoff, resultMessageId: null }))],
      'aborted',
    );
    expect(cutHandoff).toMatchObject({ askedMessageId: null, askMessageIds: [] });
  });

  it('callAsksPerson reads both cards that ask', () => {
    expect(callAsksPerson('ask_user', input)).toBe(true);
    expect(callAsksPerson('ask_user', { questions: [] })).toBe(false);
    expect(callAsksPerson('present_visual', handoff)).toBe(true);
    expect(callAsksPerson('shell', input)).toBe(false);
  });

  it('a question that was shown is the person’s, a refused one is not', () => {
    expect(isOutputToolCall('ask_user', false)).toBe(true);
    expect(isOutputToolCall('ask_user', true)).toBe(false);
  });
});

it('toolResultFailed recognizes quoted-target fs errors, plugin bridge errors, and server refusal codes without false positives', () => {
  expect(toolResultFailed('fs_edit', 'fs_edit "/app.ts" failed: target not found')).toBe(true);
  expect(
    toolResultFailed('use_plugin_tool', 'gmail__send could not be called: server offline', {
      tool: 'gmail__send',
      arguments: {},
    }),
  ).toBe(true);
  expect(toolResultFailed('browser_click', 'STALE_REFERENCE: read page again')).toBe(true);
  expect(toolResultFailed('shell', 'Tests: 0 failed, 10 passed')).toBe(false);
  expect(toolResultFailed('shell', 'shell: the turn was cancelled')).toBe(false);
});
