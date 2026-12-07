# Single Hidden Built-in Model & Pro Allowance Bump Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collapse Crewaid Cloud's built-in provider to a single hidden **"Crewaid"** model (`crewaid/default`) backed server-side by `openai/gpt-6.1-terra` (with hidden background utility on `openai/gpt-6-luna`), and bump Pro's included model allowance from \$10 to \$20/month.

**Architecture:** Each cloud account's `CREWAID` connection holds one logical `ProviderModel` row (`upstreamModelId: 'crewaid/default'`, `label: 'Crewaid'`), so `GET /models`, `GET /providers/connections`, and the desktop UI never expose the vendor model ID. Inside `ee/billing/`, `IncludedModelsService` resolves `'crewaid/default'` to `config.includedModel` (`CREWAID_INCLUDED_MODEL`, default `openai/gpt-6.1-terra`) and exposes a hidden `utilityAdapter(userId)` targeting `config.utilityModel` (`CREWAID_UTILITY_MODEL`, default `openai/gpt-6-luna`), returning both the metered TanStack adapter and the real upstream ID through the `INCLUDED_MODELS` port so `ModelCharge`, `/usage`, telemetry, and prompt-cache breakpoint detection stay exact while preserving the D-238 open-core boundary.

**Tech Stack:** TypeScript (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), NestJS, Prisma/PostgreSQL, TanStack AI (`@tanstack/ai-openrouter`), React 19 + HeroUI v3, Vitest, pnpm workspaces.

**Spec:** [2026-12-06-single-included-model-design.md](../specs/2026-12-06-single-included-model-design.md)

## Global Constraints

- **Open-core boundary (D-238):** Core code (`apps/orchestrator/src/` outside `src/ee/`) must never import from `src/ee/`; all communication crosses `apps/orchestrator/src/models/included-models.port.ts`. Core must lint, typecheck, build, and test with `src/ee/` deleted.
- **Prisma ownership allowlist:** Every Prisma call site in `apps/orchestrator/src/ee/` must be scoped by `userId` and registered in `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`; core allowlist (`apps/orchestrator/test/prisma-allowlist.test.ts`) must stay exact.
- **Strict TypeScript:** Zero `any`, zero `as never` in production code, `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` clean.
- **Exact pricing fallback:** `DEFAULT_INCLUDED_UPSTREAM_MODEL` (`openai/gpt-6.1-terra`) and `DEFAULT_UTILITY_UPSTREAM_MODEL` (`openai/gpt-6-luna`) must have rows in `MODEL_PRICES_PER_MILLION_USD` (`apps/orchestrator/src/telemetry/ai-telemetry.ts`).
- **No vendor model leakage:** Neither `openai/gpt-6.1-terra` nor `openai/gpt-6-luna` may appear in `GET /models`, `GET /providers/connections`, or desktop `ModelPicker` rendered output.
- **Desktop i18n & static-markup tests:** Desktop tests run via `renderToStaticMarkup` (no jsdom). Do not invent untranslated prose; reuse existing keys or add to `apps/desktop/src/renderer/i18n/messages/en/`.

## Review Focus

1. **Malformed or whitespace-only `CREWAID_INCLUDED_MODEL` / `CREWAID_UTILITY_MODEL` env vars:** Whitespace-only must fall back to defaults (`openai/gpt-6.1-terra` / `openai/gpt-6-luna`); invalid IDs (e.g., spaces) must throw at boot in `readBillingConfig` rather than failing on a user's first turn. *(Pinned in Task 2.)*
2. **Existing accounts with bots and `UserSettings` (`defaultModelId`, `codingModelId`, `utilityModelId`) pointing at retired `CREWAID` rows:** `ensureFor()` must re-point all five references to the `crewaid/default` row before deleting retired rows (avoiding `UserSettings` `onDelete: Restrict` FK failures) while leaving BYOK references untouched. *(Pinned in Task 3.)*
3. **Concurrent `ensureFor()` calls during legacy migration:** Simultaneous `GET /models` requests on an account with retired `CREWAID` rows must serialize under the advisory lock and converge to one `crewaid/default` row with no duplicate or FK errors. *(Pinned in Task 3.)*
4. **Exhausted allowance on hidden utility model (`resolveUtility`):** When the plan allowance is spent or absent, `resolveUtility()` must catch `ModelAllowanceExhaustedError` from `utilityAdapter` and fall back to the user's BYOK default model instead of failing compaction or memory distillation. *(Pinned in Task 3.)*
5. **No vendor ID leak on wire or UI:** `GET /models`, `GET /providers/connections`, and rendered `ModelPicker` output must never contain `openai/gpt-6.1-terra` or `openai/gpt-6-luna`, while `ResolvedTextModel.upstreamModelId` and `ModelCharge.upstreamModelId` still record the real OpenRouter ID for billing and prompt caching. *(Pinned in Task 3 and Task 4.)*

