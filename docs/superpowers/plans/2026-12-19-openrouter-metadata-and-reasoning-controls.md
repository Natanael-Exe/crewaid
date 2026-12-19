# OpenRouter Model Metadata & Reasoning Controls Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate hardcoded OpenRouter model logic using cached OpenRouter catalog metadata, support inline `:<effort>` reasoning configuration in `CREWAID_INCLUDED_MODEL` / `CREWAID_UTILITY_MODEL`, allow per-model reasoning level selection on custom providers in Settings, and add a BYOK-only reasoning effort picker in the desktop composer.

**Architecture:** A new core `OpenRouterCatalogService` lazily fetches and caches `GET https://openrouter.ai/api/v1/models` (fail-open, non-blocking for `GET /models`), supplying reasoning constraints, vision modality, and fallback pricing to both `ModelResolutionService` and `IncludedModelsService`. `reasoning-policy.ts` clamps requested efforts deterministically against model constraints, ignores user `Bot.reasoningEffort` on server-owned cloud `included` models while preserving server-internal hints when no `.env` suffix is pinned, and sends `reasoning_effort` on `custom` Chat Completions endpoints only when the user configured supported levels on `ProviderModel.reasoningEfforts`.

**Tech Stack:** TypeScript (strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`/`as never`), Zod (`packages/shared`), Prisma + PostgreSQL, NestJS + TanStack AI (`apps/orchestrator`), React 19 + HeroUI v3 + Tailwind v4 (`apps/desktop`), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-19-openrouter-metadata-and-reasoning-controls-design.md`

## Global Constraints

- Strict TypeScript across all packages: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- Open-core boundary (D-238): AGPL core (`apps/orchestrator/src/` outside `ee/`) must NEVER import from `ee/`; core tests must never name `ee/`; core must lint, build, and test with `ee/` deleted.
- Shared contract (`packages/shared`): zero runtime dependencies besides `zod`; every exported schema requires valid and invalid fixtures in `packages/shared/src/schemas.test.ts`.
- Prisma schema changes require a SQL migration matching `prisma migrate diff --exit-code` and matching field lists in `apps/orchestrator/test/schema-contract.test.ts`.
- No hardcoded OpenRouter model allowlist/denylist in `reasoning-policy.ts` (`openRouterRequiresReasoning()` is deleted).
- `GET /models` must stay non-blocking (D-003): read from in-memory cache (`peek`) and trigger background refresh when cold/stale; never block the HTTP response on an outbound fetch.
- Offline/test resilience: `OpenRouterCatalogService` must never throw to callers and must skip real network fetches when `NODE_ENV === 'test'` unless an explicit `fetch` is injected.
- Cloud included `Crewaid` models (`kind === 'crewaid'`, `included: true`): server-controlled; desktop composer hides the reasoning picker, and orchestrator ignores user `Bot.reasoningEffort`.
- Desktop tests render with `renderToStaticMarkup` (no jsdom); user-facing strings live in `apps/desktop/src/renderer/i18n/messages/en.ts`.

## Review Focus

1. **Quoted or malformed cloud env values (`"meta/muse-ember-1.1:max"`, `:max`, `meta/muse-ember-1.1:bogus`)**: `readConfiguredModel` must fail closed at boot on quotes or empty model prefixes, and treat an unrecognized trailing `:segment` (like `:free` or `:online`) as part of the upstream model ID rather than an effort error. (Pinned in Task 5.)
2. **Stale `Bot.reasoningEffort` after switching models (e.g. `max` on Muse Ember → Claude, or `high` on BYOK → `crewaid/default`)**: Orchestrator must clamp unsupported BYOK efforts downward without 400 errors and completely ignore user `Bot.reasoningEffort` on `included: true` models; composer must still display/recover cleanly. (Pinned in Tasks 4 & 8.)
3. **Partial `PATCH /providers/models/:modelId` updates**: Updating only `label` on a custom model must preserve existing `reasoningEfforts`, while turning `capabilities.reasoning` from `true` to `false` must clear `reasoningEfforts` to `[]` so stale levels never linger. (Pinned in Task 2.)
4. **Cloud `memory-dream` internal reasoning hint vs. operator `.env` pin**: On an included utility model with no `.env` suffix, `askModelText(..., { reasoningEffort: 'low' })` must still send `'low'` (not regress to `'off'`/`'none'`); when the operator sets `CREWAID_UTILITY_MODEL=...:minimal`, the operator pin must override the internal hint. (Pinned in Task 4.)
5. **Cold/unreachable OpenRouter catalog during `resolveUtility()` and `GET /models`**: If `openrouter.ai` times out or returns 5xx, `GET /models` returns immediately without `reasoningEfforts`, `IncludedModelsService` falls back cleanly to static pricing/default vision, and turns still execute without throwing. (Pinned in Tasks 3, 5 & 6.)

---

### Task 1: Shared `ReasoningEffortSchema` & `reasoningEfforts` Wire Contracts

**Files:**
- Modify: `packages/shared/src/agent.ts`
- Modify: `packages/shared/src/providers.ts`
- Modify: `packages/shared/src/rest.ts`
- Test: `packages/shared/src/schemas.test.ts`

**Interfaces:**
- Produces in `@crewaid/shared`:
  - `REASONING_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const`
  - `ReasoningEffortSchema: z.ZodEnum<typeof REASONING_EFFORT_ORDER>`
  - `ReasoningEffort = z.infer<typeof ReasoningEffortSchema>`
  - `ProviderModelSchema` optional `reasoningEfforts?: ReasoningEffort[]`
  - `ModelOptionSchema` optional `reasoningEfforts?: ReasoningEffort[]`
  - `CreateProviderModelBodySchema` optional `reasoningEfforts?: ReasoningEffort[]`
  - `UpdateProviderModelBodySchema` optional `reasoningEfforts?: ReasoningEffort[]`

- [ ] **Step 1: Write failing schema tests in `packages/shared/src/schemas.test.ts`**
  - Add valid fixtures for all 7 `ReasoningEffortSchema` values (`'off'`, `'minimal'`, `'low'`, `'medium'`, `'high'`, `'xhigh'`, `'max'`) and replace the old invalid `{ reasoningEffort: 'max' }` fixture with `{ reasoningEffort: 'ultra' }`.
  - Add valid/invalid fixtures for `reasoningEfforts` on `ProviderModelSchema`, `ModelOptionSchema`, `CreateProviderModelBodySchema`, and `UpdateProviderModelBodySchema` (valid: `['minimal', 'low', 'max']`, `[]`, omitted; invalid: `['ultra']`).

- [ ] **Step 2: Run shared tests to verify failure**
  - Run: `pnpm --filter @crewaid/shared test`
  - Expected: FAIL (`'minimal'`, `'xhigh'`, `'max'` rejected and `reasoningEfforts` stripped/rejected).

- [ ] **Step 3: Implement shared schema updates**
  - In `packages/shared/src/agent.ts`: export `REASONING_EFFORT_ORDER` and define `ReasoningEffortSchema = z.enum(REASONING_EFFORT_ORDER)`.
  - In `packages/shared/src/providers.ts`: import `ReasoningEffortSchema` from `./agent.js` and add `reasoningEfforts: z.array(ReasoningEffortSchema).optional()` to `ProviderModelSchema` and `ModelOptionSchema`.
  - In `packages/shared/src/rest.ts`: add `reasoningEfforts: z.array(ReasoningEffortSchema).optional()` to `CreateProviderModelBodySchema` and `UpdateProviderModelBodySchema`.

- [ ] **Step 4: Run shared tests and typecheck**
  - Run: `pnpm --filter @crewaid/shared test && pnpm --filter @crewaid/shared typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add packages/shared/src/agent.ts packages/shared/src/providers.ts packages/shared/src/rest.ts packages/shared/src/schemas.test.ts`
  - `git commit -m "feat(shared): expand ReasoningEffort and add model reasoningEfforts"`

---

### Task 2: Prisma `ProviderModel.reasoningEfforts` Migration & Persistence

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`
- Create: `apps/orchestrator/prisma/migrations/20261219120000_provider_model_reasoning_efforts/migration.sql`
- Modify: `apps/orchestrator/src/providers/provider-connections.service.ts`
- Modify: `apps/orchestrator/test/schema-contract.test.ts`
- Create: `apps/orchestrator/test/provider-model-reasoning-efforts.test.ts`

**Interfaces:**
- Consumes: `REASONING_EFFORT_ORDER`, `ReasoningEffortSchema`, `CreateProviderModelBody`, `UpdateProviderModelBody` from `@crewaid/shared`.
- Produces:
  - Prisma column `ProviderModel.reasoningEfforts: string[]` (default `[]`).
  - `ProviderConnectionsService.createModel` / `updateModel`: canonicalizes & deduplicates `reasoningEfforts` in `REASONING_EFFORT_ORDER` when `supportsReasoning` is true, clears to `[]` when `supportsReasoning` is false, preserves existing values on partial `updateModel` when `reasoningEfforts` is omitted and reasoning stays enabled, and includes `reasoningEfforts` on wire `ProviderModel` when non-empty.

- [ ] **Step 1: Write failing unit tests in `apps/orchestrator/test/provider-model-reasoning-efforts.test.ts`**
  - Test `createModel` with `reasoningEfforts: ['high', 'low', 'high']` persists `['low', 'high']` (deduplicated & ordered by `REASONING_EFFORT_ORDER`) and returns `reasoningEfforts: ['low', 'high']`.
  - Test `createModel` with `capabilities.reasoning: false` and `reasoningEfforts: ['low']` persists `[]` and omits `reasoningEfforts` on wire.
  - Test partial `updateModel` changing only `label` preserves existing `reasoningEfforts` (does not overwrite with `[]`).
  - Test `updateModel` toggling `capabilities.reasoning` to `false` clears `reasoningEfforts` to `[]`.

- [ ] **Step 2: Run the new test to verify failure**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/provider-model-reasoning-efforts.test.ts`
  - Expected: FAIL (`reasoningEfforts` not persisted or returned).

- [ ] **Step 3: Add Prisma column, migration, schema contract entry, and service logic**
  - In `apps/orchestrator/prisma/schema.prisma`, add `reasoningEfforts String[] @default([])` to `model ProviderModel`.
  - Create `apps/orchestrator/prisma/migrations/20261219120000_provider_model_reasoning_efforts/migration.sql` containing:
    `ALTER TABLE "ProviderModel" ADD COLUMN "reasoningEfforts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];`
  - Run `pnpm db:generate`.
  - Add `'reasoningEfforts'` to the `ProviderModel` field list in `apps/orchestrator/test/schema-contract.test.ts`.
  - In `apps/orchestrator/src/providers/provider-connections.service.ts`:
    - Add helper `canonicalizeReasoningEfforts(efforts: readonly ReasoningEffort[]): ReasoningEffort[]` filtering/deduplicating in `REASONING_EFFORT_ORDER`.
    - Persist `reasoningEfforts` in `createModel` (cleared to `[]` if `!input.capabilities.reasoning`).
    - In `updateModel`, fetch/inspect the existing row from `findUserManagedModel` (include `supportsReasoning`); if `nextReasoning === false` set `reasoningEfforts: []`, else if `input.reasoningEfforts !== undefined` set `reasoningEfforts: canonicalizeReasoningEfforts(input.reasoningEfforts)`.
    - In `modelToWire(row)`, parse `row.reasoningEfforts` through `ReasoningEffortSchema` and include `...(efforts.length > 0 ? { reasoningEfforts: efforts } : {})`.

- [ ] **Step 4: Run tests and schema contract verification**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/provider-model-reasoning-efforts.test.ts test/schema-contract.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/orchestrator/prisma/schema.prisma apps/orchestrator/prisma/migrations/20261219120000_provider_model_reasoning_efforts apps/orchestrator/src/providers/provider-connections.service.ts apps/orchestrator/test/schema-contract.test.ts apps/orchestrator/test/provider-model-reasoning-efforts.test.ts`
  - `git commit -m "feat(orchestrator): persist custom model reasoningEfforts"`

---

### Task 3: Cached `OpenRouterCatalogService` & `OpenRouterCatalogModule`

**Files:**
- Create: `apps/orchestrator/src/models/openrouter-catalog.service.ts`
- Create: `apps/orchestrator/src/models/openrouter-catalog.module.ts`
- Create: `apps/orchestrator/test/openrouter-catalog.test.ts`

**Interfaces:**
- Consumes: `REASONING_EFFORT_ORDER`, `ReasoningEffort` (`@crewaid/shared`), `ModelPriceRates` (`../telemetry/ai-telemetry.js`).
- Produces:
  - `export type OpenRouterReasoningMeta = { readonly mandatory: boolean; readonly supportedEfforts: readonly ReasoningEffort[]; readonly defaultEffort: ReasoningEffort | null }`
  - `export type OpenRouterModelMeta = { readonly id: string; readonly reasoning: OpenRouterReasoningMeta | null; readonly vision: boolean; readonly contextWindow: number | null; readonly pricing: ModelPriceRates | null }`
  - `export class OpenRouterCatalogService`:
    - `constructor(options?: { readonly fetch?: typeof fetch; readonly now?: () => number; readonly disabled?: boolean; readonly ttlMs?: number; readonly timeoutMs?: number })`
    - `lookup(modelId: string): Promise<OpenRouterModelMeta | null>`
    - `peek(modelId: string): OpenRouterModelMeta | null` (synchronous cache read; schedules background refresh without awaiting when cold or stale)
  - `export class OpenRouterCatalogModule` (exports `OpenRouterCatalogService`)

- [ ] **Step 1: Write failing unit tests in `apps/orchestrator/test/openrouter-catalog.test.ts`**
  - Parses a realistic OpenRouter `/api/v1/models` payload containing:
    - `meta/muse-ember-1.1` (`reasoning: { mandatory: true, supported_efforts: ['max','xhigh','high','medium','low','minimal'], default_effort: 'max' }`, `input_modalities: ['text','image']`, `pricing: { prompt: '0.00000007', completion: '0.00000035', input_cache_read: '0.000000002' }`) → `mandatory: true`, `supportedEfforts: ['minimal','low','medium','high','xhigh','max']`, `vision: true`, `pricing: { input: 0.07, output: 0.35, cacheRead: 0.002 }`.
    - Optional-reasoning model with `'none'` in `supported_efforts` (and one omitting `'none'` with `mandatory: false`) → maps `'none'` to `'off'` and includes `'off'` at index 0.
    - Non-reasoning text-only model → `reasoning: null`, `vision: false`.
  - Variant fallback: `lookup('meta/muse-ember-1.1:free')` falls back to `meta/muse-ember-1.1` when `:free` is absent, overriding `pricing` to `{ input: 0, output: 0 }`; `lookup('meta/muse-ember-1.1:online')` falls back keeping base pricing.
  - Deduplicates concurrent `lookup()` calls into a single HTTP request and serves from cache within TTL.
  - Stale-while-error: keeps serving prior good cache if a refresh after TTL fails.
  - Cold failure / timeout: returns `null` without throwing, and backs off for `ERROR_RETRY_MS` (60s) before retrying.
  - `peek()` returns `null` immediately when cold while kicking off background fetch, and returns cached entry on subsequent calls.
  - Defaults to disabled (no real network fetch) when `NODE_ENV === 'test'` and no `fetch` is injected.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/openrouter-catalog.test.ts`
  - Expected: FAIL (module does not exist).

- [ ] **Step 3: Implement `OpenRouterCatalogService` and `OpenRouterCatalogModule`**
  - Implement defensive JSON parsing (handling missing/malformed fields without crashing the whole catalog), variant suffix fallback (`:free`, `:nitro`, `:floor`, `:online`, `:exacto`, `:extended`), 6h `CACHE_TTL_MS`, 60s `ERROR_RETRY_MS`, 5s `AbortSignal.timeout`, single in-flight promise, stale-while-error, and test-environment auto-disable unless `options.fetch` is explicitly passed.
  - Note: Inject via `@Optional()` or default empty constructor for NestJS DI so NestJS constructs `new OpenRouterCatalogService()` cleanly without requiring custom tokens.

- [ ] **Step 4: Run tests**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/openrouter-catalog.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/orchestrator/src/models/openrouter-catalog.service.ts apps/orchestrator/src/models/openrouter-catalog.module.ts apps/orchestrator/test/openrouter-catalog.test.ts`
  - `git commit -m "feat(orchestrator): add cached OpenRouter model catalog service"`

---

### Task 4: Root `reasoning-policy.ts` Clamping, Custom `reasoning_effort`, & Included-Model Precedence

**Files:**
- Modify: `apps/orchestrator/src/models/reasoning-policy.ts`
- Modify: `apps/orchestrator/src/models/text-call.ts`
- Modify: `apps/orchestrator/test/wave-a-reasoning-policy.test.ts`
- Modify: `apps/orchestrator/test/p1-compaction-and-tiering.test.ts`
- Modify: `apps/orchestrator/test/mod-ai-01-adapters.test.ts`

**Interfaces:**
- Consumes: `REASONING_EFFORT_ORDER`, `ReasoningEffort`, `ReasoningEffortSchema`, `ModelCapabilities` (`@crewaid/shared`).
- Produces in `apps/orchestrator/src/models/reasoning-policy.ts`:
  - Removes `openRouterRequiresReasoning`.
  - `export type ReasoningConstraints = { readonly mandatory?: boolean; readonly supportedEfforts?: readonly ReasoningEffort[] }`
  - `export function resolveEffectiveEffort(requested: ReasoningEffort, constraints?: ReasoningConstraints): ReasoningEffort`
  - `export function reasoningChatOptions(model: { readonly kind: BuiltTextAdapter['kind']; readonly capabilities: ModelCapabilities; readonly included?: boolean; readonly forcedReasoningEffort?: ReasoningEffort | null; readonly reasoningConstraints?: ReasoningConstraints }, turnKind: TurnKind, override?: ReasoningEffort | null, options?: { readonly overrideSource?: 'user' | 'internal' }): ReasoningChatOptions`
- Produces in `apps/orchestrator/src/models/text-call.ts`:
  - `TextCallModel` adds optional `included`, `forcedReasoningEffort`, `reasoningConstraints` and calls `reasoningChatOptions(..., { overrideSource: 'internal' })`.

- [ ] **Step 1: Update/add failing tests across `wave-a-reasoning-policy.test.ts`, `p1-compaction-and-tiering.test.ts`, and `mod-ai-01-adapters.test.ts`**
  - `wave-a-reasoning-policy.test.ts`:
    - Replace `openRouterRequiresReasoning` assertions with `resolveEffectiveEffort` and `reasoningChatOptions` using `reasoningConstraints`:
      - Mandatory `{ mandatory: true, supportedEfforts: ['minimal','low','medium','high','xhigh','max'] }` clamps `'off'` → `'minimal'` (wire `effort: 'minimal'`), passes `'max'` through as `'max'`.
      - `{ mandatory: false, supportedEfforts: ['off','low','medium','high'] }` clamps `'max'` → `'high'` and `'minimal'` → `'off'`, passes `'off'` → wire `'none'`.
      - `included: true` with `forcedReasoningEffort: null` ignores user `override: 'high'` (`overrideSource: 'user'` default) and uses `DEFAULT_REASONING_EFFORT[turnKind]`.
      - `included: true` with `forcedReasoningEffort: 'max'` ignores both user and internal overrides and sends `'max'` (clamped by constraints).
      - `included: true` with `forcedReasoningEffort: null` and `overrideSource: 'internal'` (e.g. `askModelText` from `memory-dream`) honors `override: 'low'`.
      - Anthropic maps `minimal` → `low`/1024, `xhigh`/`max` → `high`/32768; OpenAI clamps `max` → `high` and omits on `off`.
      - Custom with no `reasoningConstraints` returns `{}`; custom with `supportedEfforts: ['low','medium','high']` sends `{ modelOptions: { reasoning_effort: 'low' } }` on `'off'` and `'high'` on `'max'`; custom with `supportedEfforts: ['off','low','high']` sends `{ modelOptions: { reasoning_effort: 'none' } }` on `'off'`.
  - `mod-ai-01-adapters.test.ts`:
    - Update the OpenRouter mandatory-reasoning wire test to pass `reasoningConstraints: { mandatory: true, supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] }` instead of relying on hardcoded `'meta/muse-ember-1.1:free'`.
    - Keep the test verifying `custom` with no `reasoningConstraints` sends neither `reasoning` nor `reasoning_effort`, and add a test verifying `custom` with `reasoningConstraints: { mandatory: true, supportedEfforts: ['low', 'medium', 'high'] }` sends `reasoning_effort: 'high'` on `'coding'` and `reasoning_effort: 'low'` on `'utility'`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-reasoning-policy.test.ts test/p1-compaction-and-tiering.test.ts test/mod-ai-01-adapters.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `reasoning-policy.ts` and `text-call.ts`**
  - Delete `openRouterRequiresReasoning`.
  - Implement `resolveEffectiveEffort` using `REASONING_EFFORT_ORDER` index distance (for `'off'` when disallowed, pick lowest-ranked allowed; otherwise pick nearest lower-ranked allowed, falling back to lowest allowed).
  - Implement `overrideSource` precedence for `model.included === true` and per-provider mapping (`anthropic`, `openai`, `openrouter`, `custom`).
  - Update `askModelText` in `apps/orchestrator/src/models/text-call.ts` to extend `TextCallModel` with `included`, `forcedReasoningEffort`, `reasoningConstraints` and pass `{ overrideSource: 'internal' }`.

- [ ] **Step 4: Run tests**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-reasoning-policy.test.ts test/p1-compaction-and-tiering.test.ts test/mod-ai-01-adapters.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/orchestrator/src/models/reasoning-policy.ts apps/orchestrator/src/models/text-call.ts apps/orchestrator/test/wave-a-reasoning-policy.test.ts apps/orchestrator/test/p1-compaction-and-tiering.test.ts apps/orchestrator/test/mod-ai-01-adapters.test.ts`
  - `git commit -m "feat(orchestrator): clamp reasoning by model constraints and enforce included precedence"`

