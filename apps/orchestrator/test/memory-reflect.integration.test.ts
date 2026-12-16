import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../src/prisma/prisma.service.js';
import { MemoryDistillService } from '../src/memory/memory-distill.service.js';
import { MemoryJobLease } from '../src/memory/memory-job-lease.js';
import { MemoryJobService } from '../src/memory/memory-job.service.js';
import {
  MemoryReflectService,
  REFLECT_DAILY_LIMIT,
  type ReflectCause,
  type ReflectEvidence,
  type ReflectJudge,
} from '../src/memory/memory-reflect.service.js';

const hasDb = Boolean(process.env['DATABASE_URL']);

const STALL: ReflectCause = {
  kind: 'stall',
  tool: 'browser_click',
  why: 'same-tool-failures',
  repeats: 8,
};

describe.skipIf(!hasDb)('C7 reflection records shadow lessons from stalled runs', () => {
  let prisma: PrismaService;
  let userId: string;
  let otherUserId: string;
  const savedMode = process.env['AGENT_MEMORY_REFLECT_MODE'];

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.onModuleInit();
    const suffix = randomUUID().slice(0, 8);
    userId = (
      await prisma.user.create({ data: { email: `reflect-${suffix}@test.local`, name: 'R' } })
    ).id;
    otherUserId = (
      await prisma.user.create({ data: { email: `reflect-o-${suffix}@test.local`, name: 'O' } })
    ).id;
  });

  afterEach(() => {
    if (savedMode === undefined) delete process.env['AGENT_MEMORY_REFLECT_MODE'];
    else process.env['AGENT_MEMORY_REFLECT_MODE'] = savedMode;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await prisma.onModuleDestroy();
  });

  function service(mode: 'off' | 'shadow', enqueued: string[] = []) {
    process.env['AGENT_MEMORY_REFLECT_MODE'] = mode;
    const jobs = new MemoryJobService(prisma, new MemoryDistillService(prisma, {} as never), {
      enqueue: async (id) => {
        enqueued.push(id);
      },
    });
    return new MemoryReflectService(prisma, {} as never, jobs);
  }

  async function freshBot(owner = userId) {
    const bot = await prisma.bot.create({
      data: {
        userId: owner,
        name: 'Rook',
        role: 'Researcher',
        avatarColor: '#6366F1',
        systemPrompt: 'Help.',
        modelId: 'pm_test',
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    return { botId: bot.id, conversationId: bot.conversation!.id };
  }

  /** One run under a user request, with the given tool calls and results. */
  async function stalledRun(
    bot: { botId: string; conversationId: string },
    calls: ReadonlyArray<{ tool: string; args: object; result: string; error?: string }>,
    request = 'Book the 9am slot on the clinic site for me.',
  ) {
    const trigger = await prisma.message.create({
      data: { conversationId: bot.conversationId, author: 'USER', content: request },
    });
    const run = await prisma.agentTurn.create({
      data: {
        botId: bot.botId,
        conversationId: bot.conversationId,
        triggerMessageId: trigger.id,
        status: 'completed',
      },
    });
    for (const [index, call] of calls.entries()) {
      const callId = `call_${String(index)}_${randomUUID().slice(0, 6)}`;
      await prisma.message.create({
        data: {
          conversationId: bot.conversationId,
          author: 'BOT',
          fromBotId: bot.botId,
          runId: run.id,
          content: '',
          parts: {
            role: 'assistant',
            content: null,
            toolCalls: [
              {
                id: callId,
                type: 'function',
                function: { name: call.tool, arguments: JSON.stringify(call.args) },
              },
            ],
          },
        },
      });
      await prisma.message.create({
        data: {
          conversationId: bot.conversationId,
          author: 'TOOL',
          runId: run.id,
          content: call.result,
          parts: {
            role: 'tool',
            content: call.result,
            toolCallId: callId,
            ...(call.error === undefined ? {} : { error: call.error }),
          },
        },
      });
    }
    return run.id;
  }

  async function reflect(
    reflection: MemoryReflectService,
    botId: string,
    runId: string,
    judge: ReflectJudge,
    owner = userId,
    cause: ReflectCause = STALL,
  ) {
    const job = await prisma.memoryJob.create({
      data: {
        userId: owner,
        kind: 'REFLECT',
        dedupeKey: `reflect-test:${randomUUID()}`,
        botId,
        payload: { runId, cause },
      },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);
    try {
      return await reflection.processReflectJob(job, lease, judge);
    } finally {
      lease.stop();
    }
  }

  const clickFailures = Array.from({ length: 4 }, () => ({
    tool: 'browser_click',
    args: { selector: '#slot-9am' },
    result: 'Element is not clickable: covered by a cookie banner. Contact ana@clinic.example.',
    error: 'Element is not clickable',
  }));

  it('queues one reflection per run, only when on, and at most a few a day per bot', async () => {
    const bot = await freshBot();
    const runId = await stalledRun(bot, clickFailures);
    expect(
      await service('off').scheduleForRun({ userId, botId: bot.botId, runId, cause: STALL }),
    ).toBeNull();

    const enqueued: string[] = [];
    const reflection = service('shadow', enqueued);
    const first = await reflection.scheduleForRun({
      userId,
      botId: bot.botId,
      runId,
      cause: STALL,
    });
    expect(first).not.toBeNull();
    // A replayed settlement of the same run is the same job.
    expect(await reflection.scheduleForRun({ userId, botId: bot.botId, runId, cause: STALL })).toBe(
      first,
    );
    const row = await prisma.memoryJob.findUniqueOrThrow({ where: { id: first! } });
    expect(row.kind).toBe('REFLECT');
    expect(row.dueAt.getTime()).toBeGreaterThan(Date.now());

    for (let i = 1; i < REFLECT_DAILY_LIMIT; i += 1) {
      expect(
        await reflection.scheduleForRun({
          userId,
          botId: bot.botId,
          runId: `other-run-${String(i)}`,
          cause: STALL,
        }),
      ).not.toBeNull();
    }
    expect(
      await reflection.scheduleForRun({
        userId,
        botId: bot.botId,
        runId: 'one-too-many',
        cause: STALL,
      }),
    ).toBeNull();
  });

  it('records a redacted shadow lesson, then counts the same failure instead of adding another', async () => {
    const bot = await freshBot();
    const reflection = service('shadow');
    const runId = await stalledRun(bot, clickFailures);

    let seen: ReflectEvidence | undefined;
    const lesson = await reflect(reflection, bot.botId, runId, async (evidence) => {
      seen = evidence;
      return {
        verdict: 'LESSON',
        toolName: 'browser_click',
        domain: 'web booking',
        triggerPattern: 'Clicking an element that a cookie banner covers',
        failureClass: 'wrong-approach',
        suggestedAlternative: 'Dismiss the cookie banner first, then click the element again.',
      };
    });
    expect(lesson.outcome).toBe('lesson');

    // The model saw the cause, the request and the failures, never the address.
    expect(seen?.cause).toEqual(STALL);
    expect(seen?.request).toContain('9am slot');
    expect(seen?.exchanges).toHaveLength(4);
    expect(seen?.exchanges.every((exchange) => exchange.failed)).toBe(true);
    expect(JSON.stringify(seen)).not.toContain('ana@clinic.example');

    const stored = await prisma.memoryLesson.findUniqueOrThrow({ where: { id: lesson.lessonId! } });
    expect(stored).toMatchObject({
      userId,
      botId: bot.botId,
      status: 'SHADOW',
      toolName: 'browser_click',
      failureClass: 'wrong-approach',
      sourceRunId: runId,
      revision: 1,
    });

    // The same failure in a later run: the model points at the known lesson.
    const again = await stalledRun(bot, clickFailures);
    const known = await reflect(reflection, bot.botId, again, async (evidence) => {
      expect(evidence.known).toHaveLength(1);
      expect(evidence.known[0]?.text).toContain('cookie banner');
      return { verdict: 'KNOWN', lesson: 1 };
    });
    expect(known).toEqual({ outcome: 'known', lessonId: stored.id });
    const counted = await prisma.memoryLesson.findUniqueOrThrow({ where: { id: stored.id } });
    expect(counted.revision).toBe(2);
    expect(counted.sourceRunId).toBe(again);
    expect(await prisma.memoryLesson.count({ where: { botId: bot.botId } })).toBe(1);

    // The job is settled either way.
    const settled = await prisma.memoryJob.findMany({
      where: { userId, kind: 'REFLECT', botId: bot.botId },
      select: { status: true },
    });
    expect(settled.every((job) => job.status === 'COMPLETED')).toBe(true);
  });

  it('refuses lessons that name an unseen tool, carry private detail or only say retry', async () => {
    const bot = await freshBot();
    const reflection = service('shadow');
    const base = {
      verdict: 'LESSON' as const,
      domain: 'web booking',
      triggerPattern: 'Clicking an element that a cookie banner covers',
      failureClass: 'wrong-approach' as const,
      suggestedAlternative: 'Dismiss the cookie banner first, then click the element again.',
    };
    const answers = [
      { ...base, toolName: 'delete_everything' },
      { ...base, suggestedAlternative: 'Email ana@clinic.example and ask her to book it instead.' },
      { ...base, suggestedAlternative: 'Just try again.' },
      { verdict: 'KNOWN' as const, lesson: 3 },
    ];
    for (const answer of answers) {
      const runId = await stalledRun(bot, clickFailures);
      const result = await reflect(reflection, bot.botId, runId, async () => answer);
      expect(result.outcome).toBe('refused');
    }
    const runId = await stalledRun(bot, clickFailures);
    expect(
      (await reflect(reflection, bot.botId, runId, async () => ({ verdict: 'NO_LESSON' }))).outcome,
    ).toBe('no-lesson');
    expect(await prisma.memoryLesson.count({ where: { botId: bot.botId } })).toBe(0);
  });

  it('spends no model call without evidence, and never reads another owner’s run', async () => {
    const bot = await freshBot();
    const reflection = service('shadow');
    let calls = 0;
    const judge: ReflectJudge = async () => {
      calls += 1;
      return { verdict: 'NO_LESSON' };
    };

    // Two successful reads: nothing failed and too little happened to show a wrong approach.
    const quiet = await stalledRun(bot, [
      { tool: 'browser_read', args: { page: 1 }, result: 'Opening hours: 8-17.' },
      { tool: 'browser_read', args: { page: 2 }, result: 'Slots: 9am, 10am.' },
    ]);
    expect((await reflect(reflection, bot.botId, quiet, judge)).outcome).toBe('no-evidence');

    // A run that does not exist, or belongs to someone else, is gone.
    expect((await reflect(reflection, bot.botId, 'no-such-run', judge)).outcome).toBe('gone');
    const foreign = await freshBot(otherUserId);
    const foreignRun = await stalledRun(foreign, clickFailures);
    expect((await reflect(reflection, bot.botId, foreignRun, judge)).outcome).toBe('gone');
    expect((await reflect(reflection, foreign.botId, foreignRun, judge)).outcome).toBe('gone');

    // Exhaustion with enough calls and no failures is still worth one look.
    const long = await stalledRun(
      bot,
      Array.from({ length: 5 }, (_, page) => ({
        tool: 'browser_scroll',
        args: { page },
        result: 'Scrolled down.',
      })),
    );
    expect(
      (
        await reflect(reflection, bot.botId, long, judge, userId, {
          kind: 'exhausted',
          limit: 'steps',
          continuations: 3,
        })
      ).outcome,
    ).toBe('no-lesson');
    expect(calls).toBe(1);
  });
});
