/**
 * D-259: which of a run's rows the chat shows is decided when the run closes,
 * inside its closing transaction, and stored on the run as ids and counts.
 * Runs closed before the rule existed are decided on their next read.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from '@tanstack/ai';
import { ASK_USER_ACK, openingMessageId, RUN_DISPLAY_RULE } from '@crewaid/shared';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { OwnedRunBoundary } from '../src/agent/persistence/owned-run-boundary.js';
import { RunLeaseService } from '../src/agent/persistence/run-lease.js';
import { createPrismaMessageStore } from '../src/agent/persistence/prisma-message-store.js';
import {
  createPrismaRunStore,
  projectRunError,
} from '../src/agent/persistence/prisma-run-store.js';
import { toolResultMessageId, toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { closeAnsweredParentRun } from '../src/agent/persistence/owned-tanstack-persistence.js';
import {
  decideStaleRuns,
  recordRunDisplay,
} from '../src/agent/persistence/run-display-decision.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';

const DATABASE_URL = process.env['DATABASE_URL'];

type Closing = 'completed' | 'interrupted' | 'failed' | 'aborted';

const call = (id: string, name: string, args: unknown = {}) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

describe.skipIf(!DATABASE_URL)('D-259 run display decision (real db)', () => {
  const prisma = new PrismaService();
  let owner: SignedInUser;
  let stranger: SignedInUser;
  beforeAll(async () => {
    await prisma.$connect();
    owner = await signIn(prisma, { label: 'run-display' });
    stranger = await signIn(prisma, { label: 'run-display-stranger' });
  });
  afterAll(async () => {
    await signOutAndDelete(prisma, owner.userId);
    await signOutAndDelete(prisma, stranger.userId);
    await prisma.$disconnect();
  });

  async function thread() {
    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: randomUUID(),
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
      },
    });
    const conversation = await prisma.conversation.create({ data: { botId: bot.id } });
    return { botId: bot.id, threadId: conversation.id };
  }

  /**
   * One run answering a fresh trigger: `steps` are saved and the run closes
   * with `next` through the owned boundary, the way production closes it.
   */
  async function run(
    scope: { botId: string; threadId: string },
    steps: (runId: string) => ModelMessage[],
    next: Closing,
    beforeClose?: (
      runId: string,
      store: ReturnType<typeof createPrismaMessageStore>,
    ) => Promise<void>,
  ) {
    const triggerMessageId = randomUUID();
    const body = toTranscriptRow(
      { id: triggerMessageId, role: 'user', content: 'Keep applying until 100' },
      { threadBotId: scope.botId, runId: null },
    );
    if (!body.ok) throw new Error('fixture');
    await prisma.message.create({ data: { conversationId: scope.threadId, ...body.value } });
    const input = { userId: owner.userId, ...scope, runId: randomUUID(), triggerMessageId };
    const claim = await new RunLeaseService(prisma).claim(input);
    if (claim.kind !== 'claimed') throw new Error('fixture');
    const boundary = new OwnedRunBoundary(prisma, claim.lease);
    const messages = createPrismaMessageStore(prisma, {
      userId: owner.userId,
      runId: input.runId,
      fence: boundary.fence,
      transaction: boundary.transaction,
    });
    const runs = createPrismaRunStore(
      prisma,
      { userId: owner.userId },
      {
        transaction: boundary.transaction,
        assertWrite: boundary.assertWrite,
        projectError: projectRunError,
        admitNew: async () => {
          throw new Error('Fixture run was already admitted.');
        },
      },
    );
    const history = await messages.loadThread(scope.threadId);
    await beforeClose?.(input.runId, messages);
    await boundary.close(next, async () => {
      await runs.update(input.runId, { status: next });
      await messages.saveThread(scope.threadId, [...history, ...steps(input.runId)]);
    });
    const rows = await prisma.message.findMany({
      where: { runId: input.runId },
      orderBy: { sequence: 'asc' },
      select: { id: true, author: true, content: true },
    });
    const turn = await prisma.agentTurn.findUniqueOrThrow({ where: { id: input.runId } });
    return { runId: input.runId, rows, turn };
  }

  const botRow = (rows: { id: string; author: string; content: string }[], text: string) =>
    rows.find((row) => row.author === 'BOT' && row.content === text)?.id;

  it('shows a stored opening line above the work, and keeps it from the model', async () => {
    const scope = await thread();
    let opening = '';
    const { runId, rows, turn } = await run(
      scope,
      (id) => [
        {
          id: `a1_${id}`,
          role: 'assistant',
          content: 'Opening the repo…',
          toolCalls: [call(`c1_${id}`, 'browser_click')],
        },
        { role: 'tool', content: 'clicked', toolCallId: `c1_${id}` },
        { id: `a2_${id}`, role: 'assistant', content: 'Two issues found.' },
      ],
      'completed',
      async (id, store) => {
        opening = openingMessageId(id);
        const place = { role: 'assistant' as const, id: opening };
        await expect(store.reserve(scope.threadId, place)).resolves.toBe(true);
        await store.saveOpening(scope.threadId, 'On it, auditing now.');
        // A worker that recovers this run learns that it has already opened.
        await expect(store.reserve(scope.threadId, place)).resolves.toBe(false);
        const model = await store.loadThread(scope.threadId);
        expect(model.map((message) => message.id)).not.toContain(opening);
      },
    );
    expect(rows[0]).toEqual({ id: opening, author: 'BOT', content: 'On it, auditing now.' });
    expect(turn.askMessageIds).toEqual([opening]);
    expect(turn.replyMessageId).toBe(botRow(rows, 'Two issues found.'));

    const page = createPrismaMessageStore(prisma, {
      userId: owner.userId,
      runId: null,
      view: 'operator',
      page: 'slim',
    });
    const shown = await page.loadThread(scope.threadId);
    expect(shown.map((message) => message.id)).toEqual([
      turn.triggerMessageId,
      opening,
      `a2_${runId}`,
    ]);
  });

  it('does not report a stored opening as a message a save left out', async () => {
    const scope = await thread();
    const warn = vi.fn();
    const triggerMessageId = randomUUID();
    const body = toTranscriptRow(
      { id: triggerMessageId, role: 'user', content: 'Audit it' },
      { threadBotId: scope.botId, runId: null },
    );
    if (!body.ok) throw new Error('fixture');
    await prisma.message.create({ data: { conversationId: scope.threadId, ...body.value } });
    const claim = await new RunLeaseService(prisma).claim({
      userId: owner.userId,
      ...scope,
      runId: randomUUID(),
      triggerMessageId,
    });
    if (claim.kind !== 'claimed') throw new Error('fixture');
    const boundary = new OwnedRunBoundary(prisma, claim.lease);
    const store = createPrismaMessageStore(
      prisma,
      {
        userId: owner.userId,
        runId: claim.lease.runId,
        fence: boundary.fence,
        transaction: boundary.transaction,
      },
      { warn } as unknown as StructuredLogger,
    );
    // Nothing reserved yet, so there is no row to fill in.
    await expect(store.saveOpening(scope.threadId, 'On it.')).rejects.toMatchObject({
      code: 'CONTRACT_VIOLATION',
    });
    await store.reserve(scope.threadId, {
      role: 'assistant',
      id: openingMessageId(claim.lease.runId),
    });
    await store.saveOpening(scope.threadId, 'On it.');
    await store.saveThread(scope.threadId, [
      ...(await store.loadThread(scope.threadId)),
      { id: randomUUID(), role: 'assistant', content: 'Done.' },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stores the last text of a run that finished on its own as its reply', async () => {
    const scope = await thread();
    const { rows, turn } = await run(
      scope,
      (runId) => [
        {
          id: `a1_${runId}`,
          role: 'assistant',
          content: 'Opening the phone-country dropdown…',
          toolCalls: [call(`c1_${runId}`, 'browser_click')],
        },
        { role: 'tool', content: 'clicked', toolCallId: `c1_${runId}` },
        { id: `a2_${runId}`, role: 'assistant', content: '28 of 100 submitted.' },
      ],
      'completed',
    );
    expect(turn.replyMessageId).toBe(botRow(rows, '28 of 100 submitted.'));
    expect(turn.askMessageIds).toEqual([]);
    expect(turn.displayRule).toBe(RUN_DISPLAY_RULE);
    expect(turn.displayStatus).toBe('completed');
  });

  it('a ceiling stop stores no reply', async () => {
    const scope = await thread();
    const { turn } = await run(
      scope,
      (runId) => [
        {
          id: `a1_${runId}`,
          role: 'assistant',
          content: 'Resuming toward 100 — at 23 confirmed.',
          toolCalls: [call(`c1_${runId}`, 'browser_click')],
        },
        { role: 'tool', content: 'clicked', toolCallId: `c1_${runId}` },
      ],
      'completed',
    );
    expect(turn.replyMessageId).toBeNull();
    expect(turn.displayStatus).toBe('completed');
  });

  it('counts failed tool calls', async () => {
    const scope = await thread();
    const { turn } = await run(
      scope,
      (runId) => [
        {
          id: `a1_${runId}`,
          role: 'assistant',
          content: 'Trying both forms.',
          toolCalls: [call(`c1_${runId}`, 'browser_click'), call(`c2_${runId}`, 'browser_type')],
        },
        { role: 'tool', content: '{"isError":true}', toolCallId: `c1_${runId}` },
        { role: 'tool', content: 'browser_type failed: detached', toolCallId: `c2_${runId}` },
        { id: `a2_${runId}`, role: 'assistant', content: 'Both forms refused.' },
      ],
      'completed',
    );
    expect(turn.failedSteps).toBe(2);
  });

  it('keeps an output card and its result, not the text beside it', async () => {
    const scope = await thread();
    const { rows, turn } = await run(
      scope,
      (runId) => [
        {
          id: `a1_${runId}`,
          role: 'assistant',
          content: 'Drafting the email.',
          toolCalls: [call(`c1_${runId}`, 'preview_email', { to: 'a@example.com' })],
        },
        { role: 'tool', content: 'previewed', toolCallId: `c1_${runId}` },
        { id: `a2_${runId}`, role: 'assistant', content: 'The draft is ready.' },
      ],
      'completed',
    );
    const step = botRow(rows, 'Drafting the email.');
    const result = rows.find((row) => row.author === 'TOOL')?.id;
    expect(turn.outputMessageIds).toEqual([step, result]);
  });

  it('an approval step stays an ask after the resumed run completes', async () => {
    const scope = await thread();
    const parent = await run(
      scope,
      (runId) => [
        {
          id: `a1_${runId}`,
          role: 'assistant',
          content: 'I need to delete the old CV first. OK?',
          toolCalls: [call(`c1_${runId}`, 'fs_delete', { path: 'cv-old.pdf' })],
        },
      ],
      'interrupted',
      async (runId) => {
        await prisma.runInterrupt.create({
          data: {
            runId,
            conversationId: scope.threadId,
            userId: owner.userId,
            status: 'resolved',
            payload: {
              type: 'crewaid.tool-approval',
              toolCallId: `c1_${runId}`,
              definitionName: 'fs_delete',
              toolName: 'fs_delete',
            },
          },
        });
      },
    );
    const ask = botRow(parent.rows, 'I need to delete the old CV first. OK?');
    expect(parent.turn.askMessageIds).toEqual([ask]);
    expect(parent.turn.displayStatus).toBe('interrupted');

    await prisma.$transaction((tx) =>
      closeAnsweredParentRun(tx, { userId: owner.userId, ...scope }, parent.runId, 'completed'),
    );
    const after = await prisma.agentTurn.findUniqueOrThrow({ where: { id: parent.runId } });
    expect(after.status).toBe('completed');
    expect(after.displayStatus).toBe('completed');
    expect(after.askMessageIds).toEqual([ask]);
  });

  it('decideStaleRuns decides runs closed before this change and skips running ones', async () => {
    const scope = await thread();
    const first = await run(
      scope,
      (runId) => [{ id: `a1_${runId}`, role: 'assistant', content: 'First answer.' }],
      'completed',
    );
    const second = await run(
      scope,
      (runId) => [{ id: `a1_${runId}`, role: 'assistant', content: 'Second answer.' }],
      'completed',
    );
    // As a run closed before D-259 left them.
    await prisma.agentTurn.updateMany({
      where: { id: { in: [first.runId, second.runId] } },
      data: { replyMessageId: null, displayRule: null, displayStatus: null },
    });
    const liveTrigger = toTranscriptRow(
      { id: randomUUID(), role: 'user', content: 'And keep going' },
      { threadBotId: scope.botId, runId: null },
    );
    if (!liveTrigger.ok) throw new Error('fixture');
    const stored = await prisma.message.create({
      data: { conversationId: scope.threadId, ...liveTrigger.value },
    });
    const live = await new RunLeaseService(prisma).claim({
      userId: owner.userId,
      ...scope,
      runId: randomUUID(),
      triggerMessageId: stored.id,
    });
    expect(live.kind).toBe('claimed');

    expect(await decideStaleRuns(prisma, { userId: owner.userId, ...scope })).toBe(2);
    const decided = await prisma.agentTurn.findUniqueOrThrow({ where: { id: second.runId } });
    expect(decided.replyMessageId).toBe(botRow(second.rows, 'Second answer.'));
    expect(decided.displayRule).toBe(RUN_DISPLAY_RULE);
    expect(await decideStaleRuns(prisma, { userId: owner.userId, ...scope })).toBe(0);
  });

  it("never reads another user's run", async () => {
    const scope = await thread();
    const done = await run(
      scope,
      (runId) => [{ id: `a1_${runId}`, role: 'assistant', content: 'Done.' }],
      'completed',
    );
    await prisma.agentTurn.update({
      where: { id: done.runId },
      data: { replyMessageId: null, displayRule: null, displayStatus: null },
    });
    const result = await prisma.$transaction((tx) =>
      recordRunDisplay(tx, { userId: stranger.userId, ...scope, runId: done.runId }, 'completed'),
    );
    expect(result).toBeNull();
    expect(await decideStaleRuns(prisma, { userId: stranger.userId, ...scope })).toBe(0);
    const row = await prisma.agentTurn.findUniqueOrThrow({ where: { id: done.runId } });
    expect(row.displayRule).toBeNull();
  });

  it('records failed/aborted runs with null reply and counts denied approval interrupts in failedSteps', async () => {
    const scope = await thread();
    const aborted = await run(
      scope,
      (runId) => [
        {
          id: `a1_${runId}`,
          role: 'assistant',
          content: 'Deleting files…',
          toolCalls: [
            {
              id: `c1_${runId}`,
              type: 'function',
              function: { name: 'fs_delete', arguments: '{}' },
            },
          ],
        },
        { id: `t1_${runId}`, role: 'tool', toolCallId: `c1_${runId}`, content: 'Declined' },
      ],
      'aborted',
      async (runId) => {
        await prisma.runInterrupt.create({
          data: {
            userId: owner.userId,
            conversationId: scope.threadId,
            runId,
            status: 'resolved',
            payload: { type: 'crewaid.tool-approval', toolCallId: `c1_${runId}` },
            response: { approved: false, reason: 'Please skip' },
          },
        });
      },
    );
    const row = await prisma.agentTurn.findUniqueOrThrow({ where: { id: aborted.runId } });
    expect(row.replyMessageId).toBeNull();
    expect(row.askMessageIds).toEqual([`a1_${aborted.runId}`]);
    expect(row.failedSteps).toBe(1);
    expect(row.displayStatus).toBe('aborted');
    expect(row.displayRule).toBe(RUN_DISPLAY_RULE);
  });

  describe('the step that asked the person', () => {
    const question = {
      questions: [
        { question: 'Which file?', options: [{ label: 'The old' }, { label: 'The new' }] },
      ],
    };

    it('is stored when the run closes, and decided again for a run that has no decision', async () => {
      const scope = await thread();
      const asked = await run(
        scope,
        (runId) => [
          {
            id: `a1_${runId}`,
            role: 'assistant',
            content: 'Two files match.',
            toolCalls: [call(`c1_${runId}`, 'ask_user', question)],
          },
          { role: 'tool', toolCallId: `c1_${runId}`, content: ASK_USER_ACK },
        ],
        'completed',
      );
      const row = botRow(asked.rows, 'Two files match.');
      expect(asked.turn.askedMessageId).toBe(row);
      expect(asked.turn.askMessageIds).toEqual([row]);
      expect(asked.turn.replyMessageId).toBeNull();

      await prisma.agentTurn.update({
        where: { id: asked.runId },
        data: { askedMessageId: null, displayRule: null, displayStatus: null },
      });
      expect(await decideStaleRuns(prisma, { userId: owner.userId, ...scope })).toBe(1);
      const decided = await prisma.agentTurn.findUniqueOrThrow({ where: { id: asked.runId } });
      expect(decided.askedMessageId).toBe(row);
    });

    // The paused run made the call, and the run that carries it on stores the result.
    it('is found when an approval in the same step paused the run', async () => {
      const scope = await thread();
      const parent = await run(
        scope,
        (runId) => [
          {
            id: `a1_${runId}`,
            role: 'assistant',
            content: 'May I delete it, and which one?',
            toolCalls: [
              call(`c1_${runId}`, 'fs_delete', { path: 'cv-old.pdf' }),
              call(`c2_${runId}`, 'ask_user', question),
            ],
          },
        ],
        'interrupted',
      );
      expect(parent.turn.askedMessageId).toBeNull();

      const continuation = await prisma.agentTurn.create({
        data: {
          botId: scope.botId,
          conversationId: scope.threadId,
          triggerMessageId: parent.turn.triggerMessageId,
          resumesRunId: parent.runId,
          status: 'completed',
        },
      });
      const result = toTranscriptRow(
        {
          id: toolResultMessageId(scope.threadId, parent.runId, `c2_${parent.runId}`),
          role: 'tool',
          toolCallId: `c2_${parent.runId}`,
          content: ASK_USER_ACK,
        },
        { threadBotId: scope.botId, runId: continuation.id },
      );
      if (!result.ok) throw new Error('fixture');
      await prisma.message.create({ data: { conversationId: scope.threadId, ...result.value } });

      const row = botRow(parent.rows, 'May I delete it, and which one?');
      await prisma.$transaction((tx) =>
        closeAnsweredParentRun(tx, { userId: owner.userId, ...scope }, parent.runId, 'completed'),
      );
      const closed = await prisma.agentTurn.findUniqueOrThrow({ where: { id: parent.runId } });
      expect(closed.askedMessageId).toBe(row);

      await prisma.agentTurn.update({
        where: { id: parent.runId },
        data: { askedMessageId: null, displayRule: null, displayStatus: null },
      });
      await decideStaleRuns(prisma, { userId: owner.userId, ...scope });
      const decided = await prisma.agentTurn.findUniqueOrThrow({ where: { id: parent.runId } });
      expect(decided.askedMessageId).toBe(row);
    });
  });
});
