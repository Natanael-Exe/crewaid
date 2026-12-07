# Auth Email Templates Design

## Intent & Why

Crewaid Cloud currently sends a single unstyled HTML email for magic-link sign-in (`apps/orchestrator/src/auth/magic-link-email.ts`), rendered as bare `<p>` tags with an unstyled hyperlink and raw token URL. First-time Cloud sign-ups receive no welcome email at all.

This design establishes Crewaid's reusable transactional email foundation (`@crewaid/emails`) and ships the first two **Auth** emails:

1. **Magic-link sign-in** — replaces the bare HTML in `magic-link-email.ts`.
2. **Welcome** — sent once when a new Cloud account is created (via Google, GitHub, or magic link).

Account lifecycle (farewell) and billing/usage emails are explicitly deferred to follow-up PRs, which will drop new templates into the same `@crewaid/emails` package and send through the same orchestrator email transport.

## Goals, Non-Goals, Anti-Goals

### Goals
- Ship a dedicated `@crewaid/emails` workspace package built on `react-email` + Tailwind (`pixelBasedPreset`) that compiles cleanly into ESM JavaScript and TypeScript declarations for `@crewaid/orchestrator`.
- Establish a shared, inbox-safe `EmailLayout` carrying Crewaid's visual system so all future email templates share one header, palette, typography, and footer.
- Deliver both rendered HTML and plain-text fallbacks via Resend for every email.
- Wire Welcome email delivery into Cloud user creation without ever blocking or failing sign-up when email delivery is unconfigured or transiently unavailable.
- Preserve backwards compatibility with existing `MAGIC_LINK_FROM` / `RESEND_API_KEY` env vars and existing `setMagicLinkSender` test seams.

### Non-Goals
- Account deletion confirmation flow or farewell email (deferred to a separate PR; account deletion remains immediate in-app).
- Billing, subscription, or 80%/100% usage-alert emails (deferred to a separate PR).
- Self-hosted email delivery (`CREWAID_EDITION=selfhosted` remains email-free and ignores Resend config).
- Multi-language email localization (English only for now).
- Marketing newsletters or "What's New" promo blocks inside transactional auth emails.

### Anti-Goals
- Never log a magic-link URL or token on any path (success or failure).
- Never block or crash orchestrator boot when `RESEND_API_KEY` is absent (an OAuth-only Cloud install and all self-hosted installs must still boot cleanly).
- Never break sign-up if Resend is down or rate-limited when sending the Welcome email.
- Never violate `packages/shared`'s zero-runtime-dependency rule (M0-04) or the AGPL/`ee/` open-core boundary (D-238).
- Never rely on inline `data:` image URIs, inline `<svg>`, or `<script>` tags inside emails (Gmail and Outlook strip them).

## Constraints

- **Exact dependency pins (`scripts/check-pins.mjs`)**: No `^` or `~` ranges anywhere in `packages/emails/package.json` or `apps/orchestrator/package.json`. Match the workspace React version (`react: "19.2.8"`, `react-dom: "19.2.8"`, `@types/react: "19.2.18"`).
- **Strict TypeScript (`tsconfig.base.json`)**: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- **Project references & CI lint order**: CI runs `turbo lint` before `turbo build`. `apps/orchestrator/tsconfig.json` must list `../../packages/emails/tsconfig.build.json` under `references` so type-aware ESLint resolves `@crewaid/emails` from source without a prebuilt `dist/`.
- **Docker build (`infra/dokploy/Dockerfile`)**: Must add `COPY packages/emails/package.json packages/emails/package.json` before `pnpm install --frozen-lockfile`.
- **Environment variable registration**: Adding `EMAIL_FROM` requires registering it in `apps/orchestrator/src/config/environment.ts` (`ENVIRONMENT_VARIABLES`), `turbo.json` (`globalEnv`), and `infra/compose/.env.example`.
- **Externally hosted brand assets & legal links (verified live)**:
  - App icon: `https://crewaid.io/brand/crewaid-app-icon.png` (live `image/png`, hosted externally — no static asset route needed in this repo).
  - Legal links: `https://crewaid.io/privacy` and `https://crewaid.io/terms` (both live 200 OK).
- **Open-core boundary (D-238)**: Both Auth templates and the orchestrator email module live in core (not `ee/`), because `magic-link-email.ts` and `better-auth.ts` are already core code gated by `edition === 'cloud'`. Core must continue to lint, build, and test with `ee/` deleted.
- **No accidental network sends in existing integration tests**: `test/signin-lifecycle.integration.test.ts` and `test/desktop-sign-in.integration.test.ts` stub `RESEND_API_KEY=test-local-delivery` and install a fake sender via `setMagicLinkSender(...)`. Creating a user during those suites must not trigger a real HTTP call to Resend for the Welcome email.