---

### Task 1: Bump Pro Model Allowance (\$10 → \$20) and Add Terra/Luna Pricing

**Files:**
- Modify: `packages/shared/src/rest.ts:1359-1368`
- Modify: `apps/orchestrator/src/telemetry/ai-telemetry.ts:134-160`
- Test: `apps/orchestrator/test/ee/billing-entitlement.test.ts:71-94`
- Test: `apps/desktop/test/planGate.test.tsx:137-150`
- Test: `apps/orchestrator/test/ee/included-models.test.ts:18-34`

**Interfaces:**
- Produces:
  - `BILLING_PLANS.pro.modelAllowanceUsd === 20` in `packages/shared/src/rest.ts`
  - `MODEL_PRICES_PER_MILLION_USD['openrouter:openai/gpt-6.1-terra'] = { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }`
  - `MODEL_PRICES_PER_MILLION_USD['openrouter:openai/gpt-6-luna'] = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }`

- [ ] **Step 1: Update and add failing tests for Pro \$20 allowance and Terra/Luna fallback pricing**

In `apps/orchestrator/test/ee/billing-entitlement.test.ts` (line 84), update the Pro assertion:
```ts
expect(entitlementFrom([row({ plan: 'pro' })], USER, NOW)).toMatchObject({
  plan: 'pro',
  computeLimitSeconds: null,
  modelAllowanceMicroUsd: 20_000_000,
  callLimitSeconds: 30 * 60,
  listenLimitSeconds: 20 * 3600,
  speakLimitSeconds: 2 * 3600,
  idleStop: true,
});
```

In `apps/desktop/test/planGate.test.tsx` (after line 148), assert Pro's model allowance copy:
```ts
expect(pro?.points[1]).toBe('$20 of model use included each month');
```

In `apps/orchestrator/test/ee/included-models.test.ts`, add a test verifying Terra and Luna fallback prices exist in `catalogPriceForModel`:
```ts
it('prices openrouter:openai/gpt-6.1-terra and openrouter:openai/gpt-6-luna in the fallback catalog', () => {
  expect(catalogPriceForModel(modelKeyOf('openrouter', 'openai/gpt-6.1-terra'))).toEqual({
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
  });
  expect(catalogPriceForModel(modelKeyOf('openrouter', 'openai/gpt-6-luna'))).toEqual({
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run:
```bash
pnpm --filter @crewaid/orchestrator test -- test/ee/billing-entitlement.test.ts test/ee/included-models.test.ts && pnpm --filter @crewaid/desktop test -- test/planGate.test.tsx
```
Expected: FAIL — `modelAllowanceMicroUsd` is `10_000_000` (expected `20_000_000`), Pro offer point says `$10`, and `catalogPriceForModel` returns `undefined` for Terra/Luna.

- [ ] **Step 3: Implement the Pro allowance bump and fallback price rows**

- In `packages/shared/src/rest.ts:1363`, change `BILLING_PLANS.pro.modelAllowanceUsd` from `10` to `20`.
- In `apps/orchestrator/src/telemetry/ai-telemetry.ts` (`MODEL_PRICES_PER_MILLION_USD`), add:
  - `'openrouter:openai/gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }`
  - `'openrouter:openai/gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }`

- [ ] **Step 4: Run tests to verify they pass**

