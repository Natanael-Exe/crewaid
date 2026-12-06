import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { fromNodeHeaders } from 'better-auth/node';
import type { Principal } from '@crewaid/shared';
import { auth } from './better-auth.js';
import { FRESH_SESSION } from './fresh-session.decorator.js';
import { PUBLIC_ROUTE } from './public.decorator.js';

/** This server's own origin: the one a cookie-authenticated write must come from. */
const OWN_ORIGIN = new URL(auth.options.baseURL ?? 'http://invalid.invalid').origin;
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

function hasBearer(header: string | string[] | undefined): boolean {
  return typeof header === 'string' && /^bearer\s+\S/i.test(header);
}

/**
 * The auth boundary.
 *
 * THE ONLY place in the codebase that reads `req.headers.authorization`.
 * No handler may touch the header directly; handlers receive the
 * resolved Principal via `@CurrentUser` instead.
 *
 * The swap promised
 *
 * v1 resolved one static `ORCH_API_TOKEN` to one hardcoded user. This resolves
 * a Better Auth session to its own owner. Every handler already read
 * `principal.userId` rather than assuming a constant, so the change stops
 * here: no controller signature moves, and `ResourceOwnershipGuard` keeps
 * reading the same `request.principal` the same way.
 *
 * What changed underneath is the whole security model. The static token
 * authenticated EVERYBODY as the same person, could not be revoked without a
 * restart, and made "which user is this" a question with one possible answer.
 * A session belongs to exactly one `User` row, can be revoked individually,
 * and expires.
 *
 * Which routes skip it
 *
 * A handler marked `@Public()`, and nothing else. The guard used to keep its
 * own list of exempt paths, spelled twice (with and without the global prefix,
 * because the path depends on how the app was bootstrapped) and fenced by hand
 * against prefixes, other methods and descendants. A marker on the handler
 * has none of those edges: Nest has already matched exactly one method on one
 * route before a guard runs. Better Auth's sign-in tree needs no marker at
 * all — `BetterAuthMiddleware` answers it, and a path nothing handles is a 404
 * that never reaches a guard.
 *
 * Why there is no constructor check any more
 *
 * The old guard threw on an unset `ORCH_API_TOKEN` so misconfiguration failed
 * at boot rather than at the first request. That property is kept, moved to
 * where the configuration actually lives: `better-auth.ts` calls `requireEnv`
 * for `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` at module scope, so importing
 * this file at all fails a misconfigured boot. Repeating the check here would
 * be a second place to keep the variable list correct.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // NestJS 12 invokes global APP_GUARDs on WebSocket @SubscribeMessage
    // handlers (SocketModule now passes applicationConfig to GuardsContextCreator).
    // WebSocket sessions are authenticated at HTTP Upgrade (CrewaidWsAdapter,
    // D-024) and re-checked per control frame in WsGateway via WsPrincipals.
    // Match 'ws' explicitly rather than `!== 'http'` so any future non-HTTP
    // transport fails closed instead of bypassing auth.
    const contextType = context.getType();
    if (contextType === 'ws') {
      return true;
    }
    if (contextType !== 'http') {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    // Handler first, then controller, as ResourceOwnershipGuard reads its
    // marker. A public route attaches no Principal: its handler authenticates
    // the caller itself, and a handler that ran "as somebody" here would be
    // worse than the 401 this replaces.
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      method?: string;
      headers: Record<string, string | string[] | undefined>;
      principal?: Principal;
    }>();

    // Reads the session cookie OR the `Authorization: Bearer <session token>`
    // the bearer plugin accepts. One call covers both, so there is no second
    // code path here that could diverge on what counts as authenticated.
    const requiresFreshSession = this.reflector.getAllAndOverride<boolean | undefined>(
      FRESH_SESSION,
      [context.getHandler(), context.getClass()],
    );
    const headers = fromNodeHeaders(request.headers);
    const session = await auth.api.getSession({
      headers,
      ...(requiresFreshSession ? { query: { disableCookieCache: true } } : {}),
    });

    if (session === null) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    // A session cookie is sent by the browser on its own, so a write that it
    // alone authenticates is one any page could have caused. Every client of
    // this API sends a bearer; a cookie-only write must at least come from
    // this server's own origin, the one Better Auth's routes already require.
    if (
      !hasBearer(request.headers['authorization']) &&
      !SAFE_METHODS.has((request.method ?? 'GET').toUpperCase()) &&
      request.headers['origin'] !== OWN_ORIGIN
    ) {
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }

    if (requiresFreshSession) {
      // Match Better Auth's sensitive operations: renewal does not replace createdAt.
      const { freshAge } = (await auth.$context).sessionConfig;
      const age = Date.now() - new Date(session.session.createdAt).getTime();
      if (freshAge !== 0 && age >= freshAge * 1_000) {
        throw new HttpException('Sign in again to continue.', HttpStatus.FORBIDDEN);
      }
    }

    // R7: every request resolves to a Principal before reaching a handler.
    request.principal = { userId: session.user.id, scopes: ['*'] };
    return true;
  }
}