## Approaches Considered

### Approach 1: Dedicated `packages/emails` (`@crewaid/emails`) with `react-email` + Tailwind *(Picked)*
- New workspace package owning JSX templates, shared layout, plain-text helpers, `react-email` preview script, and render unit tests.
- Thin transport/service layer in `apps/orchestrator/src/email/` sending rendered HTML + plain text via Resend.
- **Why picked**: Matches the developer workflow from Kreova 2.0, gives reliable cross-client CSS inlining and local previewing (`email dev`) as Account and Billing/Usage templates are added in follow-up PRs, keeps React/JSX out of `apps/orchestrator`'s NestJS `tsconfig` and ESLint surface, and respects `packages/shared`'s `zod`-only rule.

### Approach 2: Zero-dependency hand-written HTML builders in `apps/orchestrator/src/email/`
- Pure TypeScript template-literal HTML tables (similar to `desktop-sign-in-page.ts`).
- **Trade-off**: Zero new dependencies and no workspace/Dockerfile changes, but hand-maintaining Outlook/Gmail table HTML becomes brittle as more templates land and offers no preview server.

### Approach 3: `react-email` directly inside `apps/orchestrator`
- Enable JSX in `apps/orchestrator/tsconfig.json` and put `.tsx` templates directly under `apps/orchestrator/src/email/`.
- **Trade-off**: Mixes React/JSX types and rules into the NestJS backend package with little benefit over a clean workspace package.

## Design

### 1. Package Structure: `packages/emails` (`@crewaid/emails`)

```
packages/emails/
├── package.json              # exact pins: react 19.2.8, react-dom 19.2.8, react-email, @react-email/render (or react-email's render)
├── tsconfig.json             # extends ../../tsconfig.base.json, jsx: "react-jsx"
├── tsconfig.build.json       # composite: true, outDir: ./dist, rootDir: ./src
├── vitest.config.mts
└── src/
    ├── index.ts              # public exports: templates, render helpers, types, brand constants
    ├── brand.ts              # CREWAID_EMAIL_BRAND (logo URL, support email, website, legal URLs, palette tokens)
    ├── components/
    │   └── EmailLayout.tsx   # shared 560px monochrome banded shell (header + children + footer)
    ├── templates/
    │   ├── MagicLinkEmail.tsx
    │   └── WelcomeEmail.tsx
    └── render.ts             # renderMagicLinkEmail() / renderWelcomeEmail() -> Promise<{ subject, html, text }>
```

**Public contract** exported by `@crewaid/emails`:
- `MagicLinkEmail` (React component, with `PreviewProps` for `email dev`)
- `WelcomeEmail` (React component, with `PreviewProps` for `email dev`)
- `renderMagicLinkEmail(props: MagicLinkEmailProps): Promise<RenderedEmail>`
- `renderWelcomeEmail(props: WelcomeEmailProps): Promise<RenderedEmail>`
- `type RenderedEmail = { readonly subject: string; readonly html: string; readonly text: string }`

Rendering HTML inside `@crewaid/emails` (via `render(...)` from `react-email` / `@react-email/render`) keeps `apps/orchestrator` completely unaware of React element types — the orchestrator simply awaits `renderMagicLinkEmail(...)` and passes `{ from, to, subject, html, text }` to Resend. *(Builder call: prefer pre-rendering to `html` + `text` inside `@crewaid/emails` rather than passing `react:` to Resend so `apps/orchestrator` needs no `@types/react` dependency and tests can assert the exact rendered HTML directly.)*

### 2. Visual System & Templates

All templates share a high-contrast monochrome editorial banded layout (`max-width: 560px`, centered on `#ffffff` canvas, top corners `5px` radius) using `Arimo` (loaded via React Email `<Font>` with fallback `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`):

| Token | Hex | Role |
|---|---|---|
| Canvas | `#ffffff` | Outer body background, secondary white band |
| Warm hero | `#faf9fa` | Primary hero section background |
| Black band | `#000000` | Header, dark accent/security band, primary CTA pill, footer |
| Primary ink | `#050505` | Headings, greetings, emphasized inline text |
| Muted ink | `#626262` | Hero body copy |
| On-black ink | `#ffffff` | Text & links on black bands, CTA label |
| Secondary on-black | `#999999` | Security/support sub-note on black band |
| Section label | `#888888` | Secondary band heading ("Having trouble...", "Getting started") |
| Link box text | `#939393` | Raw fallback URL text |
| Light border | `#eeeeee` | Hairline borders around URL box / step rows |

