import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MemoryKind, MemorySource, MemoryStatus } from '@prisma/client';

import { PrismaService } from '../src/prisma/prisma.service.js';
import { MemoryDistillService } from '../src/memory/memory-distill.service.js';
import {
  DREAM_STALE_CANDIDATE_MS,
  MemoryDreamService,
  readDreamAnswer,
  type DreamJudge,
} from '../src/memory/memory-dream.service.js';
import { MemoryJobLease } from '../src/memory/memory-job-lease.js';
import { MemoryJobService } from '../src/memory/memory-job.service.js';
import { claimHashOf, MemoryService } from '../src/memory/memory.service.js';

const hasDb = Boolean(process.env['DATABASE_URL']);
const DAY = 24 * 60 * 60 * 1_000;

describe.skipIf(!hasDb)('C6 nightly consolidation with review and undo', () => {
  let prisma: PrismaService;
  let userId: string;
  let otherUserId: string;
  let botA: string;
  let botB: string;
  let conversationA: string;
  const savedMode = process.env['AGENT_MEMORY_DREAM_MODE'];

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.onModuleInit();
    const suffix = randomUUID().slice(0, 8);
    userId = (
      await prisma.user.create({ data: { email: `dream-${suffix}@test.local`, name: 'D' } })
    ).id;
    otherUserId = (
      await prisma.user.create({ data: { email: `dream-other-${suffix}@test.local`, name: 'O' } })
    ).id;
    const makeBot = async (name: string) =>
      prisma.bot.create({
        data: {
          userId,
          name,
          role: 'Analyst',
          avatarColor: '#6366F1',
          systemPrompt: 'Help.',
          modelId: 'pm_test',
          conversation: { create: {} },
        },
        include: { conversation: true },
      });
    const a = await makeBot('Atlas');
    botA = a.id;
    conversationA = a.conversation!.id;
    botB = (await makeBot('Birch')).id;
  });

  afterEach(() => {
    if (savedMode === undefined) delete process.env['AGENT_MEMORY_DREAM_MODE'];
    else process.env['AGENT_MEMORY_DREAM_MODE'] = savedMode;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await prisma.onModuleDestroy();
  });

  function service(mode: 'shadow' | 'review') {
    process.env['AGENT_MEMORY_DREAM_MODE'] = mode;
    const jobs = new MemoryJobService(prisma, new MemoryDistillService(prisma, {} as never), null);
    return new MemoryDreamService(prisma, {} as never, jobs);
  }

  async function memory(input: {
    botId?: string | null;
    text: string;
    status?: MemoryStatus;
    source?: MemorySource;
    kind?: MemoryKind;
    createdAt?: Date;
    expiresAt?: Date | null;
  }) {
    return prisma.memory.create({
      data: {
        userId,
        botId: input.botId === undefined ? botA : input.botId,
        authorBotId: botA,
        kind: input.kind ?? 'PREFERENCE',
        source: input.source ?? 'DISTILLED',
        status: input.status ?? 'CANDIDATE',
        text: input.text,
        claimHash: claimHashOf(input.text),
        ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      },
    });
  }

  async function userSaid(memoryId: string, day: string) {
    const message = await prisma.message.create({
      data: {
        conversationId: conversationA,
        author: 'USER',
        content: `On ${day} I said it again.`,
        createdAt: new Date(`${day}T10:00:00Z`),
      },
    });
    await prisma.memoryEvidence.create({
      data: { userId, memoryId, messageId: message.id, utcDay: day, author: 'USER' },
    });
  }

  async function dream(
    dreams: MemoryDreamService,
    localDate: string,
    judge?: DreamJudge,
    botId: string | null = botA,
  ) {
    const job = await prisma.memoryJob.create({
      data: {
        userId,
        kind: 'DREAM',
        dedupeKey: `dream-test:${randomUUID()}`,
        botId,
        payload: { localDate },
      },
    });
    const lease = new MemoryJobLease(prisma, job.id);
    expect(await lease.claim()).toBe(true);
    try {
      return await dreams.processDreamJob(job, lease, judge);
    } finally {
      lease.stop();
    }
  }

  it('proposes deterministic cleanups in shadow mode without offering them for review', async () => {
    const now = Date.now();
    const expired = await memory({
      text: 'Migrating the billing table.',
      kind: 'TASK_STATE',
      status: 'ACTIVE',
      source: 'TOLD',
      expiresAt: new Date(now - DAY),
    });
    const stale = await memory({
      text: 'Maybe prefers tabs.',
      createdAt: new Date(now - DREAM_STALE_CANDIDATE_MS - DAY),
    });
    const corroborated = await memory({ text: 'Prefers metric units.' });
    await userSaid(corroborated.id, '2026-12-01');
    await userSaid(corroborated.id, '2026-12-03');
    const told = await memory({
      text: 'Keep weekly reports short.',
      source: 'TOLD',
      status: 'ACTIVE',
    });

    const shadow = service('shadow');
    const result = await dream(shadow, '2026-12-10');
    const changes = await prisma.dreamChange.findMany({ where: { dreamRunId: result.runId! } });
    const byOp = new Map(changes.map((change) => [change.op, change.targetMemoryIds]));
    expect(byOp.get('ARCHIVE_EXPIRED')).toEqual([expired.id]);
    expect(byOp.get('ARCHIVE_STALE')).toEqual([stale.id]);
    expect(byOp.get('PROMOTE_CANDIDATE')).toEqual([corroborated.id]);
    expect(changes.flatMap((change) => change.targetMemoryIds)).not.toContain(told.id);

    const run = await prisma.dreamRun.findUniqueOrThrow({ where: { id: result.runId! } });
    expect(run.mode).toBe('SHADOW');
    // Shadow proposals are measurements: not listed, not applicable.
    expect(await shadow.listChanges(userId, botA)).toEqual([]);
    await expect(shadow.applyChange(userId, changes[0]!.id)).rejects.toThrow(
      /no longer be applied/,
    );
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: stale.id } })).status).toBe(
      'CANDIDATE',
    );

    // One run per scope, night and policy version.
    expect((await dream(shadow, '2026-12-10')).runId).toBeNull();

    // Leave the scope clean for the review cases below.
    await prisma.memory.updateMany({
      where: { id: { in: [expired.id, stale.id, corroborated.id, told.id] } },
      data: { status: 'SUPERSEDED' },
    });
  });

  it('refuses model groupings it cannot stand behind', async () => {
    const told = await memory({
      text: 'Invoices go out on the 1st.',
      source: 'TOLD',
      status: 'ACTIVE',
    });
    const guess = await memory({ text: 'Invoices go out on the 15th.', status: 'ACTIVE' });
    const dupA = await memory({ text: 'Likes short answers.' });
    const dupB = await memory({ text: 'Prefers brief replies.' });

    const reviewing = service('review');
    let shown: string[] = [];
    const result = await dream(reviewing, '2026-12-11', async (claims) => {
      shown = claims.map((claim) => claim.ref);
      // Labels follow the read order, so find each claim by its text.
      const refOf = (text: string) => claims.find((claim) => claim.text === text)!.ref;
      return {
        duplicates: [
          {
            members: [refOf('Likes short answers.'), refOf('Prefers brief replies.')],
            keep: refOf('Likes short answers.'),
            mergedText: 'Prefers short, brief answers.',
            reason: 'Same preference.',
          },
          // Reuses a member and invents a label.
          { members: [refOf('Likes short answers.'), 'm99'], keep: 'm99', reason: 'x' },
        ],
        contradictions: [
          // A guess may not overrule what the user said.
          {
            members: [refOf('Invoices go out on the 1st.'), refOf('Invoices go out on the 15th.')],
            keep: refOf('Invoices go out on the 15th.'),
            reason: 'Newer.',
          },
        ],
      };
    });
    expect(shown.length).toBe(4);
    const changes = await prisma.dreamChange.findMany({ where: { dreamRunId: result.runId! } });
    expect(changes.map((change) => change.op)).toEqual(['DEDUPE_MERGE']);
    expect(new Set(changes[0]!.targetMemoryIds)).toEqual(new Set([dupA.id, dupB.id]));
    expect(changes[0]!.survivorMemoryId).toBe(dupA.id);
    expect(changes[0]!.proposedText).toBe('Prefers short, brief answers.');
    expect(changes.flatMap((change) => change.targetMemoryIds)).not.toContain(told.id);
    expect(changes.flatMap((change) => change.targetMemoryIds)).not.toContain(guess.id);
  });

  it('keeps the groups it can stand behind when others overstep a limit', async () => {
    const cove = (
      await prisma.bot.create({
        data: {
          userId,
          name: 'Cove',
          role: 'Analyst',
          avatarColor: '#6366F1',
          systemPrompt: 'Help.',
          modelId: 'pm_test',
        },
      })
    ).id;
    const cluster: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      cluster.push(
        (await memory({ botId: cove, text: `Weekly report goes out Monday (${index}).` })).id,
      );
    }
    for (let index = 1; index <= 13; index += 1) {
      await memory({ botId: cove, kind: 'CONVENTION', text: `Use British spelling (${index}).` });
    }
    const english = await memory({ botId: cove, text: 'Reports are written in English.' });
    const french = await memory({ botId: cove, text: 'Reports are written in French.' });

    const result = await dream(
      service('review'),
      '2026-12-12',
      async (claims) => {
        const refOf = (text: string) => claims.find((claim) => claim.text === text)!.ref;
        const refs = (prefix: string, count: number) =>
          Array.from({ length: count }, (_, index) => refOf(`${prefix} (${String(index + 1)}).`));
        return {
          duplicates: [
            // Eight members is a real cluster; the merged sentence is too long to keep.
            {
              members: refs('Weekly report goes out Monday', 8),
              keep: refOf('Weekly report goes out Monday (1).'),
              mergedText: `Weekly report on Monday. ${'Detail. '.repeat(60)}`,
              reason: 'Same preference. '.repeat(30),
            },
            // Thirteen members is over the limit: dropped on its own.
            {
              members: refs('Use British spelling', 13),
              keep: refOf('Use British spelling (1).'),
            },
            // Also called contradictory below, so never merged.
            {
              members: [
                refOf('Reports are written in English.'),
                refOf('Reports are written in French.'),
              ],
              keep: refOf('Reports are written in English.'),
              reason: 'Same topic.',
            },
          ],
          contradictions: [
            {
              members: [
                refOf('Reports are written in English.'),
                refOf('Reports are written in French.'),
              ],
              keep: refOf('Reports are written in English.'),
              reason: 'They cannot both hold.',
            },
          ],
        };
      },
      cove,
    );
    const changes = await prisma.dreamChange.findMany({
      where: { dreamRunId: result.runId! },
      orderBy: { op: 'asc' },
    });
    expect(changes.map((change) => change.op)).toEqual(['DEDUPE_MERGE', 'RESOLVE_CONFLICT']);
    expect(new Set(changes[0]!.targetMemoryIds)).toEqual(new Set(cluster));
    expect(changes[0]!.proposedText).toBeNull();
    expect(changes[0]!.rationale.length).toBeLessThanOrEqual(240);
    expect(new Set(changes[1]!.targetMemoryIds)).toEqual(new Set([english.id, french.id]));
    expect(changes[1]!.survivorMemoryId).toBe(english.id);
  });

  it('applies, replays, undoes and refuses stale or foreign review actions', async () => {
    const reviewing = service('review');
    const [change] = await reviewing.listChanges(userId, botA);
    expect(change?.op).toBe('DEDUPE_MERGE');
    // Another bot does not read botA's private scope, and another owner cannot act.
    expect(await reviewing.listChanges(userId, botB)).toEqual([]);
    await expect(reviewing.applyChange(otherUserId, change!.id)).rejects.toThrow(/not found/);

    const targets = change!.targets.map((target) => target.id);
    await userSaid(targets[0]!, '2026-12-05');
    await reviewing.applyChange(userId, change!.id);
    await reviewing.applyChange(userId, change!.id);

    const applied = await prisma.dreamChange.findUniqueOrThrow({ where: { id: change!.id } });
    expect(applied.status).toBe('APPLIED');
    const merged = await prisma.memory.findUniqueOrThrow({
      where: { id: applied.appliedMemoryId! },
      include: { evidence: true },
    });
    expect(merged.text).toBe('Prefers short, brief answers.');
    expect([merged.botId, merged.groupId]).toEqual([botA, null]);
    expect(merged.evidence.map((link) => link.utcDay)).toEqual(['2026-12-05']);
    for (const id of targets) {
      const row = await prisma.memory.findUniqueOrThrow({ where: { id } });
      expect([row.status, row.supersededById]).toEqual(['SUPERSEDED', merged.id]);
    }

    await reviewing.undoChange(userId, change!.id);
    await reviewing.undoChange(userId, change!.id);
    for (const id of targets) {
      const row = await prisma.memory.findUniqueOrThrow({ where: { id } });
      expect([row.status, row.supersededById]).toEqual(['CANDIDATE', null]);
    }
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: merged.id } })).status).toBe(
      'SUPERSEDED',
    );
    expect((await prisma.dreamChange.findUniqueOrThrow({ where: { id: change!.id } })).status).toBe(
      'UNDONE',
    );
  });

  it('keeps a newer correction over undo, and a dismissal over the next night', async () => {
    const reviewing = service('review');
    const a = await memory({ text: 'Uses Postgres 15.', botId: botB });
    const b = await memory({ text: 'Runs Postgres version 15.', botId: botB });
    const judge: DreamJudge = async (claims) => {
      const refOf = (text: string) => claims.find((claim) => claim.text === text)?.ref ?? 'm99';
      return {
        duplicates: [
          { members: [refOf(a.text), refOf(b.text)], keep: refOf(a.text), reason: 'Same fact.' },
        ],
        contradictions: [],
      };
    };
    await dream(reviewing, '2026-12-12', judge, botB);
    const [first] = await reviewing.listChanges(userId, botB);
    expect(first?.op).toBe('DEDUPE_MERGE');

    // Edited after the proposal: apply refuses instead of merging the old text.
    const memories = new MemoryService(prisma);
    await memories.editOwned(userId, b.id, 'Runs Postgres 16.');
    await expect(reviewing.applyChange(userId, first!.id)).rejects.toThrow(/changed since/);
    await reviewing.rejectChange(userId, first!.id);

    // Rejected and still unchanged: the same pairing is not proposed again.
    const c = await memory({ text: 'Deploys from main.', botId: botB });
    const d = await memory({ text: 'Deploys happen from the main branch.', botId: botB });
    const pair: DreamJudge = async (claims) => {
      const refOf = (text: string) => claims.find((claim) => claim.text === text)!.ref;
      return {
        duplicates: [
          { members: [refOf(c.text), refOf(d.text)], keep: refOf(c.text), reason: 'Same.' },
        ],
        contradictions: [],
      };
    };
    await dream(reviewing, '2026-12-13', pair, botB);
    const [merge] = (await reviewing.listChanges(userId, botB)).filter(
      (change) => change.status === 'PROPOSED',
    );
    await reviewing.rejectChange(userId, merge!.id);
    const again = await dream(reviewing, '2026-12-14', pair, botB);
    expect(again.proposed).toBe(0);

    // Applied, then the merged row is corrected: undo must not resurrect the old pair.
    await prisma.dreamChange.update({
      where: { id: merge!.id },
      data: { status: 'PROPOSED', rejectedAt: null },
    });
    await reviewing.applyChange(userId, merge!.id);
    const applied = await prisma.dreamChange.findUniqueOrThrow({ where: { id: merge!.id } });
    await memories.editOwned(userId, applied.appliedMemoryId!, 'Deploys from the release branch.');
    await expect(reviewing.undoChange(userId, merge!.id)).rejects.toThrow(/newer change/);
  });

  it('schedules changed scopes only inside the owner’s local night', async () => {
    const reviewing = service('review');
    await memory({ text: 'Night owl fact.', botId: botB });
    expect(
      await reviewing.scheduleDue(new Date('2026-12-20T14:00:00Z'), 1_000),
    ).toBeGreaterThanOrEqual(0);
    expect(
      await prisma.memoryJob.count({
        where: { userId, kind: 'DREAM', dedupeKey: { contains: '2026-12-20' } },
      }),
    ).toBe(0);
    await reviewing.scheduleDue(new Date('2026-12-20T03:00:00Z'), 1_000);
    const scheduled = await prisma.memoryJob.findMany({
      where: { userId, kind: 'DREAM', dedupeKey: { contains: '2026-12-20' } },
    });
    expect(scheduled.map((job) => job.botId)).toContain(botB);
    expect(scheduled.every((job) => job.status === 'PENDING')).toBe(true);
  });

  it('reaches a scope that is due behind older ones that are not', async () => {
    const reviewing = service('review');
    // 03:00 UTC is night for these owners and midday in Tokyo.
    const night = new Date('2026-12-20T03:00:00Z');
    const owner = async (timezone: string, changedAt: string) => {
      const { id } = await prisma.user.create({
        data: {
          email: `dream-queue-${randomUUID()}@test.local`,
          name: 'Q',
          settings: { create: { timezone } },
        },
      });
      await prisma.memory.create({
        data: {
          userId: id,
          kind: 'PREFERENCE',
          source: 'DISTILLED',
          status: 'CANDIDATE',
          text: 'Prefers short answers.',
          claimHash: claimHashOf('Prefers short answers.'),
          updatedAt: new Date(changedAt),
        },
      });
      return id;
    };
    const awake: string[] = [];
    for (let day = 1; day <= 5; day += 1) awake.push(await owner('Asia/Tokyo', `2001-01-0${day}`));
    const first = await owner('UTC', '2002-01-01');
    const second = await owner('UTC', '2002-01-02');
    const queued = async (id: string) =>
      prisma.memoryJob.count({ where: { userId: id, kind: 'DREAM' } });
    try {
      // One place a pass: the owners who are awake must not take it…
      await reviewing.scheduleDue(night, 1);
      expect([await queued(first), await queued(second)]).toEqual([1, 0]);
      // …and neither may the scope that already has tonight's job.
      await reviewing.scheduleDue(night, 1);
      expect([await queued(first), await queued(second)]).toEqual([1, 1]);
    } finally {
      await prisma.user.deleteMany({ where: { id: { in: [...awake, first, second] } } });
    }
  });
});

describe('reading a consolidation answer', () => {
  it('reads past limits, extra keys and nulls instead of discarding the answer', () => {
    const groups = Array.from({ length: 29 }, (_, index) => ({
      members: [`m${String(index * 2 + 1)}`, `m${String(index * 2 + 2)}`],
      keep: `m${String(index * 2 + 1)}`,
      mergedText: null,
      reason: 'x'.repeat(400),
      confidence: 0.9,
    }));
    const read = readDreamAnswer(JSON.stringify({ duplicates: groups, notes: 'extra' }));
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.answer.duplicates).toHaveLength(29);
      expect(read.answer.contradictions).toEqual([]);
    }
  });

  it('still reports a reply with no answer in it', () => {
    expect(readDreamAnswer('I could not decide.').ok).toBe(false);
    expect(readDreamAnswer('{"duplicates": "none"}').ok).toBe(false);
  });
});
