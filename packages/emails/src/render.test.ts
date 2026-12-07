import { describe, expect, it } from 'vitest';
import { CREWAID_EMAIL_BRAND, renderMagicLinkEmail, renderWelcomeEmail } from './index.js';

describe('renderMagicLinkEmail', () => {
  const sampleUrl =
    'https://api.crewaid.io/api/v1/auth/magic-link/verify?token=abc123&callbackURL=https%3A%2F%2Fapi.crewaid.io%2Fcb';

  it('renders branded HTML and plain text with the sign-in link and 5-minute expiry', async () => {
    const rendered = await renderMagicLinkEmail({
      url: sampleUrl,
      email: 'alex@example.com',
      name: 'Alex',
    });

    expect(rendered.subject).toBe('Your Crewaid sign-in link');
    expect(rendered.html).toContain('Hello, Alex');
    expect(rendered.html).toContain('Sign in to Crewaid');
    expect(rendered.html).toContain('alex@example.com');
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.appIconUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.supportEmail);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.privacyUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.termsUrl);
    expect(rendered.html).toContain('expires in 5 minutes');
    expect(rendered.html).toContain('same browser');
    expect(rendered.html).toContain('Having trouble with the button?');
    expect(rendered.html).toContain('&amp;callbackURL=');
    expect(rendered.html).not.toMatch(/<script\b/i);
    expect(rendered.html).not.toMatch(/<svg\b/i);
    expect(rendered.html).not.toContain('data:image/');

    expect(rendered.text).toContain('Hello, Alex');
    expect(rendered.text).toContain('same browser');
    expect(rendered.text).toContain(sampleUrl);
    expect(rendered.text).toContain('5 minutes');
    expect(rendered.text).toContain(CREWAID_EMAIL_BRAND.supportEmail);
  });

  it('falls back to "Hello," when name is missing, blank, or matches the email address', async () => {
    for (const name of [undefined, '', '   ', 'Alex@Example.com']) {
      const rendered = await renderMagicLinkEmail({
        url: sampleUrl,
        email: 'alex@example.com',
        name,
      });
      expect(rendered.html).toContain('Hello,');
      expect(rendered.html).not.toContain('Hello, Alex@Example.com');
      expect(rendered.text.startsWith('Hello,\n')).toBe(true);
    }
  });

  it('safely escapes HTML-sensitive characters in the URL while preserving them in plain text', async () => {
    const trickyUrl = 'https://api.crewaid.io/verify?t=1&x="quote"<tag>';
    const rendered = await renderMagicLinkEmail({
      url: trickyUrl,
      email: 'alex@example.com',
    });
    expect(rendered.html).not.toContain('<tag>');
    expect(rendered.html).toContain('&quot;quote&quot;&lt;tag&gt;');
    expect(rendered.text).toContain(trickyUrl);
  });

  it('respects a custom expiresInMinutes value in both HTML and plain text', async () => {
    const rendered = await renderMagicLinkEmail({
      url: sampleUrl,
      email: 'alex@example.com',
      expiresInMinutes: 10,
    });
    expect(rendered.html).toContain('expires in 10 minutes');
    expect(rendered.text).toContain('10 minutes');
  });

  it('overrides mobile outer padding on React Email Body wrapper cell so mobile has no top gap', async () => {
    const rendered = await renderMagicLinkEmail({
      url: sampleUrl,
      email: 'alex@example.com',
    });
    expect(rendered.html).toContain('.crewaid-body { padding: 0 !important; }');
    expect(rendered.html).toContain(
      '.crewaid-body > table > tbody > tr > td { padding: 0 0 32px !important; }',
    );
  });
});

describe('renderWelcomeEmail', () => {
  it('renders branded HTML and plain text with greeting, CTA, and 3 getting-started steps', async () => {
    const rendered = await renderWelcomeEmail({
      name: 'Ada',
      email: 'ada@example.com',
    });

    expect(rendered.subject).toBe('Welcome to Crewaid');
    expect(rendered.html).toContain('Hello, Ada');
    expect(rendered.html).toContain('Welcome to Crewaid');
    expect(rendered.html).toContain('Open Crewaid');
    expect(rendered.html).toContain(`href="${CREWAID_EMAIL_BRAND.websiteUrl}"`);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.appIconUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.supportEmail);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.privacyUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.termsUrl);
    expect(rendered.html).toContain('Pick a template or build your own');
    expect(rendered.html).toContain('Connect your tools');
    expect(rendered.html).toContain('Watch and steer live');
    expect(rendered.html).not.toMatch(/<script\b/i);
    expect(rendered.html).not.toMatch(/<svg\b/i);
    expect(rendered.html).not.toContain('data:image/');

    expect(rendered.text).toContain('Hello, Ada');
    expect(rendered.text).toContain(CREWAID_EMAIL_BRAND.websiteUrl);
    expect(rendered.text).toContain(CREWAID_EMAIL_BRAND.supportEmail);
    expect(rendered.text).toContain('Pick a template or build your own');
  });

  it('falls back to "Hello," when name is omitted, blank, or matches email', async () => {
    for (const props of [
      undefined,
      { email: 'ada@example.com' },
      { name: '   ', email: 'ada@example.com' },
      { name: 'ADA@EXAMPLE.COM', email: 'ada@example.com' },
    ]) {
      const rendered = await renderWelcomeEmail(props);
      expect(rendered.html).toContain('Hello,');
      expect(rendered.html).not.toContain('ADA@EXAMPLE.COM');
      expect(rendered.text.startsWith('Hello,\n')).toBe(true);
    }
  });

  it('uses custom appUrl when provided', async () => {
    const rendered = await renderWelcomeEmail({ appUrl: 'https://crewaid.io/start' });
    expect(rendered.html).toContain('href="https://crewaid.io/start"');
    expect(rendered.text).toContain('https://crewaid.io/start');
  });
});
