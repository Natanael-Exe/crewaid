import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { PrismaService } from '../src/prisma/prisma.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { SeatService } from '../src/sandbox/seat.service.js';
import { SeatControlService } from '../src/screen/seat-control.service.js';
import { SkillRunService } from '../src/skills/skill-run.service.js';
import { SkillReviseService } from '../src/skills/skill-revise.service.js';
import { SkillsService } from '../src/skills/skills.service.js';
import { FakeProvider, FakeSeatService } from './sandbox-fakes.js';
import { MockLanguageModelV4, scriptModel } from './model-resolution-fake.js';
import { signIn } from './auth-fixture.js';

/**
 * PR 3.2 — Skills v2 (D-252), the halves that are rows.
 *
 *   - Discovery answers the skills THIS bot can run: its own newest APPROVED
 *     version of each name, then the global ones it does not override, and
 *     never a sibling's skill or a draft.
 *   - A skill run against a bot whose turn is active is a 409 BOT_BUSY before
 *     any `SkillRun` row exists, not Prisma's P2002 out of `activeKey`.
 *   - Concurrent version writes for one name all land, numbered 1..n.
 *   - `run_skill` carries the script's return value, and an abort reaches
 *     the bridge: the connection closes and the row settles CANCELLED.
 *   - `revise_skill` writes a repair only against a failed run.
 *   - The plain-language revise is a job: the route answers 202 with a
 *     revision id, and the revision row carries the outcome.
 *
 * Real HTTP, real Postgres, the suite's `FakeProvider`, and a real HTTP
 * server standing in for the bridge.
 */
const DATABASE_URL = process.env['DATABASE_URL'];
const RUN_ID = randomUUID().slice(0, 8);
const BOT_PREFIX = `p3sk-${RUN_ID}`;

let app: INestApplication;
let prisma: PrismaService;
let TOKEN: string;
let ACTOR: string;
let botId: string;
let siblingId: string;
let bridgeServer: Server;

/** How the stub bridge answers the next `POST /skill/run`. */
let bridgeMode: 'answer' | 'hang' = 'answer';
let bridgeAnswer: unknown = { ok: true, result: { total: 3 }, logs: ['done'], durationMs: 5 };
let received: () => void = () => undefined;
let disconnected: () => void = () => undefined;

