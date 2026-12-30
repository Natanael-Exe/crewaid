# Exa Web Search, Citations & Page Reading (V1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate Exa (`https://api.exa.ai`) as Crewaid's first-party web search, news, and page-reading engine behind a provider-agnostic `WebSearchEngine` seam with Cloud hosted metering, BYOK `exa` connections, conditional `web_search`/`web_fetch` bot tools, sealed `AgentTurn.webSources` persistence, and a Desktop collapsible Sources strip.

**Architecture:** Core (`apps/orchestrator/src/web-search/`) defines `WebSearchEngine`, a zero-dependency Node 22 `fetch` `ExaWebSearchEngine`, an optional `HOSTED_WEB_SEARCH` port, and `WebSearchService` (BYOK `EXA` connection -> optional `HOSTED_WEB_SEARCH` -> unavailable). Enterprise Cloud (`apps/orchestrator/src/ee/billing/`) implements `HostedWebSearchService` in `meteringProviders()` with atomic `UsageLedger.webSearchMicroUsd` + `WebSearchCharge` reservation/settlement so both API and detached workers enforce plan allowances. Bots receive eager read-only `web_search`/`web_fetch` tools per turn when available; successful results accumulate capped, sealed `AgentTurn.webSources` exposed via `RequestReceipt.webSources` so Desktop renders `WebSourcesBar` both during live streaming and in default `slim` hydration (`D-259`).

**Tech Stack:** TypeScript 5.9 (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), Zod (`@crewaid/shared`), NestJS, Prisma + PostgreSQL, Node 22 native `fetch`, React + HeroUI + Tailwind (`@crewaid/desktop`), Vitest (`renderToStaticMarkup` on Desktop).

**Spec:** `docs/superpowers/specs/2026-12-29-exa-web-search-design.md`

## Global Constraints

