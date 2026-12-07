# Auth Email Templates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create the reusable `@crewaid/emails` package (`react-email` + Tailwind) with Crewaid's branded `MagicLinkEmail` and `WelcomeEmail` templates, and wire both into `apps/orchestrator` for Cloud sign-in and sign-up.

**Architecture:** A new workspace package `packages/emails` (`@crewaid/emails`) owns the shared 560px monochrome banded `EmailLayout`, the `MagicLinkEmail` and `WelcomeEmail` JSX components, and async `render*` functions returning `{ subject, html, text }` so `apps/orchestrator` stays JSX-free. Inside `apps/orchestrator`, a new `src/email/mailer.ts` provides a single lazy Resend transport (`EMAIL_FROM` falling back to `MAGIC_LINK_FROM`) used by `src/auth/magic-link-email.ts` and `src/email/welcome-email.ts`, with Welcome hooked into Better Auth's `databaseHooks.user.create.after` for `edition === 'cloud'` only.

**Tech Stack:** TypeScript 5.9, React 19.2.8, React Email 6.11.19 (`pixelBasedPreset` + `render`), Resend 6.28.1, Better Auth 1.7.26, Vitest 4.1.11, pnpm workspaces / Turborepo.

**Spec:** `docs/superpowers/specs/2026-12-07-auth-email-templates-design.md`

## Global Constraints

- Exact dependency pins everywhere — zero `^` or `~` ranges (`node scripts/check-pins.mjs`). Workspace React pins: `react: "19.2.8"`, `react-dom: "19.2.8"`, `@types/react: "19.2.18"`, `@types/react-dom: "19.2.5"`.
- Strict TypeScript (`tsconfig.base.json`): `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- `packages/shared` remains zero runtime dependencies other than `zod` (do not touch `packages/shared`).
- Open-core boundary (D-238): all code lives in core (`packages/emails`, `apps/orchestrator/src/email`, `apps/orchestrator/src/auth`), gated by `edition === 'cloud'`; core must lint, build, and test with `ee/` deleted.
- Never log a magic-link URL or token on any path; never fail orchestrator boot when `RESEND_API_KEY` is unset; never fail user creation when Welcome email delivery fails.
- Externally hosted brand facts: app mark `https://crewaid.io/brand/crewaid-app-icon.png`, contact `team@crewaid.io`, website `https://crewaid.io`, privacy `https://crewaid.io/privacy`, terms `https://crewaid.io/terms`. No inline `data:` image URIs, inline `<svg>`, or `<script>` tags in emails.
- Every `process.env` read in `apps/orchestrator/src/` must be registered in `ENVIRONMENT_VARIABLES` (`apps/orchestrator/src/config/environment.ts`), `turbo.json` (`globalEnv`), and `infra/compose/.env.example`.

## Review Focus

- **Magic-link URLs with query separators (`&`, `=`, `%`) and HTML-sensitive characters (`"`, `<`, `>`):** Must render properly escaped inside HTML `href` and fallback URL box while remaining intact and unescaped in plain text (pinned in Task 1).
- **Whitespace-only or email-matching user names (`"   "`, `"Alex@Example.com"` when email is `"alex@example.com"`):** Must greet `"Hello,"` instead of `"Hello,    "` or echoing the email address (pinned in Tasks 1 & 2).
- **Whitespace-only `EMAIL_FROM` alongside a valid `MAGIC_LINK_FROM` (and vice-versa):** `EMAIL_FROM="   "` must fall back cleanly to `MAGIC_LINK_FROM`, and whitespace-only env vars must count as unconfigured in `isEmailConfigured()` (pinned in Task 3).
- **Resend failures on magic link vs. welcome:** Magic-link failure must throw an error containing Resend's message and never containing the link/token; Welcome failure must log a warning and resolve without throwing (pinned in Task 3).
- **Existing auth integration tests (`setMagicLinkSender`) and self-hosted isolation:** Installing a fake `MagicLinkSender` must prevent `sendWelcomeEmail` from making real Resend HTTP calls during user creation, and `CREWAID_EDITION=selfhosted` must never send Welcome even when `RESEND_API_KEY` and `EMAIL_FROM` are set (pinned in Tasks 3 & 4).

---

### Task 1: Scaffold `@crewaid/emails` Package with `EmailLayout` and `MagicLinkEmail`

