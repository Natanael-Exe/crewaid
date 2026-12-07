import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // better-auth.ts builds its Prisma client at module scope, which checks the
  // URL string without opening a socket. Stubbing a dummy URL lets this unit
  // suite run when Postgres is absent.
  process.env['DATABASE_URL'] ??= 'postgresql://crewaid:crewaid@localhost:5432/crewaid';
});

import { createAuth } from '../src/auth/better-auth.js';
import { setEmailTransport, type OutgoingEmail } from '../src/email/mailer.js';

describe('Better Auth welcome email hook & EMAIL_FROM', () => {
  afterEach(() => {
    setEmailTransport(undefined);
    vi.unstubAllEnvs();
  });

  it('sends a Welcome email when cloud databaseHooks.user.create.after runs', async () => {
    const sent: OutgoingEmail[] = [];
    setEmailTransport({
      send: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    });

    const cloudAuth = createAuth('cloud', []);
    const afterCreate = cloudAuth.options.databaseHooks?.user?.create?.after;
    expect(afterCreate).toBeTypeOf('function');

    await afterCreate?.(
      {
        id: 'user_1',
        email: 'ada@example.com',
        name: 'Ada Lovelace',
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      null,
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('ada@example.com');
    expect(sent[0]?.subject).toBe('Welcome to Crewaid');
    expect(sent[0]?.html).toContain('Hello, Ada Lovelace');
  });

  it('resolves cleanly if email delivery fails inside cloud databaseHooks.user.create.after', async () => {
    setEmailTransport({
      send: () => Promise.reject(new Error('Resend timeout')),
    });

    const cloudAuth = createAuth('cloud', []);
    const afterCreate = cloudAuth.options.databaseHooks?.user?.create?.after;
    expect(afterCreate).toBeTypeOf('function');

    await expect(
      afterCreate?.(
        {
          id: 'user_2',
          email: 'grace@example.com',
          name: 'Grace Hopper',
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        null,
      ),
    ).resolves.toBeUndefined();
  });

  it('does not attach a welcome email hook on selfhosted even when Resend env vars are set', () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_123');
    vi.stubEnv('EMAIL_FROM', 'Crewaid <team@crewaid.io>');
    const sent: OutgoingEmail[] = [];
    setEmailTransport({
      send: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    });

    const selfHostedAuth = createAuth('selfhosted', []);
    expect(selfHostedAuth.options.databaseHooks?.user?.create?.after).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it('enables the magic-link plugin on cloud when RESEND_API_KEY and EMAIL_FROM are set without MAGIC_LINK_FROM', () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_123');
    vi.stubEnv('EMAIL_FROM', 'Crewaid <team@crewaid.io>');
    vi.stubEnv('MAGIC_LINK_FROM', '');

    const cloudAuth = createAuth('cloud', []);
    const pluginIds = (cloudAuth.options.plugins ?? []).map((plugin) => plugin.id);
    expect(pluginIds).toContain('magic-link');
  });
});
