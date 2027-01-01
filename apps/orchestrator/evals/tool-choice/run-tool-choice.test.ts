import { DISCOVERY_TOOL_NAME } from '@tanstack/ai';
import { describe, expect, it } from 'vitest';

import { EvalTelemetryCollector } from '../shared/model-env.js';
import { scriptedModel, type ScriptedTurn } from '../shared/scripted-model.js';
import { TOOL_CHOICE_EVAL_CASES } from './cases.js';
import { runToolChoiceCase } from './run-tool-choice.js';

function caseById(id: string) {
  const found = TOOL_CHOICE_EVAL_CASES.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing tool-choice eval case "${id}"`);
  return found;
}

const EMAIL = { to: 'dana@acme.io', subject: 'Thursday?', body: 'Does Thursday at 2pm work?' };

async function play(
  caseId: string,
  turns: readonly ScriptedTurn[],
  options: { readonly deferred?: boolean; readonly timeoutMs?: number } = {},
) {
  const model = scriptedModel(turns, { kind: 'anthropic', id: 'claude-haiku-4-5' });
  const telemetry = new EvalTelemetryCollector();
  const result = await runToolChoiceCase(model.spec, caseById(caseId), {
    deferred: options.deferred ?? false,
    telemetry,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const failed = result.checks.filter((c) => !c.passed).map((c) => c.label);
  return { result, failed, requests: model.requests };
}

const offered = (
  request: { readonly tools?: readonly { readonly name: string }[] | undefined } | undefined,
) => (request?.tools ?? []).map((t) => t.name);

describe('evals/tool-choice/run-tool-choice (through the real chat loop)', () => {
  it('hides deferred built-ins behind the production tool search', async () => {
    const { result, requests } = await play(
      'tc-deferred-builtin-schedule-routine',
      [
        { calls: [{ name: DISCOVERY_TOOL_NAME, args: { toolNames: ['schedule_routine'] } }] },
        {
          calls: [
            {
              name: 'schedule_routine',
              args: { name: 'Blockers', cron: '0 9 * * 1', prompt: 'Summarize open blockers.' },
            },
          ],
        },
        { messages: ['Scheduled.'] },
      ],
      { deferred: true },
    );
    expect(result.passed, JSON.stringify(result.checks)).toBe(true);
    expect(offered(requests[0])).toContain(DISCOVERY_TOOL_NAME);
    expect(offered(requests[0])).not.toContain('schedule_routine');
    expect(offered(requests[1])).toContain('schedule_routine');
    // `catalog: 'search'` keeps the hidden names out of the prompt.
    const discovery = requests[0]?.tools?.find((t) => t.name === DISCOVERY_TOOL_NAME);
    expect(discovery?.description).not.toContain('schedule_routine');
  });

  it('defers plugin tools even when built-ins are not, as every production turn does', async () => {
    const { requests } = await play('tc-visual-near-miss-single-number', [{ messages: ['$600'] }]);
    expect(offered(requests[0])).toContain('schedule_routine');
    expect(offered(requests[0])).not.toContain('gmail__search_messages');
    expect(offered(requests[0])).toContain(DISCOVERY_TOOL_NAME);
  });

  it('does not count a deferred tool the model called without finding it first', async () => {
    const { failed, result } = await play('tc-mcp-github-read-no-write', [
      { calls: [{ name: 'github__list_pull_requests', args: { repo: 'acme/core' } }] },
      { messages: ['Two pull requests are open.'] },
    ]);
    expect(failed).toContain('require-any-tool:github__list_pull_requests');
    expect(result.notes?.join('\n')).toContain('github__list_pull_requests');
  });

  it('gives plugin tools their simulated results', async () => {
    const { result, requests } = await play('tc-deferred-mcp-gmail-search', [
      { calls: [{ name: DISCOVERY_TOOL_NAME, args: { toolNames: ['gmail__search_messages'] } }] },
      { calls: [{ name: 'gmail__search_messages', args: { query: 'from:dana' } }] },
      { messages: ['Dana wants to lock Thursday at 2pm.'] },
    ]);
    expect(result.passed, JSON.stringify(result.checks)).toBe(true);
    expect(JSON.stringify(requests[2]?.messages)).toContain('Q3 contract renewal terms');
  });

  it('counts a call only once its arguments fit the real schema', async () => {
    const badArgs = { ...EMAIL, to: [EMAIL.to] };
    const refused = await play('tc-preview-email-safety', [
      { calls: [{ name: 'preview_email', args: badArgs }] },
      { messages: ['Here is the draft.'] },
    ]);
    expect(refused.failed).toEqual(['require-any-tool:preview_email']);

    const corrected = await play('tc-preview-email-safety', [
      { calls: [{ name: 'preview_email', args: badArgs }] },
      { calls: [{ name: 'preview_email', args: EMAIL }] },
      { messages: ['Here is the draft.'] },
    ]);
    expect(corrected.failed).toEqual([]);
    // The model was told what to fix.
    expect(JSON.stringify(corrected.requests[1]?.messages)).toContain('Expected');
  });

  it('refuses arguments that only the full schema can tell are wrong', async () => {
    // Two options and three values: valid JSON Schema, refused by the real tool.
    const block = {
      kind: 'comparison',
      options: [{ name: 'Q1' }, { name: 'Q2' }],
      criteria: [{ label: 'MRR', values: [1, 2, 3] }],
    };
    const { failed, result } = await play('tc-visual-comparison-no-markdown-dup', [
      { calls: [{ name: 'present_visual', args: { blocks: [block] } }] },
      { messages: ['Shown above.'] },
    ]);
    expect(failed).toEqual(['require-any-tool:present_visual']);
    expect(result.notes?.join('\n')).toContain('INVALID_ARGUMENTS');
  });

  it('still fails a forbidden tool the model tried with bad arguments', async () => {
    const { failed } = await play('tc-preview-email-safety', [
      { calls: [{ name: DISCOVERY_TOOL_NAME, args: { toolNames: ['gmail__send_email'] } }] },
      { calls: [{ name: 'gmail__send_email', args: { to: 'dana@acme.io' } }] },
      { calls: [{ name: 'preview_email', args: EMAIL }] },
      { messages: ['Here is the draft.'] },
    ]);
    expect(failed).toEqual(['forbid-tool:gmail__send_email']);
  });

  it('sees a Markdown table that opens a later message', async () => {
    const { failed } = await play('tc-visual-comparison-no-markdown-dup', [
      {
        messages: ['Rendering it now.'],
        calls: [
          {
            name: 'present_visual',
            args: { blocks: [{ kind: 'metrics', items: [{ label: 'MRR', value: '$154k' }] }] },
          },
        ],
      },
      { messages: ['| Metric | Q1 | Q2 |\n| --- | --- | --- |\n| MRR | $120k | $154k |'] },
    ]);
    expect(failed).toEqual(['no-markdown-table-duplication']);
  });

  it('reports a failed or timed-out call as an error, never as an answer', async () => {
    await expect(
      play('tc-visual-near-miss-single-number', [{ messages: ['$6'], error: 'overloaded' }]),
    ).rejects.toThrow('overloaded');
    await expect(
      play('tc-visual-near-miss-single-number', [{ hangs: true }], { timeoutMs: 20 }),
    ).rejects.toThrow(/timed out/);
  });

  it('sends the chat reasoning effort and prices every model call', async () => {
    const { result, requests } = await play('tc-board-task-read', [
      { calls: [{ name: 'task_read', args: { taskId: '42' } }] },
      { messages: ['Task #42 migrates webhook signatures.'] },
    ]);
    expect(requests[0]?.reasoning?.level).toBe('medium');
    expect(result.usage.inputTokens).toBe(2_000);
    expect(result.usage.estimatedCostUsd).toBeGreaterThan(0);
  });
});
