import type { ReactElement } from 'react';
import { Button, Heading, Link, Section, Text } from 'react-email';
import { CREWAID_EMAIL_BRAND, EMAIL_FONT_STACK, EMAIL_PALETTE, formatGreeting } from '../brand.js';
import { EmailLayout } from '../components/EmailLayout.js';

export type MagicLinkEmailProps = {
  readonly url: string;
  readonly email: string;
  readonly name?: string | undefined;
  readonly expiresInMinutes?: number | undefined;
};

export const DEFAULT_MAGIC_LINK_EXPIRY_MINUTES = 5;

export function MagicLinkEmail({
  url,
  email,
  name,
  expiresInMinutes = DEFAULT_MAGIC_LINK_EXPIRY_MINUTES,
}: MagicLinkEmailProps): ReactElement {
  const greeting = formatGreeting(name, email);

  return (
    <EmailLayout
      preview={`Your one-time Crewaid sign-in link (expires in ${expiresInMinutes} minutes)`}
    >
      {/* Band 2: Warm Off-White Hero */}
      <Section
        className="crewaid-hero"
        style={{
          backgroundColor: EMAIL_PALETTE.warmHero,
          padding: '48px 40px 64px',
        }}
      >
        <Text
          style={{
            margin: '0 0 10px',
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '13px',
            lineHeight: '17.5px',
            fontWeight: 400,
            color: EMAIL_PALETTE.inkPrimary,
          }}
        >
          {greeting}
        </Text>
        <Heading
          as="h1"
          className="crewaid-heading"
          style={{
            margin: '0 0 18px',
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '32px',
            lineHeight: '35px',
            fontWeight: 700,
            letterSpacing: '-0.7px',
            color: EMAIL_PALETTE.inkPrimary,
          }}
        >
          Sign in to Crewaid
        </Heading>
        <Text
          style={{
            margin: '0 0 25px',
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '13px',
            lineHeight: '17.5px',
            fontWeight: 400,
            color: EMAIL_PALETTE.inkMuted,
          }}
        >
          A one-time sign-in link was requested for{' '}
          <strong style={{ color: EMAIL_PALETTE.inkPrimary, fontWeight: 700 }}>{email}</strong>.
          Open it in the{' '}
          <strong style={{ color: EMAIL_PALETTE.inkPrimary, fontWeight: 700 }}>same browser</strong>{' '}
          where you started signing in to continue in the Crewaid desktop app — no password needed.
        </Text>
        <Button
          href={url}
          style={{
            display: 'inline-block',
            backgroundColor: EMAIL_PALETTE.black,
            color: EMAIL_PALETTE.inkOnBlack,
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '12px',
            lineHeight: '16px',
            fontWeight: 400,
            padding: '15px 20px',
            borderRadius: '25px',
            textDecoration: 'none',
          }}
        >
          Sign in to Crewaid
        </Button>
      </Section>

      {/* Band 3: Black Security Band */}
      <Section
        className="crewaid-security"
        style={{
          backgroundColor: EMAIL_PALETTE.black,
          padding: '24px 45px',
          textAlign: 'center',
        }}
      >
        <Text
          style={{
            margin: 0,
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '13px',
            lineHeight: '16px',
            fontWeight: 400,
            color: EMAIL_PALETTE.inkOnBlack,
          }}
        >
          This link expires in {expiresInMinutes} minutes and can only be used once.
        </Text>
        <Text
          style={{
            margin: '8px 0 0',
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '11px',
            lineHeight: '15px',
            fontWeight: 400,
            color: EMAIL_PALETTE.inkSecurityMuted,
          }}
        >
          If you didn&apos;t ask to sign in, you can ignore this email — nothing has happened to
          your account, or reach out to{' '}
          <Link
            href={`mailto:${CREWAID_EMAIL_BRAND.supportEmail}`}
            style={{
              color: EMAIL_PALETTE.inkOnBlack,
              textDecoration: 'underline',
            }}
          >
            {CREWAID_EMAIL_BRAND.supportEmail}
          </Link>
          .
        </Text>
      </Section>

      {/* Band 4: White Fallback Band */}
      <Section
        className="crewaid-detail"
        style={{
          backgroundColor: EMAIL_PALETTE.canvas,
          padding: '50px 48px 56px',
        }}
      >
        <Heading
          as="h2"
          style={{
            margin: '0 0 10px',
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '13px',
            lineHeight: '17px',
            fontWeight: 700,
            color: EMAIL_PALETTE.inkSectionLabel,
          }}
        >
          Having trouble with the button?
        </Heading>
        <Text
          style={{
            margin: '0 0 25px',
            fontFamily: EMAIL_FONT_STACK,
            fontSize: '13px',
            lineHeight: '17.5px',
            fontWeight: 400,
            color: EMAIL_PALETTE.inkPrimary,
          }}
        >
          Copy this link and paste it into the{' '}
          <strong style={{ color: EMAIL_PALETTE.inkPrimary, fontWeight: 700 }}>same browser</strong>{' '}
          where you started signing in:
        </Text>
        <Section
          style={{
            border: `1px solid ${EMAIL_PALETTE.borderLight}`,
            borderRadius: '5px',
            padding: '12px 14px',
          }}
        >
          <Text
            style={{
              margin: 0,
              fontFamily: EMAIL_FONT_STACK,
              fontSize: '13px',
              lineHeight: '16px',
              fontWeight: 400,
              color: EMAIL_PALETTE.inkLink,
              wordBreak: 'break-all',
            }}
          >
            {url}
          </Text>
        </Section>
      </Section>
    </EmailLayout>
  );
}

MagicLinkEmail.PreviewProps = {
  url: 'https://api.crewaid.io/api/v1/auth/magic-link/verify?token=preview-token-8f4a9c2e1b7d',
  email: 'alex@example.com',
  name: 'Alex',
  expiresInMinutes: DEFAULT_MAGIC_LINK_EXPIRY_MINUTES,
} satisfies MagicLinkEmailProps;

export default MagicLinkEmail;
