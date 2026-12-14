import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import pg from 'pg';
import { expect, it } from 'vitest';
import { verifySchemaReady } from '../src/worker-schema-ready.js';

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
