import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

/**
 * Importing the guard reaches `better-auth.ts`, which builds its own Prisma
 * client at module scope — and that throws without `DATABASE_URL`. That throw
 * is right for production (a misconfigured orchestrator must fail at boot) and
 * it would otherwise make this suite need Postgres just to construct a class.
 *
 * A placeholder is enough because nothing here connects: every case below is
 * decided before any session lookup, or on a request with no credential to
 * look up. A real value is left alone so this reads identically on a developer
 * machine and in CI.
 */
process.env['DATABASE_URL'] ??= 'postgresql://unused:unused@127.0.0.1:1/never-connected';

/**
 * M1-BE-01 / V1-08 — what the AuthGuard decides BEFORE it looks anything up
 * (§4.4, R7).
 *
 * Every case about a CREDENTIAL needs Postgres and lives in
 * `auth-session.integration.test.ts`: accepting a live session, refusing an
 * expired or revoked one, refusing a forged token, resolving two sessions to
 * two principals.
 *
 * What is left here is the part that decides without one: which handlers skip
 * authentication. It is the only logic in the guard that can fail OPEN, so it
 * stays runnable where the integration suite silently skips. The other half of
 * that property — which handlers in the real route table carry the marker —
 * is `public-route-coverage.test.ts`.
 */
describe('AuthGuard and @Public() (§4.4, no database)', () => {
  interface FakeRequest {
    method: string;
    headers: Record<string, string | string[] | undefined>;
    principal?: unknown;
  }

  async function fixtures() {
    const { AuthGuard } = await import('../src/auth/auth.guard.js');
    const { Public } = await import('../src/auth/public.decorator.js');

    // The real decorator, applied by hand: this suite's transform does not
    // compile decorator syntax, like the other suites that mark classes.
    class MixedController {
      probe(): void {}
      secret(): void {}
    }
    const probe = Object.getOwnPropertyDescriptor(MixedController.prototype, 'probe');
    Public()(MixedController.prototype, 'probe', probe as TypedPropertyDescriptor<unknown>);

    class OpenController {
      anything(): void {}
    }
    Public()(OpenController);

    return { guard: new AuthGuard(new Reflector()), MixedController, OpenController };
  }

  function httpContext(
    controller: abstract new () => object,
    handler: string,
    request: FakeRequest,
  ): ExecutionContext {
    const method = (controller.prototype as Record<string, unknown>)[handler];
    return {
      getType: () => 'http',
      getClass: () => controller,
      getHandler: () => method,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  }

  it('lets a @Public() handler through without a credential, and attaches no Principal', async () => {
    const { guard, MixedController } = await fixtures();
    const request: FakeRequest = { method: 'GET', headers: {} };

    await expect(guard.canActivate(httpContext(MixedController, 'probe', request))).resolves.toBe(
      true,
    );
    // A public route that attached a Principal would be worse than the 401 it
    // replaced: the handler would run as somebody.
    expect(request.principal).toBeUndefined();
  });

  it('honours a marker on the controller too', async () => {
    const { guard, OpenController } = await fixtures();
    const request: FakeRequest = { method: 'POST', headers: {} };

    await expect(guard.canActivate(httpContext(OpenController, 'anything', request))).resolves.toBe(
      true,
    );
    expect(request.principal).toBeUndefined();
  });

  it('refuses an unmarked handler, even beside a public one on the same controller', async () => {
    const { guard, MixedController } = await fixtures();
    const request: FakeRequest = { method: 'GET', headers: {} };

    // Reaches the session lookup rather than returning early. With no
    // credential on the request there is nothing to look up, so this is still
    // a decision and not a database round trip.
    await expect(
      guard.canActivate(httpContext(MixedController, 'secret', request)),
    ).rejects.toThrow('Unauthorized');
    expect(request.principal).toBeUndefined();
  });

  it('passes through WebSocket contexts (authenticated at Upgrade and per-frame by WsGateway)', async () => {
    const { guard } = await fixtures();
    const wsContext = {
      getType: () => 'ws',
      switchToHttp: () => ({ getRequest: () => ({}) }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(wsContext)).resolves.toBe(true);
  });

  it('fails closed on non-HTTP, non-WS execution contexts, marker or not', async () => {
    const { guard, OpenController } = await fixtures();
    const rpcContext = {
      getType: () => 'rpc',
      getClass: () => OpenController,
      getHandler: () => OpenController.prototype.anything,
      switchToHttp: () => ({ getRequest: () => ({}) }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(rpcContext)).rejects.toThrow('Unauthorized');
  });
});