**Files:**
- Create: `packages/emails/package.json`
- Create: `packages/emails/tsconfig.json`
- Create: `packages/emails/tsconfig.build.json`
- Create: `packages/emails/vitest.config.mts`
- Create: `packages/emails/src/brand.ts`
- Create: `packages/emails/src/components/EmailLayout.tsx`
- Create: `packages/emails/src/templates/MagicLinkEmail.tsx`
- Create: `packages/emails/src/render.ts`
- Create: `packages/emails/src/index.ts`
- Test: `packages/emails/src/render.test.ts`

**Interfaces:**
- Consumes: `react@19.2.8`, `react-dom@19.2.8`, `react-email@6.11.19`
- Produces:
  - `CREWAID_EMAIL_BRAND`: `{ name: 'Crewaid', appIconUrl: 'https://crewaid.io/brand/crewaid-app-icon.png', supportEmail: 'team@crewaid.io', websiteUrl: 'https://crewaid.io', privacyUrl: 'https://crewaid.io/privacy', termsUrl: 'https://crewaid.io/terms', copyrightYear: 2026 }`
  - `type RenderedEmail = { readonly subject: string; readonly html: string; readonly text: string }`
  - `type MagicLinkEmailProps = { readonly url: string; readonly email: string; readonly name?: string | undefined; readonly expiresInMinutes?: number | undefined }`
  - `EmailLayout(props: EmailLayoutProps): ReactElement`
  - `MagicLinkEmail(props: MagicLinkEmailProps): ReactElement`
  - `renderMagicLinkEmail(props: MagicLinkEmailProps): Promise<RenderedEmail>`
  - `formatGreeting(name?: string, email?: string): string`

- [ ] **Step 1: Scaffold package manifests and install dependencies**

Create `packages/emails/package.json` (`name: "@crewaid/emails"`, `private: true`, `type: "module"`, `license: "AGPL-3.0-only"`, `exports: { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } }`, scripts `build: "tsc -b tsconfig.build.json"`, `typecheck: "tsc -p tsconfig.json"`, `lint: "eslint src"`, `test: "vitest run"`, `dev: "email dev --dir src/templates"`). Pin exact versions:
- `dependencies`: `"react": "19.2.8"`, `"react-dom": "19.2.8"`, `"react-email": "6.11.19"`
- `devDependencies`: `"@types/react": "19.2.18"`, `"@types/react-dom": "19.2.5"`, `"typescript": "5.9.3"`, `"vitest": "4.1.11"`

Create `packages/emails/tsconfig.json` and `packages/emails/tsconfig.build.json` matching `packages/brand/tsconfig*.json` (`jsx: "react-jsx"`, `include: ["src/**/*.ts", "src/**/*.tsx"]`, `tsconfig.build.json` excluding `src/**/*.test.ts`), and `packages/emails/vitest.config.mts` matching `packages/screen-stream/vitest.config.mts`.

Run: `pnpm install && node scripts/check-pins.mjs`
Expected: `pnpm install` updates lockfile cleanly; `check-pins.mjs` prints `✓ M0-07: all ... load-bearing pins exact; no ranges found.`

- [ ] **Step 2: Write the failing tests for `MagicLinkEmail` rendering**

