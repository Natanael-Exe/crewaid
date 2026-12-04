import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { PUBLIC_ROUTE } from '../src/auth/public.decorator.js';
import { collectControllers, routeKey, routesOf } from './route-coverage-walker.js';

/**
 * Every route AuthGuard lets through without a session, checked against the
 * real route table.
 *
 * `@Public()` fails OPEN when it is added: a marker on the wrong handler ships
 * a route nobody has to sign in for, and nothing about the response says so.
 * The guard used to keep that set as a list of paths in its own file; the set
 * now lives here, where adding to it is a reviewed change to a test rather
 * than a decorator on a handler that reads like any other.
 *
 * Each entry names how the route authenticates its caller instead of a
 * session. A route whose answer is "it doesn't" does not belong on the list.
 *
 * Reflection only, like `ownership-route-coverage.test.ts`: no application, no
 * database. Importing `AppModule` still needs `DATABASE_URL` set, because
 * better-auth builds its client at module load.
 */
const PUBLIC_ROUTES: Readonly<Record<string, string>> = {
  'GET /health':
    'Liveness and readiness for probes. Lists sandboxes only for a session the request happens to carry; anonymous, the list is empty.',
  'GET /mcp/oauth/callback':
    'The provider redirects a browser here. The single-use `state` names one McpOAuthFlow row that only a signed-in connect created, and the callback deletes it as it reads it.',
  'POST /channels/telegram/manager/webhook':
    'Telegram posts here. Refused 401 unless `x-telegram-bot-api-secret-token` matches the manager bot secret.',
  'POST /channels/telegram/bots/:telegramBotId/webhook':
    'Telegram posts here. Refused 401 unless the id is numeric and the secret header matches the digest stored for that bot.',
  'POST /hooks/:botId/:hookId':
    'External services post here. WebhooksService verifies the HMAC-SHA256 signature over the raw body against the hook’s sealed secret before touching bot state.',
};

describe('public routes — every @Public() handler is one we meant', () => {
  const routes = routesOf(collectControllers(AppModule));

  it('discovers the route table by reflection alone', () => {
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.map(routeKey)).toContain('GET /health');
  });

  it('marks exactly the reviewed routes public', () => {
    const marked = routes.filter((route) => route.isPublic).map(routeKey);
    expect(marked.sort()).toEqual(Object.keys(PUBLIC_ROUTES).sort());
  });

  it('marks handlers, never a whole controller', () => {
    // A class-level marker opens every route on the controller, including the
    // ones added after the review that put it there.
    const classLevel = collectControllers(AppModule)
      .filter(
        (controller): controller is { name: string } =>
          typeof controller === 'function' &&
          Reflect.getMetadata(PUBLIC_ROUTE, controller) === true,
      )
      .map((controller) => controller.name);
    expect(classLevel).toEqual([]);
  });
});
