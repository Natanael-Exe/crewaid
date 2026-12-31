/**
 * D-259: the readers outside the chat — the spoken reply and the settled
 * announcement that relays a request's answer — read the run's stored reply,
 * never "the last thing the bot wrote", which on a long run is step text.
 *
 * Real database: the answer is a join of stored run columns and rows, and
 * that is what a mock would have to restate.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RUN_DISPLAY_RULE, speakable } from '@crewaid/shared';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import type { RunLease } from '../src/agent/persistence/run-lease.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SpokenReplyService } from '../src/voice/spoken-reply.service.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';

const DATABASE_URL = process.env['DATABASE_URL'];

describe.skipIf(!DATABASE_URL)('D-259 readers of the stored reply (real db)', () => {
  const prisma = new PrismaService();
  let owner: SignedInUser;
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as StructuredLogger;

  beforeAll(async () => {
    await prisma.$connect();
    owner = await signIn(prisma, { label: 'spoken-reply-source' });
  });
  afterAll(async () => {
    await signOutAndDelete(prisma, owner.userId);
    await prisma.$disconnect();
  });

  async function chat() {
    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: `reply-source-${randomUUID()}`,
        role: 'R',
        avatarColor: '#8B6F47',
        systemPrompt: '',
      },
    });
    const conversation = await prisma.conversation.create({ data: { botId: bot.id } });
    return { botId: bot.id, threadId: conversation.id };
  }

  /** A request: the person's message, then decided runs whose rows are `steps` and maybe a reply. */
  async function request(
    t: { botId: string; threadId: string },
    runs: Array<{ steps: string[]; reply?: string }>,
  ) {
    const trigger = await prisma.message.create({
      data: { conversationId: t.threadId, author: 'USER', content: 'Keep applying until 100' },
    });
    const made: Array<{ runId: string; replyId: string | null }> = [];
    for (const run of runs) {
      const turn = await prisma.agentTurn.create({
        data: {
          botId: t.botId,
          conversationId: t.threadId,
          triggerMessageId: trigger.id,
          status: 'completed',
          endedAt: new Date(),
          displayRule: RUN_DISPLAY_RULE,
          displayStatus: 'completed',
        },
      });
      const write = (content: string) =>
        prisma.message.create({
          data: {
            conversationId: t.threadId,
            author: 'BOT',
            fromBotId: t.botId,
            runId: turn.id,
            content,
          },
        });
      for (const step of run.steps) await write(step);
      let replyId: string | null = null;
      if (run.reply !== undefined) {
        replyId = (await write(run.reply)).id;
        await prisma.agentTurn.update({
          where: { id: turn.id },
          data: { replyMessageId: replyId },
        });
      }
      made.push({ runId: turn.id, replyId });
    }
    return { triggerId: trigger.id, runs: made };
  }

  describe('the settled event', () => {
    async function settled(
      t: { botId: string; threadId: string },
      seeded: { triggerId: string; runs: Array<{ runId: string }> },
    ): Promise<{ reply: string | null; openQuestion: boolean }> {
      const emitRunSettled = vi.fn();
      const service = new RunSettlementService(
        prisma,
        { emitRunSettled } as unknown as TurnEventBus,
        {} as MessagesService,
      );
      const lease: RunLease = {
        userId: owner.userId,
        botId: t.botId,
        threadId: t.threadId,
        runId: seeded.runs.at(-1)!.runId,
        workerId: 'worker',
        epoch: 1,
      };
      await (
        service as unknown as {
          announceSettled: (
            lease: RunLease,
            trigger: {
              triggerMessageId: string;
              triggerContent: string;
              chainId: null;
              hopCount: 0;
            },
            outcome: 'completed',
            logger: StructuredLogger,
          ) => Promise<readonly string[]>;
        }
      ).announceSettled(
        lease,
        { triggerMessageId: seeded.triggerId, triggerContent: '', chainId: null, hopCount: 0 },
        'completed',
        logger,
      );
      expect(emitRunSettled).toHaveBeenCalledTimes(1);
      return emitRunSettled.mock.calls[0]![0] as { reply: string | null; openQuestion: boolean };
    }

    it('the settled event carries the stored reply, not the last step', async () => {
      const t = await chat();
      // Cut by its ceiling: every row is a step and nothing answered the request.
      const cut = await request(t, [{ steps: ['Opening the form.', 'Clicking apply.'] }]);
      expect(await settled(t, cut)).toMatchObject({ reply: null, openQuestion: false });

      // Answered, then a later run of the same request wrote only steps.
      const answered = await request(t, [
        { steps: ['Opening the form.'], reply: '28 of 100 submitted.' },
        { steps: ['Clicking apply on the next job.'] },
      ]);
      expect((await settled(t, answered)).reply).toBe('28 of 100 submitted.');
    });

    it('the settled event says when the request ended on a question', async () => {
      const t = await chat();
      const asked = await request(t, [{ steps: ['Shall I go on?'] }]);
      const row = await prisma.message.findFirstOrThrow({
        where: { runId: asked.runs[0]!.runId },
      });
      await prisma.agentTurn.update({
        where: { id: asked.runs[0]!.runId },
        data: { askedMessageId: row.id, askMessageIds: [row.id] },
      });
      expect(await settled(t, asked)).toMatchObject({
        reply: 'Shall I go on?',
        openQuestion: true,
      });
    });
  });

  describe('the spoken reply', () => {
    it('the spoken reply reads the stored reply', async () => {
      const t = await chat();
      const seeded = await request(t, [
        { steps: ['Opening the form.'], reply: 'All 100 submitted.' },
        { steps: ['Clicking apply on the next job.'] },
      ]);
      // The person asked by voice, so the answer is read aloud.
      await prisma.attachment.create({
        data: {
          ownerId: owner.userId,
          messageId: seeded.triggerId,
          filename: 'question.ogg',
          mimeType: 'audio/ogg',
          sizeBytes: 10,
          storageKey: `test/${randomUUID()}.ogg`,
          kind: 'VOICE_NOTE',
        },
      });
      const speak = vi.fn(async () => new Uint8Array(8));
      const claimForMessage = vi.fn(async () => undefined);
      const service = new SpokenReplyService(
        prisma,
        { speak } as never,
        {
          store: vi.fn(async () => ({
            id: 'clip',
            filename: 'spoken-reply.mp3',
            mimeType: 'audio/mpeg',
            sizeBytes: 8,
            storageKey: 'clip',
            kind: 'VOICE_NOTE',
            durationMs: 1,
          })),
          claimForMessage,
        } as never,
        { emitMessageAttachments: vi.fn() } as never,
        logger,
        { speech: 'elevenlabs' } as never,
      );
      const clip = await service.speakReply({
        userId: owner.userId,
        botId: t.botId,
        threadId: t.threadId,
        runId: seeded.runs.at(-1)!.runId,
        triggerMessageId: seeded.triggerId,
      });
      expect(clip).toBe('clip');
      expect(speak).toHaveBeenCalledWith(owner.userId, speakable('All 100 submitted.'), null);
      expect(claimForMessage).toHaveBeenCalledWith(owner.userId, 'clip', seeded.runs[0]!.replyId);
    });
  });
});