- **Open-core boundary (`D-238`):** Core code under `apps/orchestrator/src/` must never import from `src/ee/`; core must lint, typecheck, build, and test cleanly with `src/ee/` deleted. `HOSTED_WEB_SEARCH` is declared in core and registered by `ee/billing/worker-billing.module.ts` (`meteringProviders()`).
- **Strict TypeScript & zero new npm dependencies:** `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code. No `exa-js` or new packages (`node scripts/check-pins.mjs` must pass); call Exa REST endpoints with Node 22 built-in `fetch`.
- **Shared wire contracts (`packages/shared`):** Zero runtime deps besides `zod`; every new or modified exported schema requires valid/invalid fixtures in `packages/shared/src/schemas.test.ts` and `packages/shared/test-fixtures/native-tools.json`.
- **Prisma ownership, sealing & contract tests:** Every new Prisma query is scoped by `userId` and registered in `apps/orchestrator/test/prisma-allowlist.test.ts` (core) or `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts` (`ee/`); schema additions align with `apps/orchestrator/test/schema-contract.test.ts` and `prisma migrate diff --exit-code`. `AgentTurn.webSources` is sealed at rest via `messageSealing` and explicitly opened in raw SQL hydration (`owned-chat-hydration.ts`).
- **Environment registration:** Every `process.env` variable read in core (`EXA_API_BASE_URL`) is listed in `ENVIRONMENT_VARIABLES` (`apps/orchestrator/src/config/environment.ts`); both `EXA_API_BASE_URL` and `CREWAID_EXA_API_KEY` are documented in `infra/compose/.env.example`.
- **Secret hygiene & output bounds:** `web_search` and `web_fetch` use `{ ...OBSERVING_BUILTIN, forbidSecretResolution: true }` so `PrivacyVault` never unmasks `SECRET`/`OTP`/`CARD`/`SSN` tokens into outbound queries or URLs; never pass Exa keys into sandboxes or leak raw Exa response bodies/headers in errors or logs.
- **Meter-only in V1:** No `usage.notice` WebSocket push alerts for web search; expose usage on `GET /billing` and **Settings → Plan & usage** only.
- **Desktop rules:** All user-facing strings live in `apps/desktop/src/renderer/i18n/messages/en/*.ts` (`pnpm i18n:check`); styling follows `DESIGN.md`; external URLs open via `systemBrowser.open(url)`; tests use `renderToStaticMarkup` (no jsdom).

## Review Focus

1. **Exa `lite` search with `topic: 'news'` and date filters:** `ExaWebSearchEngine.search` must omit `contents.maxAgeHours` when `depth === 'fast'` (`type: 'lite'` is cache-only and rejects `maxAgeHours`), while still sending `category: 'news'` and UTC date bounds (`T00:00:00.000Z` / `T23:59:59.999Z`). *(Pinned in Task 4.)*
2. **Mixed-status `POST /contents` batch (HTTP 200 with per-URL errors):** When `web_fetch` requests multiple URLs and one fails in `statuses[]` (e.g., `CRAWL_TIMEOUT`), successful URLs still return text and populate `webSources`, while the failed URL returns a clean per-URL `error` string and is excluded from `webSources`. *(Pinned in Tasks 4 & 6.)*
3. **Sealed, plaintext, and malformed `AgentTurn.webSources` on `$queryRaw` hydration:** `requestReceipts` (`owned-chat-hydration.ts`) must open sealed `AgentTurn.webSources` envelopes via `openStoredWebSources`, accept `null` or legacy plaintext arrays, and ignore corrupt/non-array payloads without failing chat hydration with 500. *(Pinned in Tasks 2 & 6.)*
4. **Cloud `plan === 'none'` / `past_due` vs active plan at 100% spend vs BYOK override:** `HostedWebSearchService.isAvailable` returns `false` on `plan === 'none'` / `past_due` (unless user has an `ACTIVE` BYOK `exa` key), while an active plan at 100% spend stays `isAvailable: true` and returns an isolated `"web_search failed: ..."` recovery message directing the user to **Settings → Connections** rather than crashing with 402. *(Pinned in Tasks 5 & 6.)*
5. **URL canonicalization & untrusted schemes in citation matching:** `mergeWebSources` and `orderWebSources` match cited Markdown links across trailing slashes, `www.` prefixes, and URL fragments, reject non-`http:`/`https:` schemes (e.g., `javascript:`, `file:`), and never exceed the 25-source cap with duplicates. *(Pinned in Tasks 1 & 7.)*

---

### Task 1: Shared Wire Contracts, WebSource Helpers & Native Tool Schemas

**Files:**
- Create: `packages/shared/src/web-search.ts`
- Create: `packages/shared/src/web-search.test.ts`
- Modify: `packages/shared/src/providers.ts`
- Modify: `packages/shared/src/rest.ts`
- Modify: `packages/shared/src/native-tools.ts`
- Modify: `packages/shared/src/index.ts`
- Modify: `packages/shared/src/schemas.test.ts`
- Modify: `packages/shared/test-fixtures/native-tools.json`

**Interfaces:**
- Consumes: Existing `ProviderKindSchema`, `RequestReceiptSchema`, `BILLING_PLANS`, `BillingResponseSchema`, `NativeToolInputs` in `@crewaid/shared`.
- Produces:
  - `ProviderKindSchema` including `'exa'` (`CreatableProviderKind` automatically includes `'exa'`).
  - `WEB_SOURCES_MAX_PER_TURN = 25`, `WebSourceSchema`, `type WebSource = { url: string; title: string; domain: string; publishedDate?: string }`.
  - `canonicalizeWebSourceUrl(rawUrl: string): string | null` and `mergeWebSources(existing: readonly WebSource[], incoming: readonly WebSource[], max?: number): WebSource[]`.
  - `RequestReceiptSchema.shape.webSources` (`z.array(WebSourceSchema).max(WEB_SOURCES_MAX_PER_TURN).default([])`).
  - `BILLING_PLANS.{trial,starter,pro,internal}.webSearchAllowanceUsd` (`0.5`, `2`, `10`, `null`).
  - `BillingResponseSchema.shape.webSearch` (`{ usedUsd: number; allowanceUsd: number | null }`, defaulted to `{ usedUsd: 0, allowanceUsd: null }` for older-server wire tolerance).
  - `NativeToolInputs.web_search` and `NativeToolInputs.web_fetch`.

- [ ] **Step 1: Write failing unit tests for `WebSourceSchema`, `canonicalizeWebSourceUrl`, `mergeWebSources`, and shared contract schemas**

Create `packages/shared/src/web-search.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import {
  WEB_SOURCES_MAX_PER_TURN,
  WebSourceSchema,
  canonicalizeWebSourceUrl,
  mergeWebSources,
} from './web-search.js';

describe('web-search shared contracts', () => {
  it('accepts http/https WebSource and rejects non-http schemes', () => {
    expect(
      WebSourceSchema.safeParse({
        url: 'https://docs.example.com/guide',
        title: 'Guide',
        domain: 'docs.example.com',
        publishedDate: '2026-12-01',
      }).success,
    ).toBe(true);
    expect(
      WebSourceSchema.safeParse({
        url: 'javascript:alert(1)',
        title: 'Bad',
        domain: 'example.com',
      }).success,
    ).toBe(false);
    expect(
      WebSourceSchema.safeParse({
        url: 'file:///etc/passwd',
        title: 'Bad',
        domain: 'localhost',
      }).success,
    ).toBe(false);
  });

  it('canonicalizes www, trailing slash, and hash while preserving query params', () => {
    expect(canonicalizeWebSourceUrl('https://www.Example.com/guide/?ref=1#top')).toBe(
      'https://example.com/guide?ref=1',
    );
    expect(canonicalizeWebSourceUrl('https://example.com/guide?ref=1')).toBe(
      'https://example.com/guide?ref=1',
    );
    expect(canonicalizeWebSourceUrl('javascript:void(0)')).toBeNull();
  });

  it('deduplicates equivalent URLs and caps at WEB_SOURCES_MAX_PER_TURN (25)', () => {
    const merged = mergeWebSources(
      [{ url: 'https://www.example.com/a/', title: 'A1', domain: 'example.com' }],
      [
        { url: 'https://example.com/a#sec', title: 'A2', domain: 'example.com' },
        { url: 'https://example.com/b', title: 'B', domain: 'example.com' },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]?.title).toBe('A1');

    const many = Array.from({ length: 40 }, (_, i) => ({
      url: `https://example.com/p/${i}`,
      title: `Page ${i}`,
      domain: 'example.com',
    }));
    expect(mergeWebSources([], many)).toHaveLength(WEB_SOURCES_MAX_PER_TURN);
  });
});
```

Also add valid/invalid cases in `packages/shared/src/schemas.test.ts` for `'exa'` in `ProviderKindSchema`, `WebSourceSchema`, `RequestReceiptSchema` (with and without `webSources`), and `BillingResponseSchema` (with `webSearch: { usedUsd: 0.12, allowanceUsd: 2 }` and invalid negative `usedUsd`), plus add `web_search` and `web_fetch` fixtures to `packages/shared/test-fixtures/native-tools.json`.

- [ ] **Step 2: Run shared tests to verify they fail**

Run: `pnpm --filter @crewaid/shared test`
Expected: FAIL (missing `./web-search.js`, missing `'exa'`, missing `web_search`/`web_fetch` schemas, missing `webSearch` on `BillingResponseSchema`).

- [ ] **Step 3: Implement shared schemas and helpers**

1. Create `packages/shared/src/web-search.ts`:
   - `WEB_SOURCES_MAX_PER_TURN = 25`
   - `httpUrlSchema`: `z.string().min(1).max(2048)` refined to parse via `new URL(value)` with `protocol === 'http:' || protocol === 'https:'` and non-empty `hostname`.
   - `WebSourceSchema`: `z.object({ url: httpUrlSchema, title: z.string().min(1).max(300), domain: z.string().min(1).max(255), publishedDate: z.string().max(64).optional() })`.
   - `canonicalizeWebSourceUrl(rawUrl: string): string | null`: parses `new URL(rawUrl)`, returns `null` if protocol is not `http:`/`https:`, lowercases protocol + hostname, strips leading `www.`, drops hash, trims trailing `/` from non-root pathname, keeps query string.
   - `mergeWebSources(existing: readonly WebSource[], incoming: readonly WebSource[], max = WEB_SOURCES_MAX_PER_TURN): WebSource[]`: preserves first occurrence per canonical URL, drops invalid URLs, stops at `max`.
2. Export `export * from './web-search.js';` in `packages/shared/src/index.ts`.
3. Add `'exa'` to `ProviderKindSchema` in `packages/shared/src/providers.ts`.
4. In `packages/shared/src/rest.ts`:
   - Add `webSources: z.array(WebSourceSchema).max(WEB_SOURCES_MAX_PER_TURN).default([])` to `RequestReceiptSchema`.
   - Add `webSearchAllowanceUsd` to `BILLING_PLANS`: `trial: 0.5`, `starter: 2`, `pro: 10`, `internal: null`.
   - Add `webSearch` object to `BillingResponseSchema`:
     ```ts
     webSearch: z
       .object({
         usedUsd: z.number().finite().nonnegative(),
         allowanceUsd: z.number().finite().nonnegative().nullable(),
       })
       .default({ usedUsd: 0, allowanceUsd: null }),
     ```
5. In `packages/shared/src/native-tools.ts`, add to `NativeToolInputs`:
   - `web_search`: `query` (`z.string().min(1).max(500)`), `topic` (`z.enum(['general', 'news']).optional()`), `depth` (`z.enum(['fast', 'auto', 'deep']).optional()`), `numResults` (`z.number().int().min(1).max(10).optional()`), `publishedAfter` (`workDate.optional()`), `publishedBefore` (`workDate.optional()`), `includeDomains` (`z.array(z.string().min(1).max(200)).max(20).optional()`), `excludeDomains` (`z.array(z.string().min(1).max(200)).max(20).optional()`).
   - `web_fetch`: `urls` (`z.array(z.string().min(1).max(2048)).min(1).max(5)`), `maxCharacters` (`z.number().int().min(500).max(20_000).optional()`), `fresh` (`z.boolean().optional()`).

- [ ] **Step 4: Run shared tests and typecheck to verify pass**

Run: `pnpm --filter @crewaid/shared test && pnpm --filter @crewaid/shared typecheck && pnpm --filter @crewaid/shared build`
Expected: PASS (all schema fixture tests and `web-search.test.ts` green).

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/web-search.ts packages/shared/src/web-search.test.ts packages/shared/src/providers.ts packages/shared/src/rest.ts packages/shared/src/native-tools.ts packages/shared/src/index.ts packages/shared/src/schemas.test.ts packages/shared/test-fixtures/native-tools.json
git commit -m "feat(shared): add Exa provider kind, web tool schemas, and WebSource contracts"
```

---

### Task 2: Prisma Schema, Migration & `AgentTurn.webSources` At-Rest Sealing

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`
- Create: `apps/orchestrator/prisma/migrations/<timestamp>_exa_web_search/migration.sql`
- Modify: `apps/orchestrator/src/prisma/message-sealing.ts`
- Modify: `apps/orchestrator/test/schema-contract.test.ts`
- Create: `apps/orchestrator/test/agent-turn-web-sources-sealing.test.ts`

**Interfaces:**
- Consumes: `sealJson` / `openJson` / `messageKeyring` in `apps/orchestrator/src/credentials/message-cipher.ts`.
- Produces:
  - Prisma enum `ProviderKind.EXA`, enum `WebSearchUsageKind { SEARCH, FETCH }`.
  - Prisma columns `AgentTurn.webSources Json?`, `UsageLedger.webSearchMicroUsd BigInt @default(0)`.
  - Prisma model `WebSearchCharge` (`id`, `userId`, `periodStart`, `kind`, `costMicroUsd BigInt`, `settledAt DateTime?`, `createdAt`, `@@index([userId, periodStart])`, relation on `User`).
  - `openStoredWebSources(stored: unknown, keyring?: Keyring | null): unknown` exported from `apps/orchestrator/src/prisma/message-sealing.ts`, plus `messageSealing()` sealing/opening `AgentTurn.webSources` on write/read and rejecting nested `AgentTurn` writes carrying `webSources`.

- [ ] **Step 1: Write failing unit tests for `AgentTurn.webSources` sealing and schema contract**

Create `apps/orchestrator/test/agent-turn-web-sources-sealing.test.ts` testing `messageSealing(() => testKeyring)`:
- Writing `agentTurn.updateMany({ where: { id }, data: { webSources: [{ url: 'https://example.com', title: 'Secret Title', domain: 'example.com' }] } })` passes a sealed `{ __crewaid_sealed_v1: ... }` envelope to the underlying query (no plaintext `'Secret Title'` or `'https://example.com'` in stored JSON).
- Reading an `agentTurn` (and reading a `bot` / `conversation` including `turns`) opens `webSources` back to the original array.
- `openStoredWebSources(sealedEnvelope, testKeyring)` returns the original array; `openStoredWebSources(null, testKeyring)` returns `null`; `openStoredWebSources([{ url: 'https://a.test', title: 'A', domain: 'a.test' }], testKeyring)` returns legacy plaintext array intact.
- Attempting a nested `AgentTurn` write carrying `webSources` under `Conversation` or `Bot` throws an error refusing nested writes.

Also update `apps/orchestrator/test/schema-contract.test.ts` to expect `'webSources'` on `AgentTurn`, `'webSearchMicroUsd'` on `UsageLedger`, and add `WebSearchCharge: ['id', 'userId', 'periodStart', 'kind', 'costMicroUsd', 'settledAt', 'createdAt']`.

- [ ] **Step 2: Run sealing and schema-contract tests to verify they fail**

Run: `pnpm --filter @crewaid/orchestrator test -- test/schema-contract.test.ts test/agent-turn-web-sources-sealing.test.ts`
Expected: FAIL (`schema-contract` misses new fields, `openStoredWebSources` does not exist).

- [ ] **Step 3: Update `schema.prisma`, generate SQL migration + Prisma client, and extend `message-sealing.ts`**

1. Edit `apps/orchestrator/prisma/schema.prisma`:
   - Add `EXA` to `enum ProviderKind` with doc comment explaining it is a web-search key that holds no models.
   - Add `webSources Json?` to `model AgentTurn` with comment noting it is sealed at rest by `messageSealing` (`agentTurn.webSources`) and opened explicitly by `owned-chat-hydration.ts`.
   - Add `webSearchMicroUsd BigInt @default(0)` to `model UsageLedger`.
   - Add `enum WebSearchUsageKind { SEARCH FETCH }` and `model WebSearchCharge` (`id`, `userId`, `user`, `periodStart`, `kind`, `costMicroUsd BigInt`, `settledAt DateTime?`, `createdAt DateTime @default(now())`, `@@index([userId, periodStart])`), plus `webSearchCharges WebSearchCharge[]` on `model User`.
2. Create the matching migration directory `apps/orchestrator/prisma/migrations/<YYYYMMDDHHMMSS>_exa_web_search/migration.sql` (using `prisma migrate diff` or `prisma migrate dev --create-only`), then run `pnpm db:generate` and verify `pnpm --filter @crewaid/orchestrator exec prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` exits `0`.
3. Update `apps/orchestrator/src/prisma/message-sealing.ts`:
   - Add `const AGENT_TURN = 'AgentTurn';` and `sealAgentTurn(data, keyring)` sealing `data['webSources']` with AAD `'agentTurn.webSources'` when `isJsonValue(data['webSources'])`.
   - Handle `AGENT_TURN` in `sealArguments` (also running `refuseNestedWrite` like `CONVERSATION`), `openRows` (`openJson(value['webSources'], 'agentTurn.webSources', keyring)`), and `refuseNestedWrite` (reject nested `AgentTurn` writes carrying `webSources`).
   - Export `openStoredWebSources(stored: unknown, keyring: Keyring | null = messageKeyring()): unknown` returning `stored === null || stored === undefined ? stored : openJson(stored, 'agentTurn.webSources', keyring)`.

- [ ] **Step 4: Run schema, migration diff, and sealing tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator test -- test/schema-contract.test.ts test/agent-turn-web-sources-sealing.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/prisma/schema.prisma apps/orchestrator/prisma/migrations apps/orchestrator/src/prisma/message-sealing.ts apps/orchestrator/test/schema-contract.test.ts apps/orchestrator/test/agent-turn-web-sources-sealing.test.ts
git commit -m "feat(db): add Exa provider enum, web search billing tables, and sealed AgentTurn.webSources"
```

---

### Task 3: BYOK `exa` Provider Connection (Orchestrator & Desktop Settings → Connections)

**Files:**
- Modify: `apps/orchestrator/src/providers/provider-connections.service.ts`
- Modify: `apps/orchestrator/src/models/tanstack/text-adapter.ts`
- Modify: `apps/desktop/src/renderer/settings/connectionsState.ts`
- Modify: `apps/desktop/src/renderer/settings/ConnectionCard.tsx`
- Modify: `apps/desktop/src/renderer/i18n/messages/en/settings.ts`
- Modify: `apps/orchestrator/test/mod-ai-01-adapters.test.ts`
- Create: `apps/orchestrator/test/exa-provider-connection.test.ts`
- Modify: `apps/desktop/test/connectionsState.test.ts`
- Modify: `apps/desktop/test/connectionsPane.test.tsx`

**Interfaces:**
- Consumes: `ProviderKind` (`'exa'`) from Task 1; Prisma `ProviderKind.EXA` from Task 2.
- Produces:
  - `ProviderConnectionsService` supports CRUD + encrypted key storage for `kind: 'exa'`, enforces one `exa` connection per user (409 on duplicate), and rejects `createModel` with 400 (`'an Exa connection is a web search key — it has no models'`).
  - `buildTextAdapter` rejects `kind: 'exa'` with `ProviderConfigError('an Exa connection is a web search key, not a model provider')`.
  - Desktop `addableKinds()` includes `{ kind: 'exa', label: providerLabel('exa'), blocked: taken.has('exa') ? ... : null }` on both Cloud and Self-hosted; `ConnectionCard` renders the key-only web-search description instead of a models section.

- [ ] **Step 1: Write failing tests for BYOK `exa` connection on orchestrator and desktop**

1. Create `apps/orchestrator/test/exa-provider-connection.test.ts` (unit tests with stubbed `PrismaService` and `CredentialService`):
   - `create(userId, { kind: 'exa', name: 'Exa', apiKey: 'exa-key' })` creates `kind: 'EXA'`, stores encrypted credential via `credentials.setCredential`, returns `hasCredential: true` with no plaintext key.
   - Second `create(userId, { kind: 'exa', name: 'Exa 2' })` throws `ConflictException`.
   - `createModel(userId, connectionId, ...)` on an `EXA` connection throws `BadRequestException` matching `/web search key/`.
2. Add assertion in `apps/orchestrator/test/mod-ai-01-adapters.test.ts`:
   - `expect(() => build(openrouter, { kind: 'exa' })).toThrow(/web search key, not a model provider/);`
3. Update `apps/desktop/test/connectionsState.test.ts` and `apps/desktop/test/connectionsPane.test.tsx`:
   - `addableKinds([], 'elevenlabs')` includes `{ kind: 'exa', label: 'Exa (web search)', blocked: null }`.
   - `addableKinds([exaConnection], 'elevenlabs')` marks `'exa'` as `blocked` (`'Already connected'`).
   - Rendering `ConnectionCard` with `kind: 'exa'` (`defaultExpanded`) displays the web-search key explanation and omits the `"Add model"` button.

- [ ] **Step 2: Run orchestrator and desktop connection tests to verify they fail**

Run: `pnpm --filter @crewaid/orchestrator test -- test/exa-provider-connection.test.ts test/mod-ai-01-adapters.test.ts && pnpm --filter @crewaid/desktop test -- test/connectionsState.test.ts test/connectionsPane.test.tsx`
Expected: FAIL (type/runtime errors for missing `'exa'` mapping).

- [ ] **Step 3: Implement `exa` connection support in orchestrator and desktop**

1. In `apps/orchestrator/src/providers/provider-connections.service.ts`:
   - Add `exa: 'EXA'` to `DB_KIND` and `EXA: 'exa'` to `WIRE_KIND`.
   - Replace `SPEECH_KINDS` with `KEY_ONLY_KINDS: ReadonlySet<DbProviderKind> = new Set(['ELEVENLABS', 'FISH', 'EXA'])`.
   - In `createModel`, reject `KEY_ONLY_KINDS.has(connection.kind)` with `'an Exa connection is a web search key — it has no models'` when `connection.kind === 'EXA'`, keeping the existing speech message for `ELEVENLABS`/`FISH`.
2. In `apps/orchestrator/src/models/tanstack/text-adapter.ts`:
   - Narrow `BuiltTextAdapter.kind` to `Exclude<ProviderBinding['kind'], 'crewaid' | 'elevenlabs' | 'fish' | 'exa'>`.
   - Add `case 'exa': throw new ProviderConfigError('an Exa connection is a web search key, not a model provider');`.
3. In `apps/desktop/src/renderer/i18n/messages/en/settings.ts`:
   - Add `'settings.provider.exa': 'Exa (web search)'`.
   - Add `'settings.connection.webSearchKey': 'Web search key — used by your bots to search the web and read pages without opening a browser.'`.
4. In `apps/desktop/src/renderer/settings/connectionsState.ts`:
   - Add `exa: () => t('settings.provider.exa')` to `KIND_LABELS`.
   - Append `{ kind: 'exa', label: providerLabel('exa'), blocked: taken.has('exa') ? t('settings.provider.alreadyConnected') : null }` in `addableKinds()`.
5. In `apps/desktop/src/renderer/settings/ConnectionCard.tsx`:
   - Extend the key-only card body branch (`connection.kind === 'elevenlabs' || connection.kind === 'fish' || connection.kind === 'exa'`) to render `t('settings.connection.webSearchKey')` when `connection.kind === 'exa'`.

- [ ] **Step 4: Run tests and i18n check to verify pass**

Run: `pnpm --filter @crewaid/orchestrator test -- test/exa-provider-connection.test.ts test/mod-ai-01-adapters.test.ts && pnpm --filter @crewaid/desktop test -- test/connectionsState.test.ts test/connectionsPane.test.tsx && pnpm i18n:check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/providers/provider-connections.service.ts apps/orchestrator/src/models/tanstack/text-adapter.ts apps/desktop/src/renderer/settings/connectionsState.ts apps/desktop/src/renderer/settings/ConnectionCard.tsx apps/desktop/src/renderer/i18n/messages/en/settings.ts apps/orchestrator/test/mod-ai-01-adapters.test.ts apps/orchestrator/test/exa-provider-connection.test.ts apps/desktop/test/connectionsState.test.ts apps/desktop/test/connectionsPane.test.tsx
git commit -m "feat(connections): support BYOK Exa web search key in orchestrator and Settings"
```

---

### Task 4: Core `WebSearchEngine`, Native-`fetch` `ExaWebSearchEngine`, `HOSTED_WEB_SEARCH` Port & `WebSearchService`

**Files:**
- Create: `apps/orchestrator/src/web-search/hosted-web-search.port.ts`
- Create: `apps/orchestrator/src/web-search/web-search-engine.ts`
- Create: `apps/orchestrator/src/web-search/exa-web-search.engine.ts`
- Create: `apps/orchestrator/src/web-search/web-search.service.ts`
- Create: `apps/orchestrator/src/web-search/web-search.module.ts`
- Modify: `apps/orchestrator/src/config/environment.ts`
- Modify: `apps/orchestrator/src/app.module.ts`
- Modify: `apps/orchestrator/src/bots/bots.module.ts`
- Modify: `apps/orchestrator/src/chat/chat-delivery.module.ts`
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`
- Modify: `infra/compose/.env.example`
- Create: `apps/orchestrator/test/exa-web-search-engine.test.ts`
- Create: `apps/orchestrator/test/web-search.service.test.ts`

**Interfaces:**
- Consumes: `WebSource`, `canonicalizeWebSourceUrl` from Task 1; `PrismaService`, `CredentialService`.
- Produces:
  - `HOSTED_WEB_SEARCH = Symbol('HOSTED_WEB_SEARCH')`
  - `WebSearchAllowanceExhaustedError` (`readonly reason: 'no_plan' | 'exhausted'`)
  - `HostedWebSearch`:
    ```ts
    export interface HostedWebSearch {
      readonly apiKey: string;
      isAvailable(userId: string): Promise<boolean>;
      meter<T>(
        userId: string,
        kind: 'search' | 'fetch',
        estimateMicroUsd: number,
        run: () => Promise<{ readonly value: T; readonly costMicroUsd: number }>,
      ): Promise<T>;
    }
    ```
  - `WebSearchEngine` (`search(apiKey, query, signal?)`, `fetch(apiKey, query, signal?)`) + `WebSearchRequestError` (`code: 'unauthorized' | 'rate_limited' | 'quota_exceeded' | 'bad_request' | 'timeout' | 'unreachable' | 'malformed'`).
  - `WEB_SEARCH_FALLBACK_MICRO_USD = { fast: 4_000, auto: 7_000, deep: 12_000, fetchPerUrl: 1_000 } as const`.
  - `WebSearchService`: `isAvailable(userId: string): Promise<boolean>`, `search(userId: string, query: WebSearchQuery, signal?: AbortSignal): Promise<WebSearchResponse>`, `fetch(userId: string, query: WebFetchQuery, signal?: AbortSignal): Promise<WebFetchResponse>`.
  - `WebSearchModule` exporting `WebSearchService`.

- [ ] **Step 1: Write failing tests for `ExaWebSearchEngine` and `WebSearchService`**

1. Create `apps/orchestrator/test/exa-web-search-engine.test.ts` (injecting mock `fetch`):
   - **General search (`depth: 'auto'`):** sends `POST https://api.exa.ai/search` with header `x-api-key`, body `{ query, type: 'auto', numResults: 5, contents: { highlights: { maxCharacters: 1200 } } }`, omits `category`, `useAutoprompt`, `livecrawl`, `maxAgeHours`; reads `costDollars.total: 0.007` -> `costMicroUsd: 7_000`.
   - **News search (`depth: 'auto'`, `topic: 'news'`, `publishedAfter: '2026-12-01'`, `publishedBefore: '2026-12-28'`, `includeDomains`, `excludeDomains`):** sends `category: 'news'`, `startPublishedDate: '2026-12-01T00:00:00.000Z'`, `endPublishedDate: '2026-12-28T23:59:59.999Z'`, `contents: { highlights: { maxCharacters: 1200 }, maxAgeHours: 24 }`.
   - **Review Focus #1 — `depth: 'fast'` (`type: 'lite'`) with `topic: 'news'` and date filters:** sends `type: 'lite'`, `category: 'news'`, and UTC date bounds, and **omits `contents.maxAgeHours`**; when `costDollars` is absent, falls back to `costMicroUsd: 4_000`.
   - **Review Focus #2 — `POST /contents` mixed `statuses[]` on HTTP 200:** requesting 3 URLs where 2 succeed and 1 returns `{ id: url3, status: 'error', error: { tag: 'CRAWL_TIMEOUT' } }` returns 2 pages with `text` + 1 page with `error` containing `'CRAWL_TIMEOUT'`, populates `sources` with only the 2 successful URLs, sends `text: { maxCharacters }`, `highlights: false`, `livecrawlTimeout: 10000`, sends `maxAgeHours: 0` only when `fresh: true`, and computes fallback `costMicroUsd: 2_000` when `costDollars` is omitted.
   - **Error sanitization & timeouts:** maps HTTP 401 -> `unauthorized`, 402 -> `quota_exceeded`, 429 -> `rate_limited`, 400 -> `bad_request`, abort/timeout -> `timeout`, network error -> `unreachable`, invalid JSON -> `malformed`; asserts error message never echoes raw upstream body or API key.
   - **Base URL validation:** rejects non-`https:` `EXA_API_BASE_URL` when `NODE_ENV === 'production'`.
2. Create `apps/orchestrator/test/web-search.service.test.ts`:
   - User with `ACTIVE` BYOK `EXA` connection -> `isAvailable` is `true`; `search`/`fetch` use decrypted BYOK key and **do not call** `hosted.meter` even when `HOSTED_WEB_SEARCH` is bound.
   - User with `DISABLED` or `NEEDS_CREDENTIAL` `EXA` connection and no hosted port -> `isAvailable` is `false`.
   - User with no BYOK key + `HOSTED_WEB_SEARCH` bound -> `isAvailable` delegates to `hosted.isAvailable(userId)`; `search` wraps engine call in `hosted.meter(userId, 'search', estimate, ...)` and `fetch` wraps in `hosted.meter(userId, 'fetch', 1_000 * urls.length, ...)`.
   - Neither BYOK nor hosted -> `isAvailable` is `false`; `search`/`fetch` throw `WebSearchRequestError('unauthorized', ...)`.

- [ ] **Step 2: Run new unit tests to verify they fail**

Run: `pnpm --filter @crewaid/orchestrator test -- test/exa-web-search-engine.test.ts test/web-search.service.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement core `web-search/` module, env registration, and allowlist entry**

1. Create `apps/orchestrator/src/web-search/hosted-web-search.port.ts` defining `HOSTED_WEB_SEARCH`, `HostedWebSearch`, and `WebSearchAllowanceExhaustedError`.
2. Create `apps/orchestrator/src/web-search/web-search-engine.ts` defining `WebSearchQuery`, `WebSearchResultItem`, `WebSearchResponse`, `WebFetchQuery`, `WebFetchPage`, `WebFetchResponse`, `WebSearchErrorCode`, `WebSearchRequestError`, `WEB_SEARCH_FALLBACK_MICRO_USD`, `WEB_SEARCH_ENGINE` token, and `WebSearchEngine`.
3. Create `apps/orchestrator/src/web-search/exa-web-search.engine.ts`:
   - Implements `WebSearchEngine` using Node 22 `fetch` (accepting optional `fetchImpl` & `baseUrl` constructor options for unit tests; defaults to validated `EXA_API_BASE_URL` or `'https://api.exa.ai'`).
   - Timeouts: `20_000` ms for `fast`/`auto` search and `fetch`; `45_000` ms for `deep` search; combined via `AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])])`.
   - Normalizes each result's `domain` via `new URL(url).hostname.replace(/^www\./, '')`, filters out non-`http:`/`https:` URLs, sanitizes all HTTP/network errors into coarse `WebSearchRequestError` codes without upstream bodies or keys.
   - Reads `costDollars.total` when finite (`Math.max(0, Math.round(total * 1_000_000))`); otherwise uses `WEB_SEARCH_FALLBACK_MICRO_USD`.
4. Create `apps/orchestrator/src/web-search/web-search.service.ts`:
   - Injects `PrismaService`, `CredentialService`, `WEB_SEARCH_ENGINE`, and `@Optional() @Inject(HOSTED_WEB_SEARCH)`.
   - Queries `prisma.providerConnection.findFirst({ where: { userId, kind: 'EXA', state: 'ACTIVE', credentialCiphertext: { not: null } }, select: { id: true } })`, decrypts via `credentials.getCredential(userId, row.id)`.
   - Implements precedence: BYOK (unmetered) -> `hosted` (metered) -> unavailable.
5. Create `apps/orchestrator/src/web-search/web-search.module.ts` importing `PrismaModule` and `CredentialsModule`, providing `ExaWebSearchEngine` under `WEB_SEARCH_ENGINE` and `WebSearchService`, exporting `WebSearchService`.
6. Import `WebSearchModule` in `AppModule`, `BotsModule`, and `ChatDeliveryModule`.
7. Add `'EXA_API_BASE_URL'` to `ENVIRONMENT_VARIABLES` and optional URL validation in `apps/orchestrator/src/config/environment.ts`, document `EXA_API_BASE_URL` and `CREWAID_EXA_API_KEY` in `infra/compose/.env.example`, and register `WebSearchService` `providerConnection.findFirst` (`ownershipToken: 'userId'`) in `apps/orchestrator/test/prisma-allowlist.test.ts`.

- [ ] **Step 4: Run web-search, environment-schema, and prisma-allowlist tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator test -- test/exa-web-search-engine.test.ts test/web-search.service.test.ts test/prisma-allowlist.test.ts test/environment-schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/web-search apps/orchestrator/src/config/environment.ts apps/orchestrator/src/app.module.ts apps/orchestrator/src/bots/bots.module.ts apps/orchestrator/src/chat/chat-delivery.module.ts apps/orchestrator/test/prisma-allowlist.test.ts apps/orchestrator/test/exa-web-search-engine.test.ts apps/orchestrator/test/web-search.service.test.ts infra/compose/.env.example
git commit -m "feat(web-search): add core WebSearchEngine, Exa native-fetch driver, and WebSearchService"
```

---

### Task 5: Cloud `ee/billing` Hosted Web Search Metering & Plan Usage Meter

**Files:**
- Modify: `apps/orchestrator/src/ee/billing/billing.config.ts`
- Modify: `apps/orchestrator/src/ee/auth/better-auth-schema.config.ts`
- Modify: `apps/orchestrator/src/ee/billing/entitlement.ts`
- Create: `apps/orchestrator/src/ee/billing/hosted-web-search.service.ts`
- Modify: `apps/orchestrator/src/ee/billing/worker-billing.module.ts`
- Modify: `apps/orchestrator/src/ee/billing/billing.service.ts`
- Modify: `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`
- Modify: `apps/orchestrator/test/ee/billing-config.test.ts`
- Modify: `apps/orchestrator/test/ee/billing-entitlement.test.ts`
- Modify: `apps/orchestrator/test/ee/worker-billing.module.test.ts`
- Modify: `apps/orchestrator/test/ee/billing.integration.test.ts`
- Create: `apps/orchestrator/test/ee/hosted-web-search.test.ts`
- Modify: `apps/desktop/src/renderer/settings/billingState.ts`
- Modify: `apps/desktop/src/renderer/i18n/messages/en/settings.ts`
- Modify: `apps/desktop/test/planPane.test.tsx`
- Modify: `apps/desktop/test/planGate.test.tsx`
- Modify: `apps/desktop/test/accountSettings.test.tsx`

**Interfaces:**
- Consumes: `HOSTED_WEB_SEARCH`, `HostedWebSearch`, `WebSearchAllowanceExhaustedError` from Task 4; `BILLING_PLANS.*.webSearchAllowanceUsd`, `BillingResponseSchema.shape.webSearch` from Task 1; `UsageLedger.webSearchMicroUsd`, `WebSearchCharge` from Task 2.
- Produces:
  - `BillingConfig.exaKey` / `WorkerBillingConfig.exaKey` (`string | null` from `CREWAID_EXA_API_KEY`).
  - `Entitlement.webSearchAllowanceMicroUsd: number | null` (`0` for `NO_PLAN`, `500_000` trial, `2_000_000` starter, `10_000_000` pro, `null` internal).
  - `HostedWebSearchService implements HostedWebSearch`, registered under `HOSTED_WEB_SEARCH` in `meteringProviders()` whenever `config.exaKey !== null`.
  - `BillingService.status(userId)` returns `webSearch: { usedUsd, allowanceUsd }`.
  - Desktop `meters(billing, now)` includes a 5th **Web search** USD meter (`usageGlance` stays `.slice(0, 2)`).

- [ ] **Step 1: Write failing tests for Cloud config, entitlements, `HostedWebSearchService`, `GET /billing`, and PlanPane meter**

1. Create `apps/orchestrator/test/ee/hosted-web-search.test.ts` (mirroring `apps/orchestrator/test/ee/hosted-voice.test.ts`):
   - **Review Focus #4 — `isAvailable(userId)`:** returns `false` for `plan: 'none'` (canceled, unsubscribed, `past_due`), `true` for `trial`/`starter`/`pro`/`internal`, and **still `true`** when an active plan's `webSearchMicroUsd` has reached 100% of its allowance.
   - **`meter()` happy path:** upserts `UsageLedger`, atomically increments `webSearchMicroUsd` with `{ lt: BigInt(allowanceMicroUsd) }`, inserts `WebSearchCharge` (`kind: 'SEARCH'` or `'FETCH'`), runs callback, settles `WebSearchCharge.costMicroUsd` + adjusts `UsageLedger.webSearchMicroUsd` by `actual - reserved`.
   - **Error rollback:** when `run()` throws, settles charge to `0n` and restores reserved `webSearchMicroUsd`, then rethrows original error.
   - **Exhaustion & no-plan refusal:** throws `WebSearchAllowanceExhaustedError('no_plan')` when `entitlement.period === null || entitlement.webSearchAllowanceMicroUsd === 0`; throws `WebSearchAllowanceExhaustedError('exhausted')` when conditional `updateMany` returns `count: 0`.
   - **Internal unlimited:** when `webSearchAllowanceMicroUsd === null`, skips `lt` guard and still records `WebSearchCharge` + `UsageLedger.webSearchMicroUsd`.
2. Extend `apps/orchestrator/test/ee/billing-config.test.ts`, `billing-entitlement.test.ts`, `worker-billing.module.test.ts`, and `billing.integration.test.ts` for `CREWAID_EXA_API_KEY`, `webSearchAllowanceMicroUsd` across all plans (`none`, `trial`, `starter`, `pro`, `internal`), `HOSTED_WEB_SEARCH` export when `exaKey` is configured vs omitted, and `GET /billing` returning `webSearch`.
3. Update `BillingResponse` fixtures in `apps/desktop/test/planPane.test.tsx`, `apps/desktop/test/planGate.test.tsx`, and `apps/desktop/test/accountSettings.test.tsx` to include `webSearch`, and add assertions in `planPane.test.tsx` verifying `meters()` and `PlanView` render the **Web search** USD meter (`"$1.75 of $2.00 left"`, `"Unlimited"` on internal, `"Used up"` at 100%) while `usageGlance()` still returns only the first 2 meters (compute + included model).

- [ ] **Step 2: Run EE billing and Desktop PlanPane tests to verify they fail**

Run: `pnpm --filter @crewaid/orchestrator test -- test/ee/hosted-web-search.test.ts test/ee/billing-config.test.ts test/ee/billing-entitlement.test.ts test/ee/worker-billing.module.test.ts && pnpm --filter @crewaid/desktop test -- test/planPane.test.tsx test/planGate.test.tsx test/accountSettings.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement Cloud metering and Desktop PlanPane meter**

1. `apps/orchestrator/src/ee/billing/billing.config.ts`: add `readonly exaKey: string | null` to `BillingConfig` & `WorkerBillingConfig`, populated from `value('CREWAID_EXA_API_KEY') || null` in `meteringConfig`. Add `exaKey: null` to `apps/orchestrator/src/ee/auth/better-auth-schema.config.ts`.
2. `apps/orchestrator/src/ee/billing/entitlement.ts`: add `readonly webSearchAllowanceMicroUsd: number | null` to `Entitlement`, `0` on `NO_PLAN`, `limits.webSearchAllowanceUsd` (`null`) on `internal`, `Math.round(limits.webSearchAllowanceUsd * 1_000_000)` on `trial`/`starter`/`pro`.
3. Create `apps/orchestrator/src/ee/billing/hosted-web-search.service.ts` mirroring `HostedVoiceService`:
   - `isAvailable(userId)`: `const entitlement = await this.ledger.entitlementFor(userId); return entitlement.period !== null && entitlement.webSearchAllowanceMicroUsd !== 0;`.
   - `meter(userId, kind, estimateMicroUsd, run)`: checks entitlement (throws `WebSearchAllowanceExhaustedError('no_plan')`), atomically reserves `BigInt(Math.max(1, Math.round(estimateMicroUsd)))` on `UsageLedger.webSearchMicroUsd` with `lt: BigInt(limit)` when `limit !== null` (throws `WebSearchAllowanceExhaustedError('exhausted')` on `count === 0`), creates `WebSearchCharge`, settles with 3-attempt exponential backoff (to `0n` on throw, else `BigInt(Math.max(0, Math.round(outcome.costMicroUsd)))`).
4. `apps/orchestrator/src/ee/billing/worker-billing.module.ts`: in `meteringProviders()`, register `HostedWebSearchService` and `{ provide: HOSTED_WEB_SEARCH, useExisting: HostedWebSearchService }` and export `HOSTED_WEB_SEARCH` when `config.exaKey !== null`.
5. `apps/orchestrator/src/ee/billing/billing.service.ts`: add `webSearchMicroUsd: true` to `usageLedger.findUnique` select and return `webSearch: { usedUsd: Number(usage?.webSearchMicroUsd ?? 0n) / 1_000_000, allowanceUsd: entitlement.webSearchAllowanceMicroUsd === null ? null : entitlement.webSearchAllowanceMicroUsd / 1_000_000 }`.
6. Register all `HostedWebSearchService` Prisma call sites (`$transaction`, `usageLedger.upsert`, `usageLedger.updateMany`, `webSearchCharge.create`, `webSearchCharge.findFirst`, `webSearchCharge.updateMany`) in `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`.
7. Add `'settings.meter.webSearch': 'Web search'` to `apps/desktop/src/renderer/i18n/messages/en/settings.ts` and append the `webSearch` meter row to `meters()` in `apps/desktop/src/renderer/settings/billingState.ts` using `format: usd`.

- [ ] **Step 4: Run EE billing, allowlist, and Desktop PlanPane tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator test -- test/ee/hosted-web-search.test.ts test/ee/billing-config.test.ts test/ee/billing-entitlement.test.ts test/ee/worker-billing.module.test.ts test/ee/prisma-allowlist-ee.test.ts && pnpm --filter @crewaid/desktop test -- test/planPane.test.tsx test/planGate.test.tsx test/accountSettings.test.tsx && pnpm i18n:check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/ee/billing apps/orchestrator/src/ee/auth/better-auth-schema.config.ts apps/orchestrator/test/ee apps/desktop/src/renderer/settings/billingState.ts apps/desktop/src/renderer/i18n/messages/en/settings.ts apps/desktop/test/planPane.test.tsx apps/desktop/test/planGate.test.tsx apps/desktop/test/accountSettings.test.tsx
git commit -m "feat(billing): meter hosted Exa web search usage and display Plan & usage meter"
```

---

### Task 6: `web_search` / `web_fetch` Built-in Tools, Turn Assembly, `/` Palette, Prompt Instructions & `AgentTurn.webSources` Hydration

**Files:**
- Create: `apps/orchestrator/src/agent/web-search-tools.ts`
- Modify: `apps/orchestrator/src/agent/tool-vocabulary.ts`
- Modify: `apps/orchestrator/src/agent/agent-instructions.ts`
- Modify: `apps/orchestrator/src/agent/turn-assembly.ts`
- Modify: `apps/orchestrator/src/agent/tools.controller.ts`
- Modify: `apps/orchestrator/src/chat/run-producer.service.ts`
- Modify: `apps/orchestrator/src/agent/execution/execution-backend.port.ts`
- Modify: `apps/orchestrator/src/agent/execution/run-execution-state.ts`
- Modify: `apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts`
- Modify: `apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts`
- Modify: `apps/orchestrator/src/agent/persistence/owned-chat-hydration.ts`
- Create: `apps/orchestrator/test/web-search-tools.test.ts`
- Modify: `apps/orchestrator/test/tools-controller.test.ts`
- Create: `apps/orchestrator/test/web-sources-hydration.test.ts`

**Interfaces:**
- Consumes: `NativeToolInputs.{web_search,web_fetch}`, `WebSource`, `WebSourceSchema`, `mergeWebSources`, `RequestReceipt` from Task 1; `openStoredWebSources` from Task 2; `WebSearchService`, `WebSearchRequestError`, `WebSearchAllowanceExhaustedError` from Task 4.
- Produces:
  - `webSearchTools(deps: { readonly webSearch: WebSearchService; readonly recordWebSources?: (sources: readonly WebSource[]) => void }): RegisteredTool[]` (returns `web_search` and `web_fetch` with `{ ...OBSERVING_BUILTIN, forbidSecretResolution: true }`).
  - `EAGER_CORE_TOOLS` includes `'web_search'` and `'web_fetch'`.
  - `AssembledTurn.readWebSources: () => readonly WebSource[]`, wired through `ExecutionRequest.readWebSources` -> `RunExecutionState` -> `persistence.progress({ ..., webSources })` -> `tx.agentTurn.updateMany({ data: { ..., webSources } })`.
  - `AgentInstructionsInput.hasWebSearch?: boolean` rendering `WEB_SEARCH_INSTRUCTIONS` in `botPrefix`.
  - `ToolsController.list(@CurrentUser() principal: Principal): Promise<ToolInfo[]>` appending `web_search` and `web_fetch` when `await this.webSearch?.isAvailable(principal.userId)` is `true`.
  - `requestReceipts` (`owned-chat-hydration.ts`) selects `r."webSources"`, opens via `openStoredWebSources`, validates via `WebSourceSchema`, and returns merged/deduplicated `RequestReceipt.webSources`.

- [ ] **Step 1: Write failing tests for tools, turn assembly, `/` palette, instructions, and `slim` hydration**

1. Create `apps/orchestrator/test/web-search-tools.test.ts`:
   - Verifies both `web_search` and `web_fetch` declare `behavior.effect === 'read'`, `behavior.authority === false`, `behavior.failure.kind === 'isolate'`, and `behavior.forbidSecretResolution === true`.
   - `web_search` invokes `webSearch.search`, calls `recordWebSources` with returned sources, and returns `{ query, results: [{ title, url, domain, publishedDate?, highlights }] }`.
   - `web_fetch` validates URLs (`javascript:` / invalid string returns `"web_fetch failed: ..."` recovery message without calling `webSearch.fetch`), caps combined page text across 5 URLs to `<= 40_000` chars, records only successful pages into `recordWebSources` (Review Focus #2), and returns `{ pages: [{ url, title, domain, publishedDate?, text?, error? }] }`.
   - **Review Focus #4 — Exhaustion handling:** catching `WebSearchAllowanceExhaustedError('exhausted')` returns `"web_search failed: ..."` mentioning monthly allowance and **Settings → Connections** (does not throw); catching `WebSearchAllowanceExhaustedError('no_plan')` returns `"web_search failed: ..."` mentioning active Cloud plan and **Settings → Connections**; catching `WebSearchRequestError` returns `"web_search failed: ..."` without leaking upstream details.
   - `agentInstructions({ hasWebSearch: true })` includes `web_search` / `web_fetch`, inline `[Source Title](url)` citation guidance, and reserving browser for screenshots/interaction/sign-in; `hasWebSearch: false` omits it.
   - `assembleTurn` includes `web_search` & `web_fetch` in `resolvedTools.toolSet` and sets `instructions.hasWebSearch: true` when `webSearch.isAvailable` is `true`, omits them when `false`, and degrades safely to `false` with a warning when `isAvailable` rejects.
2. Update `apps/orchestrator/test/tools-controller.test.ts` (converting existing `controller.list(...)` calls to `await controller.list(...)`):
   - `ToolsController.list(principal)` includes `web_search` (`alias: 'web-search'`, `reach: 'automatic'`, `origin: 'builtin'`) and `web_fetch` (`alias: 'read-url'`) when `webSearch.isAvailable(userId)` returns `true`, and omits both when `false` or when `WebSearchService` is not injected.
3. Create `apps/orchestrator/test/web-sources-hydration.test.ts` (**Review Focus #3**):
   - Verifies `hydrateOwnedChat` (`view: 'slim'`) opens sealed `AgentTurn.webSources` across multiple closed runs for one `triggerId`, merges and deduplicates them in order onto `RequestReceipt.webSources`, tolerates `null`, tolerates legacy plaintext JSON arrays, and ignores malformed non-array `webSources` values without throwing.

- [ ] **Step 2: Run new tool, controller, and hydration tests to verify they fail**

Run: `pnpm --filter @crewaid/orchestrator test -- test/web-search-tools.test.ts test/tools-controller.test.ts test/web-sources-hydration.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement tools, vocabulary, instructions, turn assembly, persistence, `/` palette, and hydration**

1. Create `apps/orchestrator/src/agent/web-search-tools.ts`:
   - Export `WEB_SEARCH_TOOL_DESCRIPTIONS` (shared by `webSearchTools` and `ToolsController` so descriptions never drift).
   - `WEB_SEARCH_BEHAVIOR: ToolBehavior = { ...OBSERVING_BUILTIN, forbidSecretResolution: true }`.
   - `web_search`: calls `webSearch.search(context.userId, input, signal)`, invokes `recordWebSources?.(response.sources)`, returns `{ query: input.query, results }`. Catches `WebSearchAllowanceExhaustedError` & `WebSearchRequestError` -> returns `"web_search failed: <plain recovery sentence>"` (so `toolResultFailed` automatically flags it).
   - `web_fetch`: validates each URL parses as `http:`/`https:`, calls `webSearch.fetch(context.userId, ...)`, truncates combined page text across the returned pages to a `40_000`-character budget (splitting evenly or trimming tail cleanly so every successful page stays readable), invokes `recordWebSources?.(response.sources)` (only successful pages), returns `{ pages }`. Catches errors -> `"web_fetch failed: <plain recovery sentence>"`.
2. Update `apps/orchestrator/src/agent/tool-vocabulary.ts` with exact spec entries:
   - `web_search`: `{ alias: 'web-search', label: 'Search the web', summary: 'Searches the web and recent news and returns cited excerpts.' }`
   - `web_fetch`: `{ alias: 'read-url', label: 'Read web pages', summary: 'Reads clean text from one or more web URLs without opening the browser.' }`
3. Update `apps/orchestrator/src/agent/agent-instructions.ts`:
   - Add `WEB_SEARCH_INSTRUCTIONS` constant and `readonly hasWebSearch?: boolean` on `AgentInstructionsInput`; append `WEB_SEARCH_INSTRUCTIONS` inside `botPrefix` when `input?.hasWebSearch === true`.
4. Update `apps/orchestrator/src/agent/turn-assembly.ts`:
   - Add `'web_search'` and `'web_fetch'` to `EAGER_CORE_TOOLS`.
   - Add `readonly webSearch?: WebSearchService | undefined` to `TurnAssemblyServices`.
   - In `assembleTurn`'s `Promise.all`, check `services.webSearch?.isAvailable(userId)` (catch -> `logger.warn('turn.web_search.unavailable', ...)` -> `false`).
   - Hold `let webSources: WebSource[] = [];` and `recordWebSources = (incoming) => { webSources = mergeWebSources(webSources, incoming); };`.
   - When available, append `...webSearchTools({ webSearch: services.webSearch, recordWebSources })` to `services.tools.resolveFor(toolContext, [...])`, set `hasWebSearch: true` on `instructions`, and return `readWebSources: () => webSources` on `AssembledTurn`.
5. Wire `webSearch` + `readWebSources` into run execution & persistence:
   - `apps/orchestrator/src/chat/run-producer.service.ts`: inject `@Optional() @Inject(WebSearchService) private readonly webSearch?: WebSearchService`, pass `webSearch: this.webSearch` to `assembleTurn`, and pass `readWebSources: assembled.readWebSources` on `ExecutionRequest`.
   - `apps/orchestrator/src/agent/execution/execution-backend.port.ts`: add `readonly readWebSources?: () => readonly WebSource[];` to `ExecutionRequest`.
   - `apps/orchestrator/src/agent/execution/run-execution-state.ts`: add `readonly webSources?: readonly WebSource[];` to `TanStackExecutionPersistence.progress` input, store optional `readWebSources` on `RunExecutionState` (attached in `tanstack-execution-backend.ts`), and include `...(sources.length > 0 ? { webSources: sources } : {})` in `state.billingProgress()` (which `run-checkpoint.ts` and `run-lifecycle-middleware.ts` already spread into every `persistence.progress(...)` call).
   - `apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts`: accept `webSources` in `progress(...)` and write `...(webSources !== undefined && webSources.length > 0 ? { webSources } : {})` on `tx.agentTurn.updateMany` (automatically sealed by `messageSealing` from Task 2).
6. Update `apps/orchestrator/src/agent/persistence/owned-chat-hydration.ts`:
   - Add `readonly webSources: unknown;` to `ReceiptRun` and select `r."webSources"` in `requestReceipts`'s `$queryRaw`.
   - For each closed run, safely decode via `parseRunWebSources(run.webSources)`: calls `openStoredWebSources(raw)` inside `try/catch`, parses array entries with `WebSourceSchema.safeParse` (skipping malformed values), and merges across `closed` runs with `mergeWebSources` into `receipt.webSources`.
7. Update `apps/orchestrator/src/agent/tools.controller.ts`:
   - Inject `@Optional() @Inject(WebSearchService) private readonly webSearch?: WebSearchService`.
   - Make `list(@CurrentUser() principal: Principal): Promise<ToolInfo[]>` async; when `await this.webSearch?.isAvailable(principal.userId)` is `true`, append `ToolInfo` entries for `'web_search'` and `'web_fetch'` using `vocabularyFor`, `WEB_SEARCH_TOOL_DESCRIPTIONS`, `reach: 'automatic'`, `origin: 'builtin'` (only if not already in `infos`).

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator test -- test/web-search-tools.test.ts test/tools-controller.test.ts test/web-sources-hydration.test.ts test/lazy-tools.test.ts test/prisma-allowlist.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/agent/web-search-tools.ts apps/orchestrator/src/agent/tool-vocabulary.ts apps/orchestrator/src/agent/agent-instructions.ts apps/orchestrator/src/agent/turn-assembly.ts apps/orchestrator/src/agent/tools.controller.ts apps/orchestrator/src/chat/run-producer.service.ts apps/orchestrator/src/agent/execution/execution-backend.port.ts apps/orchestrator/src/agent/execution/run-execution-state.ts apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts apps/orchestrator/src/agent/persistence/owned-chat-hydration.ts apps/orchestrator/test/web-search-tools.test.ts apps/orchestrator/test/tools-controller.test.ts apps/orchestrator/test/web-sources-hydration.test.ts
git commit -m "feat(agent): add web_search/web_fetch tools, turn assembly, palette entries, and sealed receipt hydration"
```

---

### Task 7: Desktop Sources Strip (`WebSourcesBar`), Live/Hydrated Extraction, Tool Copy & Full Verification

**Files:**
- Modify: `apps/desktop/src/renderer/state/viewTypes.ts`
- Create: `apps/desktop/src/renderer/chat/webSources.ts`
- Modify: `apps/desktop/src/renderer/chat/uiMessage.ts`
- Create: `apps/desktop/src/renderer/components/transcript/WebSourcesBar.tsx`
- Modify: `apps/desktop/src/renderer/components/transcript/MessageGroup.tsx`
- Modify: `apps/desktop/src/renderer/components/tools/toolPresentation.ts`
- Modify: `apps/desktop/src/renderer/components/tools/ToolCallPart.tsx`
- Modify: `apps/desktop/src/renderer/components/tools/toolPhrase.ts`
- Modify: `apps/desktop/src/renderer/i18n/messages/en/tools.ts`
- Modify: `apps/desktop/src/renderer/i18n/messages/en/transcript.ts`
- Create: `apps/desktop/test/webSources.test.ts`
- Create: `apps/desktop/test/webSourcesBar.test.tsx`
- Modify: `apps/desktop/test/uiMessage.test.ts`
- Modify: `apps/desktop/test/toolCallPart.test.tsx`

**Interfaces:**
- Consumes: `WebSource`, `WebSourceSchema`, `canonicalizeWebSourceUrl`, `mergeWebSources`, `RequestReceipt.webSources` from Task 1; `systemBrowser.open` from `apps/desktop/src/renderer/bridge`.
- Produces:
  - `TranscriptMessage.webSources?: readonly WebSource[]`.
  - `extractWebSourcesFromToolOutput(toolName: string, output: unknown): WebSource[]`, `extractCitedUrls(markdown: string): ReadonlySet<string>`, `orderWebSources(sources: readonly WebSource[], markdown: string): WebSource[]`.
  - `WebSourcesBar` component (`{ sources: readonly WebSource[]; markdown: string; onOpenUrl?: (url: string) => void }`) rendered in `MessageGroup.tsx` directly below the assistant's reply bubble whenever `author === 'BOT' && msg.webSources && msg.webSources.length > 0`.
  - Work receipt activity lines showing `"Searched the web · <query>"` and `"Read web pages · <host>"`.

- [ ] **Step 1: Write failing Desktop tests for source extraction, ordering, `uiMessage` attachment, `WebSourcesBar`, and tool activity copy**

1. Create `apps/desktop/test/webSources.test.ts` (**Review Focus #5**):
   - `extractWebSourcesFromToolOutput('web_search', ...)` extracts valid `WebSource[]` from `{ query, results }` (stringified JSON or object), ignoring non-`http:`/`https:` URLs and failed string outputs.
   - `extractWebSourcesFromToolOutput('web_fetch', ...)` extracts only pages without `error`, ignoring failed pages.
   - `orderWebSources(sources, markdown)` extracts Markdown links `[Label](https://www.example.com/guide/)` and bare URLs, canonicalizes them, places cited sources first (preserving citation/original order) ahead of uncited consulted sources, and rejects `javascript:` / `file:` URLs.
2. Extend `apps/desktop/test/uiMessage.test.ts`:
   - Live streaming / `full` hydration: request with a successful `web_search` tool result step followed by an assistant reply attaches deduplicated `webSources` onto the final assistant reply `TranscriptMessage`.
   - `slim` hydration: request with only the final assistant reply message and a `RequestReceipt` carrying `webSources` attaches `receipt.webSources` onto that reply `TranscriptMessage`.
3. Create `apps/desktop/test/webSourcesBar.test.tsx` (using `renderToStaticMarkup`):
   - Renders nothing when `sources` is empty.
   - With 3 sources: renders all 3 domain pills inline, cited source first, no `+N more` toggle.
   - With 6 sources: renders first 4 pills inline plus a `+2 more` disclosure toggle (`data-web-sources-toggle`), each chip carrying `title` tooltip with full page title and `data-web-source-url`.
   - Verified chip click handler calls `onOpenUrl(source.url)` (defaulting to `systemBrowser.open(source.url)`), never `window.open`.
4. Extend `apps/desktop/test/toolCallPart.test.tsx`:
   - `web_search` with `{ query: 'acme pricing 2026' }` renders `"Searched the web"` and `"acme pricing 2026"` in `ToolCallLine`.
   - `web_fetch` with `{ urls: ['https://docs.acme.io/pricing'] }` renders `"Read web pages"` and `"docs.acme.io"` in `ToolCallLine`.

- [ ] **Step 2: Run Desktop tests to verify they fail**

Run: `pnpm --filter @crewaid/desktop test -- test/webSources.test.ts test/webSourcesBar.test.tsx test/uiMessage.test.ts test/toolCallPart.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement Desktop source extraction, `WebSourcesBar`, `MessageGroup` wiring, tool labels, and i18n**

1. Add `webSources?: readonly WebSource[];` to `TranscriptMessage` in `apps/desktop/src/renderer/state/viewTypes.ts`.
2. Create `apps/desktop/src/renderer/chat/webSources.ts`:
   - `extractWebSourcesFromToolOutput(toolName, output)`: parses string JSON safely; handles `web_search` (`results[]`) and `web_fetch` (`pages[]` without `error`); validates each candidate with `WebSourceSchema`.
   - `extractCitedUrls(markdown)`: scans Markdown link targets `](url)` and bare `https?://...` tokens (stripping trailing punctuation like `).,]`), returning canonicalized `Set<string>` via `canonicalizeWebSourceUrl`.
   - `orderWebSources(sources, markdown)`: deduplicates via `mergeWebSources`, partitions into cited vs consulted by canonical URL membership, returns `[...cited, ...consulted]`.
3. Update `apps/desktop/src/renderer/chat/uiMessage.ts`:
   - For each request key, collect live `WebSource` items from all `web_search`/`web_fetch` `tool` messages in `request.own` (skipping `tool-error` / `toolResultFailed`), and merge with `byTrigger.get(key)?.webSources ?? []` via `mergeWebSources`.
   - Identify the request's final visible reply row (`display === 'reply'`, or fallback to last visible non-receipt bot row of that request when `display === undefined` during streaming) and attach `webSources` when non-empty, including `webSources` in the row's projection cache `signature` so live updates re-project cleanly.
4. Add i18n keys:
   - `apps/desktop/src/renderer/i18n/messages/en/tools.ts`:
     - `'tools.title.webSearch': 'Searched the web'`
     - `'tools.title.webFetch': 'Read web pages'`
     - `'tools.ask.webSearch': 'Search the web?'`
     - `'tools.ask.webFetch': 'Read these web pages?'`
   - `apps/desktop/src/renderer/i18n/messages/en/transcript.ts`:
     - `'transcript.sources.label': 'Sources'`
     - `'transcript.sources.count': 'Sources ({count})'`
     - `'transcript.sources.more': '+{count} more'`
     - `'transcript.sources.less': 'Show fewer'`
5. Update `apps/desktop/src/renderer/components/tools/toolPresentation.ts`, `toolPhrase.ts`, and `ToolCallPart.tsx`:
   - Add `web_search: 'tools.title.webSearch'` and `web_fetch: 'tools.title.webFetch'` to `TITLES` in `toolPresentation.ts`, plus export `webToolDetail(toolName: string, input: unknown): string | undefined` (returns truncated `input.query` for `web_search`, or first URL's `host` + `+N` suffix for multi-URL `web_fetch`).
   - Add `web_search` and `web_fetch` cases to `describeToolAsk` in `toolPhrase.ts`.
   - In `ToolCallLine` (`ToolCallPart.tsx`), display `webToolDetail(row.toolName, row.input)` beside `presentation.title` (separated with `·`, matching `filename` styling).
6. Create `apps/desktop/src/renderer/components/transcript/WebSourcesBar.tsx` adhering to `DESIGN.md`:
   - Uses subtle neutral surface chips (`rounded-full border border-separator/80 bg-surface-secondary/70 hover:bg-surface-secondary px-2.5 py-0.5 text-micro text-muted hover:text-foreground`), `IconWorld` / `IconExternalLink` from `@tabler/icons-react`.
   - Calls `orderWebSources(sources, markdown)`. Shows first 4 inline by default, with a `+N more` button toggling the rest inline (accessible `aria-expanded`, keyboard focus ring `focus-visible:outline-2 focus-visible:outline-focus`).
   - Clicking a chip calls `(onOpenUrl ?? ((url) => void systemBrowser.open(url)))(source.url)`.
7. Update `apps/desktop/src/renderer/components/transcript/MessageGroup.tsx`:
   - Directly beneath the assistant bubble (before attachments / `ProactiveInitiativeBar`), render `<WebSourcesBar sources={msg.webSources} markdown={transcript} />` when `author === 'BOT' && msg.webSources !== undefined && msg.webSources.length > 0`.

- [ ] **Step 4: Run Desktop tests and full workspace verification gates**

Run:
```bash
pnpm --filter @crewaid/desktop test -- test/webSources.test.ts test/webSourcesBar.test.tsx test/uiMessage.test.ts test/toolCallPart.test.tsx
pnpm i18n:check
node scripts/check-pins.mjs
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tools/guard-probes/run-probes.mjs
```
Also verify open-core boundary (`D-238`) with `src/ee/` isolated so core compiles and tests cleanly without `src/ee/`.
Expected: All commands exit `0` with zero failures.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/renderer/state/viewTypes.ts apps/desktop/src/renderer/chat/webSources.ts apps/desktop/src/renderer/chat/uiMessage.ts apps/desktop/src/renderer/components/transcript/WebSourcesBar.tsx apps/desktop/src/renderer/components/transcript/MessageGroup.tsx apps/desktop/src/renderer/components/tools/toolPresentation.ts apps/desktop/src/renderer/components/tools/ToolCallPart.tsx apps/desktop/src/renderer/components/tools/toolPhrase.ts apps/desktop/src/renderer/i18n/messages/en/tools.ts apps/desktop/src/renderer/i18n/messages/en/transcript.ts apps/desktop/test/webSources.test.ts apps/desktop/test/webSourcesBar.test.tsx apps/desktop/test/uiMessage.test.ts apps/desktop/test/toolCallPart.test.tsx
git commit -m "feat(desktop): render collapsible WebSourcesBar and web tool activity summaries"
```
