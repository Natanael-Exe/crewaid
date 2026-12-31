import { describe, expect, it, vi } from 'vitest';
import * as i18n from '../src/renderer/i18n/i18n';
import type { Message } from '@ag-ui/core';
import { openingMessageId } from '@crewaid/shared';
import {
  crewaidMetadataIn,
  createTranscriptProjection,
  toReceiptSteps,
  toTranscript,
  toTranscriptMessage,
} from '../src/renderer/chat/uiMessage';
import { workReceiptOf } from '../src/renderer/state/transcriptRows';
const SELF = 'clx1a2b3c4d5e6f7g8h9i0j1';
const PEER = 'clx2b3c4d5e6f7g8h9i0j1k2';
const TASK = 'clx3c4d5e6f7g8h9i0j1k2l3';
const AT = '2026-09-01T12:00:00.000Z';
const metadata = (over = {}) => ({
  tanstack: { createdAt: AT },
  crewaid: {
    author: 'BOT',
    fromBotId: SELF,
    runId: 'run',
    sequence: 0,
    stopReason: null,
    taskId: null,
    routineId: null,
    chainId: null,
    hopCount: 0,
    startsTopic: false,
    attachments: [],
    ...over,
  },
});
const message = (over: Partial<Message> = {}): Message =>
  ({ id: 'anchor', role: 'assistant', content: 'Hello', metadata: metadata(), ...over }) as Message;
const call = (args = '{"path":"a.md"}') =>
  message({
    toolCalls: [{ id: 'call', type: 'function', function: { name: 'read_file', arguments: args } }],
  });
/** The rows as projected, with each receipt opened to the steps it holds (D-259). */
const held = (rows: ReturnType<typeof toTranscript>) =>
  rows.flatMap((row) => workReceiptOf(row)?.stepRows ?? [row]);
