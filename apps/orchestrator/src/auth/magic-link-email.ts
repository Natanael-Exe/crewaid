import { renderMagicLinkEmail } from '@crewaid/emails';
import { sendEmail } from '../email/mailer.js';

/**
 * Magic-link delivery.
 *
 * Its own module rather than an inline closure in `better-auth.ts` so the
 * Better Auth CLI can import that config to generate the schema without
 * constructing a Resend client — and so auth flows can be tested without one.
 */

export type MagicLinkEmail = {
  readonly email: string;
  readonly url: string;
  readonly name?: string | undefined;
};

/** The narrow surface used, so a test can supply a fake without the SDK. */
export type MagicLinkSender = {
  readonly send: (message: MagicLinkEmail) => Promise<void>;
};

let overrideSender: MagicLinkSender | undefined;

/** Test seam. Passing `undefined` restores rendering + delivery through `mailer.ts`. */
export function setMagicLinkSender(sender: MagicLinkSender | undefined): void {
  overrideSender = sender;
}

/**
 * Used by secondary auth emails (such as welcome) so integration tests that
 * only stub `setMagicLinkSender` with fake env keys do not hit Resend over the
 * network when a test creates a user.
 */
export function hasMagicLinkSenderOverride(): boolean {
  return overrideSender !== undefined;
}

export async function sendMagicLinkEmail(message: MagicLinkEmail): Promise<void> {
  if (overrideSender !== undefined) {
    await overrideSender.send(message);
    return;
  }

  const rendered = await renderMagicLinkEmail({
    email: message.email,
    url: message.url,
    name: message.name,
  });

  try {
    await sendEmail({
      to: message.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  } catch (error: unknown) {
    // The provider's message is operator-facing and safe to surface: it
    // describes a delivery failure, never the link. The LINK is the credential
    // here and appears in no error or log line on any path.
    const raw = error instanceof Error ? error.message : String(error);
    const reason = raw.replace(/^email delivery failed:\s*/i, '');
    throw new Error(`magic link delivery failed: ${reason}`, { cause: error });
  }
}
