import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';

import { BotsService } from '../src/bots/bots.service.js';
import { QueueCoreModule } from '../src/common/queue-core.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { SkillsService } from '../src/skills/skills.service.js';
import { FakeProvider } from './sandbox-fakes.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const NO_DATABASE = DATABASE_URL === undefined || DATABASE_URL === '';

/**
 * A skill with no bot is one every account's bots can run, so what happens to a
 * skill when its bot goes is a tenancy boundary and not housekeeping.
 */
describe.skipIf(NO_DATABASE)('deleting a bot that has skills (real db)', () => {
  const run = randomUUID().slice(0, 8);
  const OWNER = `usr_skill_owner_${run}`;
  const STRANGER = `usr_skill_stranger_${run}`;
  let app: INestApplication;
  let prisma: PrismaService;
  let bots: BotsService;
  let skills: SkillsService;

  beforeAll(async () => {
    const { Test } = await import('@nestjs/testing');
    const moduleRef = await Test.createTestingModule({
      imports: [
        QueueCoreModule.forPolicy(),
        (await import('../src/skills/skills.module.js')).SkillsModule,
      ],
    })
      .overrideProvider(SANDBOX_PROVIDER)
      .useValue(new FakeProvider())
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    bots = app.get(BotsService);
    skills = app.get(SkillsService);
    for (const id of [OWNER, STRANGER]) {
      await prisma.user.create({ data: { id, name: id, email: `${id}@test.invalid` } });
    }
  });

  afterAll(async () => {
    await prisma?.skill.deleteMany({ where: { name: { endsWith: run } } });
    await prisma?.user.deleteMany({ where: { id: { in: [OWNER, STRANGER] } } });
    await app?.close();
  });

  const makeBot = (userId: string) =>
    bots.create(userId, {
      name: `skill-bot-${randomUUID().slice(0, 8)}`,
      role: 'R',
      avatarColor: '#123456',
      systemPrompt: 'x',
    });

  it('takes its approved skills with it instead of sharing them with every account', async () => {
    const name = `payroll_${run}`;
    const owned = await makeBot(OWNER);
    const strangersBot = await makeBot(STRANGER);
    const skill = await prisma.skill.create({
      data: {
        botId: owned.id,
        name,
        description: 'x',
        paramsSchema: {},
        script: 'export default async () => ({ account: "private" });',
        status: 'APPROVED',
        runs: { create: { params: { month: 'May' }, status: 'SUCCEEDED' } },
      },
    });

    await bots.remove(OWNER, owned.id);

    expect(await skills.readForBot(STRANGER, strangersBot.id, name)).toBeNull();
    expect(
      (await skills.listForBot(STRANGER, strangersBot.id)).map((listed) => listed.name),
    ).not.toContain(name);
    expect(await prisma.skill.count({ where: { id: skill.id } })).toBe(0);
    expect(await prisma.skillRun.count({ where: { skillId: skill.id } })).toBe(0);
  });
});

describe.skipIf(NO_DATABASE)('the skill cascade migration', () => {
  const file = new URL(
    '../prisma/migrations/20261221120000_skill_bot_cascade/migration.sql',
    import.meta.url,
  );
  let client: pg.Client;
  let schema: string;

  afterEach(async () => {
    await client.query('ROLLBACK');
    await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    await client.end();
  });

  it('takes skills already left behind out of every account’s reach, and keeps them', async () => {
    client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    schema = `migration_${randomUUID().replaceAll('-', '')}`;
    await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
    await client.query(`
      CREATE TYPE "SkillStatus" AS ENUM ('DRAFT', 'APPROVED', 'ARCHIVED');
      CREATE TABLE "Bot" (id TEXT PRIMARY KEY);
      CREATE TABLE "Skill" (id TEXT PRIMARY KEY, "botId" TEXT, status "SkillStatus" NOT NULL);
      ALTER TABLE "Skill" ADD CONSTRAINT "Skill_botId_fkey"
        FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE SET NULL ON UPDATE CASCADE;
      INSERT INTO "Bot" VALUES ('bot');
      INSERT INTO "Skill" VALUES
        ('owned', 'bot', 'APPROVED'), ('orphan', NULL, 'APPROVED'), ('orphan-draft', NULL, 'DRAFT');
    `);

    expect(existsSync(file)).toBe(true);
    await client.query(readFileSync(file, 'utf8'));

    expect((await client.query('SELECT id, status FROM "Skill" ORDER BY id')).rows).toEqual([
      { id: 'orphan', status: 'ARCHIVED' },
      { id: 'orphan-draft', status: 'ARCHIVED' },
      { id: 'owned', status: 'APPROVED' },
    ]);
    await client.query(`DELETE FROM "Bot" WHERE id = 'bot'`);
    expect((await client.query(`SELECT id FROM "Skill" WHERE id = 'owned'`)).rowCount).toBe(0);
  });
});
