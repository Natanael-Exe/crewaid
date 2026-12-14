import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { expect, it } from 'vitest';
import { READY_FILE } from '../src/worker-health.js';
import { verifySchemaReady } from '../src/worker-schema-ready.js';

it('executes worker-health and worker-schema-ready CLIs when invoked through a symlink', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crewaid-symlink-cli-'));
  let previousReady: Buffer | undefined;
  try {
    previousReady = readFileSync(READY_FILE);
  } catch {
    previousReady = undefined;
  }
  try {
    const schemaLink = path.join(dir, 'schema-ready.js');
    symlinkSync(path.resolve('dist/worker-schema-ready.js'), schemaLink);
    const schemaRun = spawnSync(process.execPath, [schemaLink], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '' },
      timeout: 5_000,
    });
    expect(schemaRun.status).toBe(1);
    expect(schemaRun.stderr).toContain('DATABASE_URL is required');

    // Write a stale readiness file so the probe MUST exit 1 when executed
    // (a skipped entrypoint would silently exit 0).
    writeFileSync(
      READY_FILE,
      JSON.stringify({ timestamp: 0, redisConnected: true, draining: false }),
    );
    const healthLink = path.join(dir, 'health.js');
    symlinkSync(path.resolve('dist/worker-health.js'), healthLink);
    const healthRun = spawnSync(process.execPath, [healthLink], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '' },
      timeout: 5_000,
    });
    expect(healthRun.status).toBe(1);
  } finally {
    if (previousReady !== undefined) writeFileSync(READY_FILE, previousReady);
    else rmSync(READY_FILE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(!process.env.DATABASE_URL)(
  'requires every baked migration to have a successful row in the configured schema',
  async () => {
    const dir = 'prisma/migrations';
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const last = names.pop()!;
    const url = new URL(process.env.DATABASE_URL!);
    const schema = 'worker_' + randomUUID();
    url.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: url.href });
    const verify = () => verifySchemaReady(url.href, dir, { timeoutMs: 150, pollMs: 30 });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}";
      CREATE TABLE _prisma_migrations(migration_name text, finished_at timestamp, rolled_back_at timestamp)`);
      await client.query('INSERT INTO _prisma_migrations SELECT unnest($1::text[]), now(), NULL', [
        names,
      ]);
      await expect(verify()).rejects.toThrow(last);
      await client.query('INSERT INTO _prisma_migrations VALUES ($1, NULL, NULL)', [last]);
      await expect(verify()).rejects.toThrow(last);
      await client.query(
        'UPDATE _prisma_migrations SET rolled_back_at=now(), finished_at=now() WHERE migration_name=$1',
        [last],
      );
      await expect(verify()).rejects.toThrow(last);
      await client.query('INSERT INTO _prisma_migrations VALUES ($1, now(), NULL)', [last]);
      await verify();
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    }
  },
);
