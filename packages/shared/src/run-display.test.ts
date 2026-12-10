import { describe, expect, it } from 'vitest';
import {
  decideRunDisplay,
  isOutputToolCall,
  messageDisplay,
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
    ['read_template', false, true],
    ['preview_email', false, true],
    ['present_visual', false, true],
    ['present_visual', true, false],
    ['GMAIL__GMAIL_SEND_EMAIL', false, true],
    ['browser_click', false, false],
    ['fs_write', false, false],
  ] as const)('isOutputToolCall(%s, refused=%s) is %s', (name, refused, expected) => {
    expect(isOutputToolCall(name, refused)).toBe(expected);
  });

  it('toolResultFailed reads isError and a connected app successful=false', () => {
    expect(toolResultFailed('x', { isError: true })).toBe(true);
    expect(toolResultFailed('GMAIL__GMAIL_SEND_EMAIL', { successful: false })).toBe(true);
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
});