---

### Task 5: Cloud Inline `:<effort>` Env Parsing & `IncludedModelsService` Catalog Integration

**Files:**
- Modify: `apps/orchestrator/src/models/included-models.port.ts`
- Modify: `apps/orchestrator/src/ee/billing/billing.config.ts`
- Modify: `apps/orchestrator/src/ee/billing/included-models.service.ts`
- Modify: `apps/orchestrator/src/ee/billing/billing.module.ts`
- Modify: `apps/orchestrator/src/ee/billing/worker-billing.module.ts`
- Modify: `apps/orchestrator/src/ee/auth/better-auth-schema.config.ts`
- Modify: `infra/compose/.env.example`
- Test: `apps/orchestrator/test/ee/billing-config.test.ts`, `apps/orchestrator/test/ee/worker-billing.module.test.ts`, `apps/orchestrator/test/ee/included-models.test.ts`, and any EE test fixtures constructing `BillingConfig` / `WorkerBillingConfig`.

**Interfaces:**
- Consumes: `ReasoningEffort`, `ReasoningEffortSchema` (`@crewaid/shared`), `OpenRouterCatalogService`, `OpenRouterCatalogModule` (`../../models/openrouter-catalog.*`), `ReasoningConstraints` (`../../models/reasoning-policy.js`).
- Produces:
  - `BillingConfig` / `WorkerBillingConfig` gain `readonly includedReasoningEffort: ReasoningEffort | null` and `readonly utilityReasoningEffort: ReasoningEffort | null`.
  - `IncludedTextResolution` gains optional `reasoning?: boolean`, `reasoningEffort?: ReasoningEffort | null`, `reasoningConstraints?: ReasoningConstraints`.
  - `IncludedModelsService` injects `@Optional() @Inject(OpenRouterCatalogService)` (keeps direct unit-test construction ergonomic while NestJS always provides it via `OpenRouterCatalogModule`).

