/**
 * D-259: a request's steps load only when its receipt is opened.
 *
 * The slim history leaves a request's step text and tool activity out, so
 * these two routes are the only way a person sees them: one request's steps,
 * with large tool results cut to a preview, and one tool result whole. Both
 * are owned routes, driven through the real application so the guard, the
 * ownership marker and the query schemas sit between the request and the rows.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelMessage } from '@tanstack/ai';
import type { INestApplication } from '@nestjs/common';
import {
  ChatStepsResponseSchema,
  ChatToolResultResponseSchema,
  CrewaidMessageMetadataSchema,
  RUN_DISPLAY_RULE,
  STEP_PREVIEW_CHARS,
} from '@crewaid/shared';
import { toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';

const DATABASE_URL = process.env['DATABASE_URL'];

type WireMessage = {
  readonly id: string;
  readonly role: string;
  readonly content?: unknown;
  readonly metadata?: { readonly crewaid?: unknown };
};

describe.skipIf(!DATABASE_URL)('D-259 steps on demand (real app, real db)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let base = '';
  let owner: SignedInUser;
  let stranger: SignedInUser;

  beforeAll(async () => {
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}/api/v1`;
    prisma = app.get(PrismaService);
    owner = await signIn(prisma, { label: 'chatsteps' });
    stranger = await signIn(prisma, { label: 'chatsteps-stranger' });
  });
  afterAll(async () => {
    await signOutAndDelete(prisma, owner.userId);
    await signOutAndDelete(prisma, stranger.userId);
    await app.close();
  });

  async function thread() {
    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: `chatsteps-${randomUUID()}`,
        role: 'Outbound Writer',
        avatarColor: '#8B6F47',
        systemPrompt: '',
      },
    });
    const conversation = await prisma.conversation.create({ data: { botId: bot.id } });
    return { botId: bot.id, threadId: conversation.id };
  }

  async function store(
    t: { botId: string; threadId: string },
    message: ModelMessage,
    runId: string | null,
  ) {
    const row = toTranscriptRow(message, { threadBotId: t.botId, runId });
    if (!row.ok) throw new Error('fixture');
    await prisma.message.create({ data: { conversationId: t.threadId, ...row.value } });
  }

  async function run(
    t: { botId: string; threadId: string },
    trigger: string,
    status: 'completed' | 'running',
    reply: string | null = null,
  ) {
    const id = randomUUID();
    await prisma.agentTurn.create({
      data: {
        id,
        botId: t.botId,
        conversationId: t.threadId,
        triggerMessageId: trigger,
        status,
        ...(status === 'running'
          ? {}
          : {
              endedAt: new Date(),
              replyMessageId: reply,
              displayRule: RUN_DISPLAY_RULE,
              displayStatus: status,
            }),
      },
    });
    return id;
  }

  const step = (runId: string, n: number, result = 'clicked'): ModelMessage[] => [
    {
      id: `a${n}_${runId}`,
      role: 'assistant',
      content: `Step ${n}: opening the next form.`,
      toolCalls: [
        {
          id: `c${n}_${runId}`,
          type: 'function',
          function: { name: 'browser_click', arguments: '{}' },
        },
      ],
    },
    { id: `t${n}_${runId}`, role: 'tool', toolCallId: `c${n}_${runId}`, content: result },
  ];

  /** A person's message and the ids of the request's runs, stored in order. */
  async function request(t: { botId: string; threadId: string }, toolResult = 'clicked') {
    const trigger = `u_${randomUUID()}`;
    await store(t, { id: trigger, role: 'user', content: 'Keep applying until 100' }, null);
    const first = await run(t, trigger, 'completed');
    for (const message of step(first, 1, toolResult)) await store(t, message, first);
    const second = await run(t, trigger, 'completed', `a2_${trigger}`);
    await store(t, { id: `a2_${trigger}`, role: 'assistant', content: 'All done.' }, second);
    return { trigger, first, second };
  }

  function get(path: string, user: SignedInUser = owner) {
    return fetch(`${base}${path}`, { headers: user.headers });
  }

  const display = (message: WireMessage | undefined) =>
    CrewaidMessageMetadataSchema.parse(message?.metadata?.crewaid).display;

  it("returns a request's steps in order across its runs", async () => {
    const t = await thread();
    const seeded = await request(t);
    // Still working, and a different request: neither belongs in this answer.
    const live = await run(t, seeded.trigger, 'running');
    await store(t, { id: `a9_${live}`, role: 'assistant', content: 'Live step.' }, live);
    const other = await request(t);

    const response = await get(
      `/bots/${t.botId}/chat/steps?threadId=${t.threadId}&triggerId=${seeded.trigger}`,
    );
    expect(response.status).toBe(200);
    const body = ChatStepsResponseSchema.parse(await response.json());
    const messages = body.messages as WireMessage[];
    expect(messages.map((message) => message.id)).toEqual([
      `a1_${seeded.first}`,
      `t1_${seeded.first}`,
      `a2_${seeded.trigger}`,
    ]);
    expect(messages.some((message) => message.id.includes(other.first))).toBe(false);
    expect(display(messages[0])).toBe('step');
    expect(display(messages[2])).toBe('reply');
    expect(body.cut).toEqual([]);
  });

  it('cuts a large tool result and lists it in cut', async () => {
    const t = await thread();
    const seeded = await request(t, 'x'.repeat(20_000));
    const response = await get(
      `/bots/${t.botId}/chat/steps?threadId=${t.threadId}&triggerId=${seeded.trigger}`,
    );
    const body = ChatStepsResponseSchema.parse(await response.json());
    const result = (body.messages as WireMessage[]).find(
      (message) => message.id === `t1_${seeded.first}`,
    );
    expect(typeof result?.content).toBe('string');
    expect((result?.content as string).length).toBe(STEP_PREVIEW_CHARS);
    expect(body.cut).toEqual([{ messageId: `t1_${seeded.first}`, bytes: 20_000 }]);
  });

  it("drops a screen capture's image bytes instead of cutting it", async () => {
    const t = await thread();
    const capture = {
      bytes: 150_000,
      base64: 'A'.repeat(200_000),
      mediaType: 'image/jpeg',
      path: '/home/bot/agents/b1/screenshots/screen-1.jpg',
      widthPx: 1280,
      heightPx: 800,
    };
    const seeded = await request(t, JSON.stringify(capture));
    const response = await get(
      `/bots/${t.botId}/chat/steps?threadId=${t.threadId}&triggerId=${seeded.trigger}`,
    );
    const body = ChatStepsResponseSchema.parse(await response.json());
    const result = (body.messages as WireMessage[]).find(
      (message) => message.id === `t1_${seeded.first}`,
    );
    const { base64: _image, ...rest } = capture;
    expect(JSON.parse(result?.content as string)).toEqual(rest);
    expect(body.cut).toEqual([]);

    const full = await get(
      `/bots/${t.botId}/chat/tool-result?threadId=${t.threadId}&messageId=t1_${seeded.first}`,
    );
    expect(full.status).toBe(200);
    const fullBody = ChatToolResultResponseSchema.parse(await full.json());
    expect(JSON.parse((fullBody.message as WireMessage).content as string)).toEqual(rest);
  });

  it('tool-result returns the full content', async () => {
    const t = await thread();
    const seeded = await request(t, 'x'.repeat(20_000));
    const response = await get(
      `/bots/${t.botId}/chat/tool-result?threadId=${t.threadId}&messageId=t1_${seeded.first}`,
    );
    expect(response.status).toBe(200);
    const body = ChatToolResultResponseSchema.parse(await response.json());
    const message = body.message as WireMessage;
    expect(message.id).toBe(`t1_${seeded.first}`);
    expect(message.role).toBe('tool');
    expect((message.content as string).length).toBe(20_000);

    // Only a tool row of this thread is a tool result.
    const reply = await get(
      `/bots/${t.botId}/chat/tool-result?threadId=${t.threadId}&messageId=a2_${seeded.trigger}`,
    );
    expect(reply.status).toBe(404);
  });

  it("another user's bot is 404/403 for both routes", async () => {
    const t = await thread();
    const seeded = await request(t);
    const steps = await get(
      `/bots/${t.botId}/chat/steps?threadId=${t.threadId}&triggerId=${seeded.trigger}`,
      stranger,
    );
    expect([403, 404]).toContain(steps.status);
    const result = await get(
      `/bots/${t.botId}/chat/tool-result?threadId=${t.threadId}&messageId=t1_${seeded.first}`,
      stranger,
    );
    expect([403, 404]).toContain(result.status);
    // The owner's own bot, but a thread that is not its thread.
    const elsewhere = await thread();
    const crossed = await get(
      `/bots/${t.botId}/chat/steps?threadId=${elsewhere.threadId}&triggerId=${seeded.trigger}`,
    );
    expect(crossed.status).toBe(404);
    const crossedTool = await get(
      `/bots/${t.botId}/chat/tool-result?threadId=${elsewhere.threadId}&messageId=t1_${seeded.first}`,
    );
    expect(crossedTool.status).toBe(404);
  });

  it('preserves -segment-N ids and display metadata, and slices multi-byte results cleanly', async () => {
    const t = await thread();
    const trigger = `u_${randomUUID()}`;
    await store(t, { id: trigger, role: 'user', content: 'Run check' }, null);
    const runId = await run(t, trigger, 'completed', `seg_${trigger}-segment-1`);
    // Multi-byte emoji placed right across STEP_PREVIEW_CHARS so a naive slice splits a surrogate pair.
    const longUtf8 = `${'a'.repeat(STEP_PREVIEW_CHARS - 1)}😀${'b'.repeat(20)}`;
    await store(
      t,
      {
        id: `seg_${trigger}`,
        role: 'assistant',
        content: 'Running browser check.',
        toolCalls: [
          {
            id: `c_${runId}`,
            type: 'function',
            function: { name: 'browser_click', arguments: '{}' },
          },
        ],
      },
      runId,
    );
    await store(
      t,
      { id: `tr_${runId}`, role: 'tool', toolCallId: `c_${runId}`, content: longUtf8 },
      runId,
    );
    await store(
      t,
      { id: `seg_${trigger}-segment-1`, role: 'assistant', content: 'Check passed.' },
      runId,
    );

    const response = await get(
      `/bots/${t.botId}/chat/steps?threadId=${t.threadId}&triggerId=${trigger}`,
    );
    expect(response.status).toBe(200);
    const body = ChatStepsResponseSchema.parse(await response.json());
    const messages = body.messages as WireMessage[];
    expect(messages.map((m) => m.id)).toEqual([
      `seg_${trigger}`,
      `tr_${runId}`,
      `seg_${trigger}-segment-1`,
    ]);
    expect(display(messages[0])).toBe('step');
    expect(display(messages[2])).toBe('reply');
    const preview = messages[1]?.content as string;
    expect(preview.length).toBe(STEP_PREVIEW_CHARS - 1);
    expect(preview.isWellFormed()).toBe(true);
    expect(body.cut).toEqual([
      { messageId: `tr_${runId}`, bytes: Buffer.byteLength(longUtf8, 'utf8') },
    ]);
  });
});