#### Shared Shell (`EmailLayout`)
- **Band 1 — Black Header (`#000000`)**: `54px` height, `11px 17px` padding. Left-aligned `32×32` app mark (`https://crewaid.io/brand/crewaid-app-icon.png`, `border-radius: 7px`, `alt="Crewaid"`) beside `Crewaid` wordmark (`26px`, bold, `-1px` tracking, `#ffffff`, `10px` gap).
- **Content slot**: Hero band + dark accent band + white detail band.
- **Band 5 — Black Footer (`#000000`)**: Bottom-aligned (`padding: 88px 45px 20px`), table row with left `© 2026 Crewaid • crewaid.io` (`14px`, bold, `-0.3px` tracking, `#ffffff`) and right `Privacy` (`https://crewaid.io/privacy`) & `Terms of Service` (`https://crewaid.io/terms`) (`11px`, `#ffffff`, `12px` spacing). No physical mailing address for transactional auth emails (omitted by default).

#### Template 1: `MagicLinkEmail`
- **Props**: `{ readonly url: string; readonly email: string; readonly name?: string | undefined; readonly expiresInMinutes?: number }` (default `5`).
- **Subject**: `Your Crewaid sign-in link`
- **Preview text**: `Your one-time Crewaid sign-in link (expires in 5 minutes)`
- **Band 2 — Warm Hero (`#faf9fa`, `48px 40px 64px`)**:
  - Greeting (`13px`, `#050505`): `Hello, {name}` when `name` is non-empty and not equal to `email`, otherwise `Hello,`
  - Heading (`32px / 35px`, bold, `-0.7px` tracking): `Sign in to Crewaid`
  - Copy (`13px / 17.5px`, `#626262`): `A one-time sign-in link was requested for **{email}**. Click below to sign in to the Crewaid desktop app — no password needed.`
  - CTA Button (`#000000` fill, `#ffffff` text, `12px`, `15px 20px` padding, `25px` pill radius): `Sign in to Crewaid` → `href={url}`
- **Band 3 — Black Security Band (`#000000`, `24px 45px`, centered)**:
  - Primary line (`13px`, `#ffffff`): `This link expires in 5 minutes and can only be used once.`
  - Secondary note (`11px`, `#999999`): `If you didn't ask to sign in, you can ignore this email — nothing has happened to your account, or reach out to team@crewaid.io.` (with `mailto:team@crewaid.io` in `#ffffff` underlined).
- **Band 4 — White Fallback Band (`#ffffff`, `50px 48px 56px`)**:
  - Heading (`13px`, bold, `#888888`): `Having trouble with the button?`
  - Copy (`13px`, `#050505`): `Copy this link and paste it into your browser:`
  - Bordered URL box (`1px solid #eeeeee`, `5px` radius, `12px 14px` padding): raw `url` in `13px`, `#939393`, `word-break: break-all` (no JS copy button).
- **Plain text**: Preserves the clear greeting, raw link on its own line, 5-minute single-use expiry, ignore/contact notice (`team@crewaid.io`), and footer URL.

#### Template 2: `WelcomeEmail`
- **Props**: `{ readonly name?: string | undefined; readonly email?: string | undefined; readonly appUrl?: string }` (default CTA URL `https://crewaid.io`).
- **Subject**: `Welcome to Crewaid`
- **Preview text**: `Your Crewaid account is ready — meet your crew.`
- **Band 2 — Warm Hero (`#faf9fa`, `48px 40px 64px`)**:
  - Greeting: `Hello, {name}` when `name` is non-empty and differs from `email`, otherwise `Hello,`
  - Heading: `Welcome to Crewaid`
  - Copy: `Your Crewaid account is ready. Your desktop workspace is where AI bots browse, run skills, collaborate, track work, and stream their screens live.`
  - CTA Button: `Open Crewaid` → `href={appUrl}` (defaults to `https://crewaid.io`, or `crewaid://` — builder call: use `https://crewaid.io` because major webmail clients like Gmail strip custom URL schemes such as `crewaid://`).
- **Band 3 — Black Tip Band (`#000000`, `24px 45px`, centered)**:
  - Primary line (`13px`, `#ffffff`): `Everything runs in your Crewaid desktop app.`
  - Secondary note (`11px`, `#999999`): `Questions, ideas, or stuck on setup? Write to team@crewaid.io anytime.`
- **Band 4 — White Getting-Started Band (`#ffffff`, `50px 48px 56px`)**:
  - Heading (`13px`, bold, `#888888`): `Getting started`
  - Copy (`13px`, `#050505`): `Three quick ways to put your first bot to work:`
  - Three bordered rows (`1px solid #eeeeee`, `5px` radius, `12px 14px` padding, `10px` gap):
    1. **Pick a template or build your own** — Start with a ready-made bot or create a custom crew member from scratch.
    2. **Connect your tools** — Link the apps and accounts your bots need to handle real tasks.
    3. **Watch and steer live** — Follow each bot's screen in real time and jump in whenever you want.