Run:
```bash
pnpm --filter @crewaid/shared build && pnpm --filter @crewaid/orchestrator test -- test/ee/billing-entitlement.test.ts test/ee/included-models.test.ts && pnpm --filter @crewaid/desktop test -- test/planGate.test.tsx test/planPane.test.tsx
```
Expected: PASS across all four suites.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/rest.ts apps/orchestrator/src/telemetry/ai-telemetry.ts apps/orchestrator/test/ee/billing-entitlement.test.ts apps/orchestrator/test/ee/included-models.test.ts apps/desktop/test/planGate.test.tsx
git commit -m "feat(billing): bump Pro model allowance to $20 and add Terra/Luna pricing"
```

---

### Task 2: Add Included-Model Env Config (`CREWAID_INCLUDED_MODEL`, `CREWAID_UTILITY_MODEL`)

**Files:**
- Modify: `apps/orchestrator/src/ee/billing/included-models.ts:1-78`
- Modify: `apps/orchestrator/src/ee/billing/billing.config.ts:5-135`
- Modify: `infra/compose/.env.example:123-130`
- Test: `apps/orchestrator/test/ee/billing-config.test.ts:36-50,144-169`

**Interfaces:**
- Produces (in `apps/orchestrator/src/ee/billing/included-models.ts`):
  - `CREWAID_DEFAULT_MODEL_ID = 'crewaid/default'` (logical DB/wire ID)
  - `DEFAULT_INCLUDED_UPSTREAM_MODEL = 'openai/gpt-6.1-terra'`
  - `DEFAULT_UTILITY_UPSTREAM_MODEL = 'openai/gpt-6-luna'`
- Produces (in `apps/orchestrator/src/ee/billing/billing.config.ts`):
  - `BillingConfig.includedModel: string` (defaults to `DEFAULT_INCLUDED_UPSTREAM_MODEL`, overridden by `CREWAID_INCLUDED_MODEL`)
  - `BillingConfig.utilityModel: string` (defaults to `DEFAULT_UTILITY_UPSTREAM_MODEL`, overridden by `CREWAID_UTILITY_MODEL`)
  - Both validated via `UpstreamModelIdSchema` from `@crewaid/shared`; whitespace-only falls back to default, malformed strings throw a descriptive boot error naming the env var.

*(Note: Keep `INCLUDED_MODEL_LIST`, `DEFAULT_INCLUDED_MODEL`, and `UTILITY_INCLUDED_MODEL` intact in this task so Task 2 stays independently green; Task 3 switches them atomically with the port & service.)*

- [ ] **Step 1: Write failing tests in `apps/orchestrator/test/ee/billing-config.test.ts`**

Update the default `readBillingConfig('cloud', STRIPE)` expectation (lines 37–48) to include:
```ts
includedModel: 'openai/gpt-6.1-terra',
utilityModel: 'openai/gpt-6-luna',
```

Add tests covering defaults, valid overrides, whitespace-only fallback, and invalid model ID rejection (Review Focus #1):
```ts
it('reads CREWAID_INCLUDED_MODEL and CREWAID_UTILITY_MODEL overrides and ignores whitespace-only values', () => {
  expect(
    readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_INCLUDED_MODEL: '  openai/gpt-6.2-sol  ',
      CREWAID_UTILITY_MODEL: 'anthropic/claude-haiku-5.5',
    }),
  ).toMatchObject({
    includedModel: 'openai/gpt-6.2-sol',
    utilityModel: 'anthropic/claude-haiku-5.5',
  });
  expect(
    readBillingConfig('cloud', {
      ...STRIPE,
      CREWAID_INCLUDED_MODEL: '   ',
      CREWAID_UTILITY_MODEL: '',
    }),
  ).toMatchObject({
    includedModel: 'openai/gpt-6.1-terra',
    utilityModel: 'openai/gpt-6-luna',
  });
});