Create `packages/emails/src/render.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { CREWAID_EMAIL_BRAND, renderMagicLinkEmail } from './index.js';

describe('renderMagicLinkEmail', () => {
  const sampleUrl =
    'https://api.crewaid.io/api/v1/auth/magic-link/verify?token=abc123&callbackURL=https%3A%2F%2Fapi.crewaid.io%2Fcb';

  it('renders branded HTML and plain text with the sign-in link and 5-minute expiry', async () => {
    const rendered = await renderMagicLinkEmail({
      url: sampleUrl,
      email: 'alex@example.com',
      name: 'Alex',
    });

    expect(rendered.subject).toBe('Your Crewaid sign-in link');
    expect(rendered.html).toContain('Hello, Alex');
    expect(rendered.html).toContain('Sign in to Crewaid');
    expect(rendered.html).toContain('alex@example.com');
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.appIconUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.supportEmail);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.privacyUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.termsUrl);
    expect(rendered.html).toContain('expires in 5 minutes');
    expect(rendered.html).toContain('Having trouble with the button?');
    expect(rendered.html).toContain('&amp;callbackURL=');
    expect(rendered.html).not.toMatch(/<script\b/i);
    expect(rendered.html).not.toMatch(/<svg\b/i);
    expect(rendered.html).not.toContain('data:image/');

    expect(rendered.text).toContain('Hello, Alex');
    expect(rendered.text).toContain(sampleUrl);
    expect(rendered.text).toContain('5 minutes');
    expect(rendered.text).toContain(CREWAID_EMAIL_BRAND.supportEmail);
  });

  it('falls back to "Hello," when name is missing, blank, or matches the email address', async () => {
    for (const name of [undefined, '', '   ', 'Alex@Example.com']) {
      const rendered = await renderMagicLinkEmail({
        url: sampleUrl,
        email: 'alex@example.com',
        name,
      });
      expect(rendered.html).toContain('Hello,');
      expect(rendered.html).not.toContain('Hello, Alex@Example.com');
      expect(rendered.text.startsWith('Hello,\n')).toBe(true);
    }
  });

  it('safely escapes HTML-sensitive characters in the URL while preserving them in plain text', async () => {
    const trickyUrl = 'https://api.crewaid.io/verify?t=1&x="quote"<tag>';
    const rendered = await renderMagicLinkEmail({
      url: trickyUrl,
      email: 'alex@example.com',
    });
    expect(rendered.html).not.toContain('<tag>');
    expect(rendered.html).toContain('&quot;quote&quot;&lt;tag&gt;');
    expect(rendered.text).toContain(trickyUrl);
  });

  it('respects a custom expiresInMinutes value in both HTML and plain text', async () => {
    const rendered = await renderMagicLinkEmail({
      url: sampleUrl,
      email: 'alex@example.com',
      expiresInMinutes: 10,
    });
    expect(rendered.html).toContain('expires in 10 minutes');
    expect(rendered.text).toContain('10 minutes');
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @crewaid/emails test`
Expected: FAIL because `./index.js` does not exist yet.

- [ ] **Step 4: Implement `brand.ts`, `EmailLayout.tsx`, `MagicLinkEmail.tsx`, `render.ts`, and `index.ts`**

1. `packages/emails/src/brand.ts`:
   - Export `CREWAID_EMAIL_BRAND` constants (app icon URL, support email, website, privacy, terms, year `2026`).
   - Export `EMAIL_PALETTE` matching the spec tokens (`canvas: '#ffffff'`, `warmHero: '#faf9fa'`, `black: '#000000'`, `inkPrimary: '#050505'`, `inkMuted: '#626262'`, `inkOnBlack: '#ffffff'`, `inkSecurityMuted: '#999999'`, `inkSectionLabel: '#888888'`, `inkLink: '#939393'`, `borderLight: '#eeeeee'`).
   - Export `formatGreeting(name?: string, email?: string): string` — trims `name`, returns `'Hello,'` if empty or case-insensitively equal to trimmed `email`, otherwise `'Hello, ' + trimmedName`.

2. `packages/emails/src/components/EmailLayout.tsx`:
   - Export `EmailLayout({ preview, children }: EmailLayoutProps)` using `react-email` (`Html`, `Head`, `Font`, `Preview`, `Tailwind`, `Body`, `Container`, `Section`, `Row`, `Column`, `Img`, `Link`, `Text`, `pixelBasedPreset`).
   - Load `Arimo` (weights 400 and 700) via `<Font>` with `fallbackFontFamily="Arial"` and `fontFamily` stack `'Arimo', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`.
   - Exact 560px container (`maxWidth: '560px'`, top corners `5px` radius, `overflow: 'hidden'`, `#ffffff` canvas):
     - **Band 1 (Header)**: `#000000` background, `padding: '11px 17px'`, table row with `32×32` `<Img src={CREWAID_EMAIL_BRAND.appIconUrl} width={32} height={32} alt="Crewaid" />` (`borderRadius: '7px'`) + `Crewaid` wordmark (`26px`, line-height `26px`, bold, `-1px` letter-spacing, `#ffffff`, `10px` left spacing).
     - **Children slot**.
     - **Band 5 (Footer)**: `#000000` background, `padding: '88px 45px 20px'`, two-column `<Row>` with left `© 2026 Crewaid • crewaid.io` (`14px / 18px`, bold, `-0.3px` tracking, `#ffffff`) and right `Privacy` + `Terms of Service` links (`11px / 14px`, `#ffffff`, `12px` spacing).

