import { createElement } from 'react';
import { render } from 'react-email';
import { CREWAID_EMAIL_BRAND, formatGreeting } from './brand.js';
import {
  DEFAULT_MAGIC_LINK_EXPIRY_MINUTES,
  MagicLinkEmail,
  type MagicLinkEmailProps,
} from './templates/MagicLinkEmail.js';
import {
  WELCOME_GETTING_STARTED_STEPS,
  WelcomeEmail,
  type WelcomeEmailProps,
} from './templates/WelcomeEmail.js';

export type RenderedEmail = {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
};

export async function renderMagicLinkEmail(props: MagicLinkEmailProps): Promise<RenderedEmail> {
  const expiresInMinutes = props.expiresInMinutes ?? DEFAULT_MAGIC_LINK_EXPIRY_MINUTES;
  const html = await render(createElement(MagicLinkEmail, props));
  const greeting = formatGreeting(props.name, props.email);

  const text = [
    greeting,
    '',
    `A one-time sign-in link was requested for ${props.email}. Open the link below in the same browser where you started signing in to continue in Crewaid:`,
    '',
    props.url,
    '',
    `This link expires in ${expiresInMinutes} minutes and can only be used once.`,
    `If you didn't ask to sign in, you can ignore this email — nothing has happened to your account, or reach out to ${CREWAID_EMAIL_BRAND.supportEmail}.`,
    '',
    `${CREWAID_EMAIL_BRAND.name} — ${CREWAID_EMAIL_BRAND.websiteUrl}`,
  ].join('\n');

  return {
    subject: 'Your Crewaid sign-in link',
    html,
    text,
  };
}

export async function renderWelcomeEmail(props: WelcomeEmailProps = {}): Promise<RenderedEmail> {
  const html = await render(createElement(WelcomeEmail, props));
  const greeting = formatGreeting(props.name, props.email);
  const resolvedAppUrl = props.appUrl?.trim() || CREWAID_EMAIL_BRAND.websiteUrl;

  const text = [
    greeting,
    '',
    'Welcome to Crewaid! Your desktop workspace is where AI bots browse, run skills, collaborate, track work, and stream their screens live.',
    '',
    `Open Crewaid: ${resolvedAppUrl}`,
    '',
    'Getting started:',
    ...WELCOME_GETTING_STARTED_STEPS.map((step) => `- ${step.title}: ${step.description}`),
    '',
    `Questions, ideas, or stuck on setup? Write to ${CREWAID_EMAIL_BRAND.supportEmail} anytime.`,
    '',
    `${CREWAID_EMAIL_BRAND.name} — ${CREWAID_EMAIL_BRAND.websiteUrl}`,
  ].join('\n');

  return {
    subject: 'Welcome to Crewaid',
    html,
    text,
  };
}