- [ ] **Step 1: Write failing EE tests**
  - In `apps/orchestrator/test/ee/billing-config.test.ts` and `worker-billing.module.test.ts`:
    - `CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:max'` → `includedModel: 'meta/muse-ember-1.1'`, `includedReasoningEffort: 'max'`.
    - `CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:free:max'` → `includedModel: 'meta/muse-ember-1.1:free'`, `includedReasoningEffort: 'max'`.
    - `CREWAID_INCLUDED_MODEL: 'meta/muse-ember-1.1:free'` → `includedModel: 'meta/muse-ember-1.1:free'`, `includedReasoningEffort: null`.
    - `CREWAID_UTILITY_MODEL: 'meta/muse-ember-1.1:minimal'` → `utilityModel: 'meta/muse-ember-1.1'`, `utilityReasoningEffort: 'minimal'`.
    - Malformed `':max'` and `'"meta/muse-ember-1.1:max"'` throw naming the env var.
  - In `apps/orchestrator/test/ee/included-models.test.ts`:
    - `costMicroUsd('meta/muse-ember-1.1', usage(1_000_000, 1_000_000), undefined, { input: 0.07, output: 0.35 })` returns `420_000` (micro-USD fallback from OpenRouter catalog pricing when absent from static `MODEL_PRICES_PER_MILLION_USD`).
    - `IncludedModelsService.textAdapter` and `utilityAdapter` return `vision`, `reasoning`, `reasoningEffort`, and `reasoningConstraints` from `OpenRouterCatalogService` (and fall back cleanly when catalog returns `null`).

