import { Inject, Injectable } from '@nestjs/common';
import type { HealthResponse } from '@crewaid/shared';

import { PrismaService } from '../prisma/prisma.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox.provider.js';
import { readEdition } from '../common/edition.config.js';
import { checkRedis } from './redis-health.js';

/**
 * Readiness for `GET /health`.
 *
 * The route this feeds stays a LIVENESS endpoint first: it answers 200
 * whenever the process can answer, and a downstream failure is reported in
 * the body, never as a failed probe (a database outage must not make a
 * supervisor restart the orchestrator). Readiness fields (`db`, `redis`,
 * `docker`) are assembled here, bounded, and never thrown.
 */

/**
 * One bound for every probe the read awaits, so the whole read settles within
 * one bound however a dependency wedges.
 */
export const HEALTH_PROBE_TIMEOUT_MS = 3_000;

@Injectable()
export class HealthService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
  ) {}

  async read(): Promise<HealthResponse> {
    // Independent probes, one round of latency. Each answers false instead of
    // throwing, so the response is built even when every dependency is down.
    const [db, redis, docker] = await Promise.all([
      this.checkDb(),
      checkRedis(process.env['REDIS_URL']),
      this.checkDocker(),
    ]);

    return {
      status: statusOf(db, redis, docker),
      // What a self-hosted desktop compares itself against. The image
      // bakes it in at release; a local build has none and says so.
      version: process.env['CREWAID_VERSION'] || 'dev',
      edition: readEdition(process.env),
      db,
      redis,
      docker,
    };
  }

  private async checkDb(): Promise<boolean> {
    try {
      await withTimeout(Promise.resolve(this.prisma.$queryRaw`SELECT 1`), HEALTH_PROBE_TIMEOUT_MS);
      return true;
    } catch {
      return false;
    }
  }

  private async checkDocker(): Promise<boolean> {
    try {
      // The daemon answering is the fact being checked, and
      // `listManagedSessions` is the provider's existing round trip to it —
      // it rejects only when Docker itself is unreachable. A second daemon
      // surface for one boolean would be a wider contract than the question
      // needs.
      await withTimeout(
        Promise.resolve(this.provider.listManagedSessions()),
        HEALTH_PROBE_TIMEOUT_MS,
      );
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * The REST status ladder:
 *
 * down — Postgres is unreachable. Every REST route reads it, so the
 * orchestrator cannot serve; this is not degradation.
 * degraded — the process serves, but Redis or Docker is not answering.
 * ok — all three answer.
 */
function statusOf(db: boolean, redis: boolean, docker: boolean): HealthResponse['status'] {
  if (!db) return 'down';
  return redis && docker ? 'ok' : 'degraded';
}

/**
 * Bound one probe.
 *
 * Exported because the bound is a guard of its own: the suite drives it with
 * a clock it controls. Waiting out the real 3 s would measure the suite, not
 * the bound.
 */
export function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