const folded = (messages: Message[]) => {
  const rows = held(toTranscript(messages, SELF, false));
  const activity = rows[0]?.parts.find((part) => part.type === 'tool-activity') as {
    calls?: unknown[];
  };
  return activity.calls?.[0];
};
describe('native AG-UI transcript projection', () => {
  it('refreshes cached dates after a language change without rewriting the message', () => {
    const locale = vi.spyOn(i18n, 'currentLocale');
    try {
      const project = createTranscriptProjection(SELF);
      const original = message();
      locale.mockReturnValue('en');
      const english = project([original], false)[0];
      locale.mockReturnValue('fr');
      const french = project([original], false)[0];
      expect(french?.dateLabel).toBe(
        new Date(AT).toLocaleDateString('fr', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        }),
      );
      expect(french?.dateLabel).not.toBe(english?.dateLabel);
      expect(french?.parts).toEqual(english?.parts);
      expect(french?.createdAt).toBe(english?.createdAt);
      expect(project([original], false)[0]).toBe(french);
    } finally {
      locale.mockRestore();
    }
  });

  it('omits internal [System Event] triggers and retired system notices while keeping stops and ordinary messages', () => {
    const continuation =
      'Paused after 25 steps of work. Still working — carrying on for up to 3 more rounds.';
    const budgetNotice =
      'This workflow used its token budget (1,555,782 of 500,000 tokens), so new delegation is paused. Work already in progress can still finish and report back.';
    const systemEvent =
      '[System Event] Give the user one final handoff for this workflow. It used its token budget, so new work has stopped.';
    const rows = toTranscript(
      [
        message({
          id: 'internal-continuation',
          content: continuation,
          metadata: metadata({ author: 'SYSTEM' }),
        }),
        message({
          id: 'internal-budget',
          content: budgetNotice,
          metadata: metadata({ author: 'SYSTEM' }),
        }),
        message({
          id: 'internal-system-event',
          role: 'user',
          content: systemEvent,
          metadata: metadata({ author: 'USER' }),
        }),
        message({
          id: 'user',
          role: 'user',
          content: continuation,
          metadata: metadata({ author: 'USER' }),
        }),
        message({
          id: 'stop',
          content: 'The bot paused before finishing. Send a message to continue.',
          metadata: metadata({ author: 'SYSTEM' }),
        }),
      ],
      SELF,
      false,
    );
    expect(rows.map((row) => row.id)).toEqual(['user', 'stop']);
  });
  it('keeps settled rows stable even when the SDK clones unchanged messages', () => {
    const project = createTranscriptProjection(SELF);
    const old = message({ id: 'old', metadata: metadata({ runId: 'run-old' }) });
    const live = message({
      id: 'live',
      content: 'Writing',
      metadata: metadata({ runId: 'run-live' }),
    });
    const reading = { liveRunId: 'run-live' };
    const first = project([old, live], true, [], reading);
    const next = project([{ ...old }, { ...live, content: 'Writing more' }], true, [], reading);
    expect(next[0]).toBe(first[0]);
    // The run being read is held by its receipt, which follows its step.
    expect(next[1]?.id).toBe('receipt:request-0');
    expect(next[1]).not.toBe(first[1]);
    const finished = project([old, live], false);
    expect(finished.map((row) => row.id)).toEqual(['old', 'live']);
    expect(finished[1]?.live).toBeUndefined();
    expect(project([old, live], false)[1]).toBe(finished[1]);
    expect(project([message({ id: 'old', content: 'Edited' }), live], false)[0]).not.toBe(first[0]);
    expect(project([live], false)).toHaveLength(1);
  });
  it('uses product authors and sender ids, including teammate user-role messages', () => {
    const peer = toTranscriptMessage(
      message({ role: 'user', metadata: metadata({ author: 'BOT', fromBotId: PEER }) }),
      SELF,
    );
    expect(peer).toMatchObject({ author: 'BOT', fromBotId: PEER });
    expect(toTranscriptMessage(message(), SELF).fromBotId).toBeUndefined();
    expect(
      toTranscriptMessage(message({ metadata: metadata({ author: 'SYSTEM' }) }), SELF).author,
    ).toBe('SYSTEM');
    expect(
      toTranscriptMessage(message({ metadata: metadata({ author: 'TOOL' }) }), SELF).author,
    ).toBe('BOT');
  });
  it('falls back to the protocol role for unprojected or invalid metadata', () => {
    expect(crewaidMetadataIn({ id: 'u', role: 'user', content: '' }).author).toBe('USER');
    expect(crewaidMetadataIn({ id: 'a', role: 'assistant', content: '' }).author).toBe('BOT');
    expect(
      crewaidMetadataIn({
        id: 'bad',
        role: 'user',
        content: '',
        metadata: { crewaid: { author: 7 } },
      }).author,
    ).toBe('USER');
  });
  it('preserves dates, attachments, topic dividers, stop reasons and Work links', () => {
    expect(
      toTranscriptMessage(
        message({
          metadata: metadata({
            stopReason: 'MODEL_LIMIT',
            taskId: TASK,
            startsTopic: true,
            attachments: [
              { id: 'att', filename: 'notes.md', mimeType: 'text/markdown', sizeBytes: 12 },
            ],
          }),
        }),
        SELF,
      ),
    ).toMatchObject({
      createdAt: new Date(AT).getTime(),
      stopReason: 'MODEL_LIMIT',
      taskId: TASK,
      startsTopic: true,
      attachments: [{ filename: 'notes.md' }],
    });
    const empty = toTranscriptMessage(message(), SELF);
    expect('attachments' in empty).toBe(false);
    expect('taskId' in empty).toBe(false);
    expect('startsTopic' in empty).toBe(false);
  });
  it('renders string and multipart text, retaining unknown media for the fallback', () => {
    expect(toTranscriptMessage(message(), SELF).parts).toEqual([{ type: 'text', text: 'Hello' }]);
    const row = toTranscriptMessage(
      {
        id: 'u',
        role: 'user',
        content: [
          { type: 'text', text: 'Here' },
          { type: 'image', url: 'https://fixture/image.png' },
        ],
      } as Message,
      SELF,
    );
    expect(row.parts.map((part) => part.type)).toEqual(['text', 'image']);
  });
  it('folds reasoning and canonical tool results into their assistant anchor', () => {
    const rows = toTranscript(
      [
        { id: 'r', role: 'reasoning', content: 'Checking' },
        call(),
        { id: 'result', role: 'tool', toolCallId: 'call', content: 'Found' },
      ],
      SELF,
      false,
    );
    // A run cut on a call has no reply: the step and its thinking sit in the receipt.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe('receipt:request-0');
    expect(held(rows).map((row) => row.id)).toEqual(['anchor']);
    expect(JSON.stringify(held(rows)[0]?.parts)).toContain('Checking');
    expect(
      folded([call(), { id: 'result', role: 'tool', toolCallId: 'call', content: 'Found' }]),
    ).toMatchObject({ status: 'ok', output: 'Found' });
  });
  it('shows live reasoning before an assistant anchor exists and collapses it afterwards', () => {
    const reasoning: Message = { id: 'r', role: 'reasoning', content: 'Thinking' };
    expect(toTranscript([reasoning], SELF, true)[0]?.parts).toMatchObject([{ state: 'streaming' }]);
    expect(toTranscript([reasoning, message()], SELF, false)).toHaveLength(1);
    expect(
      toTranscript([reasoning, message()], SELF, false)[0]?.parts.some(
        (part) => (part as { state?: string }).state === 'streaming',
      ),
    ).toBe(false);
  });
  it('parses completed tool args and survives incomplete JSON', () => {
    expect(JSON.stringify(folded([call()]))).toContain('a.md');
    expect(folded([call('{"pa')])).toMatchObject({ toolName: 'read_file', status: 'running' });
  });
  it('distinguishes denied outputs from failed tool results', () => {
    expect(
      folded([
        call(),
        {
          id: 'denied',
          role: 'tool',
          toolCallId: 'call',
          content: '',
          metadata: { tanstack: { toolResultOutcome: 'denied' } },
        },
      ]),
    ).toMatchObject({ status: 'denied' });
    expect(
      folded([
        call(),
        { id: 'failed', role: 'tool', toolCallId: 'call', content: '', error: 'File missing' },
      ]),
    ).toMatchObject({ status: 'error', detail: 'File missing' });
  });
  it('reads a live output-error result as a failure with its message', () => {
    // A streamed TOOL_CALL_RESULT carries no `error` field, only TanStack's
    // state marker and its `{"error": ...}` envelope as content.
    expect(
      folded([
        call(),
        {
          id: 'live-failed',
          role: 'tool',
          toolCallId: 'call',
          content: JSON.stringify({ error: 'Input validation failed for tool read_file: path' }),
          metadata: { tanstack: { state: 'output-error' } },
        } as Message,
      ]),
    ).toMatchObject({
      status: 'error',
      detail: 'Input validation failed for tool read_file: path',
    });
  });
  it('renders rich stored tool text and structured output metadata', () => {
    expect(
      folded([
        call(),
        {
          id: 'rich',
          role: 'tool',
          toolCallId: 'call',
          content: 'serialized',
          metadata: {
            tanstack: {
              toolResult: {
                content: [
                  { type: 'text', content: 'one ' },
                  { type: 'text', content: 'two' },
                ],
              },
            },
          },
        },
      ]),
    ).toMatchObject({ output: 'one two' });
    const row = toTranscriptMessage(
      message({
        metadata: {
          tanstack: {
            structuredOutput: { status: 'complete', raw: '{"ok":true}' },
            uiResources: [{ type: 'ui-resource' }],
          },
        },
      }),
      SELF,
    );
    expect(row.parts.map((part) => part.type)).toContain('structured-output');
    expect(row.parts.map((part) => part.type)).toContain('ui-resource');
  });
  it('keeps server ordering and marks only the current assistant live', () => {
    const rows = toTranscript(
      [message({ id: 'first' }), { id: 'u', role: 'user', content: 'new' }],
      SELF,
      true,
    );
    expect(rows.map((row) => row.id)).toEqual(['first', 'u']);
    expect(rows.some((row) => row.live)).toBe(false);
  });
});