- [ ] **Step 2: Run EE billing tests to verify failure**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/ee/billing-config.test.ts test/ee/worker-billing.module.test.ts test/ee/included-models.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement env parsing, port extension, and `IncludedModelsService` wiring**
  - Update `apps/orchestrator/src/models/included-models.port.ts` (`IncludedTextResolution`).
  - Update `apps/orchestrator/src/ee/billing/billing.config.ts` with `readConfiguredModel(value, envVar, fallback)` and add `includedReasoningEffort` / `utilityReasoningEffort` to `BillingConfig` & `WorkerBillingConfig` (and update `apps/orchestrator/src/ee/auth/better-auth-schema.config.ts` and EE test fixtures that construct `BillingConfig`).
  - Import `OpenRouterCatalogModule` in `apps/orchestrator/src/ee/billing/billing.module.ts` and `worker-billing.module.ts`.
  - Update `apps/orchestrator/src/ee/billing/included-models.service.ts`:
    - Inject `@Optional() @Inject(OpenRouterCatalogService) private readonly catalog?: OpenRouterCatalogService`.
    - In `textAdapter()` and `utilityAdapter()`, await `this.catalog?.lookup(upstreamModelId)` to populate `reasoning`, `vision` (utility), `reasoningEffort`, and `reasoningConstraints`.
    - Thread `this.catalog?.peek(upstreamModelId)?.pricing ?? undefined` into `costMicroUsd` / `estimateMicroUsd` / `tanstackCostMicroUsd` as optional fallback price after `catalogPriceForModel(...)`.
  - Update comments in `infra/compose/.env.example` around lines 157-158 documenting optional `:<effort>` suffix and unquoted syntax.