3. `packages/emails/src/templates/MagicLinkEmail.tsx`:
   - Export `MagicLinkEmail` (and default export with `.PreviewProps` for `email dev`).
   - Implements Bands 2, 3, and 4 from the spec verbatim:
     - **Band 2 (`#faf9fa`, `padding: '48px 40px 64px'`)**: greeting (`13px / 17.5px`, `#050505`), `<h1>` `"Sign in to Crewaid"` (`32px / 35px`, bold, `-0.7px` tracking, `#050505`), body copy mentioning `<strong>{email}</strong>` (`13px / 17.5px`, `#626262`), and `#000000` pill `<Button href={url}>Sign in to Crewaid</Button>` (`12px / 16px`, `padding: '15px 20px'`, `borderRadius: '25px'`, `#ffffff`).
     - **Band 3 (`#000000`, `padding: '24px 45px'`, centered)**: `"This link expires in {expiresInMinutes} minutes and can only be used once."` (`13px / 16px`, `#ffffff`) + security note (`11px / 15px`, `#999999`) with underlined `#ffffff` `mailto:team@crewaid.io`. No `<svg>`.
     - **Band 4 (`#ffffff`, `padding: '50px 48px 56px'`)**: `"Having trouble with the button?"` (`13px / 17px`, bold, `#888888`), `"Copy this link and paste it into your browser:"` (`13px / 17.5px`, `#050505`), bordered box (`1px solid #eeeeee`, `5px` radius, `padding: '12px 14px'`) containing `url` (`13px / 16px`, `#939393`, `wordBreak: 'break-all'`). No `<button>` / `<script>`.

4. `packages/emails/src/render.ts`:
   - Export `type RenderedEmail = { readonly subject: string; readonly html: string; readonly text: string }`.
   - Export `renderMagicLinkEmail(props: MagicLinkEmailProps): Promise<RenderedEmail>` calling `render(<MagicLinkEmail {...props} />)` from `react-email` and building the matching plain-text string (greeting, message, raw `url` on its own line, expiry line, ignore/contact notice, footer URL).

5. `packages/emails/src/index.ts`:
   - Re-export `CREWAID_EMAIL_BRAND`, `EMAIL_PALETTE`, `formatGreeting`, `EmailLayout`, `MagicLinkEmail`, `renderMagicLinkEmail`, and their types.

- [ ] **Step 5: Run tests, typecheck, lint, and build on `@crewaid/emails`**

Run: `pnpm --filter @crewaid/emails test && pnpm --filter @crewaid/emails typecheck && pnpm --filter @crewaid/emails lint && pnpm --filter @crewaid/emails build`
Expected: All tests PASS, zero type errors, zero lint errors, `dist/` built cleanly.

- [ ] **Step 6: Commit**

```bash
git add pnpm-lock.yaml packages/emails
git commit -m "feat(emails): scaffold @crewaid/emails with EmailLayout and MagicLinkEmail"
```

---

### Task 2: Add `WelcomeEmail` Template and Renderer to `@crewaid/emails`

**Files:**
- Create: `packages/emails/src/templates/WelcomeEmail.tsx`
- Modify: `packages/emails/src/render.ts`
- Modify: `packages/emails/src/index.ts`
- Test: `packages/emails/src/render.test.ts`

**Interfaces:**
- Consumes: `EmailLayout`, `CREWAID_EMAIL_BRAND`, `EMAIL_PALETTE`, `formatGreeting`, `RenderedEmail` from Task 1
- Produces:
  - `type WelcomeEmailProps = { readonly name?: string | undefined; readonly email?: string | undefined; readonly appUrl?: string | undefined }`
  - `WelcomeEmail(props: WelcomeEmailProps): ReactElement`
  - `renderWelcomeEmail(props?: WelcomeEmailProps): Promise<RenderedEmail>`

- [ ] **Step 1: Add failing tests for `renderWelcomeEmail` in `packages/emails/src/render.test.ts`**

Append to `packages/emails/src/render.test.ts`:

