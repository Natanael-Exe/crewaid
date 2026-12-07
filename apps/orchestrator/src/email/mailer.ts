import { Resend } from 'resend';

/**
 * Shared Resend email transport.
 *
 * Built lazily on first send rather than at import time so an install that
 * only uses OAuth (or runs self-hosted with no mail service) still boots
 * without a Resend key.
 */

export type OutgoingEmail = {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
};

/** Narrow transport surface so tests can intercept deliveries without the SDK. */
export type EmailTransport = {
  readonly send: (message: OutgoingEmail) => Promise<void>;
};

type Env = Readonly<Record<string, string | undefined>>;

function readTrimmed(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Resolves the sender address (`EMAIL_FROM` preferred, falling back to legacy
 * `MAGIC_LINK_FROM` so existing Cloud installs keep working unchanged).
 */
export function resolveEmailFrom(env: Env = process.env): string | undefined {
  return readTrimmed(env, 'EMAIL_FROM') ?? readTrimmed(env, 'MAGIC_LINK_FROM');
}

/** Whether both the Resend API key and a sender address are configured. */
export function isEmailConfigured(env: Env = process.env): boolean {
  return readTrimmed(env, 'RESEND_API_KEY') !== undefined && resolveEmailFrom(env) !== undefined;
}

function requireResendKey(): string {
  const key = readTrimmed(process.env, 'RESEND_API_KEY');
  if (key === undefined) {
    throw new Error('RESEND_API_KEY is required to send emails (infra/compose/.env.example)');
  }
  return key;
}

function requireFromAddress(): string {
  const from = resolveEmailFrom(process.env);
  if (from === undefined) {
    throw new Error(
      'EMAIL_FROM or MAGIC_LINK_FROM is required to send emails (infra/compose/.env.example)',
    );
  }
  return from;
}

let customTransport: EmailTransport | undefined;
let cachedResend: EmailTransport | undefined;

function resendTransport(): EmailTransport {
  const resend = new Resend(requireResendKey());
  const from = requireFromAddress();
  return {
    send: async ({ to, subject, html, text }) => {
      const { error } = await resend.emails.send({ from, to, subject, html, text });
      if (error) {
        throw new Error(`email delivery failed: ${error.message}`);
      }
    },
  };
}

/** Test seam. Passing `undefined` restores the real Resend transport. */
export function setEmailTransport(transport: EmailTransport | undefined): void {
  customTransport = transport;
  if (transport === undefined) {
    cachedResend = undefined;
  }
}

export function hasCustomEmailTransport(): boolean {
  return customTransport !== undefined;
}

export async function sendEmail(message: OutgoingEmail): Promise<void> {
  if (customTransport !== undefined) {
    await customTransport.send(message);
    return;
  }
  cachedResend ??= resendTransport();
  await cachedResend.send(message);
}