- [ ] **Step 4: Run EE tests**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/ee/billing-config.test.ts test/ee/worker-billing.module.test.ts test/ee/included-models.test.ts test/ee/hosted-voice.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/orchestrator/src/models/included-models.port.ts apps/orchestrator/src/ee/ infra/compose/.env.example apps/orchestrator/test/ee/`
  - `git commit -m "feat(billing): support inline reasoning suffix and OpenRouter metadata for included models"`

---

### Task 6: `ModelResolutionService` Metadata & Utility Reasoning Wiring

**Files:**
- Modify: `apps/orchestrator/src/models/model-resolution.module.ts`
- Modify: `apps/orchestrator/src/models/model-resolution.service.ts`
- Modify: `apps/orchestrator/test/p1-compaction-and-tiering.test.ts`
- Create: `apps/orchestrator/test/model-resolution-reasoning.test.ts`

**Interfaces:**
- Consumes: `OpenRouterCatalogService`, `OpenRouterCatalogModule`, `IncludedTextResolution`, `ReasoningConstraints`.
- Produces:
  - `ResolvedTextModel` adds optional `reasoningConstraints?: ReasoningConstraints` and `forcedReasoningEffort?: ReasoningEffort | null`.
  - `ModelResolutionService.resolveText()` populates `reasoningConstraints` for `CREWAID`, `OPENROUTER`, and `CUSTOM` (from `row.reasoningEfforts`), and `forcedReasoningEffort` for `CREWAID`.
  - `ModelResolutionService.resolveUtility()` propagates `reasoning`, `vision`, `reasoningConstraints`, and `forcedReasoningEffort` from `included.utilityAdapter` instead of hardcoding `reasoning: false`.
  - `ModelResolutionService.options()` populates `reasoningEfforts` on `ModelOption` for BYOK `OPENROUTER` (via non-blocking `peek`) and `CUSTOM` (from `row.reasoningEfforts`), and never for `CREWAID`.

- [ ] **Step 1: Write failing tests in `apps/orchestrator/test/model-resolution-reasoning.test.ts`**
  - `resolveUtility()` with hidden cloud included model `meta/muse-ember-1.1` (mandatory reasoning) resolves `capabilities.reasoning: true` and `reasoningConstraints`, so `reasoningChatOptions(resolved, 'utility')` produces `{ modelOptions: { reasoning: { effort: 'minimal' } } }` (neither `'none'` nor `{}`).
  - `resolveUtility()` with `utilityReasoningEffort: 'low'` produces `{ modelOptions: { reasoning: { effort: 'low' } } }`.
  - `resolveText()` on `CREWAID` with `includedReasoningEffort: 'max'` sets `forcedReasoningEffort: 'max'` and `included: true`; `reasoningChatOptions(resolved, 'standard', 'low')` ignores user `'low'` and sends `'max'`.
  - `resolveText()` on BYOK `OPENROUTER` attaches `reasoningConstraints` from `OpenRouterCatalogService.lookup()`.
  - `resolveText()` on `CUSTOM` with `reasoningEfforts: ['low', 'high']` attaches `reasoningConstraints: { mandatory: true, supportedEfforts: ['low', 'high'] }`; with `[]` leaves `reasoningConstraints` undefined.
  - `options()` populates `reasoningEfforts` for BYOK `OPENROUTER` (from `peek`, without awaiting slow network) and `CUSTOM` (from DB row), and omits `reasoningEfforts` for `CREWAID`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/model-resolution-reasoning.test.ts test/p1-compaction-and-tiering.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `ModelResolutionModule` and `ModelResolutionService` updates**
  - Import `OpenRouterCatalogModule` in `ModelResolutionModule`.
  - Inject `@Optional() @Inject(OpenRouterCatalogService) private readonly openRouterCatalog?: OpenRouterCatalogService` in `ModelResolutionService`.
  - Wire `reasoningConstraints`, `forcedReasoningEffort`, `capabilities.reasoning` (when provided by included resolution), and `options()` `reasoningEfforts`.

- [ ] **Step 4: Run tests**
  - Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/model-resolution-reasoning.test.ts test/p1-compaction-and-tiering.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/orchestrator/src/models/model-resolution.module.ts apps/orchestrator/src/models/model-resolution.service.ts apps/orchestrator/test/model-resolution-reasoning.test.ts apps/orchestrator/test/p1-compaction-and-tiering.test.ts`
  - `git commit -m "feat(orchestrator): enrich resolved models and catalog options with reasoning constraints"`

