# Single Hidden Built-in Model & Pro Allowance Bump

## Intent & Why

For launch, Crewaid Cloud's plans include modest monthly model allowances (\$1 Trial, \$5 Starter, \$20 Pro). Exposing five named models in the built-in `Crewaid` provider creates two problems: users face decision fatigue (and can accidentally pick a model without vision or with higher token burn), and listing only budget models makes the built-in picker look constrained.

Collapsing the built-in provider to a single **"Crewaid"** option — without revealing the underlying vendor model — gives launch users a simple out-of-the-box experience backed by `openai/gpt-6.1-terra` (balanced cost, natural tone, strong computer use, low reasoning burn), keeps background compaction/memory summaries cheap on `openai/gpt-6-luna`, lets Crewaid swap upstream models server-side without breaking user bots, and leaves a clean path for multi-model selection once purchasable credit top-ups ship.

Bumping Pro's included model allowance from \$10 to \$20/month balances the Starter (\$20/mo → \$5) to Pro (\$100/mo → \$20) step-up.

## Goals, Non-Goals, Anti-Goals

- **Goals:**
  - Expose exactly one built-in model (`Crewaid`) on the `CREWAID` connection, hiding the upstream OpenRouter model ID from desktop clients and wire payloads.
  - Route standard/coding turns on `crewaid/default` to `openai/gpt-6.1-terra` (env-overridable via `CREWAID_INCLUDED_MODEL`) and background utility calls (`resolveUtility`) to `openai/gpt-6-luna` (env-overridable via `CREWAID_UTILITY_MODEL`) without exposing a second visible model.
  - Preserve accurate per-call metering, `ModelCharge` recording, `/usage` cost estimates, and prompt-cache breakpoint detection against the real upstream model ID.
  - Reconcile existing dev/staging accounts so retired `CREWAID` rows are migrated to `crewaid/default` and removed.
  - Increase `BILLING_PLANS.pro.modelAllowanceUsd` from `10` to `20`.
- **Non-Goals:**
  - Credit top-ups or multi-model paid tiers (future work).
  - Changing self-hosted behavior (self-hosted has no `INCLUDED_MODELS`).
  - Changing the external marketing site (lives outside this repo).
- **Anti-Goals:**
  - Leaking `openai/gpt-6.1-terra` or `openai/gpt-6-luna` in `GET /models`, `GET /providers/connections`, or desktop DOM/search text.
  - Breaking the open-core boundary (core code in `apps/orchestrator/src/` must never import from `src/ee/`).
  - Running an included model without a fallback rate in `ai-telemetry.ts` (would risk free calls if OpenRouter omits `usage.cost`).

## Constraints

- **Open-core boundary (D-238):** Core code (`models/`, `providers/`) talks to `ee/billing/` strictly through the `INCLUDED_MODELS` port (`apps/orchestrator/src/models/included-models.port.ts`). Core must lint, typecheck, build, and pass tests with `src/ee/` deleted.
- **Prisma call-site allowlist:** Every new or changed Prisma query in `src/ee/` must be scoped by `userId` and reflected in `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`.
- **Exact pricing fallback:** Default `CREWAID_INCLUDED_MODEL` and `CREWAID_UTILITY_MODEL` must have entries in `MODEL_PRICES_PER_MILLION_USD` (`apps/orchestrator/src/telemetry/ai-telemetry.ts`).
- **Strict TypeScript & schema tests:** Zero `any`, `exactOptionalPropertyTypes`, and valid/invalid schema tests if any shared schema changes.

## Approaches Considered

### Approach A — Logical alias (`crewaid/default`) mapped server-side *(Chosen)*
Store one logical row (`upstreamModelId: 'crewaid/default'`, `label: 'Crewaid'`) on each account's `CREWAID` connection. Resolve it server-side inside `IncludedModelsService` to the configured OpenRouter model (`openai/gpt-6.1-terra`), and expose a dedicated hidden utility resolver (`openai/gpt-6-luna`) on the `IncludedModels` port.
- **Trade-offs:** Small evolution to the `IncludedModels` port and `ModelResolutionService`; completely hides the upstream vendor ID from clients, lets background utility run on a cheaper model without polluting the picker, and makes future model swaps an env-var change with zero DB migration.

### Approach B — Real OpenRouter ID in DB, hidden only in desktop UI
Shrink `INCLUDED_MODEL_LIST` to one row holding `upstreamModelId: 'openai/gpt-6.1-terra'` with `label: 'Crewaid'`, relying on UI masking.
- **Trade-offs:** Smaller server diff, but leaks the real vendor ID in `GET /models`, search keywords, and DOM attributes; forces DB migration on every model swap; and forces background utility to either pay Terra's 10× price or surface a second visible model.

