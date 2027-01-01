import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ServerFrame } from '@crewaid/shared';
import { chatReducer, initialChatState, type ChatState } from '../src/renderer/state/chatReducer';
import {
  formatElapsed,
  liveStepLine,
  statusLabelForTool,
  WorkingIndicator,
} from '../src/renderer/components/WorkingIndicator';
import type { TranscriptMessage } from '../src/renderer/state/viewTypes';

/**
 * CC-44 — "it is working", while nothing has arrived to prove it.
 *
 * Reported from a live session: a message goes, the composer empties, and
 * nothing at all appears until the reply lands whole. The transcript can only
 * render what has arrived, so this state cannot be derived from content.
 *
 * Two clocks answer it now and they answer about different bots. The thread on
 * screen has a chat client, and whether it is producing is the client's own
 * fact — the shell reads it there, which is what starts the indicator the
 * instant a send lands. Every OTHER bot has no client, and the reducer's
 * `activityByBot` is what the sidebar and the right rail ask about those: it
 * takes its edges from the §4.2 frames, which are the only thing a window
 * hears about a bot it is not looking at.
 *
 * This suite is the reducer's half. Its earliest edge is the first thing the
 * server says about a turn — a BOT draft, or the status that opens it — and
 * its endings are the ones CC-25 guarantees plus a failure, plus the roster as
 * the durable repair for an ending whose frame never arrived. The send-side
 * edge is the client's and belongs to the shell that reads it.
 */

const BOT = 'clx1a2b3c4d5e6f7g8h9i0j1';
const PEER = 'clx2b3c4d5e6f7g8h9i0j1k2';
const MSG = 'clxaaaaaaaaaaaaaaaaaaaa1';

function frame(type: string, payload: unknown, botId: string | undefined = BOT): ServerFrame {
  return {
    id: '3f1a5c2e-9b47-4d81-a6f2-0e5c7b8d1234',
    type,
    ts: Date.now(),
    ...(botId === undefined ? {} : { botId }),
    payload,
  } as ServerFrame;
}

function apply(state: ChatState, ...frames: ServerFrame[]): ChatState {
  return frames.reduce((current, f) => chatReducer(current, { type: 'ws/frame', frame: f }), state);
}

/** The draft reply a turn opens with, as the server announces it. */
const draft = (fromBotId: string = BOT, author = 'BOT') => ({
  id: MSG,
  conversationId: 'clx9z8y7x6w5v4u3t2s1r0q9',
  author,
  fromBotId,
  content: '',
  parts: null,
  stopReason: null,
  chainId: null,
  hopCount: 0,
  createdAt: '2026-09-18T12:00:00.000Z',
  attachments: [],
});

/** A bot the server has said something about: a turn is under way. */
function working(state: ChatState = initialChatState): ChatState {
  return apply(state, frame('message.created', draft()));
}

describe('when a bot counts as working', () => {
  it('starts on the first thing the server says, before any content has arrived', () => {
    // The whole gap: on a reasoning model behind a tool call, the first token
    // is tens of seconds after the draft exists. A draft with no parts and no
    // text is still proof that a turn is running.
    expect(working().activityByBot[BOT]?.startedAt).toBeTypeOf('number');
  });

  it('does not restart the clock each time the turn announces itself again', () => {
    // The draft is created, the status goes THINKING, the status goes ACTING —
    // three announcements of one turn. The operator is reading the FIRST one.
    const first = working();
    const later = apply(
      first,
      frame('bot.status', { botId: BOT, status: 'THINKING' }),
      frame('bot.status', { botId: BOT, status: 'ACTING' }),
    );
    expect(later.activityByBot[BOT]?.startedAt).toBe(first.activityByBot[BOT]?.startedAt);
  });

  it('starts for a turn this client did not send', () => {
    // A routine, or a teammate's delegation (§6/M7).
    const woken = apply(initialChatState, frame('bot.status', { botId: BOT, status: 'ACTING' }));
    expect(woken.activityByBot[BOT]).toBeDefined();
  });

  it('does not count a message delivered FROM another bot as this bot working', () => {
    // §6/M7 stores an inter-bot message as a BOT row with the SENDER's id, so
    // it looks exactly like a draft reply. Nothing is composing it — it
    // arrived whole — and a spinner over a message that is already on screen
    // would run until the next status frame contradicted it.
    const delivered = apply(initialChatState, frame('message.created', draft(PEER)));
    expect(delivered.activityByBot[BOT]).toBeUndefined();
  });

  it('stops when the bot goes idle, which is the end CC-25 guarantees', () => {
    const done = apply(working(), frame('bot.status', { botId: BOT, status: 'IDLE' }));
    expect(done.activityByBot[BOT]).toBeUndefined();
  });

  it('stops when the bot is waiting on the operator, not on itself', () => {
    // An approval prompt is up. The bot is not working, and two competing
    // claims about what is happening is worse than one.
    const asked = apply(
      working(),
      frame('bot.status', { botId: BOT, status: 'AWAITING_APPROVAL' }),
    );
    expect(asked.activityByBot[BOT]).toBeUndefined();
  });

  it('stops when a turn fails', () => {
    // Whatever status frames do or do not arrive after it, a failed turn is an
    // ended turn.
    const failed = apply(working(), frame('error', { code: 'UNKNOWN', message: 'went wrong' }));
    expect(failed.activityByBot[BOT]).toBeUndefined();
  });

  it('stops when the roster says the turn this client never saw end is over', () => {
    // Every server-side ending writes a status, but a socket down for that one
    // frame would leave a spinner running forever. The roster is the durable
    // version of the same fact.
    const repaired = chatReducer(working(), {
      type: 'bots/loaded',
      bots: [{ id: BOT, status: 'IDLE' }] as never,
    });
    expect(repaired.activityByBot[BOT]).toBeUndefined();
  });

  it('leaves a bot the roster says is still working alone', () => {
    const stillWorking = chatReducer(working(), {
      type: 'bots/loaded',
      bots: [{ id: BOT, status: 'ACTING' }] as never,
    });
    expect(stillWorking.activityByBot[BOT]).toBeDefined();
  });
});

