import { readdirSync, realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

/** Read-only gate. The API owns migrations and can be deploying them concurrently. */
export async function verifySchemaReady(
  databaseUrl: string,
  migrationsDir: string,
  { timeoutMs = 30_000, pollMs = 500 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const required = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (!required.length) throw new Error('No required migration directories found');
  if (!URL.canParse(databaseUrl)) throw new Error('Invalid DATABASE_URL');
  const schema = new URL(databaseUrl).searchParams.get('schema') ?? 'public';
  const deadline = Date.now() + Math.min(timeoutMs, 30_000);
  let failure = 'Migration history unavailable';
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    const client = new pg.Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: Math.min(remaining, 3000),
      query_timeout: Math.min(remaining, 3000),
    });
    client.on('error', () => {
      /* Disconnect during API startup is retryable. */
    });
    try {
      await client.connect();
      const result = await client.query<{ migration_name: string }>(`
        SELECT migration_name FROM ${pg.escapeIdentifier(schema)}."_prisma_migrations"
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`);
      const applied = new Set(result.rows.map((row) => row.migration_name));
      const missing = required.filter((name) => !applied.has(name));
      if (!missing.length) return;
      failure = 'Missing or unfinished migrations: ' + missing.join(', ');
    } catch {
      // A fresh database may not have a history table yet. Do not log driver
      // errors, which can include credentials or other connection details.
    } finally {
      await client.end().catch(() => undefined);
    }
    if (deadline > Date.now()) await sleep(Math.min(pollMs, deadline - Date.now()));
  }
  throw new Error(failure);
}

function isDirectEntry(url: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectEntry(import.meta.url)) {
  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const migrations = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));
  const watchdog = setTimeout(() => {
    console.error('Timed out waiting for worker schema migrations');
    process.exit(1);
  }, 30_000);
  void verifySchemaReady(databaseUrl, migrations)
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : 'Schema readiness check failed');
      process.exitCode = 1;
    })
    .finally(() => clearTimeout(watchdog));
}