## Design Decisions

- **Visible catalog row (`apps/orchestrator/src/ee/billing/included-models.ts`):**
  - `INCLUDED_MODEL_LIST` contains a single entry:
    - `upstreamModelId: 'crewaid/default'`
    - `label: 'Crewaid'`
    - `contextWindow: 1_050_000`, `tools: true`, `vision: true`, `reasoning: true`
  - `DEFAULT_INCLUDED_MODEL = 'crewaid/default'`.
  - Default real upstream IDs: `DEFAULT_INCLUDED_UPSTREAM_MODEL = 'openai/gpt-6.1-terra'` and `DEFAULT_UTILITY_UPSTREAM_MODEL = 'openai/gpt-6-luna'`.
- **Env configuration (`apps/orchestrator/src/ee/billing/billing.config.ts` & `infra/compose/.env.example`):**
  - Optional `CREWAID_INCLUDED_MODEL` (defaults to `openai/gpt-6.1-terra`) and `CREWAID_UTILITY_MODEL` (defaults to `openai/gpt-6-luna`), validated with `UpstreamModelIdSchema` at boot when billing + `CREWAID_OPENROUTER_API_KEY` are configured. *(Builder call: reject malformed model IDs at boot like other config invariants.)*
- **Port & resolution (`apps/orchestrator/src/models/included-models.port.ts`, `model-resolution.service.ts`, `included-models.service.ts`):**
  - Extend `IncludedModels` so resolving an included model returns `{ adapter: AnyTextAdapter; upstreamModelId: string }` (the real OpenRouter ID for internal metering, cache breakpoints, and telemetry/usage pricing), and add `resolveUtility(userId)` returning the metered utility `ResolvedTextModel` fields (adapter + real upstream ID + capabilities/contextWindow) directly, without requiring a visible `ProviderModel` row for `gpt-6-luna`.
  - `GET /models` and `GET /providers/connections` continue reading from `ProviderModel` rows, so they only ever emit `upstreamModelId: 'crewaid/default'` and `label: 'Crewaid'`.
  - If a legacy `CREWAID` row is somehow still resolved before reconciliation, `IncludedModelsService` maps `'crewaid/default'` → configured included model and passes unknown legacy IDs through (or maps them to the configured model). *(My call: map `'crewaid/default'` to `config.includedModel` and any non-logical legacy ID straight through only if still present, though `ensureFor()` reconciles them first.)*
- **Reconciling existing accounts (`IncludedModelsService.ensureFor` / `provision`):**
  - Under the existing per-user advisory lock, ensure `'crewaid/default'` exists (updating its metadata if needed).
  - If the `CREWAID` connection has retired rows not in `INCLUDED_MODEL_LIST`, re-point any `Bot.modelId`, `Bot.codingModelId`, `UserSettings.defaultModelId`, `UserSettings.codingModelId`, and `UserSettings.utilityModelId` owned by `userId` that reference those retired row IDs to the `'crewaid/default'` row ID, then delete the retired `ProviderModel` rows.
  - All new Prisma calls in `provision()` are scoped by `userId` and added to `apps/orchestrator/test/ee/prisma-allowlist-ee.test.ts`.
- **Telemetry & fallback pricing (`apps/orchestrator/src/telemetry/ai-telemetry.ts`):**
  - Add `'openrouter:openai/gpt-6.1-terra'` (`input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25`) and `'openrouter:openai/gpt-6-luna'` (`input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125`).
- **Pro plan allowance (`packages/shared/src/rest.ts`):**
  - Update `BILLING_PLANS.pro.modelAllowanceUsd` from `10` to `20`.
- **Desktop presentation polish (`apps/desktop/src/renderer/components/composer/ModelPicker.tsx`):**
  - *(My call)* When `group.kind === 'crewaid'`, render the section header as `Crewaid` (using `t('settings.included.chip')` or just the connection name) instead of the redundant `Crewaid · Crewaid`.

## What's Left to the Builder

- Exact TypeScript method signatures on `IncludedModels` and updating core fakes/tests (`p1-compaction-and-tiering.test.ts`, `model-resolution.integration.test.ts`, `ee/included-models.test.ts`, `ee/billing.integration.test.ts`, `ee/billing-config.test.ts`, `apps/desktop/test/modelPicker.test.tsx`, `apps/desktop/test/planPane.test.tsx`).
- Ensuring `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `node tools/guard-probes/run-probes.mjs` pass (and verifying core still builds cleanly without `ee/`).
