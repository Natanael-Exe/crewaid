import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bot } from '@crewaid/shared';
import type { Message } from '@ag-ui/core';
import { createTranscriptProjection, toTranscript } from '../src/renderer/chat/uiMessage';
import { Transcript } from '../src/renderer/components/Transcript';
import { textOfPart } from '../src/renderer/state/transcriptRows';
import { nextLocalId, readPersistedQueues } from '../src/renderer/state/messageQueue';
import type { TranscriptMessage } from '../src/renderer/state/viewTypes';

const SELF = 'clx1a2b3c4d5e6f7g8h9i0j1';

const BOT = {
  id: SELF,
  userId: 'clx1a2b3c4d5e6f7g8h9i0j9',
  name: 'Gideon',
  role: 'Marketing Project Manager',
  avatarColor: '#8b6f47',
  systemPrompt: '',
  modelId: 'default',
  autoReviewRules: [],
  status: 'IDLE',
  createdAt: '2026-11-25T11:00:00.000Z',
  updatedAt: '2026-11-25T11:00:00.000Z',
} as unknown as Bot;

function render(messages: readonly TranscriptMessage[], showBotWork = false): string {
  return renderToStaticMarkup(
    <Transcript
      bot={BOT}
      peers={[{ id: SELF, name: 'Gideon', role: 'PM', avatarColor: '#8b6f47' }]}
      historyLoaded
      showBotWork={showBotWork}
      connection={{ status: 'connected', attempt: 0, retryDelayMs: null }}
      messages={messages}
      pending={[]}
      onSend={() => {}}
      onStop={() => {}}
      onFiles={() => {}}
      onRemovePending={() => {}}
      onRetryPending={() => {}}
    />,
  );
}

const REPEATED_LOG = Array.from(
  { length: 8 },
  () => 'WARN retrying upstream request after timeout',
).join('\n');

describe('a person’s own words are never run through the bot-speech projection', () => {
  it('shows and copies a pasted log with repeated lines verbatim', () => {
    const projected = toTranscript(
      [{ id: 'u1', role: 'user', content: `Why does this keep happening?\n${REPEATED_LOG}` }],
      SELF,
      false,
    );
    const html = render(projected);
    expect(html).toContain('Why does this keep happening?');
    expect(html).toContain('WARN retrying upstream request after timeout');
    expect(projected[0]?.parts.map(textOfPart).join('')).toContain(REPEATED_LOG);
  });

  it('keeps an XML snippet with reasoning-like tags in a user message', () => {
    const projected = toTranscript(
      [{ id: 'u1', role: 'user', content: 'Wrap the summary in <analysis>like this</analysis> please' }],
      SELF,
      false,
    );
    expect(projected[0]?.parts.map(textOfPart).join('')).toContain('<analysis>like this</analysis>');
  });

  it('still hides a bot reply that is a runaway repetition loop', () => {
    const projected = toTranscript(
      [{ id: 'b1', role: 'assistant', content: REPEATED_LOG } as Message],
      SELF,
      false,
    );
    expect(projected[0]?.parts.map(textOfPart).join('')).toBe('');
  });
});

describe('what a bot says stays in the chat, whatever it does next', () => {
  const step = (n: number, text: string): Message[] => [
    {
      id: `step-${n}`,
      role: 'assistant',
      content: text,
      toolCalls: [{ id: `c${n}`, type: 'function', function: { name: 'fs_read', arguments: '{}' } }],
    } as Message,
    { id: `r${n}`, role: 'tool', toolCallId: `c${n}`, content: 'ok' } as Message,
  ];
  // Well past one line: a long message is still a message.
  const LONG = Array.from({ length: 80 }, (_, n) => `finding${n}`).join(' ');
  const run: Message[] = [
    { id: 'u1', role: 'user', content: 'Run the daily check.' },
    ...step(1, 'Daily run started.'),
    ...step(2, 'Picking up on Customer.io.'),
    ...step(3, LONG),
    { id: 'final', role: 'assistant', content: 'All done.' } as Message,
  ];
  const spoken = (rows: ReturnType<typeof toTranscript>) =>
    rows.flatMap((row) =>
      row.author === 'BOT'
        ? row.parts.filter((part) => part.type === 'text').map((part) => textOfPart(part).trim())
        : [],
    );
  const SAID = ['Daily run started.', 'Picking up on Customer.io.', LONG, 'All done.'];

  it('never takes a message back as the run goes on', () => {
    const project = createTranscriptProjection(SELF);
    let before: string[] = [];
    for (let shown = 1; shown <= run.length; shown += 1) {
      const now = spoken(project(run.slice(0, shown), true));
      expect(now.slice(0, before.length)).toEqual(before);
      before = now;
    }
    expect(before).toEqual(SAID);
    expect(spoken(project(run, false))).toEqual(SAID);
  });

  it('keeps a message when the step that wrote it goes on to use a tool', () => {
    const project = createTranscriptProjection(SELF);
    const writing = [...run.slice(0, 3), { ...run[3], toolCalls: undefined } as Message];
    const calling = run.slice(0, 4);
    const said = ['Daily run started.', 'Picking up on Customer.io.'];
    expect(spoken(project(writing, true))).toEqual(said);
    expect(spoken(project(calling, true))).toEqual(said);
  });

  it('still keeps thinking and tool use out of the chat', () => {
    const html = render(
      toTranscript(
        [
          run[0]!,
          { id: 'think', role: 'reasoning', content: 'Weighing which page to open.' } as Message,
          ...step(1, 'Daily run started.'),
        ],
        SELF,
        false,
      ),
    );
    expect(html.match(/data-message-bubble="bot"/g)).toHaveLength(1);
    expect(html).not.toContain('Weighing which page to open.');
    expect(html).not.toContain('fs_read');
  });
});

describe('queued message ids survive a reload without colliding', () => {
  it('hands out ids that cannot repeat a restored counter id', () => {
    const first = nextLocalId();
    expect(first).not.toBe('q1');
    expect(first).not.toBe(nextLocalId());
  });

  it('renames a duplicated id found in a stored queue', () => {
    const storage = {
      getItem: () =>
        JSON.stringify({
          bot_a: [
            { localId: 'q1', text: 'first', attachmentIds: [] },
            { localId: 'q1', text: 'second', attachmentIds: [] },
          ],
        }),
      setItem: () => undefined,
    };
    const restored = readPersistedQueues(storage, 'k')['bot_a'] ?? [];
    expect(restored.map((item) => item.text)).toEqual(['first', 'second']);
    expect(restored[0]?.localId).toBe('q1');
    expect(new Set(restored.map((item) => item.localId)).size).toBe(2);
  });
});