it('folds tool file attachments and stored ids onto the assistant row, preserving routine triggers', () => {
  const file = {
    id: 'clxfil00000000000000001',
    filename: 'report.md',
    mimeType: 'text/markdown',
    sizeBytes: 9,
  };
  const toolRow: Message = {
    id: 'tr_result',
    role: 'tool',
    toolCallId: 'call',
    content: 'Attached',
    metadata: metadata({ author: 'TOOL', attachments: [file, file] }),
  };
  const routine = message({
    id: 'trigger',
    role: 'user',
    metadata: metadata({ author: 'USER', routineId: TASK }),
  });
  const rows = toTranscript([routine, call(), toolRow], SELF, false);
  expect(rows.map((row) => row.id)).toEqual(['trigger', 'anchor']);
  expect(rows[0]?.routineId).toBe(TASK);
  expect(rows[1]?.foldedMessageIds).toEqual(['tr_result']);
  expect(rows[1]?.attachments).toEqual([{ ...file, kind: 'FILE', durationMs: null }]);
});

/**
 * D-259: step text is never shown as a message in the first place; what a
 * bot ends a request with is its reply, and the request's steps sit behind
 * one receipt.
 */
describe('step text stays out of the bubbles', () => {
  const you = {
    id: 'you',
    role: 'user',
    content: 'Check the export.',
    metadata: metadata({ author: 'USER', fromBotId: null, runId: null }),
  } as Message;
  const step = (
    id: string,
    text: string,
    calls: ReadonlyArray<{ id: string; name?: string; args?: string }> = [],
    over: Record<string, unknown> = {},
  ): Message =>
    message({
      id,
      content: text,
      metadata: metadata({ triggerId: 'you', ...over }),
      ...(calls.length === 0
        ? {}
        : {
            toolCalls: calls.map((call) => ({
              id: call.id,
              type: 'function' as const,
              function: { name: call.name ?? 'read_file', arguments: call.args ?? '{}' },
            })),
          }),
    });
  const result = (id: string, toolCallId: string, content = 'ok'): Message =>
    ({
      id,
      role: 'tool',
      toolCallId,
      content,
      metadata: metadata({ author: 'TOOL', triggerId: 'you' }),
    }) as Message;
  const speech = (rows: ReturnType<typeof toTranscript>) =>
    rows
      .filter((row) => row.author === 'BOT')
      .flatMap((row) =>
        row.parts.flatMap((part) =>
          part.type === 'text' ? [String((part as { text?: unknown }).text)] : [],
        ),
      );
  const receipts = (rows: ReturnType<typeof toTranscript>) =>
    rows.flatMap((row) => row.parts.filter((part) => part.type === 'work-receipt'));

  it('a finished request shows only its reply, with one receipt for its steps', () => {
    const rows = toTranscript(
      [you, step('a1', 'Checking.', [{ id: 'c1' }]), result('t1', 'c1'), step('a2', 'Done.')],
      SELF,
      false,
    );
    expect(speech(rows)).toEqual(['Done.']);
    expect(rows.map((row) => row.id)).toEqual(['you', 'receipt:you', 'a2']);
    expect(receipts(rows)).toEqual([
      expect.objectContaining({
        type: 'work-receipt',
        triggerId: 'you',
        steps: 2,
        failed: 0,
        live: false,
        stepMessageIds: ['a1'],
      }),
    ]);
  });

  it('while generating, no step text is a bubble', () => {
    const rows = toTranscript([you, step('a1', 'Checking.', [{ id: 'c1' }])], SELF, true);
    expect(speech(rows)).toEqual([]);
    expect(receipts(rows)).toEqual([
      expect.objectContaining({ live: true, stepMessageIds: ['a1'] }),
    ]);
    // The step streaming now is the receipt's last; no row is a reply being written.
    expect(rows.some((row) => row.live === true)).toBe(false);
  });

  describe('the opening line of a run', () => {
    // As streamed: no Crewaid metadata, only the id names its run.
    const opening = (content: string) =>
      ({ id: openingMessageId('run'), role: 'assistant', content }) as Message;

    it('is a bubble while the run works, above the work', () => {
      const alone = toTranscript([you, opening('On it, checking now.')], SELF, true);
      expect(alone.map((row) => row.id)).toEqual(['you', openingMessageId('run')]);

      const rows = toTranscript(
        [you, opening('On it, checking now.'), step('a1', 'Checking.', [{ id: 'c1' }])],
        SELF,
        true,
      );
      expect(rows.map((row) => row.id)).toEqual(['you', openingMessageId('run'), 'receipt:you']);
      expect(speech(rows)).toEqual(['On it, checking now.']);
    });

    it('stays a bubble beside the reply once the run ended, and is no step', () => {
      const messages = [
        you,
        opening('On it, checking now.'),
        step('a1', 'Checking.', [{ id: 'c1' }]),
        result('t1', 'c1'),
        step('a2', 'All 40 rows match.'),
      ];
      const rows = toTranscript(messages, SELF, false, {
        runStatuses: new Map([['run', 'completed']]),
      });
      expect(speech(rows)).toEqual(['On it, checking now.', 'All 40 rows match.']);
      expect(receipts(rows)).toEqual([expect.objectContaining({ stepMessageIds: ['a1'] })]);
      expect(toReceiptSteps(messages, SELF).map((row) => row.id)).not.toContain(
        openingMessageId('run'),
      );
    });

    it('leaves no empty bubble when it was withdrawn', () => {
      expect(speech(toTranscript([you, opening('')], SELF, true))).toEqual([]);
    });
  });

  it('a run cut before it finished has no reply: every text is a step', () => {
    const rows = toTranscript(
      [
        you,
        step('a1', 'Checking.', [{ id: 'c1' }]),
        result('t1', 'c1'),
        step('a2', 'Next.', [{ id: 'c2' }]),
      ],
      SELF,
      false,
    );
    expect(speech(rows)).toEqual([]);
    expect(receipts(rows)).toEqual([expect.objectContaining({ stepMessageIds: ['a1', 'a2'] })]);
  });

  it('a request the person stopped keeps its “interrupted” note on its receipt', () => {
    // The partial text is a step, but the note is a failure, which is never hidden.
    const rows = createTranscriptProjection(SELF)(
      [
        you,
        step('a1', 'Checking.', [{ id: 'c1' }]),
        result('t1', 'c1'),
        step('a2', 'Half an ans', [], { stopReason: 'interrupted' }),
      ],
      false,
      [],
      { runStatuses: new Map([['run', 'interrupted']]) },
    );
    expect(speech(rows)).toEqual([]);
    expect(rows.map((row) => row.id)).toEqual(['you', 'receipt:you']);
    expect(rows[1]?.stopReason).toBe('interrupted');
  });

  it('a request that finished leaves its receipt without a note', () => {
    const rows = toTranscript(
      [
        you,
        step('a1', 'Checking.', [{ id: 'c1' }], { stopReason: 'tool-calls' }),
        result('t1', 'c1'),
        step('a2', 'Done.', [], { stopReason: 'stop' }),
      ],
      SELF,
      false,
    );
    expect(rows.find((row) => row.id === 'receipt:you')?.stopReason).toBeUndefined();
  });

  it('an approval step’s text stays a bubble', () => {
    const approvals = [
      {
        toolCallId: 'c1',
        turnId: 'run',
        toolName: 'GMAIL__GMAIL_SEND_EMAIL',
        args: {},
        binding: {},
      },
    ] as unknown as Parameters<ReturnType<typeof createTranscriptProjection>>[2];
    const rows = createTranscriptProjection(SELF)(
      [you, step('a1', 'Send this to Dana?', [{ id: 'c1', name: 'GMAIL__GMAIL_SEND_EMAIL' }])],
      false,
      approvals,
    );
    expect(speech(rows)).toEqual(['Send this to Dana?']);
  });

  it('an approval step’s text is a bubble while its run is still live', () => {
    const approvals = [
      {
        toolCallId: 'c1',
        turnId: 'run',
        toolName: 'GMAIL__GMAIL_SEND_EMAIL',
        args: {},
        binding: {},
      },
    ] as unknown as Parameters<ReturnType<typeof createTranscriptProjection>>[2];
    const rows = createTranscriptProjection(SELF)(
      [you, step('a1', 'Send this to Dana?', [{ id: 'c1', name: 'GMAIL__GMAIL_SEND_EMAIL' }])],
      true,
      approvals,
      { streamingTrigger: 'you' },
    );
    expect(speech(rows)).toEqual(['Send this to Dana?']);
  });

  it('the text beside a question is a bubble, live and once the run ended', () => {
    const args = JSON.stringify({
      questions: [{ question: 'Which?', options: [{ label: 'Old' }, { label: 'New' }] }],
    });
    const asked = [
      you,
      step('a1', 'Two files match.', [{ id: 'c1', name: 'ask_user', args }]),
      result('t1', 'c1', 'Question shown. The answer arrives as the next message.'),
    ];
    expect(
      speech(createTranscriptProjection(SELF)(asked, true, [], { streamingTrigger: 'you' })),
    ).toEqual(['Two files match.']);
    expect(speech(toTranscript(asked, SELF, false))).toEqual(['Two files match.']);
  });

  it('the text beside a refused question is a step', () => {
    const rows = toTranscript(
      [
        you,
        step('a1', 'Asking.', [{ id: 'c1', name: 'ask_user', args: '{"questions":[]}' }]),
        result('t1', 'c1', 'INVALID_ARGUMENTS: questions: too small'),
        step('a2', 'Which file do you mean?'),
      ],
      SELF,
      false,
    );
    expect(speech(rows)).toEqual(['Which file do you mean?']);
  });

  it('an output row shows its card and not its text', () => {
    const rows = toTranscript(
      [
        you,
        step('a1', 'Here is the chart.', [{ id: 'c1', name: 'present_visual' }]),
        result('t1', 'c1'),
        step('a2', 'Done.'),
      ],
      SELF,
      false,
    );
    expect(speech(rows)).toEqual(['Done.']);
    const output = rows.find((row) => row.id === 'a1');
    expect(output).toBeDefined();
    expect(output?.parts.length).toBeGreaterThan(0);
    expect(output?.parts.some((part) => part.type === 'text')).toBe(false);
  });

  it('hydrated display wins over the client’s own decision', () => {
    const rows = toTranscript(
      [
        you,
        step('a1', 'Checking.', [{ id: 'c1' }], { display: 'reply' }),
        result('t1', 'c1'),
        step('a2', 'Done.', [], { display: 'step' }),
      ],
      SELF,
      false,
    );
    expect(speech(rows)).toEqual(['Checking.']);
    expect(receipts(rows)).toEqual([expect.objectContaining({ stepMessageIds: ['a2'] })]);
  });

  it('a request whose run failed keeps its receipt and its notice, and no reply', () => {
    const notice = message({
      id: 'stop',
      content: 'This turn stopped after 25 steps.',
      metadata: metadata({ author: 'SYSTEM' }),
    });
    const rows = createTranscriptProjection(SELF)(
      [you, step('a1', 'Checking.'), notice],
      false,
      [],
      { runStatuses: new Map([['run', 'failed']]) },
    );
    expect(speech(rows)).toEqual([]);
    expect(rows.map((row) => row.id)).toEqual(['you', 'receipt:you', 'stop']);
  });

  it('uses the server’s receipt for a request whose steps were not sent', () => {
    const rows = createTranscriptProjection(SELF)([you, step('a9', 'Done.')], false, [], {
      receipts: [
        {
          triggerId: 'you',
          runIds: ['run'],
          startedAt: new Date(AT),
          endedAt: new Date(Date.parse(AT) + 7_440_000),
          workingMs: 7_440_000,
          steps: 40,
          failed: 2,
        },
      ],
    });
    expect(speech(rows)).toEqual(['Done.']);
    expect(rows.map((row) => row.id)).toEqual(['you', 'receipt:you', 'a9']);
    expect(receipts(rows)).toEqual([
      expect.objectContaining({ workingMs: 7_440_000, steps: 40, failed: 2, stepMessageIds: [] }),
    ]);
  });

  it('a quick answer with nothing behind it gets no receipt', () => {
    const rows = toTranscript([you, step('a1', 'Hi!')], SELF, false);
    expect(rows.map((row) => row.id)).toEqual(['you', 'a1']);
  });

  it('keeps consecutive non-run bot rows (welcome lines and standalone voice replies) visible', () => {
    const rows = toTranscript(
      [
        message({
          id: 'w1',
          content: 'Hi E2E, I’m Crewaid.',
          metadata: metadata({ runId: null }),
        }),
        message({
          id: 'w2',
          content: 'I’m your assistant.',
          metadata: metadata({
            runId: null,
            attachments: [
              {
                id: 'v1',
                filename: 'reply.wav',
                mimeType: 'audio/wav',
                sizeBytes: 1200,
                kind: 'VOICE_NOTE',
                durationMs: 1000,
              },
            ],
          }),
        }),
        message({
          id: 'w3',
          content: 'The full reply includes this detail.',
          metadata: metadata({ runId: null }),
        }),
      ],
      SELF,
      false,
    );
    expect(rows.map((row) => row.id)).toEqual(['w1', 'w2', 'w3']);
    expect(receipts(rows)).toEqual([]);
    expect(speech(rows)).toEqual([
      'Hi E2E, I’m Crewaid.',
      'I’m your assistant.',
      'The full reply includes this detail.',
    ]);
  });

  it('keeps bridged use_plugin_tool Workspace output calls as visible output cards', () => {
    const docStep: Message = {
      id: 'a1',
      role: 'assistant',
      content: 'Creating doc…',
      toolCalls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'use_plugin_tool',
            arguments: JSON.stringify({
              tool: 'docs__GOOGLEDOCS_CREATE_DOCUMENT',
              arguments: { title: 'Session notes' },
            }),
          },
        },
      ],
      metadata: metadata({}),
    };
    const docResult: Message = {
      id: 't1',
      role: 'tool',
      toolCallId: 'c1',
      content: JSON.stringify({ title: 'Session notes', documentUrl: 'https://docs.example/1' }),
      metadata: metadata({ author: 'TOOL' }),
    };
    const rows = toTranscript([you, docStep, docResult, step('a2', 'Ready.')], SELF, false);
    const out = rows.find((row) => row.id === 'a1');
    expect(out?.display).toBe('output');
    const activity = out?.parts.find((part) => part.type === 'tool-activity') as
      { readonly calls?: ReadonlyArray<{ readonly toolName?: string }> } | undefined;
    expect(activity?.calls?.map((c) => c.toolName)).toEqual(['docs__GOOGLEDOCS_CREATE_DOCUMENT']);
    expect(speech(rows)).toEqual(['Ready.']);
  });

  it('attaches deduplicated live webSources from successful web_search and web_fetch steps onto the final reply', () => {
    const searchPayload = JSON.stringify({
      query: 'acme pricing 2026',
      results: [
        {
          title: 'Acme Pricing',
          url: 'https://www.acme.io/pricing/',
          domain: 'acme.io',
          publishedDate: '2026-03-01',
          highlights: ['Plans start at $20/mo.'],
        },
        {
          title: 'Acme Docs',
          url: 'https://docs.acme.io/guide',
          domain: 'docs.acme.io',
          highlights: ['Guide excerpt.'],
        },
      ],
    });
    const fetchPayload = JSON.stringify({
      pages: [
        {
          url: 'https://acme.io/pricing#tiers',
          title: 'Duplicate Acme Pricing',
          domain: 'acme.io',
          text: 'Duplicate canonical URL',
        },
        {
          url: 'https://blog.acme.io/launch',
          title: 'Launch Post',
          domain: 'blog.acme.io',
          text: 'Launched today.',
        },
        {
          url: 'https://broken.acme.io/page',
          title: 'Broken',
          domain: 'broken.acme.io',
          error: 'CRAWL_TIMEOUT',
        },
      ],
    });

    const rows = toTranscript(
      [
        you,
        step('a1', 'Searching...', [
          {
            id: 'c-search',
            name: 'web_search',
            args: JSON.stringify({ query: 'acme pricing 2026' }),
          },
          {
            id: 'c-fetch',
            name: 'web_fetch',
            args: JSON.stringify({ urls: ['https://blog.acme.io/launch'] }),
          },
          { id: 'c-fail', name: 'web_search', args: JSON.stringify({ query: 'fail' }) },
        ]),
        result('t1', 'c-search', searchPayload),
        result('t2', 'c-fetch', fetchPayload),
        result('t3', 'c-fail', 'web_search failed: rate limited'),
        step('a2', 'Here is the [Acme Pricing](https://acme.io/pricing) summary.'),
      ],
      SELF,
      false,
    );

    const reply = rows.find((row) => row.id === 'a2');
    const receipt = rows.find((row) => row.id === 'receipt:you');
    expect(reply?.webSources).toEqual([
      {
        url: 'https://www.acme.io/pricing/',
        title: 'Acme Pricing',
        domain: 'acme.io',
        publishedDate: '2026-03-01',
      },
      {
        url: 'https://docs.acme.io/guide',
        title: 'Acme Docs',
        domain: 'docs.acme.io',
      },
      {
        url: 'https://blog.acme.io/launch',
        title: 'Launch Post',
        domain: 'blog.acme.io',
      },
    ]);
    expect(receipt?.webSources).toBeUndefined();
  });

  it('attaches sources to an unclassified reply only within its own request', () => {
    const source = { url: 'https://acme.io/docs', title: 'Docs', domain: 'acme.io' };
    const rows = toTranscript(
      [
        you,
        step('search', '', [{ id: 'search-call', name: 'web_search' }]),
        result('found', 'search-call', JSON.stringify({ results: [source] })),
        step('fallback', 'See the docs.', [], { runId: null }),
        { ...you, id: 'other' },
        step('later', 'Another answer.', [], { runId: null, triggerId: 'other' }),
      ],
      SELF,
      false,
    );
    expect(rows.find((row) => row.id === 'fallback')?.webSources).toEqual([source]);
    expect(rows.find((row) => row.id === 'later')?.webSources).toBeUndefined();
  });

  it('attaches receipt.webSources onto the final reply in slim hydration and refreshes cache when sources change', () => {
    const project = createTranscriptProjection(SELF);
    const replyMsg = step('a9', 'Done with sources.', [], { display: 'reply' });
    const sourcesV1 = [
      {
        url: 'https://docs.acme.io/pricing',
        title: 'Acme Docs Pricing',
        domain: 'docs.acme.io',
      },
    ];
    const sourcesV2 = [
      ...sourcesV1,
      {
        url: 'https://blog.acme.io/news',
        title: 'Acme News',
        domain: 'blog.acme.io',
      },
    ];

    const first = project([you, replyMsg], false, [], {
      receipts: [
        {
          triggerId: 'you',
          runIds: ['run'],
          startedAt: new Date(AT),
          endedAt: new Date(Date.parse(AT) + 5_000),
          workingMs: 5_000,
          steps: 2,
          failed: 0,
          webSources: sourcesV1,
        },
      ],
    });
    const firstReply = first.find((row) => row.id === 'a9');
    expect(firstReply?.webSources).toEqual(sourcesV1);

    const second = project([you, replyMsg], false, [], {
      receipts: [
        {
          triggerId: 'you',
          runIds: ['run'],
          startedAt: new Date(AT),
          endedAt: new Date(Date.parse(AT) + 5_000),
          workingMs: 5_000,
          steps: 2,
          failed: 0,
          webSources: sourcesV2,
        },
      ],
    });
    const secondReply = second.find((row) => row.id === 'a9');
    expect(secondReply).not.toBe(firstReply);
    expect(secondReply?.webSources).toEqual(sourcesV2);
  });
});
