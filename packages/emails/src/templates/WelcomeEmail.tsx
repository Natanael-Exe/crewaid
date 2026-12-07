import type { ReactElement } from 'react';
import { Button, Heading, Link, Section, Text } from 'react-email';
import { CREWAID_EMAIL_BRAND, EMAIL_FONT_STACK, EMAIL_PALETTE, formatGreeting } from '../brand.js';
import { EmailLayout } from '../components/EmailLayout.js';

export type WelcomeEmailProps = {
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly appUrl?: string | undefined;
};

export const WELCOME_GETTING_STARTED_STEPS = [
  {
    title: 'Pick a template or build your own',
    description: 'Start with a ready-made bot or create a custom crew member from scratch.',
  },
  {
    title: 'Connect your tools',
    description: 'Link the apps and accounts your bots need to handle real tasks.',
  },
  {
    title: 'Watch and steer live',
    description: "Follow each bot's screen in real time and jump in whenever you want.",
  },
] as const;

export function WelcomeEmail({ name, email, appUrl }: WelcomeEmailProps): ReactElement {
  const greeting = formatGreeting(name, email);
  const resolvedAppUrl = appUrl?.trim() || CREWAID_EMAIL_BRAND.websiteUrl;

  return (
    <EmailLayout preview="Your Crewaid account is ready — meet your crew.">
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
          Welcome to Crewaid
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
          Your Crewaid account is ready. Your desktop workspace is where AI bots browse, run skills,
          collaborate, track work, and stream their screens live.
        </Text>
        <Button
          href={resolvedAppUrl}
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
          Open Crewaid
        </Button>
      </Section>

      {/* Band 3: Black Tip Band */}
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
          Everything runs in your Crewaid desktop app.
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
          Questions, ideas, or stuck on setup? Write to{' '}
          <Link
            href={`mailto:${CREWAID_EMAIL_BRAND.supportEmail}`}
            style={{
              color: EMAIL_PALETTE.inkOnBlack,
              textDecoration: 'underline',
            }}
          >
            {CREWAID_EMAIL_BRAND.supportEmail}
          </Link>{' '}
          anytime.
        </Text>
      </Section>

      {/* Band 4: White Getting-Started Band */}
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
          Getting started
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
          Three quick ways to put your first bot to work:
        </Text>
        {WELCOME_GETTING_STARTED_STEPS.map((step, index) => (
          <Section
            key={step.title}
            style={{
              border: `1px solid ${EMAIL_PALETTE.borderLight}`,
              borderRadius: '5px',
              padding: '12px 14px',
              marginBottom: index === WELCOME_GETTING_STARTED_STEPS.length - 1 ? 0 : '10px',
            }}
          >
            <Text
              style={{
                margin: '0 0 4px',
                fontFamily: EMAIL_FONT_STACK,
                fontSize: '13px',
                lineHeight: '17.5px',
                fontWeight: 700,
                color: EMAIL_PALETTE.inkPrimary,
              }}
            >
              {step.title}
            </Text>
            <Text
              style={{
                margin: 0,
                fontFamily: EMAIL_FONT_STACK,
                fontSize: '13px',
                lineHeight: '17.5px',
                fontWeight: 400,
                color: EMAIL_PALETTE.inkMuted,
              }}
            >
              {step.description}
            </Text>
          </Section>
        ))}
      </Section>
    </EmailLayout>
  );
}

WelcomeEmail.PreviewProps = {
  name: 'Ada',
  email: 'ada@example.com',
  appUrl: CREWAID_EMAIL_BRAND.websiteUrl,
} satisfies WelcomeEmailProps;

export default WelcomeEmail;
