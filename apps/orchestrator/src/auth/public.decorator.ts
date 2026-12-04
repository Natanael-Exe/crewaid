import { SetMetadata, type CustomDecorator } from '@nestjs/common';

/** Reflector key. AuthGuard is the only reader. */
export const PUBLIC_ROUTE = 'crewaid:public-route';

/**
 * Lets a route through AuthGuard without a session.
 *
 * Only for callers that cannot hold a Crewaid session, and every such handler
 * authenticates the request some other way before it reads anything: a
 * liveness probe, an OAuth redirect carrying a single-use `state`, a webhook
 * with its own secret or signature.
 *
 * The marker sits on the handler rather than in a list of paths inside the
 * guard, so it names exactly one method on one route however the app was
 * bootstrapped. What used to make a path list safe — exact equality, the right
 * method, no descendants — is now Nest's own routing. What keeps the set of
 * public routes from growing unnoticed is `public-route-coverage.test.ts`,
 * which walks the real route table and fails on any marker it was not told
 * about.
 */
export const Public = (): CustomDecorator<string> => SetMetadata(PUBLIC_ROUTE, true);