- **Plain text**: Clean plain-text equivalent with greeting, summary, 3 steps, `https://crewaid.io`, and `team@crewaid.io`.

### 3. Orchestrator Integration (`apps/orchestrator`)

#### Mail Transport (`apps/orchestrator/src/email/mailer.ts`)
- Centralizes lazy Resend client creation (built on first send, never at module import).
- **From-address resolution**: Reads `EMAIL_FROM` first, falling back to `MAGIC_LINK_FROM` (preserving 100% backwards compatibility with existing deployments and `.env` files). Update `infra/compose/.env.example` to document `EMAIL_FROM` alongside `MAGIC_LINK_FROM`.
- **Configuration helper**: `isEmailConfigured(env?)` returns `true` iff `RESEND_API_KEY` is non-empty AND (`EMAIL_FROM` or `MAGIC_LINK_FROM`) is non-empty. `better-auth.ts`'s `signInMethods()` uses this same helper for `magicLink`.
- **Unified test seam**: `setEmailTransport(transport | undefined)` replaces the underlying delivery function for all outgoing emails (`{ to, subject, html, text }`).
- **Backwards-compatible `magic-link-email.ts`**:
  - `sendMagicLinkEmail({ email, url, name? })` renders `MagicLinkEmail` via `@crewaid/emails` and sends through `mailer.ts`. Throws on delivery failure (matching current behavior, never logging `url`).
  - `setMagicLinkSender(sender | undefined)` remains exported and working for existing integration tests (`signin-lifecycle.integration.test.ts`, `desktop-sign-in.integration.test.ts`). When a custom `MagicLinkSender` is installed via `setMagicLinkSender`, non-magic-link emails (like Welcome) are also suppressed from hitting real Resend unless an explicit `EmailTransport` was set — preventing accidental network calls during auth integration tests.

#### Welcome Email Hook (`apps/orchestrator/src/auth/better-auth.ts`)
- Registered inside `createAuth(edition)` via Better Auth's `databaseHooks.user.create.after`.
- **Gating**:
  - Runs **only** when `edition === 'cloud'` and `isEmailConfigured()` is true (unless an explicit test `EmailTransport` is installed).
  - Never fires on `selfhosted`.
- **Reliability**:
  - Fire-and-forget or awaited inside `try/catch` that logs a warning (`Logger.warn`) on error and **never throws** — email failures must never abort account creation.
  - Passes `{ name: user.name, email: user.email }` to `sendWelcomeEmail(...)`.
  - Note on magic-link sign-up name: `desktop-sign-in-page.ts` falls back to setting `name = email` when the user omits a name; `WelcomeEmail` treats `name === email` (case-insensitive) as unnamed so it greets `Hello,` instead of `Hello, alex@example.com`.

### 4. Verification & Testing

- **Unit tests in `packages/emails`**:
  - Snapshot/structural assertions on `renderMagicLinkEmail` and `renderWelcomeEmail` HTML and plain-text outputs: verifies logo URL (`https://crewaid.io/brand/crewaid-app-icon.png`), contact email (`team@crewaid.io`), CTA `href` preservation & HTML escaping (including special query characters `&`, `"`, `<` in magic-link tokens), `name === email` greeting fallback, no `<script>` or `data:` image URIs, and plain-text parity.
- **Orchestrator tests (`apps/orchestrator/test/`)**:
  - Unit tests for `mailer.ts`, `sendMagicLinkEmail`, and `sendWelcomeEmail` (env precedence `EMAIL_FROM` > `MAGIC_LINK_FROM`, lazy init, unconfigured no-op for Welcome, error swallowing for Welcome, error propagation without URL leak for Magic Link).
  - Verify existing `signin-lifecycle.integration.test.ts`, `desktop-sign-in.integration.test.ts`, `desktop-sign-in-page.test.ts`, and `selfhosted-sign-in.integration.test.ts` continue to pass, plus add coverage confirming Welcome fires on Cloud user creation and never fires on Self-hosted.
- **Visual inspection**: Render both templates to standalone HTML and inspect screenshots of both desktop and mobile widths before completion.
- **Full repo checks**: `node scripts/check-pins.mjs`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `node tools/guard-probes/run-probes.mjs`.

## What's Left to the Builder

- Exact pinned versions of `react-email` (and `@react-email/render` if needed separately) verified against npm and React 19.2.8 compatibility.
- Adding a `"dev": "email dev --dir src/templates"` preview script in `packages/emails/package.json` for local visual iteration.
- Confirming whether `eslint.config.mjs` needs a block or tsconfig entry for `packages/emails/src/**/*.tsx` so `turbo lint` runs cleanly across the workspace.
- Handling `name` forwarding if Better Auth's `sendMagicLink` callback exposes user/request context or defaulting cleanly to `email`-only when absent.
