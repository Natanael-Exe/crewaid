import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ToolContext } from '../src/agent/tool-registry.js';
import { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { BotsService } from '../src/bots/bots.service.js';
import { BotResultRelayService } from '../src/interbot/bot-result-relay.service.js';
import {
  BotMessageDeliveryService,
  TurnAdmissionError,
} from '../src/interbot/bot-message.delivery.service.js';
import { BotMessageProcessor } from '../src/interbot/bot-message.processor.js';
import type { BotMessageJobData } from '../src/interbot/bot-message.queue.js';
import { ChainBudgetService } from '../src/interbot/chain-budget.service.js';
import { ChainNoticeService } from '../src/interbot/chain-notice.service.js';
import { owedRequests } from '../src/interbot/owed-requests.js';
import { PrismaPeerDirectory } from '../src/interbot/peer-directory.js';
import { sendMessageTool } from '../src/interbot/send-message.tool.js';
import { StructuredLogger } from '../src/logging/structured-logger.js';
import { MessagesService } from '../src/messages/messages.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { QueueCoreModule } from '../src/common/queue-core.module.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const USER_ID = `relay-user-${randomUUID()}`;

/**
 * When a bot's answer goes to whoever asked, and when it waits.
 *
 * A relayed answer closes its request for good, so one sent too early is not a
 * duplicate to tidy up: the real answer, when it comes, has nothing left to
 * answer. The rows are real and the relay's queue records, so each case states
 * a chain as it stood when a bot settled and asserts who was answered.
 */
describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'bot result relay (real db)',
  () => {
    let app: INestApplication;
    let bots: BotsService;
    let messages: MessagesService;
    let prisma: PrismaService;
    let relay: BotResultRelayService;
    let sent: BotMessageJobData[];
    let chainId: string;

    beforeAll(async () => {
      const { Test } = await import('@nestjs/testing');
      const moduleRef = await Test.createTestingModule({
        imports: [
          QueueCoreModule.forPolicy(),
          (await import('../src/interbot/interbot.module.js')).InterbotModule,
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
      await prisma.user.create({
        data: { id: USER_ID, name: 'Relay User', email: `${USER_ID}@test.invalid` },
      });
      relay = new BotResultRelayService(
        prisma,
        app.get(TurnEventBus),
        { enqueue: async (job) => void sent.push(job) },
        app.get(ChainBudgetService),
        { maxHops: 0, maxTokens: 0, maxRepeatSends: 0 },
        app.get(StructuredLogger),
      );
    });

    afterAll(async () => {
      await prisma?.user.delete({ where: { id: USER_ID } }).catch(() => undefined);
      await app?.close();
    });

    beforeEach(() => {
      sent = [];
      chainId = `chain-${randomUUID()}`;
    });

    async function team<const Names extends readonly string[]>(...names: Names) {
      const made: { id: string; name: string }[] = [];
      for (const name of names) {
        made.push(
          await bots.create(USER_ID, {
            name: `${name}-${randomUUID().slice(0, 8)}`,
            role: 'R',
            avatarColor: '#123456',
            systemPrompt: 'you are a test bot',
          }),
        );
      }
      return made as { [Index in keyof Names]: { id: string; name: string } };
    }

    /** One stored message, a moment after the one before it. */
    async function say(
      from: { id: string },
      to: { id: string },
      kind: 'request' | 'fyi' | `result:${string}`,
      content: string = kind,
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return messages.createInboundBotMessage({
        toBotId: to.id,
        fromBotId: from.id,
        content,
        chainId,
        hopCount: 1,
        expectReply: kind !== 'fyi',
        deliveryKey: kind.startsWith('result:') ? `${kind}:${to.id}` : `${kind}:${randomUUID()}`,
      });
    }

    /** A run `bot` had for `trigger`, ended with `reply` unless still running. */
    async function run(
      bot: { id: string },
      trigger: { id: string; conversationId: string },
      status: 'running' | 'completed',
      reply = '',
    ) {
      const answer =
        reply === ''
          ? null
          : await prisma.message.create({
              data: {
                conversationId: trigger.conversationId,
                author: 'BOT',
                fromBotId: bot.id,
                content: reply,
              },
              select: { id: true },
            });
      await prisma.agentTurn.create({
        data: {
          botId: bot.id,
          conversationId: trigger.conversationId,
          triggerMessageId: trigger.id,
          status,
          replyMessageId: answer?.id ?? null,
          ...(status === 'completed' && { endedAt: new Date() }),
        },
      });
    }

    /** `bot` finishes a turn on `trigger`; returns who its answer went to. */
    async function settle(
      bot: { id: string },
      trigger: { id: string; conversationId: string },
      reply: string,
    ) {
      await run(bot, trigger, 'completed', reply);
      sent = [];
      await relay.relay({
        type: 'run.settled',
        userId: USER_ID,
        botId: bot.id,
        threadId: trigger.conversationId,
        runId: `run-${randomUUID()}`,
        outcome: 'completed',
        messageIds: [trigger.id],
        reply,
      });
      return sent.map((job) => ({ to: job.toBotId, content: job.content }));
    }

    it('knows who still waits on a bot: the teammate asked, never the coordinator reading a result', async () => {
      const [root, lead, peer] = await team('root', 'lead', 'peer');
      const owes = async (bot: { id: string }, trigger: { id: string }) =>
        (
          await owedRequests(
            prisma,
            { userId: USER_ID, chainId, botId: bot.id },
            new Set([trigger.id]),
          )
        ).map((request) => request.fromBotId);

      const toLead = await say(root, lead, 'request');
      expect(await owes(lead, toLead)).toEqual([root.id]);

      await run(lead, toLead, 'completed', 'asked peer');
      const toPeer = await say(lead, peer, 'request');
      expect(await owes(peer, toPeer)).toEqual([lead.id]);

      // The lead reads the peer's result, and the root still waits on the lead.
      const fromPeer = await say(peer, lead, `result:${toPeer.id}`, 'done');
      expect(await owes(lead, fromPeer)).toEqual([root.id]);

      // The root reads the lead's result, and only the person waits on the root.
      const fromLead = await say(lead, root, `result:${toLead.id}`, 'all done');
      expect(await owes(root, fromLead)).toEqual([]);
    });

    it('sends a result for a silent finish too, so a requester told by message is woken', async () => {
      const [root, lead, peer] = await team('root', 'lead', 'peer');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
      const request = await say(lead, peer, 'request');
      await say(peer, lead, 'fyi', 'here is the answer');

      const toLead = await settle(peer, request, '');
      expect(toLead).toEqual([
        { to: lead.id, content: 'Finished, with nothing to add to the message I already sent.' },
      ]);

      const result = await say(peer, lead, `result:${request.id}`, toLead[0]!.content);
      expect(await settle(lead, result, 'all done')).toEqual([
        { to: root.id, content: 'all done' },
      ]);
    });

    it('holds its answer until every request to the same teammate is answered', async () => {
      const [root, lead, peer] = await team('root', 'lead', 'peer');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
      const first = await say(lead, peer, 'request', 'part one');
      const second = await say(lead, peer, 'request', 'part two');
      await run(peer, first, 'completed', 'one');
      const firstResult = await say(peer, lead, `result:${first.id}`, 'one');

      expect(await settle(lead, firstResult, 'waiting for part two')).toEqual([]);

      await run(peer, second, 'completed', 'two');
      const secondResult = await say(peer, lead, `result:${second.id}`, 'two');
      expect(await settle(lead, secondResult, 'both parts')).toEqual([
        { to: root.id, content: 'both parts' },
      ]);
    });

    it('holds its answer while a teammate that sent a progress note is still working', async () => {
      const [root, lead, peer, other] = await team('root', 'lead', 'peer', 'other');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked both'));
      const toPeer = await say(lead, peer, 'request');
      const toOther = await say(lead, other, 'request');
      await run(peer, toPeer, 'running');
      await say(peer, lead, 'fyi', 'started, this will take a while');
      await run(other, toOther, 'completed', 'done');
      const result = await say(other, lead, `result:${toOther.id}`, 'done');

      expect(await settle(lead, result, 'other is done, waiting for peer')).toEqual([]);
    });

    it('holds its answer while a teammate that sent a note waits on a request of its own', async () => {
      const [root, lead, peer, helper] = await team('root', 'lead', 'peer', 'helper');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
      const request = await say(lead, peer, 'request');
      await say(peer, helper, 'request');
      const note = await say(peer, lead, 'fyi', 'asked helper, back soon');
      await run(peer, request, 'completed');

      expect(await settle(lead, note, 'waiting for peer')).toEqual([]);
    });

    it('answers a question asked back, and still holds the answer its asker is waiting for', async () => {
      const [root, lead, peer] = await team('root', 'lead', 'peer');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
      const request = await say(lead, peer, 'request');
      const question = await say(peer, lead, 'request', 'staging or production?');
      await run(peer, request, 'completed');

      expect(await settle(lead, question, 'use staging')).toEqual([
        { to: peer.id, content: 'use staging' },
      ]);
    });

    it('answers a question asked back while another teammate is still working', async () => {
      const [root, lead, peer, other] = await team('root', 'lead', 'peer', 'other');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked both'));
      await say(lead, peer, 'request').then((ask) => run(peer, ask, 'completed', 'asked lead'));
      await say(lead, other, 'request').then((ask) => run(other, ask, 'running'));
      const question = await say(peer, lead, 'request', 'staging or production?');

      expect(await settle(lead, question, 'use staging')).toEqual([
        { to: peer.id, content: 'use staging' },
      ]);
    });

    it('holds a later request from a bot that is not working on the open one', async () => {
      const [root, lead, peer, second] = await team('root', 'lead', 'peer', 'second');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
      const request = await say(lead, peer, 'request', 'get the numbers');
      const later = await say(second, lead, 'request', 'send me the numbers too');

      expect(await settle(lead, later, 'still waiting for the numbers')).toEqual([]);

      await run(peer, request, 'completed', '42');
      const result = await say(peer, lead, `result:${request.id}`, '42');
      const answers = await settle(lead, result, 'the numbers are 42');
      expect(answers).toHaveLength(2);
      expect(answers).toEqual(
        expect.arrayContaining([
          { to: root.id, content: 'the numbers are 42' },
          { to: second.id, content: 'the numbers are 42' },
        ]),
      );
    });

    // Both ways the last attempt can end: at the admission, or at an outage that
    // began after the message was stored and so never got that far.
    it.each([
      {
        last: 'the admission',
        failure: (id: string) => new TurnAdmissionError(id, 'redis is away'),
      },
      { last: 'the database', failure: () => new Error('database is away') },
    ])(
      'stops waiting for a teammate that could not start, ending on $last',
      async ({ failure }) => {
        const [root, lead, peer] = await team('root', 'lead', 'peer');
        await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
        const request = await say(lead, peer, 'request');
        const job: BotMessageJobData = {
          userId: USER_ID,
          fromBotId: lead.id,
          toBotId: peer.id,
          toBotName: peer.name,
          content: request.content,
          chainId,
          hopCount: 1,
          deliveryKey: request.deliveryKey!,
          // Waking is the turn's business; the notice is what this case settles.
          expectReply: false,
        };
        await new BotMessageProcessor(
          app.get(BotMessageDeliveryService),
          app.get(ChainNoticeService),
        ).onFailed(
          { id: 'job', data: job, attemptsMade: 8, opts: { attempts: 8 } } as never,
          failure(request.id),
        );
        const notice = await prisma.message.findFirstOrThrow({
          where: { chainId, author: 'USER', conversation: { botId: lead.id } },
        });

        expect(await settle(lead, notice, 'did it myself')).toEqual([
          { to: root.id, content: 'did it myself' },
        ]);
        // The teammate may still read it later, and its answer is not lost.
        expect(await settle(peer, request, 'late answer')).toEqual([
          { to: lead.id, content: 'late answer' },
        ]);
      },
    );

    it('mentions an earlier message only to the bot that got it', async () => {
      const [root, lead, peer] = await team('root', 'lead', 'peer');
      const request = await say(lead, peer, 'request');
      await say(peer, lead, 'fyi', 'here is the answer');
      await prisma.workflowChainState.create({
        data: { chainId, userId: USER_ID, rootBotId: root.id, budgetWrapUp: true },
      });

      const results = await settle(peer, request, '');
      expect(results).toHaveLength(2);
      expect(results).toEqual(
        expect.arrayContaining([
          {
            to: lead.id,
            content: 'Finished, with nothing to add to the message I already sent.',
          },
          { to: root.id, content: 'Finished without a written reply.' },
        ]),
      );
    });

    it('answers a question that came back through another teammate', async () => {
      const [root, lead, peer, helper] = await team('root', 'lead', 'peer', 'helper');
      await say(root, lead, 'request').then((ask) => run(lead, ask, 'completed', 'asked peer'));
      await say(lead, peer, 'request').then((ask) => run(peer, ask, 'completed', 'asked helper'));
      await say(peer, helper, 'request').then((ask) => run(helper, ask, 'completed', 'asked lead'));
      const question = await say(helper, lead, 'request', 'staging or production?');

      expect(await settle(lead, question, 'use staging')).toEqual([
        { to: helper.id, content: 'use staging' },
      ]);
    });

    it('does not answer a teammate with the question it asked that teammate back', async () => {
      const [lead, peer] = await team('lead', 'peer');
      const request = await say(lead, peer, 'request');
      await say(peer, lead, 'request', 'staging or production?');

      expect(await settle(peer, request, 'I asked which environment first')).toEqual([]);
    });

    it('does not take an earlier result for a message about a later request', async () => {
      const [lead, peer] = await team('lead', 'peer');
      const first = await say(lead, peer, 'request', 'part one');
      const second = await say(lead, peer, 'request', 'part two');
      await run(peer, first, 'completed', 'one');
      await say(peer, lead, `result:${first.id}`, 'one');

      expect(await settle(peer, second, '')).toEqual([
        { to: lead.id, content: 'Finished without a written reply.' },
      ]);
    });

    // A follow-up to a result asks for a reply, so two polite bots can thank
    // each other for as long as the configured limits allow and no longer.
    it.each([
      { limits: { maxHops: 2, maxTokens: 0, maxRepeatSends: 2 }, sends: 1 },
      { limits: { maxHops: 1, maxTokens: 0, maxRepeatSends: 0 }, sends: 0 },
      { limits: { maxHops: 0, maxTokens: 0, maxRepeatSends: 1 }, sends: 0 },
    ])('keeps a thank-you for a result within $limits', async ({ limits, sends }) => {
      const [lead, peer] = await team('lead', 'peer');
      const request = await say(lead, peer, 'request');
      const result = await say(peer, lead, `result:${request.id}`, 'the answer');
      const built = sendMessageTool({
        queue: { enqueue: async (job) => void sent.push(job) },
        directory: app.get(PrismaPeerDirectory),
        notice: { post: async () => undefined },
        budget: app.get(ChainBudgetService),
        limits,
      }).build({
        userId: USER_ID,
        botId: lead.id,
        trigger: { id: result.id, chainId, hopCount: 1 },
      } as ToolContext);
      await built.execute!(
        { toBot: peer.name, content: 'thanks' },
        { toolCallId: 'c', messages: [] },
      );

      expect(sent).toHaveLength(sends);
      expect(sent.every((job) => job.deliveryKey?.startsWith('request:'))).toBe(true);
    });
  },
);
