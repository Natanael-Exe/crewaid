/** A provider that numbers its tool calls from zero in every reply still gets each one run. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventType, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RunLeaseService } from '../src/agent/persistence/run-lease.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { ScriptedAdapter } from './mod-02-tanstack-harness.js';
import { ownedThread, produceOwned, userMessage } from './mod-ai06-owned-harness.js';

/** One reply per entry: a call to each address, numbered from `call_0`, then a closing text. */
class CountingAdapter extends ScriptedAdapter {
  constructor(private readonly replies: string[][]) {
    super();
  }

  override async *chatStream(
    options: TextOptions<Record<string, never>>,
  ): AsyncIterable<StreamChunk> {
    const runId = options.runId ?? '';
    const threadId = options.threadId ?? '';
    const messageId = `asst-${randomUUID()}`;
    const timestamp = Date.now();
    const calls = this.replies.shift() ?? [];
    yield { type: EventType.RUN_STARTED, runId, threadId, timestamp };
    if (calls.length === 0) {
      yield { type: EventType.TEXT_MESSAGE_START, messageId, role: 'assistant', timestamp };
      yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: 'done', timestamp };
      yield { type: EventType.TEXT_MESSAGE_END, messageId, timestamp };
    }
    for (const [index, to] of calls.entries()) {
      const toolCallId = `call_${String(index)}`;
      const delta = JSON.stringify({ to });
      yield {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: 'send_email',
        parentMessageId: messageId,
        index,
        timestamp,
      };
      yield { type: EventType.TOOL_CALL_ARGS, toolCallId, delta, timestamp };
      yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp };
    }
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      finishReason: calls.length === 0 ? 'stop' : 'tool_calls',
      timestamp,
    };
  }
}

const DATABASE_URL = process.env['DATABASE_URL'];

describe.skipIf(!DATABASE_URL)('tool call ids a provider uses again (real db)', () => {
  const prisma = new PrismaService();
  let owner: SignedInUser;
  beforeAll(async () => {
    await prisma.$connect();
    owner = await signIn(prisma, { label: 'reusedids' });
  });
  afterAll(async () => {
    await signOutAndDelete(prisma, owner.userId);
    await prisma.$disconnect();
  });

  it('runs a call whose id is only left in the ledger, after its messages were compacted', async () => {
    const t = await ownedThread(prisma, owner.userId);
    await prisma.toolDispatch.create({
      data: {
        runId: t.first.runId,
        conversationId: t.threadId,
        userId: owner.userId,
        toolCallId: 'call_0',
        toolName: 'send_email',
        effect: 'unknown',
        argsDigest: 'an earlier call',
        status: 'COMMITTED',
      },
    });
    let sent = 0;
    await produceOwned(prisma, t, t.first, async () => (sent += 1), undefined, {
      mode: 'FULL',
      ledger: true,
      adapter: new CountingAdapter([['a']]),
    });
    expect(sent).toBe(1);
  });

  it('runs every call of a turn, and of the turn after it', async () => {
    const t = await ownedThread(prisma, owner.userId);
    const sent: unknown[] = [];
    const action = async (args: unknown) => {
      sent.push((args as { to: string }).to);
      return 'sent';
    };
    const turn = (lease: typeof t.first, trigger: string, replies: string[][]) =>
      produceOwned(prisma, { ...t, triggerMessageId: trigger }, lease, action, undefined, {
        mode: 'FULL',
        ledger: true,
        adapter: new CountingAdapter(replies),
      });

    await turn(t.first, t.triggerMessageId, [['a', 'b'], ['c']]);
    expect(sent).toEqual(['a', 'b', 'c']);

    const triggerMessageId = await userMessage(prisma, t.botId, t.threadId, 'again');
    const next = await new RunLeaseService(prisma).claim({
      userId: owner.userId,
      botId: t.botId,
      threadId: t.threadId,
      runId: randomUUID(),
      triggerMessageId,
    });
    if (next.kind !== 'claimed') throw new Error('fixture');
    await turn(next.lease, triggerMessageId, [['d']]);
    expect(sent).toEqual(['a', 'b', 'c', 'd']);

    const rows = await prisma.toolDispatch.findMany({ where: { conversationId: t.threadId } });
    expect(rows.map((row) => row.status)).toEqual(Array(4).fill('COMMITTED'));
  });
});
