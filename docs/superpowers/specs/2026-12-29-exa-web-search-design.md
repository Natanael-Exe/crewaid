# Exa Web Search, Citations & Page Reading (V1)

## Intent & Why

Crewaid bots currently have no built-in way to search the web or read public pages without starting a sandboxed Linux desktop and driving Chromium through `browser_navigate` and `browser_read`. Booting a sandbox for every lookup adds latency, consumes compute allowance, and frequently runs into search-engine CAPTCHAs and anti-bot blocks—hurting research-heavy specialists (Prospect Researcher, Competitive Intelligence Analyst, Market Researcher, Business Briefing Analyst, Signal & Trend Hunter) as well as everyday chat questions.

Integrating **Exa** (`https://api.exa.ai`) as Crewaid's first-party web search and page-reading engine gives every bot fast, grounded web and news retrieval, clean Markdown page reading, and verifiable citations without touching a sandbox container. The browser remains available for screenshots, sign-in flows, and interactive pages.

On Crewaid Cloud, web search works out of the box on a Crewaid-managed Exa key with its own monthly allowance per plan so search never drains the chat model budget, while Cloud users who want unlimited or custom billing can add their own Exa key. On Self-hosted deployments, users bring their own Exa key in **Settings → Connections**, following the same open-core boundary (`D-238`) already used by Voice and Included Models.

## Goals, Non-Goals, Anti-Goals

- **Goals:**
  - Expose two fast, read-only, eager built-in tools to bots when Exa access is available: `web_search` (general web search, news, date windows, domain allow/block lists, and `fast` / `auto` / `deep` search depths) and `web_fetch` (clean text/Markdown reading for 1–5 known URLs via Exa `/contents`).
  - Keep a clean provider-agnostic `WebSearchEngine` seam in core so Exa is the first driver and additional providers (e.g., Parallel, Firecrawl, SearXNG) can be added later without changing tool contracts, database tables, or billing meters.
  - Support **Cloud hosted + dedicated monthly allowance** (`Trial $0.50`, `Starter $2.00`, `Pro $10.00`, `Internal unlimited`) metered in micro-dollars via atomic reservation/settlement on `UsageLedger` + `WebSearchCharge`, surfaced on **Settings → Plan & usage**.
  - Support **BYOK Exa keys** (`kind: 'exa'`) stored in the existing encrypted `ProviderConnection` vault via **Settings → Connections**—powering Self-hosted deployments and acting as an unmetered override/fallback on Cloud.
  - Render a collapsible **Sources** chip bar directly beneath assistant replies in Desktop chat (Option B), showing links cited in the reply first alongside consulted sources, working both during live streaming and after reload in default `slim` hydration (`D-259`).
  - Guide bots via system instructions to prefer `web_search` / `web_fetch` for search and reading, cite inline with Markdown links, and reserve the sandbox browser for screenshots, sign-in, and interactivity.