const AVATAR = { name: 'Nathan Bot', avatarColor: '#e0447c' };

describe('WorkingIndicator', () => {
  it('wears the bot itself rather than a spinner (CC-47)', () => {
    // The mascot already animates what it is doing, and this row sits where
    // the reply is about to appear. A generic spinner beside it would be a
    // second, worse answer to the same question.
    const acting = renderToStaticMarkup(
      <WorkingIndicator bot={AVATAR} startedAt={Date.now()} status="ACTING" />,
    );
    expect(acting).toContain('crewaid-mascot-body');
    expect(acting).toContain('data-activity="acting"');
    // And the ornaments a 32px row avatar normally cannot afford: this one is
    // alone on its line.
    expect(acting).toContain('crewaid-mascot-ring');
    expect(
      renderToStaticMarkup(
        <WorkingIndicator bot={AVATAR} startedAt={Date.now()} status="THINKING" />,
      ),
    ).toContain('crewaid-mascot-dot');
  });

  it('still looks alive before the first status frame arrives', () => {
    // Most of the gap this component exists for is before the server has said
    // anything, and a mascot standing perfectly still through it would be the
    // original bug wearing a face.
    const html = renderToStaticMarkup(<WorkingIndicator bot={AVATAR} startedAt={Date.now()} />);
    expect(html).toContain('data-activity="thinking"');
  });

  it('says what it is doing and for how long', () => {
    const html = renderToStaticMarkup(
      <WorkingIndicator bot={AVATAR} startedAt={Date.now() - 12_000} status="ACTING" />,
    );
    expect(html).toContain('Working for');
    expect(
      renderToStaticMarkup(
        <WorkingIndicator bot={AVATAR} startedAt={Date.now()} status="THINKING" />,
      ),
    ).toContain('Thinking for');
    // Before the first status frame — which is most of the gap this exists
    // for — the honest word is the general one.
    expect(
      renderToStaticMarkup(<WorkingIndicator bot={AVATAR} startedAt={Date.now()} />),
    ).toContain('Working for');
  });

  it('reads an elapsed time the way a person would say it', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(12_400)).toBe('12s');
    expect(formatElapsed(60_000)).toBe('1m');
    expect(formatElapsed(64_000)).toBe('1m 4s');
    expect(formatElapsed(2 * 3_600_000)).toBe('2h');
    expect(formatElapsed(2 * 3_600_000 + 4 * 60_000)).toBe('2h 4m');
    expect(formatElapsed(-5)).toBe('0s');
  });

  it("the working bubble shows the bot's latest step line with the elapsed time", () => {
    const html = renderToStaticMarkup(
      <WorkingIndicator
        bot={AVATAR}
        startedAt={Date.now() - 75_000}
        status="ACTING"
        phase="Checking the page"
        stepLine="Entering the Customer.io security code…"
      />,
    );
    expect(html).toContain('Entering the Customer.io security code…');
    expect(html).toContain('line-clamp-1');
    expect(html).toContain('1m 15s');
    expect(html).not.toContain('Checking the page');
  });

  it('before any text it shows the phase words', () => {
    const html = renderToStaticMarkup(
      <WorkingIndicator
        bot={AVATAR}
        startedAt={Date.now() - 5_000}
        status="ACTING"
        phase="Checking the page"
        stepLine={undefined}
      />,
    );
    expect(html).toContain('Checking the page for');
    expect(html).not.toContain('data-working-step-line');
  });

  it('liveStepLine extracts the latest single-line public step text from a live receipt', () => {
    const receiptMessage = (
      live: boolean,
      runIds: string[],
      texts: string[],
    ): TranscriptMessage => ({
      id: 'receipt:u1',
      author: 'BOT',
      parts: [
        {
          type: 'work-receipt',
          triggerId: 'u1',
          runIds,
          startedAt: 1000,
          workingMs: 0,
          steps: texts.length,
          failed: 0,
          live,
          stepMessageIds: texts.map((_, i) => `s${i}`),
          stepRows: texts.map((text, i) => ({
            id: `s${i}`,
            author: 'BOT' as const,
            parts: [{ type: 'text', text }],
            timeLabel: '10:00 AM',
            createdAt: 1000 + i,
            ...(i === texts.length - 1 && live ? { live: true as const } : {}),
          })),
        },
      ],
      timeLabel: '10:00 AM',
      createdAt: 1000,
    });

    expect(
      liveStepLine(
        [
          receiptMessage(
            true,
            ['run-1'],
            ['Opening the form', '<think>internal</think>Filling line 1\nwith details'],
          ),
        ],
        'run-1',
      ),
    ).toBe('Filling line 1 with details');
    // Falls back to the previous step's text when the newest step is tool-only (no text).
    expect(liveStepLine([receiptMessage(true, ['run-1'], ['Opening the form', ''])], 'run-1')).toBe(
      'Opening the form',
    );
    // Returns undefined when no step has visible text or the receipt is not live.
    expect(
      liveStepLine([receiptMessage(true, ['run-1'], ['<think>hidden</think>'])], 'run-1'),
    ).toBeUndefined();
    expect(
      liveStepLine([receiptMessage(false, ['run-1'], ['Finished step'])], 'run-1'),
    ).toBeUndefined();
    expect(liveStepLine([receiptMessage(true, ['run-1'], ['Other run'])], 'run-2')).toBeUndefined();
  });

  it('toTranscript unions server receipt runIds with a resumed live run so liveStepLine finds it and measures duration', async () => {
    const { toTranscript } = await import('../src/renderer/chat/uiMessage');
    const userMeta = {
      tanstack: { createdAt: '2026-12-10T10:00:00.000Z' },
      crewaid: {
        author: 'USER',
        fromBotId: null,
        runId: null,
        sequence: 0,
        stopReason: null,
        taskId: null,
        routineId: null,
        chainId: null,
        hopCount: 0,
        startsTopic: false,
        attachments: [],
      },
    };
    const liveMeta = {
      tanstack: { createdAt: '2026-12-10T10:01:00.000Z' },
      crewaid: {
        author: 'BOT',
        fromBotId: 'bot-1',
        runId: 'run-2',
        triggerId: 'u1',
        sequence: 5,
        stopReason: null,
        taskId: null,
        routineId: null,
        chainId: null,
        hopCount: 0,
        startsTopic: false,
        attachments: [],
      },
    };
    const wire = [
      { id: 'u1', role: 'user', content: 'Finish it', metadata: userMeta },
      { id: 'step-2', role: 'assistant', content: 'Resuming step 2…', metadata: liveMeta },
    ] as unknown as import('@ag-ui/core').Message[];
    const rows = toTranscript(wire, 'bot-1', true, {
      liveRunId: 'run-2',
      streamingTrigger: 'u1',
      receipts: [
        {
          triggerId: 'u1',
          runIds: ['run-1'],
          startedAt: new Date('2026-12-10T10:00:01.000Z'),
          endedAt: null,
          workingMs: 12_000,
          steps: 2,
          failed: 0,
        },
      ],
    });
    expect(liveStepLine(rows, 'run-2')).toBe('Resuming step 2…');

    // Once run-2 finishes, measured runDurations adds onto the server receipt's workingMs.
    const finished = toTranscript(
      [
        ...wire,
        { id: 'reply-2', role: 'assistant', content: 'Done!', metadata: liveMeta },
      ] as unknown as import('@ag-ui/core').Message[],
      'bot-1',
      false,
      {
        runStatuses: new Map([['run-2', 'completed']]),
        runDurations: new Map([['run-2', 8_000]]),
        receipts: [
          {
            triggerId: 'u1',
            runIds: ['run-1'],
            startedAt: new Date('2026-12-10T10:00:01.000Z'),
            endedAt: null,
            workingMs: 12_000,
            steps: 2,
            failed: 0,
          },
        ],
      },
    );
    const receipt = finished.find((row) => row.id === 'receipt:u1');
    const part = receipt?.parts[0] as { workingMs: number; runIds: string[] };
    expect(part.runIds).toEqual(['run-1', 'run-2']);
    expect(part.workingMs).toBe(20_000);
  });
});

describe('send_voice_note working label', () => {
  it('shows a human-readable voice recording label while send_voice_note runs', () => {
    expect(statusLabelForTool('send_voice_note')).toBe('Recording a voice note');
  });
});