```ts
import { renderWelcomeEmail } from './index.js';

describe('renderWelcomeEmail', () => {
  it('renders branded HTML and plain text with greeting, CTA, and 3 getting-started steps', async () => {
    const rendered = await renderWelcomeEmail({
      name: 'Ada',
      email: 'ada@example.com',
    });

    expect(rendered.subject).toBe('Welcome to Crewaid');
    expect(rendered.html).toContain('Hello, Ada');
    expect(rendered.html).toContain('Welcome to Crewaid');
    expect(rendered.html).toContain('Open Crewaid');
    expect(rendered.html).toContain(`href="${CREWAID_EMAIL_BRAND.websiteUrl}"`);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.appIconUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.supportEmail);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.privacyUrl);
    expect(rendered.html).toContain(CREWAID_EMAIL_BRAND.termsUrl);
    expect(rendered.html).toContain('Pick a template or build your own');
    expect(rendered.html).toContain('Connect your tools');
    expect(rendered.html).toContain('Watch and steer live');
    expect(rendered.html).not.toMatch(/<script\b/i);
    expect(rendered.html).not.toMatch(/<svg\b/i);
    expect(rendered.html).not.toContain('data:image/');

    expect(rendered.text).toContain('Hello, Ada');
    expect(rendered.text).toContain(CREWAID_EMAIL_BRAND.websiteUrl);
    expect(rendered.text).toContain(CREWAID_EMAIL_BRAND.supportEmail);
    expect(rendered.text).toContain('Pick a template or build your own');
  });

  it('falls back to "Hello," when name is omitted, blank, or matches email', async () => {
    for (const props of [
      undefined,
      { email: 'ada@example.com' },
      { name: '   ', email: 'ada@example.com' },
      { name: 'ADA@EXAMPLE.COM', email: 'ada@example.com' },
    ]) {
      const rendered = await renderWelcomeEmail(props);
      expect(rendered.html).toContain('Hello,');
      expect(rendered.html).not.toContain('ADA@EXAMPLE.COM');
      expect(rendered.text.startsWith('Hello,\n')).toBe(true);
    }
  });

  it('uses custom appUrl when provided', async () => {
    const rendered = await renderWelcomeEmail({ appUrl: 'https://crewaid.io/start' });
    expect(rendered.html).toContain('href="https://crewaid.io/start"');
    expect(rendered.text).toContain('https://crewaid.io/start');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/emails test`
Expected: FAIL (`renderWelcomeEmail` not exported).

- [ ] **Step 3: Implement `WelcomeEmail.tsx`, add `renderWelcomeEmail` in `render.ts`, and export in `index.ts`**

1. `packages/emails/src/templates/WelcomeEmail.tsx`:
   - Export `WelcomeEmail` (and default export with `.PreviewProps` for `email dev`).
   - Wraps Bands 2, 3, and 4 inside `<EmailLayout preview="Your Crewaid account is ready — meet your crew.">`:
     - **Band 2 (`#faf9fa`, `padding: '48px 40px 64px'`)**: `formatGreeting(name, email)`, `<h1>` `"Welcome to Crewaid"`, copy `"Your Crewaid account is ready. Your desktop workspace is where AI bots browse, run skills, collaborate, track work, and stream their screens live."`, pill `<Button href={resolvedAppUrl}>Open Crewaid</Button>` (default `CREWAID_EMAIL_BRAND.websiteUrl`).
     - **Band 3 (`#000000`, `padding: '24px 45px'`, centered)**: `"Everything runs in your Crewaid desktop app."` (`13px / 16px`, `#ffffff`) + `"Questions, ideas, or stuck on setup? Write to team@crewaid.io anytime."` (`11px / 15px`, `#999999`, `mailto:team@crewaid.io` underlined `#ffffff`).
     - **Band 4 (`#ffffff`, `padding: '50px 48px 56px'`)**: `"Getting started"` (`13px / 17px`, bold, `#888888`), `"Three quick ways to put your first bot to work:"` (`13px / 17.5px`, `#050505`), and the three bordered rows (`1px solid #eeeeee`, `5px` radius, `padding: '12px 14px'`, `marginBottom: '10px'`):
       1. **Pick a template or build your own** — Start with a ready-made bot or create a custom crew member from scratch.
       2. **Connect your tools** — Link the apps and accounts your bots need to handle real tasks.
       3. **Watch and steer live** — Follow each bot's screen in real time and jump in whenever you want.