---

### Task 7: Desktop Settings — Custom Model Reasoning Levels Selector

**Files:**
- Modify: `apps/desktop/src/renderer/settings/connectionsState.ts`
- Modify: `apps/desktop/src/renderer/settings/ModelForm.tsx`
- Modify: `apps/desktop/src/renderer/settings/ConnectionCard.tsx`
- Modify: `apps/desktop/src/renderer/i18n/messages/en.ts`
- Create: `apps/desktop/test/customModelReasoningForm.test.ts`

**Interfaces:**
- Consumes: `REASONING_EFFORT_ORDER`, `ReasoningEffort`, `ProviderKind` (`@crewaid/shared`).
- Produces:
  - `ModelDraft` gains `readonly reasoningEfforts: readonly ReasoningEffort[]`.
  - `ModelFormProps` gains optional `readonly connectionKind?: ProviderKind`.
  - `toggleReasoningEffort(current: readonly ReasoningEffort[], effort: ReasoningEffort): ReasoningEffort[]` in `connectionsState.ts` (maintains `REASONING_EFFORT_ORDER`).

- [ ] **Step 1: Write failing desktop tests in `apps/desktop/test/customModelReasoningForm.test.ts`**
  - `toggleReasoningEffort` adds/removes levels and keeps canonical `REASONING_EFFORT_ORDER`.
  - `toCreateModelBody` / `toUpdateModelBody` include `reasoningEfforts` when `reasoning` is `true` and clear to `[]` when `reasoning` is `false`.
  - `modelDraftFrom` hydrates `reasoningEfforts` from `ProviderModel`.
  - `renderToStaticMarkup(<ModelForm connectionKind="custom" ... />)` renders all 7 effort toggle buttons when `reasoning: true`, hides them when `reasoning: false`, and hides them when `connectionKind="openrouter"` or `"openai"`.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @crewaid/desktop exec vitest run test/customModelReasoningForm.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement Settings form & state changes**
  - Update `apps/desktop/src/renderer/settings/connectionsState.ts` (`ModelDraft`, `EMPTY_MODEL_DRAFT`, `modelDraftFrom`, `toCreateModelBody`, `toggleReasoningEffort`).
  - Update `apps/desktop/src/renderer/settings/ModelForm.tsx` to render a compact multi-select pill/button group (using HeroUI `Button` with `aria-pressed`) for the 7 effort levels when `connectionKind === 'custom' && draft.reasoning`.
  - Update `apps/desktop/src/renderer/settings/ConnectionCard.tsx` to pass `connectionKind={connection.kind}` to both `<ModelForm />` instances (edit & add).
  - Add i18n keys in `apps/desktop/src/renderer/i18n/messages/en.ts` (`settings.model.reasoningEfforts`, `settings.model.reasoningEfforts.hint`, and shared effort labels `reasoning.effort.auto`, `reasoning.effort.off`, `reasoning.effort.minimal`, `reasoning.effort.low`, `reasoning.effort.medium`, `reasoning.effort.high`, `reasoning.effort.xhigh`, `reasoning.effort.max`).

