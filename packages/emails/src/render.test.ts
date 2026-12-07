import { describe, expect, it } from 'vitest';
import { CREWAID_EMAIL_BRAND, renderMagicLinkEmail } from './index.js';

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
    expect(rendered.html).toContain('Having trouble with the button?');
    expect(rendered.html).toContain('&amp;callbackURL=');
    expect(rendered.html).not.toMatch(/<script\b/i);
    expect(rendered.html).not.toMatch(/<svg\b/i);
    expect(rendered.html).not.toContain('data:image/');

    expect(rendered.text).toContain('Hello, Alex');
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
});
