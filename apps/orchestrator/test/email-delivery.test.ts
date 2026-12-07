import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isEmailConfigured,
  resolveEmailFrom,
  setEmailTransport,
  type OutgoingEmail,
} from '../src/email/mailer.js';
import { sendWelcomeEmail } from '../src/email/welcome-email.js';
import { sendMagicLinkEmail, setMagicLinkSender } from '../src/auth/magic-link-email.js';

describe('email configuration helpers', () => {
  it('prefers EMAIL_FROM over MAGIC_LINK_FROM and falls back when EMAIL_FROM is missing or blank', () => {
    expect(
      resolveEmailFrom({
        EMAIL_FROM: 'Crewaid <team@crewaid.io>',
        MAGIC_LINK_FROM: 'Legacy <old@crewaid.io>',
      }),
    ).toBe('Crewaid <team@crewaid.io>');

    expect(
      resolveEmailFrom({
        EMAIL_FROM: '   ',
        MAGIC_LINK_FROM: 'Legacy <old@crewaid.io>',
      }),
    ).toBe('Legacy <old@crewaid.io>');

    expect(
      resolveEmailFrom({
        MAGIC_LINK_FROM: '  Legacy <old@crewaid.io>  ',
      }),
    ).toBe('Legacy <old@crewaid.io>');

    expect(resolveEmailFrom({ EMAIL_FROM: ' ', MAGIC_LINK_FROM: '' })).toBeUndefined();
  });

  it('requires both RESEND_API_KEY and a non-blank sender address', () => {
    expect(
      isEmailConfigured({
        RESEND_API_KEY: 're_test_123',
        EMAIL_FROM: 'Crewaid <team@crewaid.io>',
      }),
    ).toBe(true);

    expect(
      isEmailConfigured({
        RESEND_API_KEY: 're_test_123',
        MAGIC_LINK_FROM: 'Crewaid <team@crewaid.io>',
      }),
    ).toBe(true);

    expect(
      isEmailConfigured({
        RESEND_API_KEY: '   ',
        EMAIL_FROM: 'Crewaid <team@crewaid.io>',
      }),
    ).toBe(false);

    expect(
      isEmailConfigured({
        RESEND_API_KEY: 're_test_123',
        EMAIL_FROM: '   ',
        MAGIC_LINK_FROM: '',
      }),
    ).toBe(false);
  });
});

describe('sendMagicLinkEmail', () => {
  afterEach(() => {
    setEmailTransport(undefined);
    setMagicLinkSender(undefined);
  });

  it('renders MagicLinkEmail via @crewaid/emails and delivers HTML and plain text', async () => {
    const sent: OutgoingEmail[] = [];
    setEmailTransport({
      send: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    });

    const url = 'https://api.crewaid.io/api/v1/auth/magic-link/verify?token=secret-token-xyz';
    await sendMagicLinkEmail({ email: 'alex@example.com', url, name: 'Alex' });

    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message?.to).toBe('alex@example.com');
    expect(message?.subject).toBe('Your Crewaid sign-in link');
    expect(message?.html).toContain('https://crewaid.io/brand/crewaid-app-icon.png');
    expect(message?.html).toContain('Hello, Alex');
    expect(message?.html).toContain('secret-token-xyz');
    expect(message?.text).toContain(url);
  });

  it('throws a sanitized delivery error without leaking the magic-link URL or token', async () => {
    setEmailTransport({
      send: () => Promise.reject(new Error('domain not verified')),
    });

    const secretToken = 'super-secret-token-987654';
    const url = `https://api.crewaid.io/api/v1/auth/magic-link/verify?token=${secretToken}`;

    await expect(sendMagicLinkEmail({ email: 'alex@example.com', url })).rejects.toThrow(
      'magic link delivery failed: domain not verified',
    );
    await expect(sendMagicLinkEmail({ email: 'alex@example.com', url })).rejects.not.toThrow(
      secretToken,
    );
  });

  it('preserves the setMagicLinkSender override for integration tests', async () => {
    const received: { email: string; url: string }[] = [];
    setMagicLinkSender({
      send: (message) => {
        received.push(message);
        return Promise.resolve();
      },
    });

    const url = 'https://api.crewaid.io/verify?token=abc';
    await sendMagicLinkEmail({ email: 'alex@example.com', url });

    expect(received).toEqual([{ email: 'alex@example.com', url }]);
  });
});

describe('sendWelcomeEmail', () => {
  afterEach(() => {
    setEmailTransport(undefined);
    setMagicLinkSender(undefined);
    vi.unstubAllEnvs();
  });

  it('renders WelcomeEmail via @crewaid/emails and delivers HTML and plain text', async () => {
    const sent: OutgoingEmail[] = [];
    setEmailTransport({
      send: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    });

    await sendWelcomeEmail({ email: 'ada@example.com', name: 'Ada' });

    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message?.to).toBe('ada@example.com');
    expect(message?.subject).toBe('Welcome to Crewaid');
    expect(message?.html).toContain('Hello, Ada');
    expect(message?.html).toContain('https://crewaid.io/brand/crewaid-app-icon.png');
    expect(message?.text).toContain('Welcome to Crewaid');
  });

  it('no-ops silently when email is unconfigured and no custom transport is installed', async () => {
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('EMAIL_FROM', '');
    vi.stubEnv('MAGIC_LINK_FROM', '');

    await expect(
      sendWelcomeEmail({ email: 'ada@example.com', name: 'Ada' }),
    ).resolves.toBeUndefined();
  });

  it('suppresses real Resend calls when setMagicLinkSender is installed without an explicit EmailTransport', async () => {
    vi.stubEnv('RESEND_API_KEY', 'test-local-delivery');
    vi.stubEnv('MAGIC_LINK_FROM', 'login@test.invalid');
    setMagicLinkSender({ send: () => Promise.resolve() });

    await expect(
      sendWelcomeEmail({ email: 'ada@example.com', name: 'Ada' }),
    ).resolves.toBeUndefined();
  });

  it('swallows delivery errors so welcome email failures never break sign-up', async () => {
    setEmailTransport({
      send: () => Promise.reject(new Error('Resend 503 unavailable')),
    });

    await expect(
      sendWelcomeEmail({ email: 'ada@example.com', name: 'Ada' }),
    ).resolves.toBeUndefined();
  });
});
