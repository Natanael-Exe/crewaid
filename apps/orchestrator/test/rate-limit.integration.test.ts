import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import type { PrismaService } from '../src/prisma/prisma.service.js';
import { SANDBOX_PROVIDER } from '../src/sandbox/sandbox.provider.js';
import { FakeProvider } from './sandbox-fakes.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { readRateLimitPerMinute, rateLimitTracker } from '../src/rate-limit/rate-limit.config.js';

const DATABASE_URL = process.env['DATABASE_URL'];

describe('RATE_LIMIT_PER_MINUTE', () => {
  it('defaults when unset, turns off at 0, and refuses anything but a whole number', () => {
    expect(readRateLimitPerMinute(undefined)).toBe(600);
    expect(readRateLimitPerMinute('  ')).toBe(600);
    expect(readRateLimitPerMinute('0')).toBe(0);
    expect(readRateLimitPerMinute('42')).toBe(42);
    expect(() => readRateLimitPerMinute('-1')).toThrow('RATE_LIMIT_PER_MINUTE');
    expect(() => readRateLimitPerMinute('1.5')).toThrow('RATE_LIMIT_PER_MINUTE');
    expect(() => readRateLimitPerMinute('lots')).toThrow('RATE_LIMIT_PER_MINUTE');
  });

  it('counts a signed-in request against its user, and an anonymous one against its address', () => {
    expect(
      rateLimitTracker({ principal: { userId: 'usr_1', scopes: ['*'] }, ip: '10.0.0.1' }),
    ).toBe('user:usr_1');
    expect(rateLimitTracker({ ip: '10.0.0.1' })).toBe('ip:10.0.0.1');
  });
});

/**
 * The throttler through the real application: AuthGuard first, so the budget
 * is the user's own. If the throttler ran before authentication, every request
 * from this process would share one address and the second user below would
 * be refused along with the first.
 */
describe.skipIf(DATABASE_URL === undefined || DATABASE_URL === '')(
  'per-user request budgets (real db, real http)',
  () => {
    const LIMIT = 3;
    let app: INestApplication;
    let prisma: PrismaService;
    let first: SignedInUser;
    let second: SignedInUser;
    const previous = process.env['RATE_LIMIT_PER_MINUTE'];

    beforeAll(async () => {
      // Read when the application is created, so it is set before the boot.
      process.env['RATE_LIMIT_PER_MINUTE'] = String(LIMIT);
      const { Test } = await import('@nestjs/testing');
      const { AppModule } = await import('../src/app.module.js');
      const { configureApp } = await import('../src/configure-app.js');
      const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service.js');

      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(SANDBOX_PROVIDER)
        .useValue(new FakeProvider())
        .compile();
      app = moduleRef.createNestApplication();
      configureApp(app);
      await app.init();

      prisma = app.get(PrismaServiceClass);
      first = await signIn(prisma, { label: 'ratelimit-a' });
      second = await signIn(prisma, { label: 'ratelimit-b' });
    });

    afterAll(async () => {
      if (previous === undefined) delete process.env['RATE_LIMIT_PER_MINUTE'];
      else process.env['RATE_LIMIT_PER_MINUTE'] = previous;
      if (prisma !== undefined) {
        await signOutAndDelete(prisma, first.userId).catch(() => undefined);
        await signOutAndDelete(prisma, second.userId).catch(() => undefined);
      }
      await app?.close();
    });

    const listBots = (actor: SignedInUser) =>
      request(app.getHttpServer()).get('/api/v1/bots').set(actor.headers);

    it('answers 429 with Retry-After once a user spends the budget, and only that user', async () => {
      for (let sent = 0; sent < LIMIT; sent += 1) await listBots(first).expect(200);

      const refused = await listBots(first).expect(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);

      // Same route, same address, another account: its own budget.
      await listBots(second).expect(200);
    });

    it('never counts the health probe', async () => {
      for (let sent = 0; sent < LIMIT + 2; sent += 1) {
        await request(app.getHttpServer()).get('/health').expect(200);
      }
    });

    it('completes a provider callback after other requests from the same address', async () => {
      const callback = () => request(app.getHttpServer()).get('/api/v1/mcp/oauth/callback');
      const state = randomUUID();
      await prisma.mcpServer.create({
        data: {
          userId: second.userId,
          name: 'Rate limit OAuth fixture',
          slug: 'rate-limit-oauth',
          url: 'https://provider.example/mcp',
          isPrivate: true,
          oauthFlows: {
            create: {
              state,
              codeVerifier: 'fixture',
              clientId: 'fixture',
              redirectUri: 'http://localhost:3000/api/v1/mcp/oauth/callback',
              tokenEndpoint: 'https://provider.example/token',
              resource: 'https://provider.example/mcp',
              scopes: [],
              expiresAt: new Date(Date.now() + 60_000),
            },
          },
        },
      });

      for (let sent = 0; sent < LIMIT; sent += 1) {
        await callback().expect(200).expect('X-Crewaid-Mcp-Connect', 'failed:invalid-request');
      }

      // A provider decline still has to reach the handler and consume its state.
      await callback()
        .query({ state, error: 'access_denied' })
        .expect(200)
        .expect('X-Crewaid-Mcp-Connect', 'failed:denied');
      await callback()
        .query({ state, error: 'access_denied' })
        .expect(200)
        .expect('X-Crewaid-Mcp-Connect', 'failed:unknown-state');
    });

    it('still answers 401 before 429 for a caller with no session', async () => {
      // Authentication runs first, so an anonymous caller is refused for who
      // it is, not counted against an address budget it could share.
      for (let sent = 0; sent < LIMIT + 1; sent += 1) {
        await request(app.getHttpServer()).get('/api/v1/bots').expect(401);
      }
    });
  },
);