- [ ] **Step 4: Run desktop tests**
  - Run: `pnpm --filter @crewaid/desktop exec vitest run test/customModelReasoningForm.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/desktop/src/renderer/settings/connectionsState.ts apps/desktop/src/renderer/settings/ModelForm.tsx apps/desktop/src/renderer/settings/ConnectionCard.tsx apps/desktop/src/renderer/i18n/messages/en.ts apps/desktop/test/customModelReasoningForm.test.ts`
  - `git commit -m "feat(desktop): let users pick supported reasoning levels on custom models"`

---

### Task 8: Desktop Composer — BYOK `ReasoningEffortMenu`

**Files:**
- Create: `apps/desktop/src/renderer/components/composer/reasoningEffortState.ts`
- Create: `apps/desktop/src/renderer/components/composer/ReasoningEffortMenu.tsx`
- Modify: `apps/desktop/src/renderer/components/composer/ModelPicker.tsx`
- Modify: `apps/desktop/src/renderer/components/composer/Composer.tsx`
- Modify: `apps/desktop/src/renderer/components/Transcript.tsx`
- Modify: `apps/desktop/src/renderer/i18n/messages/en.ts`
- Create: `apps/desktop/test/reasoningEffortMenu.test.ts`

**Interfaces:**
- Consumes: `ModelOption`, `ReasoningEffort`, `REASONING_EFFORT_ORDER` (`@crewaid/shared`), `resolveBotSelection` (`modelPickerState.ts`), `updateBot` (`../../api`).
- Produces:
  - `reasoningOptionsForModel(model: ModelOption | null): readonly ReasoningEffort[] | null` in `reasoningEffortState.ts`:
    - Returns `null` (picker hidden) when `model === null`, `model.kind === 'crewaid'`, `!model.capabilities.reasoning`, or (`model.kind === 'custom'` and `(model.reasoningEfforts?.length ?? 0) === 0`).
    - Returns `model.reasoningEfforts` when non-empty (OpenRouter metadata or Custom user-configured levels).
    - Otherwise returns `['off', 'low', 'medium', 'high']` (OpenAI, Anthropic, or OpenRouter before catalog warm-up).
  - `<ReasoningEffortMenu botId effort options onEffortChange saveEffort? />`
  - `ModelPickerProps` optional `onResolvedModelChange?: (model: ModelOption | null) => void` so `Composer` receives the active `ModelOption` from `ModelPicker`'s existing catalog fetch without duplicating `GET /models`.

