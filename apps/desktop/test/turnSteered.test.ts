import { describe, expect, it } from 'vitest';
import { EventType } from '@ag-ui/core';
import { crewaidChat, createRunAnnouncements } from '../src/renderer/chat/crewaidChat';
import { parseTurnSteered, TURN_STEERED_EVENT } from '../src/renderer/chat/turnSteered';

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

describe('parseTurnSteered', () => {
  it('parses valid crewaid.turn.steered payloads', () => {
    expect(
      parseTurnSteered(TURN_STEERED_EVENT, { messageIds: ['msg-1', 'msg-2'], count: 2 }),
    ).toEqual({
      messageIds: ['msg-1', 'msg-2'],
      count: 2,
    });
  });

  it('ignores unrelated event names and malformed payloads', () => {
    expect(parseTurnSteered('other.event', { messageIds: ['msg-1'], count: 1 })).toBeUndefined();
    expect(parseTurnSteered(TURN_STEERED_EVENT, null)).toBeUndefined();
    expect(parseTurnSteered(TURN_STEERED_EVENT, { messageIds: [], count: 0 })).toBeUndefined();
  });
});

describe('CrewaidChat soft-steering and approval-text steering', () => {
  it('tracks steered message ids from crewaid.turn.steered and clears them when the run ends', async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const encoder = new TextEncoder();
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                `id: 1\ndata: ${JSON.stringify({ type: EventType.RUN_STARTED, threadId: 't1', runId: 'r1' })}\n\n`,
              ),
            );
            controller.enqueue(
              encoder.encode(
                `id: 2\ndata: ${JSON.stringify({
                  type: EventType.CUSTOM,
                  name: TURN_STEERED_EVENT,
                  value: { messageIds: ['steer-1'], count: 1 },
                })}\n\n`,
              ),
            );
            await streamGate;
            controller.enqueue(
              encoder.encode(
                `id: 3\ndata: ${JSON.stringify({ type: EventType.RUN_FINISHED, threadId: 't1', runId: 'r1' })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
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
    await until(() => chat.getSnapshot().steeredMessageIds.has('steer-1'));
    expect([...chat.getSnapshot().steeredMessageIds]).toEqual(['steer-1']);

    releaseStream();
    await until(() => !chat.getSnapshot().sessionGenerating);
    expect(chat.getSnapshot().steeredMessageIds.size).toBe(0);
    chat.dispose();
  });

  it('clears local pending interrupts when approval-text steering starts a replacement run', async () => {
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        return sse([
          {
            id: '1',
            event: { type: EventType.RUN_STARTED, threadId: 't1', runId: 'run-new' },
          },
          {
            id: '2',
            event: { type: EventType.RUN_FINISHED, threadId: 't1', runId: 'run-new' },
          },
        ]);
      }
      if (url.includes('threadId=t1')) {
        return Response.json({
          messages: [],
          activeRun: null,
          interrupts: {
            runId: 'run-parked',
            pending: [
              {
                id: 'int-1',
                reason: 'approval',
                metadata: {
                  'tanstack:interruptBinding': { definitionId: 'tool-approval' },
                  'tanstack:interruptPayload': { toolName: 'shell_exec' },
                },
              },
            ],
          },
        });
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
    await until(() => chat.getSnapshot().interrupts.length === 1);

    await chat.sendMessage('Do not run shell_exec, just read the file instead');
    await until(
      () => chat.getSnapshot().interrupts.length === 0 && !chat.getSnapshot().sessionGenerating,
    );
    expect(chat.getSnapshot().interrupts).toEqual([]);
    expect(chat.getSnapshot().error).toBeUndefined();
    chat.dispose();
  });
});
