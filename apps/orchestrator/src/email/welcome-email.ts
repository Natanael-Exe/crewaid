import { Logger } from '@nestjs/common';
import { renderWelcomeEmail } from '@crewaid/emails';
import { hasMagicLinkSenderOverride } from '../auth/magic-link-email.js';
import { hasCustomEmailTransport, isEmailConfigured, sendEmail } from './mailer.js';

export type WelcomeEmailRecipient = {
  readonly email: string;
  readonly name?: string | null | undefined;
};

const logger = new Logger('WelcomeEmail');

/**
 * Best-effort welcome email sent after Cloud account creation.
 *
 * Skipped silently when mail is unconfigured (e.g. an OAuth-only Cloud install)
 * or when an integration test has stubbed only `setMagicLinkSender`. Delivery
 * failures are logged and swallowed so an email outage never blocks sign-up.
 */
export async function sendWelcomeEmail(recipient: WelcomeEmailRecipient): Promise<void> {
  if (!hasCustomEmailTransport() && (hasMagicLinkSenderOverride() || !isEmailConfigured())) {
    return;
  }

  try {
    const rendered = await renderWelcomeEmail({
      email: recipient.email,
      name: recipient.name ?? undefined,
    });
    await sendEmail({
      to: recipient.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`Welcome email delivery failed: ${reason}`);
  }
}
