import { QueueCoreModule } from '../src/common/queue-core.module.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { FakeProvider } from './sandbox-fakes.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ASK_USER_ACK,
  DEFAULT_AUTO_REVIEW_RULES,
  formatQuestions,
  RUN_DISPLAY_RULE,
} from '@crewaid/shared';
import type { INestApplication } from '@nestjs/common';
import { BotsService } from '../src/bots/bots.service.js';
import { isQuestionOpen, openQuestionBots } from '../src/agent/persistence/open-questions.js';
import { findRequestReply } from '../src/agent/persistence/request-reply.js';
import { toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { MessagesService } from '../src/messages/messages.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M1-BE-02/03 integration tests (§4.1) against the real Postgres.
 *
 * Skipped when DATABASE_URL is unset — CI provides a Postgres service and
 * runs with it set (M1-BE-05 required test convention: model stubbed, DB real).
 * Locally: `docker compose up`, then export DATABASE_URL.
 *
 * These drive the services directly with the caller's userId as a parameter —
 * the same value AuthGuard resolves from the authenticated session. The
 * scoping assertions here cover the allowlist entries on these call sites.
 */
const DATABASE_URL = process.env['DATABASE_URL'];

const USER_ID = 'usr_crewaid_singleton_v1';
const INTRUDER_ID = 'usr_someone_else';

let app: INestApplication;
let bots: BotsService;
let messages: MessagesService;
let prisma: PrismaService;

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'bots + messages (real db)',
  () => {
    beforeAll(async () => {
      const { Test } = await import('@nestjs/testing');
      const moduleRef = await Test.createTestingModule({
        imports: [
          QueueCoreModule.forPolicy(),
          (await import('../src/bots/bots.module.js')).BotsModule,
        ],
      })
        .overrideProvider(SANDBOX_PROVIDER)
        .useValue(new FakeProvider())
        .compile();

      app = moduleRef.createNestApplication();
      await app.init();

      bots = app.get(BotsService);
      messages = app.get(MessagesService);
      prisma = app.get(PrismaService);

      // CI seeds AFTER the test step, and these tests FK against the singleton
      // user — so ensure it exists here. Idempotent; the later CI seed check
      // still counts exactly one row.
      await prisma.user.upsert({
        where: { id: USER_ID },
        create: { id: USER_ID, name: 'Test User', email: 'ops@example.com' },
        update: {},
      });
    });

    afterAll(async () => {
      await app?.close();
    });

    it('creates a bot with its conversation and defaults', async () => {
      const bot = await bots.create(USER_ID, {
        name: `quill-${randomUUID().slice(0, 8)}`,
        role: 'Outbound Writer',
        avatarColor: '#8B6F47',
        systemPrompt: 'You write outbound email.',
      });

      expect(bot.modelId).toBe('default');
      // D-064: a bot created without rules gets the shipped policy, not `[]`.
      // The column default is still `[]`; this is the service supplying one.
      expect(bot.autoReviewRules).toEqual(DEFAULT_AUTO_REVIEW_RULES);

      // §3: the conversation exists from birth.
      const conversation = await prisma.conversation.findUnique({ where: { botId: bot.id } });
      expect(conversation).not.toBeNull();
    });

    it('keeps an explicitly empty rule list empty', async () => {
      // Absent and empty are different requests (D-064). `??` is what keeps
      // them apart, and an operator who sends `[]` is asking to be consulted
      // about every call — seeding over that would take away the only way to
      // ask for it.
      const bot = await bots.create(USER_ID, {
        name: `norules-${randomUUID().slice(0, 8)}`,
        role: 'Cautious Researcher',
        avatarColor: '#8B6F47',
        systemPrompt: 'You check before acting.',
        autoReviewRules: [],
      });

      expect(bot.autoReviewRules).toEqual([]);
    });

    it('claims an unclaimed D-019 upload on send and rejects re-attachment', async () => {
      const bot = await bots.create(USER_ID, {
        name: `attach-${randomUUID().slice(0, 8)}`,
        role: 'R',
        avatarColor: '#111111',
        systemPrompt: 'x',
      });
      const conversation = await prisma.conversation.findUniqueOrThrow({
        where: { botId: bot.id },
      });

      // An upload before any message exists (D-019 lifecycle: unclaimed row).
      // D-021: created by USER_A — ownership binds at creation.
      const upload = await prisma.attachment.create({
        data: {
          ownerId: USER_ID,
          filename: 'leads.csv',
          mimeType: 'text/csv',
          sizeBytes: 10,
          storageKey: 'test/leads.csv',
        },
      });

      const sent = await messages.createUserMessage(USER_ID, bot.id, {
        content: 'with attachment',
        attachmentIds: [upload.id],
      });
      expect(sent.attachments).toHaveLength(1);
      expect(sent.attachments[0]!.id).toBe(upload.id);

      // Claiming it again is a 404, never a double-bind.
      await expect(
        messages.createUserMessage(USER_ID, bot.id, {
          content: 're-attach attempt',
          attachmentIds: [upload.id],
        }),
      ).rejects.toThrow('Unknown, foreign, or already-attached attachment id');

      void conversation;
    });

    // Attachment-only sends are valid (no text required when attachments are present).
    it('D-023: sends with attachments and NO content (absent and empty)', async () => {
      const bot = await bots.create(USER_ID, {
        name: `d022-${randomUUID().slice(0, 8)}`,
        role: 'R',
        avatarColor: '#222222',
        systemPrompt: 'x',
      });

      // Absent content.
      const uploadA = await prisma.attachment.create({
        data: {
          ownerId: USER_ID,
          filename: 'screenshot.png',
          mimeType: 'image/png',
          sizeBytes: 42,
          storageKey: 'test/screenshot.png',
        },
      });
      const absent = await messages.createUserMessage(USER_ID, bot.id, {
        attachmentIds: [uploadA.id],
      });
      expect(absent.content).toBe('');
      expect(absent.attachments).toHaveLength(1);

      // Empty-string content.
      const uploadB = await prisma.attachment.create({
        data: {
          ownerId: USER_ID,
          filename: 'notes.md',
          mimeType: 'text/markdown',
          sizeBytes: 7,
          storageKey: 'test/notes.md',
        },
      });
      const empty = await messages.createUserMessage(USER_ID, bot.id, {
        content: '',
        attachmentIds: [uploadB.id],
      });
      expect(empty.content).toBe('');
      expect(empty.attachments).toHaveLength(1);
    });

    it('refuses cross-user access with a 404 that leaks nothing', async () => {
      const bot = await bots.create(USER_ID, {
        name: `private-${randomUUID().slice(0, 8)}`,
        role: 'R',
        avatarColor: '#000000',
        systemPrompt: 'x',
      });

      await expect(bots.update(INTRUDER_ID, bot.id, { pinned: true })).rejects.toThrow(
        'Bot not found',
      );
      await expect(
        messages.createUserMessage(INTRUDER_ID, bot.id, { content: 'x' }),
      ).rejects.toThrow('Bot not found');
      await expect(bots.remove(INTRUDER_ID, bot.id)).rejects.toThrow('Bot not found');
    });

    it('duplicate clones profile + skills, not history, and 409s on name collision', async () => {
      const bot = await bots.create(USER_ID, {
        name: `orig-${randomUUID().slice(0, 8)}`,
        role: 'Writer',
        avatarColor: '#222222',
        systemPrompt: 'original',
      });
      const conversation = await prisma.conversation.findUniqueOrThrow({
        where: { botId: bot.id },
      });
      await prisma.message.create({
        data: { conversationId: conversation.id, author: 'USER', content: 'history stays' },
      });
      await prisma.skill.create({
        data: {
          botId: bot.id,
          name: 'send_follow_up',
          description: 'd',
          paramsSchema: { type: 'object' },
          script: 'export default async () => {};',
        },
      });

      const clone = await bots.duplicate(USER_ID, bot.id);
      expect(clone.name).toBe(`${bot.name} copy`);
      expect(clone.systemPrompt).toBe('original');

      const cloneConversation = await prisma.conversation.findUniqueOrThrow({
        where: { botId: clone.id },
      });
      const cloneMessages = await prisma.message.count({
        where: { conversationId: cloneConversation.id },
      });
      expect(cloneMessages).toBe(0);

      const cloneSkills = await prisma.skill.count({ where: { botId: clone.id } });
      expect(cloneSkills).toBe(1);

      // Same name again → 409 (ConflictException).
      await expect(bots.duplicate(USER_ID, bot.id)).rejects.toThrow('already exists');
    });

    describe('D-259 the stored reply', () => {
      const start = Date.now() - 600_000;
      let clock = 0;
      /** Rows in a fixed order: `createdAt` breaks no ties between them. */
      const at = () => new Date(start + ++clock * 1_000);

      async function chat() {
        const bot = await bots.create(USER_ID, {
          name: `reply-${randomUUID().slice(0, 8)}`,
          role: 'R',
          avatarColor: '#333333',
          systemPrompt: 'x',
        });
        const conversation = await prisma.conversation.findUniqueOrThrow({
          where: { botId: bot.id },
        });
        return { botId: bot.id, threadId: conversation.id };
      }

      async function say(
        t: { botId: string; threadId: string },
        content: string,
        runId: string | null = null,
      ) {
        const row = await prisma.message.create({
          data: {
            conversationId: t.threadId,
            author: runId === null ? 'USER' : 'BOT',
            fromBotId: runId === null ? null : t.botId,
            runId,
            content,
            createdAt: at(),
          },
        });
        return row.id;
      }

      /** One closed, decided run of `trigger` whose rows say `steps`, then `reply`. */
      async function run(
        t: { botId: string; threadId: string },
        trigger: string,
        steps: string[],
        reply?: string,
        options: { ask?: boolean } = {},
      ) {
        const turn = await prisma.agentTurn.create({
          data: {
            botId: t.botId,
            conversationId: t.threadId,
            triggerMessageId: trigger,
            status: 'completed',
            endedAt: new Date(),
            displayRule: RUN_DISPLAY_RULE,
            displayStatus: 'completed',
          },
        });
        for (const text of steps) await say(t, text, turn.id);
        if (reply === undefined) return { runId: turn.id, replyId: null };
        const replyId = await say(t, reply, turn.id);
        await prisma.agentTurn.update({
          where: { id: turn.id },
          data: options.ask ? { askMessageIds: [replyId] } : { replyMessageId: replyId },
        });
        return { runId: turn.id, replyId };
      }

      const listed = async (botId: string) =>
        (await bots.list(USER_ID)).find((bot) => bot.id === botId)!;
      const preview = async (botId: string) => (await listed(botId)).thread?.preview?.text;

      it('the sidebar quotes the reply, not the last step', async () => {
        const t = await chat();
        const trigger = await say(t, 'Keep applying until 100');
        await run(t, trigger, ['Opening the form.'], '28 of 100 submitted.');
        // A later run cut by its ceiling: steps only, no reply.
        await run(t, trigger, ['Clicking apply on the next job.']);
        expect(await preview(t.botId)).toBe('28 of 100 submitted.');
      });

      it("a deleted reply falls back to the person's message", async () => {
        const t = await chat();
        const trigger = await say(t, 'Keep applying until 100');
        const { replyId } = await run(t, trigger, ['Opening the form.'], 'Done.');
        await prisma.message.delete({ where: { id: replyId! } });
        expect(await preview(t.botId)).toBe('Keep applying until 100');
      });

      it('the bot list carries lastReadAt', async () => {
        const t = await chat();
        const before = (await bots.list(USER_ID)).find((bot) => bot.id === t.botId);
        expect(before?.thread?.lastReadAt).toBeNull();
        await bots.markRead(USER_ID, t.botId, false);
        const after = (await bots.list(USER_ID)).find((bot) => bot.id === t.botId);
        expect(after?.thread?.lastReadAt).toBeInstanceOf(Date);
      });

      it("findRequestReply answers the request's newest reply that still exists", async () => {
        const t = await chat();
        const trigger = await say(t, 'Keep applying until 100');
        const first = await run(t, trigger, ['Opening the form.'], 'Halfway there.');
        const second = await run(t, trigger, ['Next form.'], 'All 100 submitted.');
        const scope = { userId: USER_ID, botId: t.botId, threadId: t.threadId };
        expect(await findRequestReply(prisma, scope, trigger)).toEqual({
          id: second.replyId,
          content: 'All 100 submitted.',
        });
        await prisma.message.delete({ where: { id: second.replyId! } });
        expect(await findRequestReply(prisma, scope, trigger)).toEqual({
          id: first.replyId,
          content: 'Halfway there.',
        });
        // Another user asking for the same request gets nothing.
        expect(
          await findRequestReply(prisma, { ...scope, userId: INTRUDER_ID }, trigger),
        ).toBeNull();
      });

      it('unread counts include asks, drop when a reply is deleted, ignore undecided aborted runs, and markRead returns lastReadAt', async () => {
        const t = await chat();
        const trigger = await say(t, 'Clean up drafts');
        const asked = await run(t, trigger, ['Checking inbox.'], 'May I delete 40 drafts?', {
          ask: true,
        });
        expect((await listed(t.botId)).unreadCount).toBe(1);

        // Undecided aborted run's step text must not show in sidebar preview or unread count.
        const abortedTurn = await prisma.agentTurn.create({
          data: {
            id: `aborted_${randomUUID()}`,
            botId: t.botId,
            conversationId: t.threadId,
            triggerMessageId: trigger,
            status: 'aborted',
            displayRule: null,
            displayStatus: null,
          },
        });
        await say(t, 'Aborted step narration should stay hidden.', abortedTurn.id);
        const beforeMark = await listed(t.botId);
        expect(beforeMark.unreadCount).toBe(1);
        expect(beforeMark.thread?.preview?.text).toBe('May I delete 40 drafts?');

        const readResult = await bots.markRead(USER_ID, t.botId, false);
        expect(readResult.unreadCount).toBe(0);
        expect(readResult.lastReadAt).toBeInstanceOf(Date);

        const unreadResult = await bots.markRead(USER_ID, t.botId, true);
        expect(unreadResult.unreadCount).toBe(1);
        expect(unreadResult.lastReadAt).toBeInstanceOf(Date);

        // Deleting the ask row drops unreadCount back to 0.
        await prisma.message.delete({ where: { id: asked.replyId! } });
        expect((await listed(t.botId)).unreadCount).toBe(0);
      });

      describe('a run that ended on a question', () => {
        const questions = [
          {
            question: 'Which file?',
            multiple: false,
            options: [{ label: 'Old' }, { label: 'New' }],
          },
        ];

        /** The last run of `trigger`: `text` beside an `ask_user` call that was shown. */
        async function asks(
          t: { botId: string; threadId: string },
          trigger: string,
          text: string,
          over: { status?: 'completed' | 'running'; delegatedByRunId?: string } = {},
        ) {
          const turn = await prisma.agentTurn.create({
            data: {
              botId: t.botId,
              conversationId: t.threadId,
              triggerMessageId: trigger,
              status: 'completed',
              displayRule: RUN_DISPLAY_RULE,
              displayStatus: 'completed',
              ...over,
            },
          });
          const id = `ask_${turn.id}`;
          for (const message of [
            {
              id,
              role: 'assistant' as const,
              content: text,
              toolCalls: [
                {
                  id: 'c1',
                  type: 'function' as const,
                  function: { name: 'ask_user', arguments: JSON.stringify({ questions }) },
                },
              ],
            },
            {
              id: `ack_${turn.id}`,
              role: 'tool' as const,
              toolCallId: 'c1',
              content: ASK_USER_ACK,
            },
          ]) {
            const row = toTranscriptRow(message, { threadBotId: t.botId, runId: turn.id });
            if (!row.ok) throw new Error('fixture');
            await prisma.message.create({
              data: { conversationId: t.threadId, createdAt: at(), ...row.value },
            });
          }
          await prisma.agentTurn.update({
            where: { id: turn.id },
            data: { askedMessageId: id, askMessageIds: text === '' ? [] : [id] },
          });
          const { sequence } = await prisma.message.findUniqueOrThrow({ where: { id } });
          return { runId: turn.id, id, sequence };
        }
        const open = async (botId: string) => (await listed(botId)).thread?.openQuestion;

        it('is open until the person replies', async () => {
          const t = await chat();
          const trigger = await say(t, 'Clean up');
          expect(await open(t.botId)).toBe(false);
          const asked = await asks(t, trigger, 'Two match.');
          const scope = {
            userId: USER_ID,
            conversationId: t.threadId,
            sequence: asked.sequence,
          };
          expect(await open(t.botId)).toBe(true);
          expect(await isQuestionOpen(prisma, scope)).toBe(true);
          await say(t, 'Old');
          expect(await open(t.botId)).toBe(false);
          expect(await isQuestionOpen(prisma, scope)).toBe(false);
        });

        it('stays open when a routine writes to the chat, and closes on a new topic', async () => {
          const t = await chat();
          const asked = await asks(t, await say(t, 'Clean up'), 'Two match.');
          const routine = await prisma.routine.create({
            data: { botId: t.botId, name: 'Daily', cron: '0 9 * * *', prompt: 'Report' },
          });
          await prisma.message.create({
            data: {
              conversationId: t.threadId,
              author: 'USER',
              content: 'Report',
              routineId: routine.id,
            },
          });
          const scope = {
            userId: USER_ID,
            conversationId: t.threadId,
            sequence: asked.sequence,
          };
          expect(await open(t.botId)).toBe(true);
          expect(await isQuestionOpen(prisma, scope)).toBe(true);
          await messages.startTopic(USER_ID, t.botId);
          expect(await open(t.botId)).toBe(false);
          expect(await isQuestionOpen(prisma, scope)).toBe(false);
        });

        // A follow-up the bot set itself, a webhook and an accepted proposal all
        // store their text this way.
        it('stays open when the app writes a message as the person', async () => {
          const t = await chat();
          const asked = await asks(t, await say(t, 'Clean up'), 'Two match.');
          const scope = {
            userId: USER_ID,
            conversationId: t.threadId,
            sequence: asked.sequence,
          };
          const written = await messages.createUserMessage(USER_ID, t.botId, {
            content: 'Scheduled follow-up you set for yourself: check the build',
          });
          expect(written.automated).toBe(true);
          expect(await open(t.botId)).toBe(true);
          expect(await isQuestionOpen(prisma, scope)).toBe(true);
          await say(t, 'Old');
          expect(await open(t.botId)).toBe(false);
          expect(await isQuestionOpen(prisma, scope)).toBe(false);
        });

        it('stays open when the bot is woken by an event the person never sees', async () => {
          const t = await chat();
          const asked = await asks(t, await say(t, 'Clean up'), 'Two match.');
          const scope = {
            userId: USER_ID,
            conversationId: t.threadId,
            sequence: asked.sequence,
          };
          await messages.createSystemEventMessage({ botId: t.botId, content: 'The build ended.' });
          expect(await open(t.botId)).toBe(true);
          expect(await isQuestionOpen(prisma, scope)).toBe(true);
          await say(t, 'Old');
          expect(await open(t.botId)).toBe(false);
          expect(await isQuestionOpen(prisma, scope)).toBe(false);
        });

        it('is not reported for a run still working, a delegated run, or a deleted question', async () => {
          const t = await chat();
          const trigger = await say(t, 'Clean up');
          await asks(t, trigger, 'Still working.', { status: 'running' });
          await asks(t, trigger, 'For my coordinator.', { delegatedByRunId: 'run_other' });
          expect(await open(t.botId)).toBe(false);
          const asked = await asks(t, trigger, 'Two match.');
          expect(await open(t.botId)).toBe(true);
          await prisma.message.delete({ where: { id: asked.id } });
          expect(await open(t.botId)).toBe(false);
        });

        it('is never reported to another user', async () => {
          const t = await chat();
          const asked = await asks(t, await say(t, 'Clean up'), 'Two match.');
          expect(await openQuestionBots(prisma, USER_ID, t.botId)).toEqual(new Set([t.botId]));
          expect(await openQuestionBots(prisma, INTRUDER_ID, t.botId)).toEqual(new Set());
          expect(await openQuestionBots(prisma, INTRUDER_ID)).toEqual(new Set());
          expect(
            await isQuestionOpen(prisma, {
              userId: INTRUDER_ID,
              conversationId: t.threadId,
              sequence: asked.sequence,
            }),
          ).toBe(false);
        });

        it('counts as one unread message, also without text beside it', async () => {
          const t = await chat();
          const trigger = await say(t, 'Clean up');
          await asks(t, trigger, '');
          expect((await listed(t.botId)).unreadCount).toBe(1);
          await asks(t, trigger, 'Two match.');
          expect((await listed(t.botId)).unreadCount).toBe(2);
        });

        it('answers the request with its text and its options', async () => {
          const t = await chat();
          const scope = { userId: USER_ID, botId: t.botId, threadId: t.threadId };
          const withText = await say(t, 'Clean up');
          const first = await asks(t, withText, 'Two match.');
          expect(await findRequestReply(prisma, scope, withText)).toEqual({
            id: first.id,
            content: `Two match.\n\n${formatQuestions(questions)}`,
          });

          const bare = await say(t, 'And the folder');
          const second = await asks(t, bare, '');
          expect(await findRequestReply(prisma, scope, bare)).toEqual({
            id: second.id,
            content: formatQuestions(questions),
          });
        });

        it('gives way to a reply stored on the same run, not to one from an earlier run', async () => {
          const t = await chat();
          const scope = { userId: USER_ID, botId: t.botId, threadId: t.threadId };
          const trigger = await say(t, 'Clean up');
          await run(t, trigger, [], 'Looked at the folder.');
          const asked = await asks(t, trigger, 'Two match.');
          expect((await findRequestReply(prisma, scope, trigger))?.id).toBe(asked.id);

          const replyId = await say(t, 'Your call above.', asked.runId);
          await prisma.agentTurn.update({
            where: { id: asked.runId },
            data: { replyMessageId: replyId },
          });
          expect(await findRequestReply(prisma, scope, trigger)).toEqual({
            id: replyId,
            content: 'Your call above.',
          });
        });
      });
    });
  },
);
