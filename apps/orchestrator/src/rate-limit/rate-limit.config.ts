import type { ExecutionContext } from '@nestjs/common';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import type { Principal } from '@crewaid/shared';

/** Requests per route, per caller, per minute, when `RATE_LIMIT_PER_MINUTE` is unset. */
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 600;

const WINDOW_MS = 60_000;

/**
 * `RATE_LIMIT_PER_MINUTE`: how many requests one caller may make to one route
 * in a minute before the next is answered 429 with `Retry-After`.
 *
 * The default is far above anything the desktop does on its own — its fastest
 * poll is one request every 1.5 seconds, forty a minute — so it only ever
 * meets a runaway client or a script. `0` turns limiting off, which is what
 * the test suites run with; any other value that is not a whole number fails
 * the boot rather than quietly falling back to the default.
 */
export function readRateLimitPerMinute(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_RATE_LIMIT_PER_MINUTE;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(
      `RATE_LIMIT_PER_MINUTE must be a whole number (0 turns it off), got ${JSON.stringify(raw)}`,
    );
  }
  return Number(raw.trim());
}

/**
 * Who a request is counted against: the signed-in user when there is one, the
 * address otherwise.
 *
 * `request.principal` is set by AuthGuard, which is registered before the
 * throttler in AppModule — global guards run in registration order — so a
 * signed-in user has a budget of their own rather than sharing one with every
 * account behind the same address. Only `@Public()` routes count by address.
 */
export function rateLimitTracker(request: Record<string, unknown>): string {
  const principal = request['principal'] as Principal | undefined;
  if (principal !== undefined) return `user:${principal.userId}`;
  const ip = request['ip'];
  return `ip:${typeof ip === 'string' ? ip : 'unknown'}`;
}

/**
 * `ThrottlerModule`'s options, built when the application is created rather
 * than when this file is imported, so a suite can set `RATE_LIMIT_PER_MINUTE`
 * before it boots.
 *
 * The count is per route (Nest's default key is controller, handler and
 * tracker), kept in this process's memory. Several orchestrator instances
 * would each keep their own; that is acceptable for a guard against runaway
 * clients and would need shared storage before it meant more.
 *
 * WebSocket frames are not counted: the socket is authenticated and bounded at
 * the Upgrade and per frame by WsGateway, and the throttler reads an HTTP
 * request it would not find there.
 *
 * Routes that opt out with `@SkipThrottle()`: the health probe, which a
 * supervisor polls; the Telegram webhooks, which Telegram posts for every
 * connected bot from the same few addresses, so a per-address budget would
 * drop one person's updates because of another's traffic; the signed inbound
 * hooks, which have their own per-hook hourly limit; and the plugin connection
 * callbacks, which can see the same proxy address for every browser and do
 * nothing without a signed-in session.
 */
export function rateLimitOptions(env: NodeJS.ProcessEnv = process.env): ThrottlerModuleOptions {
  const limit = readRateLimitPerMinute(env['RATE_LIMIT_PER_MINUTE']);
  return {
    throttlers: [{ ttl: WINDOW_MS, limit }],
    getTracker: rateLimitTracker,
    skipIf: (context: ExecutionContext) => limit === 0 || context.getType() !== 'http',
  };
}
