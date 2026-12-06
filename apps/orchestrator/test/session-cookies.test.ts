import { describe, expect, it } from 'vitest';
import { expiredSessionCookies, serializeExpiredCookie } from '../src/auth/session-cookies.js';

describe('serializeExpiredCookie', () => {
  it('serializes an expired Set-Cookie header preserving Better Auth attributes', () => {
    expect(
      serializeExpiredCookie('better-auth.session_token', {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: true,
      }),
    ).toBe(
      'better-auth.session_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('omits Secure and HttpOnly when false and supports domain and partitioned', () => {
    expect(
      serializeExpiredCookie('better-auth.session_data', {
        path: '/api',
        domain: 'example.com',
        httpOnly: false,
        secure: false,
        sameSite: 'strict',
        partitioned: true,
      }),
    ).toBe(
      'better-auth.session_data=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=example.com; Path=/api; SameSite=Strict; Partitioned',
    );
  });

  it('expires all three Better Auth session cookies', () => {
    const headers = expiredSessionCookies({
      sessionToken: { name: 'better-auth.session_token', attributes: { path: '/', httpOnly: true } },
      sessionData: { name: 'better-auth.session_data', attributes: { path: '/', httpOnly: true } },
      dontRememberToken: { name: 'better-auth.dont_remember', attributes: { path: '/' } },
    });
    expect(headers).toHaveLength(3);
    expect(headers[0]).toContain('better-auth.session_token=; Max-Age=0');
    expect(headers[1]).toContain('better-auth.session_data=; Max-Age=0');
    expect(headers[2]).toContain('better-auth.dont_remember=; Max-Age=0');
  });
});