2. `packages/emails/src/render.ts`:
   - Export `renderWelcomeEmail(props: WelcomeEmailProps = {}): Promise<RenderedEmail>` returning `{ subject: 'Welcome to Crewaid', html, text }`.
3. `packages/emails/src/index.ts`:
   - Export `WelcomeEmail`, `renderWelcomeEmail`, and `type WelcomeEmailProps`.

- [ ] **Step 4: Run tests, typecheck, lint, and build on `@crewaid/emails`**

Run: `pnpm --filter @crewaid/emails test && pnpm --filter @crewaid/emails typecheck && pnpm --filter @crewaid/emails lint && pnpm --filter @crewaid/emails build`
Expected: All tests PASS, zero type/lint errors.

- [ ] **Step 5: Commit**

```bash
git add packages/emails/src
git commit -m "feat(emails): add WelcomeEmail template and renderer"
```

---

### Task 3: Orchestrator Mail Transport, Env Wiring, and Templated Magic-Link & Welcome Senders

**Files:**
- Modify: `apps/orchestrator/package.json` (add `"@crewaid/emails": "workspace:*"`)
- Modify: `apps/orchestrator/tsconfig.json` (add `{ "path": "../../packages/emails/tsconfig.build.json" }` to `references`)
- Modify: `apps/orchestrator/src/config/environment.ts:70-78` (add `'EMAIL_FROM'`)
- Modify: `turbo.json:85-92` (add `"EMAIL_FROM"` to `globalEnv`)
- Modify: `infra/compose/.env.example:210-216` (document `EMAIL_FROM` alongside `MAGIC_LINK_FROM`)
- Modify: `infra/dokploy/Dockerfile:12-27` (add `COPY packages/emails/package.json packages/emails/package.json`)
- Create: `apps/orchestrator/src/email/mailer.ts`
- Create: `apps/orchestrator/src/email/welcome-email.ts`
- Modify: `apps/orchestrator/src/auth/magic-link-email.ts`
- Test: `apps/orchestrator/test/email-delivery.test.ts`

**Interfaces:**
- Consumes: `renderMagicLinkEmail`, `renderWelcomeEmail` from `@crewaid/emails`
- Produces:
  - `apps/orchestrator/src/email/mailer.ts`:
    - `type OutgoingEmail = { readonly to: string; readonly subject: string; readonly html: string; readonly text: string }`
    - `type EmailTransport = { readonly send: (message: OutgoingEmail) => Promise<void> }`
    - `resolveEmailFrom(env?: Readonly<Record<string, string | undefined>>): string | undefined`
    - `isEmailConfigured(env?: Readonly<Record<string, string | undefined>>): boolean`
    - `setEmailTransport(transport: EmailTransport | undefined): void`
    - `hasCustomEmailTransport(): boolean`
    - `sendEmail(message: OutgoingEmail): Promise<void>`
  - `apps/orchestrator/src/auth/magic-link-email.ts`:
    - `MagicLinkEmail`, `MagicLinkSender`, `setMagicLinkSender`, `hasMagicLinkSenderOverride(): boolean`, `sendMagicLinkEmail`
  - `apps/orchestrator/src/email/welcome-email.ts`:
    - `type WelcomeEmailRecipient = { readonly email: string; readonly name?: string | null | undefined }`
    - `sendWelcomeEmail(recipient: WelcomeEmailRecipient): Promise<void>`

- [ ] **Step 1: Wire `@crewaid/emails` into workspace build, Docker, and env configuration**

1. Add `"@crewaid/emails": "workspace:*"` to `apps/orchestrator/package.json` dependencies and `{ "path": "../../packages/emails/tsconfig.build.json" }` to `apps/orchestrator/tsconfig.json` `references`.
2. Add `'EMAIL_FROM'` right after `'RESEND_API_KEY'` in `apps/orchestrator/src/config/environment.ts` (`ENVIRONMENT_VARIABLES`), `"EMAIL_FROM"` in `turbo.json` (`globalEnv`), and document `# EMAIL_FROM=Crewaid <noreply@example.com>` (explaining it overrides `MAGIC_LINK_FROM` as the default sender for all transactional emails) in `infra/compose/.env.example`.
3. Add `COPY packages/emails/package.json packages/emails/package.json` to `infra/dokploy/Dockerfile` in alphabetical order alongside the other `packages/*/package.json` lines.
4. Run `pnpm install` to link `@crewaid/emails` into `apps/orchestrator`.

