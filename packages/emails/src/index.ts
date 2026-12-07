export { CREWAID_EMAIL_BRAND, EMAIL_FONT_STACK, EMAIL_PALETTE, formatGreeting } from './brand.js';
export { EmailLayout, type EmailLayoutProps } from './components/EmailLayout.js';
export {
  DEFAULT_MAGIC_LINK_EXPIRY_MINUTES,
  MagicLinkEmail,
  type MagicLinkEmailProps,
} from './templates/MagicLinkEmail.js';
export {
  WELCOME_GETTING_STARTED_STEPS,
  WelcomeEmail,
  type WelcomeEmailProps,
} from './templates/WelcomeEmail.js';
export { renderMagicLinkEmail, renderWelcomeEmail, type RenderedEmail } from './render.js';