- [ ] **Step 1: Write failing desktop tests in `apps/desktop/test/reasoningEffortMenu.test.ts`**
  - `reasoningOptionsForModel`:
    - Returns `null` for `kind: 'crewaid'` (even when `capabilities.reasoning: true`).
    - Returns `null` when `capabilities.reasoning: false`.
    - Returns `null` for `kind: 'custom'` with empty/omitted `reasoningEfforts`.
    - Returns exact `reasoningEfforts` for `kind: 'openrouter'` (`['minimal', 'low', 'medium', 'high', 'xhigh', 'max']`) and `kind: 'custom'` (`['low', 'high']`).
    - Returns `['off', 'low', 'medium', 'high']` for `kind: 'openai'`, `kind: 'anthropic'`, and `kind: 'openrouter'` without `reasoningEfforts`.
  - `renderToStaticMarkup`: renders `ReasoningEffortMenu` with Auto + model-specific options; shows saved effort label on the trigger (including recovering cleanly if a bot's saved effort is outside the current model's list).
  - Save helper persists `PATCH /bots/:id` with `{ reasoningEffort: selected }` (including `null` for Auto) and reverts on failure.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @crewaid/desktop exec vitest run test/reasoningEffortMenu.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `reasoningEffortState.ts`, `ReasoningEffortMenu.tsx`, and `Composer`/`Transcript` wiring**
  - Build `ReasoningEffortMenu.tsx` using HeroUI `Dropdown` + `Tooltip` (matching `ApprovalModeMenu.tsx` patterns and `DESIGN.md` tokens, compact trigger next to `ModelPicker`).
  - Add `onResolvedModelChange` callback in `ModelPicker.tsx` fired via `useEffect` whenever the resolved active `ModelOption` changes (from catalog load or model switch).
  - Pass `botReasoningEffort={bot.reasoningEffort ?? null}` and `onReasoningEffortChanged` from `Transcript.tsx` to `Composer.tsx` (reusing the same bot-refresh callback pattern as `onApprovalModeChanged`).
  - Render `ReasoningEffortMenu` inside `[data-composer-slot="controls"]` next to `ModelPicker` only when `reasoningOptionsForModel(resolvedModel) !== null`.
  - Add i18n keys under `composer.reasoning.*` in `apps/desktop/src/renderer/i18n/messages/en.ts`.

- [ ] **Step 4: Run desktop tests**
  - Run: `pnpm --filter @crewaid/desktop exec vitest run test/reasoningEffortMenu.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add apps/desktop/src/renderer/components/composer/ apps/desktop/src/renderer/components/Transcript.tsx apps/desktop/src/renderer/i18n/messages/en.ts apps/desktop/test/reasoningEffortMenu.test.ts`
  - `git commit -m "feat(desktop): add BYOK reasoning effort picker to composer"`

---

### Task 9: Full Verification Gate & Open-Core / i18n Checks

**Files:**
- Verify all modified files across `packages/shared`, `apps/orchestrator`, and `apps/desktop`.

- [ ] **Step 1: Run lint, typecheck, tests, build, and guard probes**
  - Run: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`
  - Run: `node tools/guard-probes/run-probes.mjs`
  - Run: `node scripts/check-pins.mjs`
  - Run: `pnpm i18n:check` (if any locales need updates from new `en.ts` keys, note or refresh per project convention).
  - Expected: All pass with zero errors.

- [ ] **Step 2: Commit any final cleanups if needed**
  - Ensure `git status` is clean.