- [ ] **Step 2: Write the failing unit tests in `apps/orchestrator/test/email-delivery.test.ts`**

Create `apps/orchestrator/test/email-delivery.test.ts` testing:
1. `resolveEmailFrom` & `isEmailConfigured`:
   - Prefers `EMAIL_FROM` over `MAGIC_LINK_FROM`; falls back to `MAGIC_LINK_FROM` when `EMAIL_FROM` is unset or whitespace-only (`"   "`); returns `false` when `RESEND_API_KEY` or both `*_FROM` vars are empty/whitespace.
2. `sendMagicLinkEmail`:
   - Renders `MagicLinkEmail` via `@crewaid/emails` and delivers `{ to, subject: 'Your Crewaid sign-in link', html, text }` through `setEmailTransport`.
   - When the transport rejects with an error, rethrows `magic link delivery failed: <message>` and NEVER includes the magic-link URL or token in the thrown error.
   - `setMagicLinkSender` override intercepts magic-link sends (preserving existing integration test seam).
3. `sendWelcomeEmail`:
   - Renders `WelcomeEmail` via `@crewaid/emails` and delivers `{ to, subject: 'Welcome to Crewaid', html, text }` through `setEmailTransport`.
   - When mail is unconfigured (`RESEND_API_KEY` unset) and no `EmailTransport` override is installed, resolves silently without throwing.
   - When `setMagicLinkSender` is active and no explicit `EmailTransport` is installed, suppresses Welcome delivery so existing auth integration tests never hit Resend over the network.
   - When the transport throws, logs a warning and resolves without throwing (never breaks sign-up).

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/email-delivery.test.ts`
Expected: FAIL (`mailer.js` / `welcome-email.js` not found).

- [ ] **Step 4: Implement `mailer.ts`, `magic-link-email.ts`, and `welcome-email.ts`**

1. `apps/orchestrator/src/email/mailer.ts`:
   - `resolveEmailFrom(env = process.env)`: returns trimmed `EMAIL_FROM` if non-empty, else trimmed `MAGIC_LINK_FROM` if non-empty, else `undefined`.
   - `isEmailConfigured(env = process.env)`: returns `(env['RESEND_API_KEY'] ?? '').trim() !== '' && resolveEmailFrom(env) !== undefined`.
   - Lazy `resendTransport()` built on first send using `Resend` + `resolveEmailFrom()`, throwing `email delivery failed: ${error.message}` when Resend returns `{ error }`.
   - `setEmailTransport(transport | undefined)` sets/clears the explicit override (separately from the lazily cached Resend transport so `setEmailTransport(undefined)` cleanly resets both).
   - `hasCustomEmailTransport()`: returns `override !== undefined`.
   - `sendEmail(message)`: sends via override if set, else lazy Resend transport.

2. `apps/orchestrator/src/auth/magic-link-email.ts`:
   - Keep `MagicLinkEmail` (`{ email, url, name?: string | undefined }`), `MagicLinkSender`, `setMagicLinkSender`, and export `hasMagicLinkSenderOverride()`.
   - In `sendMagicLinkEmail(message)`: if a `MagicLinkSender` override is installed, call it directly (preserving existing test behavior); otherwise render via `renderMagicLinkEmail(message)` and deliver through `sendEmail(...)`, catching errors and throwing `new Error(\`magic link delivery failed: ${reason}\`)` — never interpolating `message.url`.

3. `apps/orchestrator/src/email/welcome-email.ts`:
   - Export `sendWelcomeEmail({ email, name })`:
     - If `!hasCustomEmailTransport()` and (`hasMagicLinkSenderOverride()` || `!isEmailConfigured()`), return immediately.
     - Inside `try/catch`: render via `renderWelcomeEmail({ email, name: name ?? undefined })` and call `await sendEmail({ to: email, ...rendered })`.
     - On error: `logger.warn(...)` (never throwing).

- [ ] **Step 5: Run orchestrator email and environment schema tests**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/email-delivery.test.ts test/environment-schema.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/orchestrator/package.json apps/orchestrator/tsconfig.json apps/orchestrator/src/config/environment.ts apps/orchestrator/src/email apps/orchestrator/src/auth/magic-link-email.ts apps/orchestrator/test/email-delivery.test.ts turbo.json infra/compose/.env.example infra/dokploy/Dockerfile pnpm-lock.yaml
git commit -m "feat(orchestrator): add Resend mailer and templated magic-link/welcome senders"
```

---

### Task 4: Wire Welcome Email into Better Auth Cloud Sign-Up & Final Verification

**Files:**
- Modify: `apps/orchestrator/src/auth/better-auth.ts:18,175-185,380-416`
- Test: `apps/orchestrator/test/welcome-email-hook.test.ts`

**Interfaces:**
- Consumes: `isEmailConfigured`, `setEmailTransport` from `src/email/mailer.js`; `sendWelcomeEmail` from `src/email/welcome-email.js`
- Produces: `createAuth(edition)` sends `WelcomeEmail` via `databaseHooks.user.create.after` on `cloud` only, and uses `isEmailConfigured()` in `signInMethods(edition)` so `EMAIL_FROM` enables magic-link sign-in just like `MAGIC_LINK_FROM`.

- [ ] **Step 1: Write the failing test in `apps/orchestrator/test/welcome-email-hook.test.ts`**

Create `apps/orchestrator/test/welcome-email-hook.test.ts` verifying:
1. `createAuth('cloud', [])` defines `databaseHooks.user.create.after` and invoking it delivers a `Welcome to Crewaid` email via `setEmailTransport` with the user's `email` and `name`.
2. If the email transport throws inside `databaseHooks.user.create.after`, the hook resolves without throwing (never fails sign-up).
3. `createAuth('selfhosted', [])` does NOT send a Welcome email even when `RESEND_API_KEY` and `EMAIL_FROM` are set in `process.env` and a recording `EmailTransport` is installed.
4. `createAuth('cloud', [])` enables magic-link sign-in when `RESEND_API_KEY` + `EMAIL_FROM` are set (even when `MAGIC_LINK_FROM` is unset).

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/welcome-email-hook.test.ts`
Expected: FAIL (`databaseHooks` missing / `EMAIL_FROM` not enabling magic link).

- [ ] **Step 3: Update `apps/orchestrator/src/auth/better-auth.ts`**

1. Import `isEmailConfigured` from `../email/mailer.js` and `sendWelcomeEmail` from `../email/welcome-email.js`.
2. In `signInMethods(edition)`, replace the inline `RESEND_API_KEY` + `MAGIC_LINK_FROM` check with `const magicLink = isEmailConfigured();`.
3. In `createAuth(edition)`, add `databaseHooks` (only when `edition === 'cloud'`):
   ```ts
   ...(edition === 'cloud'
     ? {
         databaseHooks: {
           user: {
             create: {
               after: async (user) => {
                 await sendWelcomeEmail({ email: user.email, name: user.name });
               },
             },
           },
         },
       }
     : {}),
   ```

- [ ] **Step 4: Run auth and email tests**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/welcome-email-hook.test.ts test/email-delivery.test.ts test/environment-schema.test.ts test/desktop-sign-in-page.test.ts test/desktop-sign-in.integration.test.ts test/signin-lifecycle.integration.test.ts test/selfhosted-sign-in.integration.test.ts`
Expected: PASS (DB-backed integration tests pass when `DATABASE_URL` is set, or skip cleanly if Postgres is not running; all unit suites PASS).

- [ ] **Step 5: Visual inspection of rendered emails**

Render both `MagicLinkEmail` and `WelcomeEmail` to standalone HTML files in scratch, open them in a headless browser (or screenshot via Playwright already in workspace) at desktop (680px) and mobile (375px) viewports, and inspect the screenshots to confirm the monochrome bands, 32×32 app icon, pill CTA, typography, alignment, and spacing match the spec cleanly.

- [ ] **Step 6: Run full workspace verification gates**

Run:
```bash
node scripts/check-pins.mjs
pnpm lint
pnpm typecheck
pnpm --filter @crewaid/emails test
pnpm --filter @crewaid/orchestrator test
pnpm build
node tools/guard-probes/run-probes.mjs
```
Expected: Every command exits 0 with zero errors.

- [ ] **Step 7: Commit**

```bash
git add apps/orchestrator/src/auth/better-auth.ts apps/orchestrator/test/welcome-email-hook.test.ts
git commit -m "feat(auth): send welcome email on cloud sign-up and support EMAIL_FROM"
```
