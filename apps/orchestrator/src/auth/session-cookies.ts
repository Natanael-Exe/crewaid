export type CookieAttributes = {
  readonly domain?: string | undefined;
  readonly path?: string | undefined;
  readonly httpOnly?: boolean | undefined;
  readonly secure?: boolean | undefined;
  readonly sameSite?: 'strict' | 'lax' | 'none' | 'Strict' | 'Lax' | 'None' | boolean | undefined;
  readonly partitioned?: boolean | undefined;
};

export type AuthCookieSpec = {
  readonly name: string;
  readonly attributes: CookieAttributes;
};

export type SessionCookieSet = {
  readonly sessionToken: AuthCookieSpec;
  readonly sessionData: AuthCookieSpec;
  readonly dontRememberToken: AuthCookieSpec;
};

const SAME_SITE: Record<string, string> = {
  strict: 'Strict',
  lax: 'Lax',
  none: 'None',
};

export function serializeExpiredCookie(name: string, attributes: CookieAttributes = {}): string {
  const parts = [`${name}=`, 'Max-Age=0', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT'];
  if (attributes.domain !== undefined && attributes.domain !== '') {
    parts.push(`Domain=${attributes.domain}`);
  }
  if (attributes.path !== undefined && attributes.path !== '') {
    parts.push(`Path=${attributes.path}`);
  }
  if (attributes.httpOnly === true) parts.push('HttpOnly');
  if (attributes.secure === true) parts.push('Secure');
  if (typeof attributes.sameSite === 'string') {
    const label = SAME_SITE[attributes.sameSite.toLowerCase()];
    if (label !== undefined) parts.push(`SameSite=${label}`);
  } else if (attributes.sameSite === true) {
    parts.push('SameSite=Strict');
  }
  if (attributes.partitioned === true) parts.push('Partitioned');
  return parts.join('; ');
}

/**
 * Expire Better Auth's session cookies using the singleton instance's own
 * cookie names and attributes without constructing a per-request auth instance.
 */
export function expiredSessionCookies(cookies: SessionCookieSet): string[] {
  return [cookies.sessionToken, cookies.sessionData, cookies.dontRememberToken].map(
    ({ name, attributes }) => serializeExpiredCookie(name, attributes),
  );
}