- **Non-Goals (deferred past V1):**
  - Exa Monitors (scheduled webhook alerts) and Exa Snapshot (`snapshotAsOf` historical diffs).
  - Exa Agent / Websets asynchronous deep-research and prospect list-building jobs.
  - Dedicated SEO/traffic/ads APIs (DataForSEO, SerpApi, Similarweb) or social firehoses (Perigon).
  - Dedicated Sources UI cards in Telegram or Work deliverables (they continue to receive the bot's inline Markdown links).
  - 80%/100% WebSocket `usage.notice` push alerts for web search *(my call: match Voice's meter-only model on `GET /billing` in V1)*.
  - Purchasable web-search top-up packs or per-bot Exa key overrides.
- **Anti-Goals:**
  - Passing `CREWAID_EXA_API_KEY` or user Exa keys into sandbox containers (violates PRD §7.3).
  - Sending unmasked `PrivacyVault` secrets (`SECRET`, `OTP`, `CARD`, `SSN`) to Exa or fetched URLs.
  - Storing plaintext conversation-derived titles/URLs unsealed in `AgentTurn.webSources`.
  - Breaking the open-core boundary (`D-238`): core code in `apps/orchestrator/src/` must never import from `src/ee/`, and core must lint, typecheck, build, and test with `src/ee/` deleted.
  - Adding an external vendor SDK (`exa-js`) when two small REST endpoints can be called directly with Node's built-in `fetch`.
  - Leaking raw Exa response bodies, headers, or API keys in logs, tool outputs, or HTTP errors.
  - Offering `web_search` / `web_fetch` to bots when the user has neither a BYOK Exa key nor an active Cloud plan with hosted web search (would waste prompt tokens and cause guaranteed tool failures).

## Constraints

- **Open-core boundary (`D-238`):** Core (`apps/orchestrator/src/web-search/`) communicates with `ee/billing/` strictly through an optional Nest injection port (`HOSTED_WEB_SEARCH`), registered in `meteringProviders()` (`apps/orchestrator/src/ee/billing/worker-billing.module.ts`) so both API and detached BullMQ worker processes enforce identical metering.
- **Strict TypeScript & zero external SDK:** `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code. No new npm dependencies (use Node 22 native `fetch`).
- **Shared wire contracts (`packages/shared`):** Zero runtime deps besides `zod`; every new or modified exported schema requires valid/invalid fixture pairs in `packages/shared/src/schemas.test.ts` and `packages/shared/test-fixtures/native-tools.json`.
- **Prisma ownership, sealing & contract tests:** Every new Prisma query must be scoped by `userId` and registered in `apps/orchestrator/test/prisma-allowlist.test.ts` or `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`; schema additions must align with `test/schema-contract.test.ts` and `prisma migrate diff --exit-code`. `AgentTurn.webSources` must be sealed at rest through `messageSealing` (`apps/orchestrator/src/prisma/message-sealing.ts`) and explicitly opened on the raw SQL hydration path (`owned-chat-hydration.ts`).
- **Desktop `slim` hydration (`D-259`):** Default chat view hydrates only final reply messages and `RequestReceipt` rows (omitting intermediate tool-result rows until the user expands the work receipt). The Sources strip must work on initial load in `slim` view without forcing `full` hydration.
- **Desktop i18n & theme:** All user-facing copy lives in `apps/desktop/src/renderer/i18n/messages/en.ts` (and passes `pnpm i18n:check`); visual styling follows `DESIGN.md`. External links open through `systemBrowser.open` rather than `window.open`.
- **Tool output bounds & secret hygiene:** Results pass through `ToolRegistry`'s output projection cap (`MODEL_RESULT_MAX_BYTES`), per-call text limits keep payloads compact, and both tools set `forbidSecretResolution: true` so `PrivacyVault` never unmasks high-sensitivity tokens into outbound queries or URLs.

## Approaches Considered

*(Ruled out upfront: routing through Exa's hosted MCP server—cannot meter Cloud usage atomically against `UsageLedger` or guarantee structured citation payloads for the desktop Sources bar—and invoking Exa from inside sandbox containers, which violates Crewaid's no-secrets-in-sandboxes boundary.)*

### Approach 1 — Provider-agnostic built-in seam (native `fetch` Exa driver) + 2 tools + client-derived live Sources with `RequestReceipt` persistence *(Chosen)*
- Core defines a `WebSearchEngine` interface with an `ExaWebSearchEngine` driver built directly on Node's `fetch` against `POST /search` and `POST /contents`.
- Exposes two eager read-only tools (`web_search`, `web_fetch`) conditionally per turn when the user has Exa access (BYOK `exa` connection or active Cloud plan on `HOSTED_WEB_SEARCH`).
- Desktop renders the Sources strip directly from live `web_search`/`web_fetch` tool results during streaming, and from `RequestReceipt.webSources` (backed by a capped, sealed JSON column on `AgentTurn`) after hydration so default `slim` view renders sources immediately without changing `Message` rows or SSE streaming frames.
- **Trade-offs:** Smallest footprint, zero new npm dependencies, exact parity with Crewaid's Voice (`VoiceEngine` + `HOSTED_VOICE`) and `RequestReceipt` (`D-259`) patterns, and clean path to add more search drivers later. Slightly more custom HTTP client code (~150 lines) than an SDK, and Telegram/Work rely on the bot's inline Markdown links rather than a separate sources widget.

### Approach 2 — Native `fetch` Exa driver + 2 tools + `Message` metadata citations
- Same backend and 2-tool design, but persists `webSources` inside `Message.metadata` on every settled assistant message and adds a new SSE frame for live updates.
- **Trade-offs:** Decouples sources from `AgentTurn` receipts and could feed Telegram/Work later, but widens `Message` wire contracts, SSE streaming, and persistence beyond what V1 needs.

### Approach 3 — Pinned `exa-js` SDK + 3 tools (`web_search`, `web_news`, `web_fetch`) + server-settled citations
- Wraps the official `exa-js` package behind an ESLint seam and splits news into a dedicated third eager tool.
- **Trade-offs:** Official TypeScript types and explicit news tool name for smaller models, at the cost of maintaining a pinned vendor SDK alongside Exa's fast-moving 2026 API deprecations, adding a third eager tool schema to every turn's prompt, and carrying Approach 2's extra message-metadata plumbing.

## Design Decisions

### 1. Exa Driver & `WebSearchEngine` Seam (`apps/orchestrator/src/web-search/`)

- **`WebSearchEngine` interface:** Defines two provider-agnostic operations:
  - `search(input: WebSearchQuery, signal?: AbortSignal): Promise<WebSearchResponse>`
  - `fetch(input: WebFetchQuery, signal?: AbortSignal): Promise<WebFetchResponse>`
  Each returns normalized `sources` (`url`, `title`, `domain`, `publishedDate?`, `author?`, `favicon?`), extracted text/highlights, optional per-URL fetch errors, and `costMicroUsd: number`.
- **`ExaWebSearchEngine` (native `fetch`):**
  - Default base URL `https://api.exa.ai` (optional `EXA_API_BASE_URL` env override validated as `https://` in production for EU residency `https://api.eu.exa.ai` or test stubs).
  - Auth header: `x-api-key: <key>`, `Content-Type: application/json`.
  - **`POST /search` mapping (2026 Exa schema — no deprecated fields):**
    - `query`: required string.
    - `type`: maps tool `depth` (`'fast'` → `'lite'`, `'auto'` → `'auto'`, `'deep'` → `'deep'`), defaulting to `'auto'`.
    - `numResults`: `1–10` (default `5`).
    - `category`: set to `'news'` **only** when `topic === 'news'`; omitted for `'general'` (per Exa's 2026 guidance—legacy `company`/`people` categories reject date filters with HTTP 400 and `tweet` is removed).
    - `includeDomains` / `excludeDomains`: passed through when non-empty (up to 20 entries per call).
    - `startPublishedDate` / `endPublishedDate`: converted from `YYYY-MM-DD` to ISO 8601 UTC bounds (`T00:00:00.000Z` / `T23:59:59.999Z`).
    - `contents`: nested object `{ highlights: { maxCharacters: 1200 } }`; when `type !== 'lite'` and `topic === 'news'`, also sets `maxAgeHours: 24` so news stays fresh. *(Never send `maxAgeHours` on `type: 'lite'`, which is cache-only, and never send removed fields like `useAutoprompt` or `livecrawl`.)*
  - **`POST /contents` mapping:**
    - `urls`: 1–5 validated `http:`/`https:` URLs.
    - `text`: `{ maxCharacters }` (default `8000`, capped at `20000` per URL).
    - `highlights: false`, `livecrawlTimeout: 10000`.
    - `maxAgeHours: 0` when `fresh: true`; omitted otherwise (Exa's default cache-first with live fallback).
    - Inspects Exa's `statuses[]` array alongside `results[]` so per-URL failures (e.g., `CRAWL_NOT_FOUND`, `CRAWL_TIMEOUT`) surface per URL while successful URLs in the same batch still return content.
  - **Timeouts & error sanitization:** *(My call)* Per-request timeout of **20s** for `fast`/`auto` search and `fetch`, and **45s** for `deep` search, combined with the turn's `AbortSignal` (`AbortSignal.any`). Errors are mapped to a coarse `WebSearchRequestError` (`unauthorized | rate_limited | quota_exceeded | bad_request | timeout | unreachable | malformed`) so raw upstream payloads never leak into logs or model output.
  - **Cost calculation:** Reads `costDollars.total` when present and finite (`Math.max(0, Math.round(total * 1_000_000))`). Fallback deterministic micro-USD rates if omitted: `lite: 4_000`, `auto: 7_000`, `deep: 12_000`, `fetch: 1_000 * successfulUrlCount`.

### 2. Credentials, Key Resolution & Open-Core Cloud Metering

- **BYOK Connection (`ProviderKind: 'exa'`):**
  - Add `'exa'` to `ProviderKindSchema` (`packages/shared/src/providers.ts`) and `EXA` to Prisma `enum ProviderKind`.
  - Generalize `SPEECH_KINDS` in `apps/orchestrator/src/providers/provider-connections.service.ts` to key-only non-model kinds (`ELEVENLABS`, `FISH`, `EXA`): allows at most one `exa` connection per user, stores its key encrypted via `CredentialService`, rejects adding models to it, and excludes it from bot LLM selection.
  - Expose `Exa` in **Settings → Connections** (`ConnectionsPane.tsx`, `connectionsState.ts`, `ConnectionCard.tsx`) with clear copy explaining it powers bot web search and page reading. *(My call: on Self-hosted, `Exa` is always addable in Connections; on Cloud, `Exa` is also addable so users can supply their own unmetered key or continue searching after exhausting their plan allowance.)*
- **Key Resolution Precedence & Availability (`WebSearchService`):**
  1. Look up the user's own `ACTIVE` `EXA` `ProviderConnection` and decrypt its key. If present, `isAvailable(userId)` is `true` and calls execute **unmetered** on the user's key.
  2. Else if the optional `HOSTED_WEB_SEARCH` port is bound (Cloud with `CREWAID_EXA_API_KEY`), check `hosted.isAvailable(userId)` *(my call: returns `true` only when the account has an active plan in force with a non-zero/unlimited web-search allowance—i.e., `entitlement.period !== null && entitlement.webSearchAllowanceMicroUsd !== 0`—so canceled, unsubscribed, or `past_due` accounts with `plan === 'none'` do not receive broken search tools unless they add a personal Exa key; active plans whose allowance has hit 100% still stay `isAvailable: true` so the bot gets the clear exhaustion recovery message rather than silently losing tools mid-month)*.
  3. Else web search is unavailable (`isAvailable(userId)` returns `false`).
- **Open-Core Port (`apps/orchestrator/src/web-search/hosted-web-search.port.ts`):**
  - Exports `HOSTED_WEB_SEARCH` symbol, `HostedWebSearch` interface (`readonly apiKey: string`, `isAvailable(userId: string): Promise<boolean>`, `meter<T>(userId, kind: 'search' | 'fetch', estimateMicroUsd, run)`), and `WebSearchAllowanceExhaustedError` (with `reason: 'no_plan' | 'exhausted'`).
  - Implemented by `apps/orchestrator/src/ee/billing/hosted-web-search.service.ts` and registered in `meteringProviders()` (`worker-billing.module.ts`) whenever `CREWAID_EXA_API_KEY` is configured on `BillingConfig` / `WorkerBillingConfig`.
  - Document `CREWAID_EXA_API_KEY` (and optional `EXA_API_BASE_URL`) in `infra/compose/.env.example`.
- **Cloud Plan Allowances & Atomic Ledger (`packages/shared/src/rest.ts`, `prisma/schema.prisma`, `ee/billing/`):**
  - Add `webSearchAllowanceUsd` to `BILLING_PLANS`:
    - `trial`: `0.5`
    - `starter`: `2`
    - `pro`: `10`
    - `internal`: `null` (unlimited)
  - Add `webSearchMicroUsd BigInt @default(0)` to `UsageLedger` and a `WebSearchCharge` model (`id`, `userId`, `periodStart`, `kind` `'SEARCH' | 'FETCH'`, `costMicroUsd BigInt`, `settledAt DateTime?`, `createdAt`, indexed by `[userId, periodStart]`).
  - `HostedWebSearchService.meter` uses the same atomic reservation pattern as `HostedVoiceService` / `IncludedModelsService`: conditional `UPDATE` on `UsageLedger` reserving the conservative estimate (`4_000` / `7_000` / `12_000` micro-USD for search, `1_000 * urls.length` for fetch) only while `webSearchMicroUsd < allowanceMicroUsd`, then settles to actual `costMicroUsd` (or `0` if the Exa request throws).
  - Add `webSearch: { usedUsd: number; allowanceUsd: number | null }` to `BillingResponseSchema` (`GET /billing`) and add a **Web search** meter row in `billingState.ts` / `PlanPane.tsx` (matching the existing Included models USD meter formatting).
  - **No `usage.notice` push alerts in V1:** *(My call)* Match `HostedVoiceService` by keeping web-search tracking meter-only on `GET /billing` rather than widening `UsageNoticePayloadSchema` WebSocket events.
  - **Exhaustion behavior during a turn:** *(My call)* Catch `WebSearchAllowanceExhaustedError` inside `web_search` / `web_fetch` and return a plain, isolated tool-result message distinguishing `reason === 'no_plan'` (no active Cloud plan for hosted search) vs `reason === 'exhausted'` (monthly hosted web-search allowance is spent), suggesting adding a personal Exa key in **Settings → Connections** or using the browser. The turn never crashes on a 402.

### 3. Built-in Bot Tools, Composer `/` Palette & System Instructions

- **Per-turn conditional registration (`apps/orchestrator/src/agent/turn-assembly.ts`):**
  - Inside `assembleTurn`'s existing `Promise.all` preflight, evaluate `services.webSearch?.isAvailable(userId)` (non-fatal: on unexpected DB error, log a warning and fall back to `false`).
  - When `true`, append `webSearchTools(...)` to `services.tools.resolveFor(toolContext, extras)` and pass `hasWebSearch: true` into `AgentInstructionsInput`.
  - Add `'web_search'` and `'web_fetch'` to `EAGER_CORE_TOOLS` so bots always see them on step 1 without lazy discovery.
  - **Tool behavior & secret hygiene:** *(My call)* Both tools use `{ ...OBSERVING_BUILTIN, forbidSecretResolution: true }` (`effect: 'read'`, `authority: false`, `failure: { kind: 'isolate' }`, `forbidSecretResolution: true`) — no approval prompts, no sandbox startup, and `PrivacyVault` never unmasks `SECRET`, `OTP`, `CARD`, or `SSN` tokens into outbound Exa queries or fetched URLs.
- **Composer `/` palette (`apps/orchestrator/src/agent/tools.controller.ts`):**
  - *(My call)* Make `ToolsController.list()` inject optional `WebSearchService`, await `this.webSearch?.isAvailable(principal.userId)`, and when `true`, append the `ToolInfo` entries for `web_search` and `web_fetch` using their `tool-vocabulary.ts` aliases (`/web-search`, `/read-url`) and descriptions so users can invoke them from the `/` palette whenever web search is enabled for their account (and never see dead entries when it is unavailable).
- **Schemas (`packages/shared/src/native-tools.ts`):**
  - `web_search`:
    - `query`: non-empty string (max 500)
    - `topic`: `'general' | 'news'` (optional, default `'general'`)
    - `depth`: `'fast' | 'auto' | 'deep'` (optional, default `'auto'`)
    - `numResults`: int `1..10` (optional, default `5`)
    - `publishedAfter`: `YYYY-MM-DD` (optional)
    - `publishedBefore`: `YYYY-MM-DD` (optional)
    - `includeDomains`: array of domain/path strings, max 20 (optional)
    - `excludeDomains`: array of domain/path strings, max 20 (optional)
  - `web_fetch`:
    - `urls`: array of 1–5 strings (URL protocol validated in `execute` with friendly recovery messages, matching `browser_navigate`)
    - `maxCharacters`: int `500..20000` (optional, default `8000`)
    - `fresh`: boolean (optional, default `false`)
- **Output shape & model projection:**
  - `web_search` returns `{ query, results: [{ title, url, domain, publishedDate?, highlights }] }`.
  - `web_fetch` returns `{ pages: [{ url, title, domain, publishedDate?, text?, error? }] }`.
  - Both stay well under `MODEL_RESULT_MAX_BYTES` (bounded per-result highlights/text; `web_fetch` caps combined text across up to 5 URLs at ~40 KB so a multi-URL fetch doesn't crowd the prompt).
- **Vocabulary & instructions (`tool-vocabulary.ts`, `agent-instructions.ts`):**
  - `web_search` → alias `web-search`, label `Search the web`, summary `Searches the web and recent news and returns cited excerpts.`
  - `web_fetch` → alias `read-url`, label `Read web pages`, summary `Reads clean text from one or more web URLs without opening the browser.`
  - When `hasWebSearch: true`, `agent-instructions.ts` instructs the bot: prefer `web_search` / `web_fetch` over the browser for searching, news, and reading public pages; use `browser_*` / `screenshot` when visual proof, interaction, or login is needed; cite factual claims inline as `[Source Title](url)` using URLs returned by tools (never invent URLs), and include dates for news or competitor changes.

### 4. Desktop Sources Strip (Option B), `slim` Hydration & At-Rest Sealing

- **Canonical `WebSourceSchema` (`packages/shared/src/rest.ts`):**
  - `{ url: string (http/https), title: string, domain: string, publishedDate?: string }` (deduplicated by canonicalized URL, capped at **25** sources per turn).
- **Live streaming + `full` view (`apps/desktop/src/renderer/chat/uiMessage.ts`):**
  - Extract deduplicated `WebSource` items from successful `web_search` and `web_fetch` tool results belonging to the request so the Sources bar appears as soon as the bot replies during a live turn.
- **`slim` view persistence & at-rest sealing (`D-259` parity):**
  - Add nullable `webSources Json?` to `AgentTurn` in Prisma.
  - *(My call)* Extend `messageSealing` (`apps/orchestrator/src/prisma/message-sealing.ts`) to seal `AgentTurn.webSources` on write and open it on Prisma reads (matching `Message.parts` and `Conversation.compactionState`, and rejecting nested `AgentTurn` writes carrying `webSources`), and update `AgentTurn`'s schema comment accordingly. Because `owned-chat-hydration.ts` reads `r."webSources"` via `$queryRaw`, it explicitly calls `openJson(row.webSources, 'agentTurn.webSources', messageKeyring())` before parsing with `WebSourceSchema`.
  - Pass a `recordWebSources(sources)` hook from `RunExecutionState` / `turn-assembly` into `webSearchTools` so every successful `web_search`/`web_fetch` accumulates deduplicated sources (capped at 25) on the run and persists them when `AgentTurn` checkpoints/settles.
  - Extend `RequestReceiptSchema` with `webSources: z.array(WebSourceSchema).default([])`; `owned-chat-hydration.ts` merges and deduplicates `webSources` across the request's closed runs.
  - On Desktop, `uiMessage.ts` attaches `webSources` to the request's final assistant reply row by combining live tool-result sources (when present) with `receipt.webSources` (when hydrated in `slim` view).
- **Sources bar UI (`WebSourcesBar` in `MessageGroup.tsx`):**
  - Renders directly below the assistant's reply bubble whenever `webSources.length > 0`.
  - Extracts URLs referenced in the assistant's Markdown prose to sort **cited** sources first, followed by additional consulted sources.
  - Shows a compact collapsible bar: up to 4 domain/title pills inline plus a `+N more` / `Sources (N)` disclosure toggle when there are more, each showing domain + concise title tooltip and opening in the system browser via `systemBrowser.open(url)`.
  - Tool activity rows (`toolPresentation.ts`, `toolPhrase.ts`, `en.ts`) show `"Searched the web · <query>"` and `"Read web pages · <host>"` inside the work receipt.

## What's Left to the Builder

- Exact module file layout inside `apps/orchestrator/src/web-search/` and wiring into `AppModule`, `BotsModule`, and worker modules.
- Prisma migration generation (`pnpm db:generate`, `prisma migrate dev` / SQL migration), plus updating `test/prisma-allowlist.test.ts`, `test/ee/prisma-allowlist-ee.test.ts`, and `test/schema-contract.test.ts`.
- Exact visual tokens and responsive layout for `WebSourcesBar` adhering to `DESIGN.md` (no custom off-theme colors; subtle neutral surface chips).
- Updating `packages/shared/test-fixtures/native-tools.json`, `packages/shared/src/schemas.test.ts`, desktop i18n (`apps/desktop/src/renderer/i18n/messages/en.ts`), and unit/integration tests across shared, orchestrator (both OSS core with `ee/` absent and Cloud `ee/`), and desktop.
- Running full verification gates (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm i18n:check`, `node tools/guard-probes/run-probes.mjs`, `node scripts/check-pins.mjs`).
