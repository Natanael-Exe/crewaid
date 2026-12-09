import { describe, expect, it } from 'vitest';
import { EventType } from '@tanstack/ai/client';
import { projectPublicSpeech, TEXT_WITHDRAWN_EVENT } from '@crewaid/shared';
import { crewaidChat, createRunAnnouncements } from '../src/renderer/chat/crewaidChat';
import { ChatTranscript } from '../src/renderer/chat/chatTranscript';
import { parseTextWithdrawn } from '../src/renderer/chat/textWithdrawn';

function sse(
  events: Array<{ readonly id: string; readonly event: Record<string, unknown> }>,
): Response {
  const payload = events
    .map((entry) => `id: ${entry.id}\ndata: ${JSON.stringify(entry.event)}\n\n`)
    .join('');
  return new Response(payload, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('parseTextWithdrawn', () => {
  it('parses valid crewaid.text.withdrawn payloads', () => {
    expect(parseTextWithdrawn(TEXT_WITHDRAWN_EVENT, { messageId: 'm1', length: 9 })).toEqual({
      messageId: 'm1',
      length: 9,
    });
  });

  it('ignores unrelated event names and malformed payloads', () => {
    expect(parseTextWithdrawn('other.event', { messageId: 'm1', length: 9 })).toBeUndefined();
    expect(parseTextWithdrawn(TEXT_WITHDRAWN_EVENT, null)).toBeUndefined();
    expect(parseTextWithdrawn(TEXT_WITHDRAWN_EVENT, { messageId: '', length: 9 })).toBeUndefined();
    expect(
      parseTextWithdrawn(TEXT_WITHDRAWN_EVENT, { messageId: 'm1', length: 0 }),
    ).toBeUndefined();
    expect(
      parseTextWithdrawn(TEXT_WITHDRAWN_EVENT, { messageId: 'm1', length: 1.5 }),
    ).toBeUndefined();
    expect(parseTextWithdrawn(TEXT_WITHDRAWN_EVENT, { messageId: 'm1' })).toBeUndefined();
  });
});

describe('a withdrawal in the transcript', () => {
  const reply = (content: string) => {
    const transcript = new ChatTranscript(() => undefined);
    transcript.load([
      { id: 'u1', role: 'user', content: 'hi there' },
      { id: 'a1', role: 'assistant', content },
    ]);
    return { transcript, texts: () => transcript.rows().map((row) => row.content ?? '') };
  };

  it('trims the end of the named assistant reply only', () => {
    const { transcript, texts } = reply('Let me plan this.');
    transcript.withdraw({ messageId: 'a1', length: 5 });
    expect(texts()).toEqual(['hi there', 'Let me plan ']);
  });

  it('never trims past the start of the reply', () => {
    const { transcript, texts } = reply('Let me plan this.');
    transcript.withdraw({ messageId: 'a1', length: 999 });
    expect(texts()).toEqual(['hi there', '']);
  });

  it('changes nothing for an unknown message or a user message', () => {
    const { transcript, texts } = reply('Let me plan this.');
    transcript.withdraw({ messageId: 'missing', length: 2 });
    transcript.withdraw({ messageId: 'u1', length: 2 });
    expect(texts()).toEqual(['hi there', 'Let me plan this.']);
  });

  it('continues the trimmed reply, and can trim it again', () => {
    const { transcript, texts } = reply('');
    const say = (delta: string) =>
      transcript.apply({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'a1', delta });
    say('Answer. Let me plan');
    transcript.withdraw({ messageId: 'a1', length: ' Let me plan'.length });
    say(' More. hmm');
    transcript.withdraw({ messageId: 'a1', length: ' hmm'.length });
    say(' Done.');
    expect(texts()).toEqual(['hi there', 'Answer. More. Done.']);
  });
});

describe('CrewaidChat text withdrawal', () => {
  it('removes streamed reasoning from the live reply, so it shows what a reload shows', async () => {
    const raw = 'Let me plan this first.</think>Here is `ls`.';
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        return sse([
          { id: '1', event: { type: EventType.RUN_STARTED, threadId: 't1', runId: 'r1' } },
          {
            id: '2',
            event: { type: EventType.TEXT_MESSAGE_START, messageId: 'a1', role: 'assistant' },
          },
          {
            id: '3',
            event: {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: 'a1',
              delta: 'Let me plan this first.',
            },
          },
          {
            id: '4',
            event: {
              type: EventType.CUSTOM,
              name: TEXT_WITHDRAWN_EVENT,
              value: { messageId: 'a1', length: 'Let me plan this first.'.length },
            },
          },
          {
            id: '5',
            event: {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: 'a1',
              delta: 'Here is `ls`.',
            },
          },
          { id: '6', event: { type: EventType.TEXT_MESSAGE_END, messageId: 'a1' } },
          { id: '7', event: { type: EventType.RUN_FINISHED, threadId: 't1', runId: 'r1' } },
        ]);
      }
      if (url.includes('threadId=t1')) {
        return Response.json({ messages: [], activeRun: null, interrupts: null });
      }
      return sse([]);
    };

    const chat = crewaidChat({
      endpoint: { url: 'http://localhost/bots/b1/chat', headers: {} },
      runs: createRunAnnouncements(),
      threadId: 't1',
      fetchFn,
    });
    chat.start();
    await chat.sendMessage('start work');
    await until(() => !chat.getSnapshot().sessionGenerating);
    const reply = chat.getSnapshot().messages.find((message) => message.id === 'a1');
    expect(reply?.content).toBe('Here is `ls`.');
    expect(projectPublicSpeech(String(reply?.content))).toBe(projectPublicSpeech(raw));
    chat.dispose();
  });
});
