export const CREWAID_EMAIL_BRAND = {
  name: 'Crewaid',
  appIconUrl: 'https://crewaid.io/brand/crewaid-app-icon.png',
  supportEmail: 'team@crewaid.io',
  websiteUrl: 'https://crewaid.io',
  privacyUrl: 'https://crewaid.io/privacy',
  termsUrl: 'https://crewaid.io/terms',
  copyrightYear: 2026,
} as const;

export const EMAIL_PALETTE = {
  canvas: '#ffffff',
  warmHero: '#faf9fa',
  black: '#000000',
  inkPrimary: '#050505',
  inkMuted: '#626262',
  inkOnBlack: '#ffffff',
  inkSecurityMuted: '#999999',
  inkSectionLabel: '#888888',
  inkLink: '#939393',
  borderLight: '#eeeeee',
} as const;

export const EMAIL_FONT_STACK =
  "'Arimo', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

/**
 * Formats an email greeting line.
 *
 * Magic-link sign-up falls back to storing the user's email address as their
 * display name when none was entered; echoing an address in "Hello, …" reads
 * like a template bug, so an empty, blank, or email-matching name collapses to
 * a plain "Hello,".
 */
export function formatGreeting(name?: string, email?: string): string {
  const trimmedName = name?.trim() ?? '';
  if (trimmedName === '') return 'Hello,';
  const trimmedEmail = email?.trim() ?? '';
  if (trimmedEmail !== '' && trimmedName.toLowerCase() === trimmedEmail.toLowerCase()) {
    return 'Hello,';
  }
  return `Hello, ${trimmedName}`;
}
