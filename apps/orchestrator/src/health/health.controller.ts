import { Controller, Get, Header, Inject } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { HealthResponse } from '@crewaid/shared';

import { Public } from '../auth/public.decorator.js';
import { HealthService } from './health.service.js';

/**
 * GET /health — liveness and readiness in one response.
 *
 * Liveness semantics are deliberately preserved. The route is unauthenticated
 * (`@Public()`), and it answers **HTTP 200 whenever the process
 * can answer at all** — a downstream dependency being down is reported in the
 * body, never as a failed probe. A supervisor that read a database outage as
 * "the process is dead" would restart the wrong thing and hide the real
 * failure.
 *
 * The body is REST `{ status, version, edition, db, redis, docker }`, ratified
 * in `packages/shared` as `HealthResponseSchema`. The probes live in
 * `HealthService` — the controller is the door, not the logic — and every
 * probe the read awaits is raced against a bound, so a hung dependency cannot
 * hold the response open.
 *
 * This route intentionally never inspects session cookies or bearer tokens and
 * never lists per-user sandboxes: mixing account-scoped bot identifiers into
 * an unthrottled public probe invites accidental disclosure, cache-poisoning
 * across proxies, and unthrottled per-sandbox probing. Per-bot sandbox status
 * lives behind authentication on `GET /api/v1/bots/:id/sandbox`.
 */
@Controller('health')
export class HealthController {
  constructor(@Inject(HealthService) private readonly health: HealthService) {}

  @SkipThrottle()
  @Public()
  @Header('Cache-Control', 'no-store')
  @Get()
  async check(): Promise<HealthResponse> {
    return this.health.read();
  }
}