it('refuses to boot with a malformed CREWAID_INCLUDED_MODEL or CREWAID_UTILITY_MODEL', () => {
  expect(() =>
    readBillingConfig('cloud', { ...STRIPE, CREWAID_INCLUDED_MODEL: 'bad model id' }),
  ).toThrow(/CREWAID_INCLUDED_MODEL/);
  expect(() =>
    readBillingConfig('cloud', { ...STRIPE, CREWAID_UTILITY_MODEL: 'has space' }),
  ).toThrow(/CREWAID_UTILITY_MODEL/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run:
```bash
pnpm --filter @crewaid/orchestrator test -- test/ee/billing-config.test.ts
```
Expected: FAIL — `includedModel` and `utilityModel` are missing from `readBillingConfig` output and malformed values do not throw.

- [ ] **Step 3: Implement the constants, config reader, and `.env.example` docs**

- In `apps/orchestrator/src/ee/billing/included-models.ts`, export:
  - `export const CREWAID_DEFAULT_MODEL_ID = 'crewaid/default';`
  - `export const DEFAULT_INCLUDED_UPSTREAM_MODEL = 'openai/gpt-6.1-terra';`
  - `export const DEFAULT_UTILITY_UPSTREAM_MODEL = 'openai/gpt-6-luna';`
- In `apps/orchestrator/src/ee/billing/billing.config.ts`:
  - Import `UpstreamModelIdSchema` from `@crewaid/shared` and the two default constants from `./included-models.js`.
  - Add `readonly includedModel: string` and `readonly utilityModel: string` to `BillingConfig`.
  - Add helper `readModelId(value, envVar, fallback): string` that returns `fallback` when trimmed value is `''`, parses with `UpstreamModelIdSchema`, and throws `new Error(\`${envVar} is not a valid model id: ${JSON.stringify(raw)}\`)` on failure.
  - Populate `includedModel` and `utilityModel` in `readBillingConfig`.
- In `infra/compose/.env.example` right below `CREWAID_OPENROUTER_API_KEY=`, document optional commented defaults:
  - `# CREWAID_INCLUDED_MODEL=openai/gpt-6.1-terra`
  - `# CREWAID_UTILITY_MODEL=openai/gpt-6-luna`

- [ ] **Step 4: Run tests to verify they pass**

Run:
```bash
pnpm --filter @crewaid/orchestrator test -- test/ee/billing-config.test.ts
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/ee/billing/included-models.ts apps/orchestrator/src/ee/billing/billing.config.ts infra/compose/.env.example apps/orchestrator/test/ee/billing-config.test.ts
git commit -m "feat(billing): add env-configurable included and utility OpenRouter models"
```

---

### Task 3: Single Hidden `crewaid/default` Model, Hidden Utility Adapter, and Legacy Reconciliation

**Files:**
- Modify: `apps/orchestrator/src/models/included-models.port.ts`
- Modify: `apps/orchestrator/src/models/model-resolution.service.ts:120-189`
- Modify: `apps/orchestrator/src/ee/billing/included-models.ts`
- Modify: `apps/orchestrator/src/ee/billing/included-models.service.ts`
- Modify: `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`
- Test: `apps/orchestrator/test/ee/included-models.test.ts`
- Test: `apps/orchestrator/test/p1-compaction-and-tiering.test.ts:560-591`
- Test: `apps/orchestrator/test/model-resolution.integration.test.ts:217-247`
- Test: `apps/orchestrator/test/ee/billing.integration.test.ts:1100-1215`

**Interfaces:**
- Consumes (from Task 1 & Task 2):
  - `BillingConfig.includedModel`, `BillingConfig.utilityModel`
  - `CREWAID_DEFAULT_MODEL_ID`, `DEFAULT_INCLUDED_UPSTREAM_MODEL`, `DEFAULT_UTILITY_UPSTREAM_MODEL`
  - Fallback pricing rows for `openrouter:openai/gpt-6.1-terra` and `openrouter:openai/gpt-6-luna`
- Produces (in `apps/orchestrator/src/models/included-models.port.ts`):
  ```ts
  export type IncludedTextResolution = {
    readonly adapter: AnyTextAdapter;
    /** The real upstream OpenRouter model id, for metering, telemetry, and prompt caching. */
    readonly upstreamModelId: string;
  };

  export interface IncludedModels {
    ensureFor(userId: string): Promise<void>;
    textAdapter(userId: string, modelId: string): Promise<IncludedTextResolution>;
    utilityAdapter?(userId: string): Promise<IncludedTextResolution>;
  }
  ```
- Produces (in `apps/orchestrator/src/ee/billing/included-models.ts`):
  - `INCLUDED_MODEL_LIST` has exactly 1 entry: `{ upstreamModelId: CREWAID_DEFAULT_MODEL_ID, label: 'Crewaid', contextWindow: 1_050_000, tools: true, vision: true, reasoning: true }`
  - `DEFAULT_INCLUDED_MODEL = CREWAID_DEFAULT_MODEL_ID`
  - Remove `UTILITY_INCLUDED_MODEL` (replaced by `DEFAULT_UTILITY_UPSTREAM_MODEL` + `BillingConfig.utilityModel`).
- Produces (in `apps/orchestrator/src/ee/billing/included-models.service.ts`):
  - `resolveUpstreamModelId(logicalOrLegacyId: string): string` — maps `CREWAID_DEFAULT_MODEL_ID` → `this.config.includedModel`, passing any legacy non-logical ID through unchanged.
  - `textAdapter(userId, modelId)` — asserts allowance, resolves real upstream ID, returns `{ adapter: this.meterAdapter(userId, realUpstreamId, this.upstreamText(realUpstreamId)), upstreamModelId: realUpstreamId }`.
  - `utilityAdapter(userId)` — asserts allowance, meters `this.config.utilityModel`, returns `{ adapter, upstreamModelId: this.config.utilityModel }`.
  - `ensureFor(userId)` fast-path returns only when `existing !== null && have.size === INCLUDED_MODEL_LIST.length && INCLUDED_MODEL_LIST.every((m) => have.has(m.upstreamModelId))`.
  - `provision(tx, userId)` creates `crewaid/default` if missing, re-points any `userId`-owned `Bot` (`modelId`, `codingModelId`) and `UserSettings` (`defaultModelId`, `codingModelId`, `utilityModelId`) pointing at retired `CREWAID` model IDs to the `crewaid/default` row ID, deletes retired `CREWAID` `ProviderModel` rows (`where: { id: { in: retiredIds }, connection: { id: connection.id, userId } }`), and sets `defaultModelId` on brand-new accounts with no existing default/BYOK connection.

- [ ] **Step 1: Update and add failing tests across unit and integration suites**

1. In `apps/orchestrator/test/ee/included-models.test.ts`:
   - Update `D-157 — the included model list` to verify:
     - `INCLUDED_MODEL_LIST` has length `1` with `upstreamModelId === 'crewaid/default'` and `label === 'Crewaid'`.
     - `DEFAULT_INCLUDED_MODEL === 'crewaid/default'`.
     - Both `DEFAULT_INCLUDED_UPSTREAM_MODEL` and `DEFAULT_UTILITY_UPSTREAM_MODEL` exist in `catalogPriceForModel(modelKeyOf('openrouter', ...))`.
   - Update `costMicroUsd` fallback tests to also verify `openai/gpt-6.1-terra` (`1000 in @ $1/M + 1000 out @ $5/M = 6000` micro-USD) and `openai/gpt-6-luna` (`1000 in @ $0.10/M + 1000 out @ $0.50/M = 600` micro-USD).

2. In `apps/orchestrator/test/p1-compaction-and-tiering.test.ts` (lines 560–590, Review Focus #4):
   - Update the `included` fake to implement `utilityAdapter: vi.fn().mockRejectedValue(new ModelAllowanceExhaustedError())` and `textAdapter: vi.fn()`.
   - Provide `providerModel.findFirst` returning `{ id: 'pm_crewaid', upstreamModelId: 'crewaid/default', label: 'Crewaid', contextWindow: 1_050_000, supportsTools: true, supportsVision: true, supportsReasoning: true, connection: { id: 'conn_crewaid', name: 'Crewaid', kind: 'CREWAID', state: 'ACTIVE' } }`.
   - Assert `resolveUtility('user_1')` calls `included.utilityAdapter('user_1')`, catches the allowance error, and falls back to `resolveText('user_1', 'default')` returning `'pm_byok'`.

3. In `apps/orchestrator/test/model-resolution.integration.test.ts` (lines 217–247, Review Focus #4 & #5):
   - Update the `meter` fake to return `{ adapter: metered, upstreamModelId: 'openai/gpt-6-luna' }` from `utilityAdapter` and `{ adapter: metered, upstreamModelId: 'openai/gpt-6.1-terra' }` from `textAdapter`.
   - Assert `withMeter.resolveUtility(owner)` calls `meter.utilityAdapter(owner)` and returns `resolved.modelId === crewaidRow.id`, `resolved.upstreamModelId === 'openai/gpt-6-luna'`, `resolved.included === true`.
   - Also assert `withMeter.resolveText(owner, crewaidRow.id)` calls `meter.textAdapter(owner, 'crewaid/default')` and returns `resolved.upstreamModelId === 'openai/gpt-6.1-terra'`, while `withMeter.options(owner)` still returns `upstreamModelId: 'crewaid/default'`.

4. In `apps/orchestrator/test/ee/billing.integration.test.ts` (lines 1100–1205, Review Focus #2, #3, #5):
   - Update `'gives an account the included models and makes the default one of them'` to assert:
     - Exactly `1` `crewaid` model row with `upstreamModelId: 'crewaid/default'`, `label: 'Crewaid'`, `available: true`.
     - Neither `GET /models` nor `GET /providers/connections` JSON contains `'gpt-6.1-terra'` or `'gpt-6-luna'`.
     - `again.defaultModelId` equals that single row's `id`.
   - Update `'charges every call to the allowance, and itemises it'` to resolve `'crewaid/default'`, assert `resolved.upstreamModelId === 'openai/gpt-6.1-terra'`, and assert `ModelCharge.upstreamModelId === 'openai/gpt-6.1-terra'`.
   - Add a test `'migrates retired included model rows to crewaid/default without breaking bots, settings, or BYOK'` (Review Focus #2 & #3):
     - Seed a user with a `CREWAID` connection holding two legacy rows (`google/gemini-3.8-flash`, `anthropic/claude-haiku-4.5`), a BYOK `OPENAI` connection + model, two bots (one on legacy `gemini` with `codingModelId` on legacy `haiku`, one on the BYOK model), and `UserSettings` pointing `defaultModelId` at legacy `gemini`, `codingModelId` at legacy `haiku`, and `utilityModelId` at the BYOK model.
     - Fire two concurrent `modelsOf(user)` calls via `Promise.all`.
     - Assert only `1` `CREWAID` model row remains (`crewaid/default`), the legacy bot's `modelId` and `codingModelId` and `UserSettings.defaultModelId` and `UserSettings.codingModelId` all now point to the `crewaid/default` row ID, and the BYOK bot and `UserSettings.utilityModelId` remain unchanged.
   - Add a test `'runs resolveUtility on the hidden utility model and meters it'` asserting `ModelResolutionService.resolveUtility(user.userId)` resolves to `upstreamModelId: 'openai/gpt-6-luna'` and records `'openai/gpt-6-luna'` in `ModelCharge` without adding a second row to `GET /models`.

- [ ] **Step 2: Run unit tests to verify they fail**

Run:
```bash
pnpm --filter @crewaid/orchestrator test -- test/ee/included-models.test.ts test/p1-compaction-and-tiering.test.ts
```
Expected: FAIL — `INCLUDED_MODEL_LIST` still has 5 models, `IncludedModels` port does not have `utilityAdapter` or `IncludedTextResolution`.

- [ ] **Step 3: Implement the port, `ModelResolutionService`, `included-models.ts`, `IncludedModelsService`, and EE Prisma allowlist**

1. `apps/orchestrator/src/models/included-models.port.ts`:
   - Export `IncludedTextResolution` and update `IncludedModels` (`textAdapter` returns `Promise<IncludedTextResolution>`, replace `utilityUpstreamModelId` with optional `utilityAdapter?(userId: string): Promise<IncludedTextResolution>`).
2. `apps/orchestrator/src/models/model-resolution.service.ts`:
   - In `resolveText`, unwrap `{ adapter, upstreamModelId }` from `this.included.textAdapter(userId, row.upstreamModelId)` so `ResolvedTextModel.upstreamModelId` carries the real OpenRouter ID while `row.upstreamModelId` stays `'crewaid/default'` in `options()`.
   - In `resolveUtility`, when `this.included?.utilityAdapter !== undefined`, ensure the `CREWAID` connection, read the active `CREWAID` `ProviderModel` row (including `connection`), call `this.included.utilityAdapter(userId)`, and return the `ResolvedTextModel` with `upstreamModelId: resolved.upstreamModelId`, `adapter: resolved.adapter`, `kind: 'openrouter'`, `included: true` (catching any error and falling back to `this.resolveText(userId, MODEL_REF_DEFAULT)`).
3. `apps/orchestrator/src/ee/billing/included-models.ts`:
   - Replace `INCLUDED_MODEL_LIST` with the single `'crewaid/default'` entry (`label: 'Crewaid'`, `contextWindow: 1_050_000`, `tools: true`, `vision: true`, `reasoning: true`).
   - Set `DEFAULT_INCLUDED_MODEL = CREWAID_DEFAULT_MODEL_ID` and remove `UTILITY_INCLUDED_MODEL`.
4. `apps/orchestrator/src/ee/billing/included-models.service.ts`:
   - Implement `resolveUpstreamModelId(modelId)` (`modelId === CREWAID_DEFAULT_MODEL_ID ? this.config.includedModel : modelId`).
   - Implement `textAdapter(userId, modelId)` returning `{ adapter, upstreamModelId }`.
   - Implement `utilityAdapter(userId)` asserting allowance and returning `{ adapter: this.meterAdapter(userId, this.config.utilityModel, this.upstreamText(this.config.utilityModel)), upstreamModelId: this.config.utilityModel }`.
   - Update `ensureFor(userId)` fast-path to check `have.size === INCLUDED_MODEL_LIST.length && INCLUDED_MODEL_LIST.every((m) => have.has(m.upstreamModelId))`.
   - Update `provision(tx, userId)` to:
     - Select `{ id: true, models: { select: { id: true, upstreamModelId: true } } }` on the `CREWAID` connection.
     - Create any missing entries from `INCLUDED_MODEL_LIST`, then read the `crewaid/default` row id.
     - Identify `retiredIds = connection.models.filter((m) => !desiredIds.has(m.upstreamModelId)).map((m) => m.id)`.
     - If `retiredIds.length > 0`, within the same transaction and scoped by `userId`:
       - `tx.bot.updateMany({ where: { userId, modelId: { in: retiredIds } }, data: { modelId: defaultRow.id } })`
       - `tx.bot.updateMany({ where: { userId, codingModelId: { in: retiredIds } }, data: { codingModelId: defaultRow.id } })`
       - `tx.userSettings.updateMany({ where: { userId, defaultModelId: { in: retiredIds } }, data: { defaultModelId: defaultRow.id } })`
       - `tx.userSettings.updateMany({ where: { userId, codingModelId: { in: retiredIds } }, data: { codingModelId: defaultRow.id } })`
       - `tx.userSettings.updateMany({ where: { userId, utilityModelId: { in: retiredIds } }, data: { utilityModelId: defaultRow.id } })`
       - `tx.providerModel.deleteMany({ where: { id: { in: retiredIds }, connection: { id: connection.id, userId } } })`
5. `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`:
   - Add scoped allowlist entries (all `policy: 'scoped'`, `ownershipToken: 'userId'`) under `IncludedModelsService.provision` for:
     - `tx.bot.updateMany`
     - `tx.userSettings.updateMany`
     - `tx.providerModel.deleteMany`

- [ ] **Step 4: Run unit, allowlist, and integration tests**

Run:
```bash
pnpm --filter @crewaid/orchestrator test -- test/ee/included-models.test.ts test/ee/prisma-allowlist-ee.test.ts test/prisma-allowlist.test.ts test/p1-compaction-and-tiering.test.ts test/model-resolution.integration.test.ts test/ee/billing.integration.test.ts
```
Expected: PASS (note: DB-backed integration tests require `DATABASE_URL`; run them with `DATABASE_URL` set if Postgres is running).

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/models/included-models.port.ts apps/orchestrator/src/models/model-resolution.service.ts apps/orchestrator/src/ee/billing/included-models.ts apps/orchestrator/src/ee/billing/included-models.service.ts apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts apps/orchestrator/test/ee/included-models.test.ts apps/orchestrator/test/p1-compaction-and-tiering.test.ts apps/orchestrator/test/model-resolution.integration.test.ts apps/orchestrator/test/ee/billing.integration.test.ts
git commit -m "feat(billing): serve single hidden Crewaid model via Terra with Luna utility"
```

---

### Task 4: Desktop `ModelPicker` Polish for Built-in Provider

**Files:**
- Modify: `apps/desktop/src/renderer/components/composer/modelPickerState.ts:218-236`
- Modify: `apps/desktop/src/renderer/components/composer/ModelPicker.tsx:123-167,400-416`
- Modify: `apps/desktop/src/renderer/settings/codingModelChoices.ts:39-48`
- Test: `apps/desktop/test/modelPicker.test.tsx`
- Test: `apps/desktop/test/modelPickerState.test.ts`
- Test: `apps/desktop/test/preferences.test.tsx`

**Interfaces:**
- Consumes: `ModelOption` (`kind: 'crewaid'`, `upstreamModelId: 'crewaid/default'`, `label: 'Crewaid'`, `connectionName: 'Crewaid'`) from `@crewaid/shared`.
- Produces:
  - `connectionProviderSuffix(kind: ProviderKind): string | null` in `apps/desktop/src/renderer/components/composer/modelPickerState.ts` — returns `null` for `'crewaid'` and `providerDisplayName(kind)` for all other provider kinds.
  - In `ModelPicker.tsx`:
    - Section `<Header>` renders `{group.connectionName}` alone when `connectionProviderSuffix(group.kind)` is `null`, avoiding `Crewaid · Crewaid`.
    - `ListBox.Item` `textValue` is `${model.label} ${model.connectionName}` when `model.kind === 'crewaid'` (omitting `'crewaid/default'`).
  - In `codingModelChoices.ts`:
    - `keywords` is `${model.label} ${model.connectionName}` when `model.kind === 'crewaid'` (omitting `'crewaid/default'`).

- [ ] **Step 1: Write failing tests in `modelPickerState.test.ts`, `modelPicker.test.tsx`, and `preferences.test.tsx`**

In `apps/desktop/test/modelPickerState.test.ts`, add:
```ts
it('omits the redundant provider suffix for the built-in crewaid connection', () => {
  expect(connectionProviderSuffix('crewaid')).toBeNull();
  expect(connectionProviderSuffix('openai')).toBe('OpenAI');
  expect(connectionProviderSuffix('anthropic')).toBe('Anthropic');
});
```

In `apps/desktop/test/modelPicker.test.tsx`, add (Review Focus #5):
```ts
it('renders the built-in Crewaid model cleanly without exposing vendor ids', () => {
  const output = renderPicker({
    botModelId: 'default',
    defaultModelId: 'pm_crewaid',
    models: [
      {
        id: 'pm_crewaid',
        connectionId: 'conn_crewaid',
        connectionName: 'Crewaid',
        kind: 'crewaid',
        upstreamModelId: 'crewaid/default',
        label: 'Crewaid',
        contextWindow: 1_050_000,
        capabilities: { tools: true, vision: true, reasoning: true },
        available: true,
        connectionState: 'ACTIVE',
      },
    ],
  });

  expect(output).toContain('data-model-picker-state="ready"');
  expect(output).toContain('data-model-picker-selected="pm_crewaid"');
  expect(output).toContain('Crewaid · default');
  expect(output).not.toContain('Crewaid · Crewaid');
  expect(output).not.toContain('gpt-6.1-terra');
});
```

In `apps/desktop/test/preferences.test.tsx`, add an assertion on `codingModelItems(...)` for a `kind: 'crewaid'` option verifying `item.keywords === 'Crewaid Crewaid'` (does not include `upstreamModelId`).

- [ ] **Step 2: Run tests to verify they fail**

Run:
```bash
pnpm --filter @crewaid/desktop test -- test/modelPickerState.test.ts test/modelPicker.test.tsx test/preferences.test.tsx
```
Expected: FAIL — `connectionProviderSuffix` is not exported yet and `codingModelItems` still includes `crewaid/default` in `keywords`.

- [ ] **Step 3: Implement `connectionProviderSuffix` and update `ModelPicker.tsx` and `codingModelChoices.ts`**

- In `apps/desktop/src/renderer/components/composer/modelPickerState.ts`, export `connectionProviderSuffix(kind: ProviderKind): string | null`.
- In `apps/desktop/src/renderer/components/composer/ModelPicker.tsx`:
  - Import and use `connectionProviderSuffix(group.kind)` inside `<Header>` (render the `· <suffix>` span only when non-null).
  - Set `textValue={model.kind === 'crewaid' ? \`${model.label} ${model.connectionName}\` : \`${model.upstreamModelId} ${model.label} ${model.connectionName}\`}`.
- In `apps/desktop/src/renderer/settings/codingModelChoices.ts`:
  - Set `keywords: model.kind === 'crewaid' ? \`${model.label} ${model.connectionName}\` : \`${model.upstreamModelId} ${model.connectionName}\``.

- [ ] **Step 4: Run desktop tests to verify they pass**

Run:
```bash
pnpm --filter @crewaid/desktop test -- test/modelPickerState.test.ts test/modelPicker.test.tsx test/preferences.test.tsx
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/renderer/components/composer/modelPickerState.ts apps/desktop/src/renderer/components/composer/ModelPicker.tsx apps/desktop/src/renderer/settings/codingModelChoices.ts apps/desktop/test/modelPickerState.test.ts apps/desktop/test/modelPicker.test.tsx apps/desktop/test/preferences.test.tsx
git commit -m "feat(desktop): polish built-in Crewaid model header and search keywords"
```

---

### Task 5: Full Verification Gate

**Files:** None (verification only).

- [ ] **Step 1: Run full lint, typecheck, test, build, and guard probes**

Run:
```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build && node tools/guard-probes/run-probes.mjs && node scripts/check-pins.mjs
```
Expected: All commands exit 0 with zero errors or skipped assertions on the new suites (start Postgres or export `DATABASE_URL` if running DB-backed suites).