function readBody(incoming: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    incoming.on('error', reject);
  });
}

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'PR 3.2 — Skills v2 over the real stack',
  () => {
    beforeAll(async () => {
      const { Test } = await import('@nestjs/testing');
      const { AppModule } = await import('../src/app.module.js');
      const { configureApp } = await import('../src/configure-app.js');

      bridgeServer = createServer((incoming, outgoing) => {
        void (async () => {
          if (incoming.method === 'POST' && incoming.url?.startsWith('/skill/run?botId=')) {
            await readBody(incoming);
            received();
            if (bridgeMode === 'hang') {
              // Never answer: the only way this request ends is the client
              // going away, which is exactly what an abort must cause.
              outgoing.on('close', () => disconnected());
              return;
            }
            outgoing.writeHead(200, { 'content-type': 'application/json' });
            outgoing.end(JSON.stringify(bridgeAnswer));
            return;
          }
          outgoing.writeHead(404, { 'content-type': 'application/json' });
          outgoing.end('{}');
        })();
      });
      await new Promise<void>((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve));
      const bound = bridgeServer.address();
      if (bound === null || typeof bound === 'string') throw new Error('no bridge port');

      const provider = new FakeProvider();
      provider.bridgePort = bound.port;
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(SANDBOX_PROVIDER)
        .useValue(provider)
        .overrideProvider(SeatService)
        .useValue(new FakeSeatService())
        .compile();
      app = moduleRef.createNestApplication();
      configureApp(app);
      await app.init();

      prisma = app.get(PrismaService);
      ({ token: TOKEN, userId: ACTOR } = await signIn(prisma, { label: 'p3-skills' }));

      const bot = await prisma.bot.create({
        data: {
          userId: ACTOR,
          name: `${BOT_PREFIX}-bot`,
          role: 'skills v2',
          avatarColor: '#8B6F47',
          systemPrompt: 'test',
        },
      });
      botId = bot.id;
      const sibling = await prisma.bot.create({
        data: {
          userId: ACTOR,
          name: `${BOT_PREFIX}-sibling`,
          role: 'skills v2',
          avatarColor: '#8B6F47',
          systemPrompt: 'test',
        },
      });
      siblingId = sibling.id;
      await prisma.conversation.create({ data: { botId } });
      app.get(SeatControlService).seats.observed(botId);
      await prisma.sandbox.create({
        data: { id: botId, userId: ACTOR, bots: { connect: { id: botId } } },
      });
      await provider.provisionWorkspace({ botId });
    });

    afterAll(async () => {
      await prisma?.skill
        .deleteMany({ where: { botId: null, name: { startsWith: `p3sk_${RUN_ID}` } } })
        .catch(() => undefined);
      await prisma?.bot
        .deleteMany({ where: { userId: ACTOR, name: { startsWith: BOT_PREFIX } } })
        .catch(() => undefined);
      await app?.close();
      bridgeServer?.closeAllConnections();
      await new Promise<void>((resolve) => bridgeServer?.close(() => resolve()));
    });

    const SCRIPT = 'export default async function run(ctx) { ctx.log("ran"); return 1; }';
    const name = (suffix: string) => `p3sk_${RUN_ID}_${suffix}`;
    const authed = () => `Bearer ${TOKEN}`;

    async function skill(over: {
      botId?: string | null;
      name: string;
      version?: number;
      status?: 'DRAFT' | 'APPROVED' | 'ARCHIVED';
      description?: string;
    }) {
      return prisma.skill.create({
        data: {
          botId: over.botId === undefined ? botId : over.botId,
          name: over.name,
          description: over.description ?? `${over.name} v${over.version ?? 1}`,
          paramsSchema: { type: 'object', properties: {} },
          script: SCRIPT,
          version: over.version ?? 1,
          status: over.status ?? 'APPROVED',
        },
      });
    }

    describe('discovery', () => {
      it('lists this bot’s newest approved version, the globals it does not override, nothing else', async () => {
        const own = name('own');
        const shadowed = name('shadowed');
        const global = name('global');
        await skill({ name: own, version: 1 });
        await skill({ name: own, version: 2 });
        await skill({ name: own, version: 3, status: 'DRAFT' });
        await skill({ name: shadowed, botId: null, description: 'the global one' });
        await skill({ name: shadowed, description: 'the bot override' });
        await skill({ name: global, botId: null });
        await skill({ name: name('siblings'), botId: siblingId });
        await skill({ name: name('draft_only'), status: 'DRAFT' });

        const listed = await app.get(SkillsService).listForBot(ACTOR, botId);
        const mine = listed.filter((entry) => entry.name.startsWith(`p3sk_${RUN_ID}`));

        expect(mine.map((entry) => [entry.name, entry.version]).sort()).toEqual(
          [
            [global, 1],
            [own, 2],
            [shadowed, 1],
          ].sort(),
        );
        expect(mine.find((entry) => entry.name === shadowed)?.description).toBe('the bot override');
        expect(Object.keys(mine[0] ?? {}).sort()).toEqual(
          ['description', 'name', 'paramsSchema', 'version'].sort(),
        );

        const read = await app.get(SkillsService).readForBot(ACTOR, botId, own);
        expect(read).toMatchObject({ name: own, version: 2, script: SCRIPT });
        await expect(
          app.get(SkillsService).readForBot(ACTOR, botId, name('siblings')),
        ).resolves.toBeNull();
      });

      it('applies the catalog limit to names instead of counting every version', async () => {
        const manyVersions = `a_${name('many_versions')}`;
        const later = await skill({ name: `z_${name('later')}` });
        await prisma.skill.createMany({
          data: Array.from({ length: 501 }, (_, index) => ({
            name: manyVersions,
            botId,
            description: 'A skill with a long history',
            status: 'APPROVED',
            script: SCRIPT,
            paramsSchema: { type: 'object', properties: {} },
            version: index + 1,
          })),
        });

        const listed = await app.get(SkillsService).listForBot(ACTOR, botId);
        expect(listed).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: manyVersions, version: 501 }),
            expect.objectContaining({ name: later.name, version: 1 }),
          ]),
        );
      });
    });

    describe('a busy bot', () => {
      it('answers 409 BOT_BUSY, retryable, and mints no run row', async () => {
        const approved = await skill({ name: name('busy') });
        const conversation = await prisma.conversation.findFirstOrThrow({ where: { botId } });
        const turn = await prisma.agentTurn.create({
          data: {
            botId,
            conversationId: conversation.id,
            activeKey: botId,
            triggerMessageId: randomUUID(),
            status: 'running',
          },
        });
        try {
          const res = await request(app.getHttpServer())
            .post(`/api/v1/skills/${approved.id}/run`)
            .set('authorization', authed())
            .send({ params: {} });

          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({ code: 'BOT_BUSY', retryable: true });
          expect(JSON.stringify(res.body)).not.toMatch(/P2002|Unique constraint/);
          expect(await prisma.skillRun.count({ where: { skillId: approved.id } })).toBe(0);
        } finally {
          await prisma.agentTurn.update({
            where: { id: turn.id },
            data: { activeKey: null, status: 'completed', endedAt: new Date() },
          });
        }
      });
    });

    describe('version writes', () => {
      it('numbers concurrent saves of one name 1..n with none lost', async () => {
        const skills = app.get(SkillsService);
        const saved = await Promise.all(
          [0, 1, 2, 3].map((index) =>
            skills.saveBotSkill({
              userId: ACTOR,
              botId,
              name: name('concurrent'),
              description: `save ${index}`,
              script: SCRIPT,
              paramsSchema: { type: 'object', properties: {} },
            }),
          ),
        );

        expect(saved.map((row) => row.version).sort()).toEqual([1, 2, 3, 4]);
        expect(saved.filter((row) => row.created)).toHaveLength(1);
      });
    });

    describe('run_skill’s outcome', () => {
      const permit = async (): Promise<void> => undefined;

      it('settles CANCELLED before a pre-aborted turn can use the seat', async () => {
        const approved = await skill({ name: name('preaborted') });
        const outcome = await app
          .get(SkillRunService)
          .runForBot(ACTOR, botId, approved.name, {}, AbortSignal.abort(), permit);
        expect(outcome).toMatchObject({ status: 'CANCELLED', result: null });
      });

      it('carries the script’s return value back to the caller', async () => {
        bridgeMode = 'answer';
        bridgeAnswer = { ok: true, result: { total: 3 }, logs: ['done'], durationMs: 5 };
        const approved = await skill({ name: name('result') });

        const outcome = await app
          .get(SkillRunService)
          .runForBot(ACTOR, botId, approved.name, {}, undefined, permit);

        expect(outcome).toEqual({
          status: 'SUCCEEDED',
          result: { total: 3 },
          logs: 'done',
          error: null,
        });
      });

      it('aborts the bridge call when the turn is cancelled, and settles CANCELLED', async () => {
        bridgeMode = 'hang';
        const approved = await skill({ name: name('abort') });
        const arrived = new Promise<void>((resolve) => {
          received = resolve;
        });
        const closed = new Promise<void>((resolve) => {
          disconnected = resolve;
        });
        const controller = new AbortController();

        const pending = app
          .get(SkillRunService)
          .runForBot(ACTOR, botId, approved.name, {}, controller.signal, permit);
        await arrived;
        controller.abort();

        const outcome = await pending;
        await closed;
        expect(outcome.status).toBe('CANCELLED');
        expect(outcome.error).toMatch(/cancel/i);
        const row = await prisma.skillRun.findFirstOrThrow({ where: { skillId: approved.id } });
        expect(row.status).toBe('CANCELLED');
        bridgeMode = 'answer';
      });
    });

    describe('revise_skill', () => {
      it('writes the repair as the next approved version, only against a failed run', async () => {
        const skills = app.get(SkillsService);
        const original = await skill({ name: name('repair'), description: 'Approved settings' });
        const draft = await skill({
          name: original.name,
          status: 'DRAFT',
          version: 2,
          description: 'Settings awaiting review',
        });
        const repaired =
          'export default async function run(ctx) { await ctx.page.clickAny(["#a", "#b"]); }';

        await expect(
          skills.reviseBotSkill({
            userId: ACTOR,
            botId,
            name: original.name,
            failureSummary: 'nothing failed yet',
            script: repaired,
          }),
        ).rejects.toMatchObject({ status: 409 });

        const failed = await prisma.skillRun.create({
          data: {
            skillId: original.id,
            params: {},
            status: 'FAILED',
            error: 'TimeoutError: locator("#a")',
            endedAt: new Date(),
          },
        });
        const written = await skills.reviseBotSkill({
          userId: ACTOR,
          botId,
          name: original.name,
          failureSummary: 'The button lost its id.',
          script: repaired,
        });

        expect(written).toMatchObject({
          name: original.name,
          version: 3,
          revisedFromVersion: 1,
          failedRunId: failed.id,
        });
        const row = await prisma.skill.findUniqueOrThrow({ where: { id: written.id } });
        expect(row).toMatchObject({
          status: 'APPROVED',
          script: repaired,
          botId,
          description: original.description,
        });
        expect(await prisma.skill.findUnique({ where: { id: draft.id } })).toMatchObject({
          status: 'DRAFT',
        });
      });
    });

    describe('the plain-language revise is a job', () => {
      it('answers 202 with a revision, and the revision carries the new version', async () => {
        const original = await skill({ name: name('revise'), status: 'DRAFT' });
        const answer = {
          name: original.name,
          description: 'Revised.',
          params: [],
          steps: ['Do the revised thing.'],
          script: 'export default async function run(ctx) { ctx.log("revised"); }',
        };
        scriptModel(
          app,
          () =>
            new MockLanguageModelV4({
              doGenerate: {
                content: [{ type: 'text', text: JSON.stringify(answer) }],
                finishReason: 'stop',
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
              },
            } as never),
        );

        const accepted = await request(app.getHttpServer())
          .post(`/api/v1/skills/${original.id}/revise`)
          .set('authorization', authed())
          .send({ instruction: 'Log that it was revised.' });

        expect(accepted.status).toBe(202);
        expect(accepted.body).toMatchObject({ status: 'PENDING', resultSkillId: null });
        const revisionId = (accepted.body as { id: string }).id;

        // The worker's half, driven directly: this suite runs with the queue
        // worker off (as every integration suite does), and a deployment
        // without Redis runs the same method in-process.
        const revisions = app.get(SkillReviseService);
        if (process.env['REDIS_URL']?.trim()) await revisions.process(revisionId);
        // In Redis-free boots the accepted request is already running locally.
        await expect
          .poll(async () => (await revisions.status(ACTOR, original.id, revisionId)).status)
          .toBe('SUCCEEDED');

        const status = await request(app.getHttpServer())
          .get(`/api/v1/skills/${original.id}/revisions/${revisionId}`)
          .set('authorization', authed());
        expect(status.status).toBe(200);
        expect(status.body).toMatchObject({ id: revisionId, status: 'SUCCEEDED', error: null });
        const next = await prisma.skill.findUniqueOrThrow({
          where: { id: (status.body as { resultSkillId: string }).resultSkillId },
        });
        expect(next).toMatchObject({ name: original.name, version: 2, status: 'DRAFT' });
        expect(next.script).toBe(answer.script);
      });

      it('keeps live claims on read and rolls back drafts from expired jobs', async () => {
        const original = await skill({ name: name('delayed'), status: 'DRAFT' });
        const old = new Date(0);
        const revision = await prisma.skillRevision.create({
          data: { skillId: original.id, instruction: 'Change the log message.', createdAt: old },
        });
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const answer = {
          name: original.name,
          description: 'Revised.',
          params: [],
          steps: ['Log a revised message.'],
          script: 'export default async function run(ctx) { ctx.log("revised"); }',
        };
        scriptModel(
          app,
          () =>
            new MockLanguageModelV4({
              doGenerate: async () => {
                started.resolve();
                await finish.promise;
                return {
                  content: [{ type: 'text', text: JSON.stringify(answer) }],
                  finishReason: 'stop',
                  usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                };
              },
            }),
        );

        const revisions = app.get(SkillReviseService);
        const processing = revisions.process(revision.id);
        try {
          await Promise.race([started.promise, processing]);
          await expect(revisions.status(ACTOR, original.id, revision.id)).resolves.toMatchObject({
            status: 'RUNNING',
          });
          await prisma.skillRevision.update({
            where: { id: revision.id },
            data: { startedAt: old },
          });
          await expect(revisions.status(ACTOR, original.id, revision.id)).resolves.toMatchObject({
            status: 'RUNNING',
          });
          await prisma.skillRevision.update({
            where: { id: revision.id },
            data: { leaseExpiresAt: old },
          });
        } finally {
          finish.resolve();
          await processing;
        }
        expect(await prisma.skill.count({ where: { botId, name: original.name } })).toBe(1);
      });

      it('fences the revision route by ownership', async () => {
        const original = await skill({ name: name('fenced'), status: 'DRAFT' });
        const res = await request(app.getHttpServer())
          .get(`/api/v1/skills/${original.id}/revisions/clxnotarevision0000000000`)
          .set('authorization', authed());
        expect(res.status).toBe(404);
      });
    });
  },
);
