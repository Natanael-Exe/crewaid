import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const READY_FILE = '/tmp/crewaid-worker-ready.json';

const readiness = z.object({
  timestamp: z.number(),
  redisConnected: z.literal(true),
  draining: z.literal(false),
});

export function isWorkerHealthy(data: unknown, now = Date.now()): boolean {
  const status = readiness.safeParse(data);
  if (!status.success) return false;
  const age = now - status.data.timestamp;
  return age >= 0 && age < 25_000;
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
  try {
    process.exitCode = isWorkerHealthy(JSON.parse(readFileSync(READY_FILE, 'utf8'))) ? 0 : 1;
  } catch {
    process.exitCode = 1;
  }
}
