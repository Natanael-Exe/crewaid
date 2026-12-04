import type { INestApplication } from '@nestjs/common';
import { API_PREFIX } from '@crewaid/shared';
import { CrewaidWsAdapter } from './ws/crewaid-ws.adapter.js';
import type { StructuredLogger } from './logging/structured-logger.js';

/**
 * The application setup that changes how requests are routed, shared by
 * `bootstrap.ts` and every test that boots the HTTP or WebSocket surface.
 *
 * A testing module never runs `bootstrap.ts`, so each suite used to repeat
 * these two calls itself, and the copies drifted: some left `health` under the
 * prefix and then asserted a `/api/v1/health` that production never serves.
 * One function means a suite boots the routes production boots.
 *
 * - The global prefix is derived from `API_PREFIX`, the constant the desktop
 *   client builds its URLs from. `/health` stays at the root because liveness
 *   probes target the bare path.
 * - The WebSocket adapter must be set before `init()`: without it Nest's socket
 *   module falls back to socket.io, which is not installed, and exits.
 *
 * Process-level concerns (the structured logger, shutdown hooks, the recovery
 * sweeps) stay in `bootstrap.ts`: a test opts into those on purpose.
 */
export function configureApp(app: INestApplication, wsLogger?: StructuredLogger): void {
  app.setGlobalPrefix(API_PREFIX.replace(/^\//, ''), { exclude: ['health'] });
  app.useWebSocketAdapter(new CrewaidWsAdapter(app, wsLogger));
}
