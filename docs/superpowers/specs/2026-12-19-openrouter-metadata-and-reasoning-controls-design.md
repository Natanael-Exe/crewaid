# OpenRouter Model Metadata & Reasoning Controls — Design

**Date:** 2026-12-19  
**Status:** Approved

## 1. Intent & Why

Swapping the cloud edition's included or utility model via `CREWAID_INCLUDED_MODEL` / `CREWAID_UTILITY_MODEL` (for example to `meta/muse-ember-1.1`) fails or misbehaves because reasoning compatibility, utility vision, and fallback pricing are currently hardcoded to specific model IDs:

- `openRouterRequiresReasoning()` in `apps/orchestrator/src/models/reasoning-policy.ts` only checks `modelId === 'meta/muse-ember-1.1:free'`. Paid `meta/muse-ember-1.1` also has mandatory reasoning (`supported_efforts: ["max", "xhigh", "high", "medium", "low", "minimal"]`), so any `'off'` request sends `effort: "none"` and is rejected by OpenRouter.
- `ModelResolutionService.resolveUtility()` hardcodes `capabilities.reasoning: false` for the hidden cloud utility model. Omitting `reasoning` causes mandatory-reasoning models like `meta/muse-ember-1.1` to run at OpenRouter's `default_effort: "max"` on 20-second background calls (compaction summaries, routine pre-checks).
- `IncludedModelsService.utilityAdapter()` hardcodes `vision: upstreamModelId === DEFAULT_UTILITY_UPSTREAM_MODEL`, so overriding `CREWAID_UTILITY_MODEL` disables utility vision even for multimodal models and forces PDF reads onto the main model with `turnKind: 'utility'` (`effort: "none"`).
- Cloud operators have no way to test or pin a specific reasoning effort in `.env` without changing code.
- Desktop users who bring their own provider keys (BYOK) have no UI in the composer to select a bot's reasoning effort, even though `Bot.reasoningEffort` already exists end-to-end on the orchestrator.

The root fix replaces hardcoded OpenRouter model rules with cached OpenRouter catalog metadata, gives cloud operators inline `:<effort>` configuration in `CREWAID_INCLUDED_MODEL` / `CREWAID_UTILITY_MODEL`, enforces that the cloud `Crewaid` included model's reasoning is strictly server-owned, and exposes a composer reasoning picker for BYOK models only.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero hardcoded OpenRouter model quirks:** Delete `openRouterRequiresReasoning()` and derive `reasoning.mandatory`, `reasoning.supported_efforts`, `vision` (`input_modalities`), and fallback `pricing` from a cached fetch of OpenRouter's public `GET https://openrouter.ai/api/v1/models`.
- **Inline reasoning config for cloud included/utility models:** Allow optional trailing `:<effort>` on `CREWAID_INCLUDED_MODEL` and `CREWAID_UTILITY_MODEL` (e.g., `meta/muse-ember-1.1:max`, `meta/muse-ember-1.1:free:max`) without colliding with OpenRouter routing suffixes (`:free`, `:online`, `:nitro`, `:thinking`, etc.).
- **Strict Cloud Included vs. BYOK boundary:**
  - Cloud included `Crewaid` models (`kind: 'crewaid'`, `included: true`) are server-controlled. Users cannot change their reasoning effort in the UI, and the orchestrator ignores any stored `Bot.reasoningEffort` when executing on an included model.
  - BYOK models (user-added OpenAI, Anthropic, OpenRouter, and Custom connections) allow the user to choose the bot's reasoning effort in the composer whenever the selected model supports reasoning (for `custom` models, whenever the user has configured at least one supported reasoning level in Settings → Models).
- **Custom provider reasoning levels in Settings:** When adding or editing a model on a `custom` connection with `reasoning` enabled, let the user select which reasoning levels that model supports (`off | minimal | low | medium | high | xhigh | max`), store them on `ProviderModel`, show those exact levels in the composer, and send `reasoning_effort` on the Chat Completions wire. Existing `custom` models with no configured levels continue sending no reasoning field for backward compatibility.
- **Safe effort clamping:** Never send an effort level a model does not accept (e.g. clamp `'off'` → lowest supported effort like `'minimal'` on mandatory-reasoning OpenRouter models; clamp unsupported high levels down to the nearest supported effort).
- **Offline/self-hosted resilience:** If OpenRouter's catalog endpoint is unreachable, slow, or disabled in tests, fail open cleanly without breaking boot, `GET /models`, or turns.

### Non-Goals
- Fetching live catalogs from OpenAI, Anthropic, or Custom endpoints (none publish a unified public unauthenticated effort-constraints catalog like OpenRouter; they keep their existing user-declared `capabilities` and standard `off | low | medium | high` effort levels).
- Fetching per-model `/endpoints` metadata for `supports_tool_choice` (`tool_choice: "none"` on stall/closing turns is out of scope for this change; normal turns never send `toolChoice` and `onBeforeToolCall` already blocks tools during closing).
- Changing how `Bot.reasoningEffort` is stored in Postgres (already nullable `TEXT`) or adding per-message (turn-level) reasoning overrides — the composer picker persists on the bot via `PATCH /bots/:id`, matching `ModelPicker` and `ApprovalModeMenu`.

### Anti-Goals
- Do not add a new hardcoded model allowlist/denylist in `reasoning-policy.ts`.
- Do not block `GET /models` on slow external network calls or fan out per-user credentials to provider APIs (preserves D-003).
- Do not let a user's `Bot.reasoningEffort` (from a prior BYOK model or direct API call) override the cloud operator's configured reasoning level on an included `Crewaid` model.
- Do not violate the open-core boundary (D-238): AGPL core must never import `ee/`.

## 3. Approaches Considered

1. **Option 1 — Cached OpenRouter catalog metadata + inline `:<effort>` env parsing + BYOK composer picker (Chosen)**
   - Lazily fetches and caches OpenRouter's public `/api/v1/models` (no auth required), extracts reasoning constraints, vision modality, and fallback pricing, supports trailing `:<effort>` on `CREWAID_INCLUDED_MODEL` / `CREWAID_UTILITY_MODEL`, and exposes a composer reasoning picker for BYOK models filtered by supported efforts.
   - *Trade-offs:* One cached outbound HTTP request to `openrouter.ai` (fails open if offline). Solves all hardcoded OpenRouter assumptions (reasoning, utility vision, fallback pricing) and powers accurate UI effort options for BYOK OpenRouter models.
2. **Option 2 — Separate env vars + reactive 400 retry on OpenRouter, no catalog fetch**
   - Avoids fetching OpenRouter's catalog by catching 400 errors on `effort: "none"` and retrying with `'minimal'`.
   - *Trade-offs:* Wastes a failed round-trip on first hit, cannot inform the composer UI which efforts a model accepts, and leaves utility vision and fallback pricing hardcoded.
3. **Option 3 — `:effort` env suffix only (no catalog fetch)**
   - Simplest change, but cannot fix BYOK composer selections or automatic `'off'` clamping on mandatory-reasoning models when no suffix is specified.

**Why Option 1 was chosen:** The user wants a root fix with no hardcoded model logic, inline `:<effort>` env syntax for rapid cloud model testing (`meta/muse-ember-1.1:max`, `meta/muse-ember-1.1:free:max`), server-only reasoning control for the included `Crewaid` model, and a composer reasoning picker for user-added BYOK providers.

## 4. Detailed Design

### 4.1 Shared Contract (`packages/shared`)

1. **Expand `ReasoningEffortSchema`** (`packages/shared/src/agent.ts`):
   ```ts
   export const ReasoningEffortSchema = z.enum([
     'off',
     'minimal',
     'low',
     'medium',
     'high',
     'xhigh',
     'max',
   ]);
   ```
   - Backward-compatible superset of `['off', 'low', 'medium', 'high']`. Existing DB rows and API clients remain valid.
   - Update valid/invalid fixtures in `packages/shared/src/schemas.test.ts` (replace the old invalid `'max'` fixture with a genuinely invalid string like `'ultra'`).

2. **Expose model-supported efforts on `ProviderModelSchema`, `ModelOptionSchema`, and model create/update bodies** (`packages/shared/src/providers.ts` & `packages/shared/src/rest.ts`):
   - Add an optional field on `ProviderModelSchema`, `ModelOptionSchema`, `CreateProviderModelBodySchema`, and `UpdateProviderModelBodySchema`:
     ```ts
     /**
      * Reasoning efforts this model accepts, ordered from lowest to highest.
      * - For `custom` models: stored on `ProviderModel` from Settings → Models.
      * - For `openrouter` BYOK models: populated on `ModelOption` from cached
      *   OpenRouter metadata when available.
      * - Omitted for included `crewaid` models (server-controlled) and when
      *   no provider-specific constraint list is known.
      */
     reasoningEfforts: z.array(ReasoningEffortSchema).optional(),
     ```
   - Optional so older orchestrators and older desktop clients remain wire-compatible.
   - Update `packages/shared/src/schemas.test.ts` fixtures accordingly.

3. **Persist `reasoningEfforts` on `ProviderModel`** (`apps/orchestrator/prisma/schema.prisma`):
   - Add `reasoningEfforts String[] @default([])` to `ProviderModel` with a Prisma migration (`ALTER TABLE "ProviderModel" ADD COLUMN "reasoningEfforts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];`).
   - Update `apps/orchestrator/test/schema-contract.test.ts` for the new column.
   - `ProviderConnectionsService.createModel` / `updateModel`: persist canonicalized, deduplicated `reasoningEfforts` (ordered by rank) when `capabilities.reasoning` is `true`, and clear to `[]` when `capabilities.reasoning` is `false`. Return `reasoningEfforts` in `ProviderModel` projections when non-empty.

### 4.2 Cloud Env Parsing (`apps/orchestrator/src/ee/billing/billing.config.ts`)

Parse `CREWAID_INCLUDED_MODEL` and `CREWAID_UTILITY_MODEL` with a helper `readConfiguredModel(value, envVar, fallback)` returning `{ model: string; reasoningEffort: ReasoningEffort | null }`:

1. Trim the raw env value. If empty, return `{ model: fallback, reasoningEffort: null }`.
2. Check for a trailing `:<segment>` using `raw.lastIndexOf(':')`:
   - If `lastColon > -1`, test `raw.slice(lastColon + 1)` against `ReasoningEffortSchema`.
   - If it matches a known `ReasoningEffort` (`off | minimal | low | medium | high | xhigh | max`), extract `reasoningEffort` and set `modelPart = raw.slice(0, lastColon)`.
   - Otherwise (no colon, or trailing segment is a provider variant like `:free`, `:online`, `:nitro`, `:thinking`), set `modelPart = raw` and `reasoningEffort = null`.
3. Validate `modelPart` with `UpstreamModelIdSchema`:
   - Rejects empty prefixes (e.g. `:max`), spaces, or literal quotes (e.g. `"meta/muse-ember-1.1"`), throwing `${envVar} is not a valid model id: ${JSON.stringify(raw)}` at boot (existing fail-closed behavior).

Examples:
- `meta/muse-ember-1.1` → `{ model: 'meta/muse-ember-1.1', reasoningEffort: null }`
- `meta/muse-ember-1.1:free` → `{ model: 'meta/muse-ember-1.1:free', reasoningEffort: null }`
- `meta/muse-ember-1.1:max` → `{ model: 'meta/muse-ember-1.1', reasoningEffort: 'max' }`
- `meta/muse-ember-1.1:free:max` → `{ model: 'meta/muse-ember-1.1:free', reasoningEffort: 'max' }`
- `openai/gpt-6-luna:off` → `{ model: 'openai/gpt-6-luna', reasoningEffort: 'off' }`

Extend `BillingConfig` and `WorkerBillingConfig`:
- Keep `includedModel: string` and `utilityModel: string` as the **clean upstream model IDs** (stripped of any trailing `:<effort>`) so downstream OpenRouter adapters, pricing lookups, and telemetry never see a synthetic effort suffix.
- Add `includedReasoningEffort: ReasoningEffort | null` and `utilityReasoningEffort: ReasoningEffort | null`.
- Update `infra/compose/.env.example` comments to document the optional `:<effort>` suffix (and unquoted syntax).

### 4.3 Cached OpenRouter Catalog (`apps/orchestrator/src/models/openrouter-catalog.service.ts`)

Add a core (non-EE) NestJS service `OpenRouterCatalogService` exported by `OpenRouterCatalogModule` (imported by `ModelResolutionModule`, `BillingModule`, and `WorkerBillingModule`):

- **Source:** `GET https://openrouter.ai/api/v1/models` (public, unauthenticated).
- **Caching & Resilience:**
  - In-memory `Map<string, OpenRouterModelMeta>` with a 6-hour TTL (`CACHE_TTL_MS = 6 * 60 * 60 * 1000`) and a short retry backoff (`ERROR_RETRY_MS = 60_000`) on failure so a down endpoint is not hammered on every call.
  - Single in-flight promise deduplication so concurrent requests share one fetch.
  - Strict timeout (e.g. `5_000 ms` via `AbortSignal.timeout`).
  - Stale-while-error: if a refresh fails after a prior successful load, keep serving the last good map.
  - Never throws to callers; on cold failure (or when disabled), `lookup(modelId)` returns `null`.
  - **Testing & offline safety:** Inject optional fetch / disable flag via constructor options (and skip real network fetch when `NODE_ENV === 'test'` unless an explicit fetch implementation is injected), so unit/integration tests never hit the network.
  - **Non-blocking `GET /models` (D-003):** `ModelResolutionService.options()` reads synchronously from already-cached metadata (`peek(modelId)`) and triggers a background warm-up if cold/stale rather than blocking the HTTP response on an external request. Resolution paths (`resolveText`, `resolveUtility`, `IncludedModelsService`) `await lookup(modelId)` (bounded by the 5s timeout on cold start, instant on every subsequent call).
- **Extracted `OpenRouterModelMeta` shape:**
  ```ts
  export type OpenRouterReasoningMeta = {
    readonly mandatory: boolean;
    readonly supportedEfforts: readonly ReasoningEffort[];
    readonly defaultEffort: ReasoningEffort | null;
  };

  export type OpenRouterModelMeta = {
    readonly id: string;
    readonly reasoning: OpenRouterReasoningMeta | null;
    readonly vision: boolean;
    readonly contextWindow: number | null;
    readonly pricing: ModelPriceRates | null;
  };
  ```
- **Parsing rules per OpenRouter entry:**
  - `reasoning`:
    - If OpenRouter's `reasoning` object is present OR `supported_parameters` includes `'reasoning'` / `'reasoning_effort'`:
      - `mandatory = Boolean(entry.reasoning?.mandatory)`
      - Parse `entry.reasoning?.supported_efforts` (mapping OpenRouter `'none'` → `'off'`, keeping valid `ReasoningEffort` values in canonical rank order `['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']`).
      - If `!mandatory` and `supportedEfforts` is non-empty and omits `'off'`, prepend `'off'`.
      - If `mandatory`, ensure `'off'` is excluded from `supportedEfforts`.
      - If `supportedEfforts` is empty (older catalog entry that only lists `supported_parameters: ["reasoning"]` without `reasoning.supported_efforts`), default to `mandatory ? ['minimal', 'low', 'medium', 'high'] : ['off', 'low', 'medium', 'high']`.
      - `defaultEffort`: parsed from `entry.reasoning?.default_effort` (`'none'` → `'off'`), or `null`.
    - Otherwise `reasoning = null`.
  - `vision`: `entry.architecture?.input_modalities?.includes('image') === true`.
  - `contextWindow`: positive integer `entry.context_length`, else `null`.
  - `pricing`: parse numeric strings `pricing.prompt` and `pricing.completion` (and optional `input_cache_read`, `input_cache_write`), multiply by `1_000_000` into `ModelPriceRates` if finite and `>= 0`, else `null`.
- **Variant lookup fallback:**
  - Look up exact `modelId` first.
  - If not found and `modelId` ends with a known OpenRouter routing suffix (`:free`, `:nitro`, `:floor`, `:online`, `:exacto`, `:extended`), fall back to the base ID before that suffix. When the suffix is `:free`, override `pricing` to `{ input: 0, output: 0 }`.

### 4.4 Reasoning Policy & Provider Mapping (`apps/orchestrator/src/models/reasoning-policy.ts`)

1. **Delete `openRouterRequiresReasoning()`** and its hardcoded `'meta/muse-ember-1.1:free'` check.
2. **Add `ReasoningConstraints`:**
   ```ts
   export type ReasoningConstraints = {
     readonly mandatory?: boolean;
     readonly supportedEfforts?: readonly ReasoningEffort[];
   };
   ```
3. **Canonical rank order & deterministic clamping (`resolveEffectiveEffort`):**
   - Rank order: `['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']`.
   - Build `allowed`: if `constraints?.supportedEfforts` is non-empty, use it (removing `'off'` if `constraints.mandatory === true`); otherwise if `constraints?.mandatory === true`, exclude `'off'` (mapping `'off'` → `'minimal'`).
   - If `allowed` is undefined, return `requested`.
   - If `allowed` contains `requested`, return `requested`.
   - If `requested === 'off'` (must be mandatory reasoning), pick the **lowest-ranked** effort in `allowed` (e.g., `'minimal'`, or `'low'` if `'minimal'` isn't supported).
   - Otherwise, pick the nearest **lower-ranked** effort in `allowed` so clamping never silently escalates cost/latency; if none is lower, pick the lowest available effort in `allowed`.
4. **Enforce server-owned included reasoning inside `reasoningChatOptions()`:**
   - Extend the `model` parameter accepted by `reasoningChatOptions`:
     ```ts
     model: {
       readonly kind: BuiltTextAdapter['kind'];
       readonly capabilities: ModelCapabilities;
       readonly included?: boolean;
       readonly forcedReasoningEffort?: ReasoningEffort | null;
       readonly reasoningConstraints?: ReasoningConstraints;
     }
     ```
   - Distinguish **user overrides** (`Bot.reasoningEffort`, the default) from **server-internal overrides** (such as `memory-dream.service.ts`'s `DREAM_REASONING_EFFORT = 'low'` passed via `askModelText`) via an optional 4th parameter `{ readonly overrideSource?: 'user' | 'internal' }` defaulting to `'user'`. *(Design call: prevents accidentally regressing cloud `memory-dream` from `'low'` to `'off'` when `CREWAID_UTILITY_MODEL` has no explicit `:<effort>` suffix, while still failing closed on user overrides by default.)*
   - Effective requested effort:
     - If `model.included === true`:
       - If `model.forcedReasoningEffort != null`: use `model.forcedReasoningEffort` (operator `.env` suffix always wins).
       - Else if `overrideSource === 'internal'` and `override != null`: use `override` (server-internal reasoning hint, e.g. memory dreaming).
       - Else: ignore user `override` (`Bot.reasoningEffort`) and use `DEFAULT_REASONING_EFFORT[turnKind]`.
     - Otherwise (BYOK): use `override ?? DEFAULT_REASONING_EFFORT[turnKind]`.
   - If `!model.capabilities.reasoning`, return `{}` (unchanged — never send reasoning fields to non-reasoning models).
   - Per-provider wire mapping:
     - **`openrouter`**:
       - `effective = resolveEffectiveEffort(requested, model.reasoningConstraints)`
       - Send `{ modelOptions: { reasoning: { effort: effective === 'off' ? 'none' : effective } } }`.
     - **`openai`**:
       - `'off'` → `{}` (unchanged; older OpenAI models reject `'none'`).
       - Map `max` → `'high'` (or keep `'minimal' | 'low' | 'medium' | 'high' | 'xhigh'`, clamping `'max'` → `'xhigh'` or `'high'` — let's clamp `'max'` → `'high'` for broad OpenAI compatibility unless the builder confirms TanStack's OpenAI adapter supports `'xhigh'`).
     - **`anthropic`**:
       - `'off'` → `{}`.
       - Map onto TanStack Anthropic's `reasoning: { level, budgetTokens, summary: false }`:
         - `minimal` → `level: 'low'`, `budgetTokens: 1_024`
         - `low` → `level: 'low'`, `budgetTokens: 1_024`
         - `medium` → `level: 'medium'`, `budgetTokens: 4_096`
         - `high` → `level: 'high'`, `budgetTokens: 16_384`
         - `xhigh` / `max` → `level: 'high'`, `budgetTokens: 32_768`
     - **`custom`**:
       - If `model.reasoningConstraints?.supportedEfforts` is empty or undefined (existing custom models or ones where no levels were configured): return `{}` (backward-compatible no-op so servers that reject unknown reasoning fields never break).
       - If `model.reasoningConstraints?.supportedEfforts` is non-empty:
         - Compute `effective = resolveEffectiveEffort(requested, model.reasoningConstraints)` (with `mandatory: !supportedEfforts.includes('off')`).
         - Send `{ modelOptions: { reasoning_effort: effective === 'off' ? 'none' : effective } }` (OpenAI Chat Completions wire field forwarded verbatim by `CompatibleChatAdapter`).

### 4.5 Model Resolution & Cloud Included Models

1. **`IncludedTextResolution`** (`apps/orchestrator/src/models/included-models.port.ts`):
   - Extend with optional metadata fields:
     ```ts
     export type IncludedTextResolution = {
       readonly adapter: AnyTextAdapter;
       readonly upstreamModelId: string;
       readonly vision?: boolean;
       readonly reasoning?: boolean;
       readonly reasoningEffort?: ReasoningEffort | null;
       readonly reasoningConstraints?: ReasoningConstraints;
     };
     ```
2. **`IncludedModelsService`** (`apps/orchestrator/src/ee/billing/included-models.service.ts`):
   - Inject `OpenRouterCatalogService`.
   - In `textAdapter(userId, modelId)`:
     - Resolve `upstreamModelId = this.resolveUpstreamModelId(modelId)`.
     - Look up `meta = await this.openRouterCatalog.lookup(upstreamModelId)`.
     - Return `reasoningEffort: this.config.includedReasoningEffort`, `reasoning: meta ? meta.reasoning !== null : undefined`, and `reasoningConstraints` (from `meta?.reasoning`).
   - In `utilityAdapter(userId)`:
     - `upstreamModelId = this.config.utilityModel`.
     - Look up `meta = await this.openRouterCatalog.lookup(upstreamModelId)`.
     - Return:
       - `vision: meta?.vision ?? (upstreamModelId === DEFAULT_UTILITY_UPSTREAM_MODEL)`
       - `reasoning: meta ? meta.reasoning !== null : this.config.utilityReasoningEffort !== null`
       - `reasoningEffort: this.config.utilityReasoningEffort`
       - `reasoningConstraints` (from `meta?.reasoning`)
   - In metering (`costMicroUsd` / `estimateMicroUsd`):
     - Check static `catalogPriceForModel(...)` first, then fall back to `this.openRouterCatalog.peek(upstreamModelId)?.pricing`, else `0`. (Keep exported pure `costMicroUsd` / `estimateMicroUsd` signatures backward-compatible by accepting an optional `fallbackPrice?: ModelPriceRates` argument.)
3. **`ModelResolutionService`** (`apps/orchestrator/src/models/model-resolution.service.ts`):
   - Inject `OpenRouterCatalogService`.
   - Add `reasoningConstraints?: ReasoningConstraints` and `forcedReasoningEffort?: ReasoningEffort | null` to `ResolvedTextModel`.
   - In `resolveText()`:
     - For `row.connection.kind === 'CREWAID'`: propagate `reasoningConstraints` and `forcedReasoningEffort` from `IncludedTextResolution`, and if `resolved.reasoning !== undefined`, use it for `capabilities.reasoning` (otherwise `row.supportsReasoning`).
     - For `row.connection.kind === 'OPENROUTER'` (BYOK): await `this.openRouterCatalog.lookup(row.upstreamModelId)` and attach `reasoningConstraints` when present.
     - For `row.connection.kind === 'CUSTOM'` (BYOK): if `row.supportsReasoning` and `row.reasoningEfforts.length > 0`, attach `reasoningConstraints: { mandatory: !efforts.includes('off'), supportedEfforts: efforts }` (parsed through `ReasoningEffortSchema`).
   - In `resolveUtility()`:
     - For the hidden included utility model (`this.included.utilityAdapter`), use `capabilities: { tools: false, vision: resolved.vision ?? false, reasoning: resolved.reasoning ?? false }` and pass through `reasoningConstraints` and `forcedReasoningEffort`!
     - When `CREWAID_UTILITY_MODEL=meta/muse-ember-1.1` (no suffix): `capabilities.reasoning` is `true`, `turnKind` is `'utility'` (`'off'`), `reasoningConstraints` has `mandatory: true` and `supportedEfforts: ['minimal', ...]`, so `reasoningChatOptions()` sends `reasoning: { effort: 'minimal' }` instead of omitting `reasoning` (`'max'`) or sending `'none'` (400).
     - When `CREWAID_UTILITY_MODEL=meta/muse-ember-1.1:low`: `forcedReasoningEffort` is `'low'`, so it sends `reasoning: { effort: 'low' }`.
   - In `options(userId)` (`GET /models`):
     - For `row.connection.kind === 'OPENROUTER'` with `row.supportsReasoning`: read `meta = this.openRouterCatalog.peek(row.upstreamModelId)` (and trigger non-blocking warm-up if cold). If `meta?.reasoning?.supportedEfforts` is non-empty, include `reasoningEfforts: [...meta.reasoning.supportedEfforts]` on the `ModelOption`.
     - For `row.connection.kind === 'CUSTOM'` with `row.supportsReasoning` and `row.reasoningEfforts.length > 0`: include `reasoningEfforts` on the `ModelOption`.
     - For `row.connection.kind === 'CREWAID'`: never include `reasoningEfforts` (user cannot control reasoning on included models).
   - **Check all `askModelText()` callers (`text-call.ts`):**
     - Ensure `TextCallModel` includes `included`, `forcedReasoningEffort`, and `reasoningConstraints` from `ResolvedTextModel` so `askModelText` forwards them into `reasoningChatOptions(..., { overrideSource: 'internal' })`.
     - Precedence for internal background calls (`memory-dream.service.ts` passing `reasoningEffort: 'low'`, etc.): on an included model, an explicit operator suffix (`forcedReasoningEffort`) always wins; when no suffix is set (`forcedReasoningEffort === null`), internal `askModelText` hints still apply, while user `Bot.reasoningEffort` on turns/coding/delegation (`overrideSource: 'user'`) is always ignored.

### 4.6 Desktop Settings & Composer Reasoning Controls (`apps/desktop`)

1. **Custom model supported reasoning levels in Settings (`ModelForm.tsx` & `connectionsState.ts`):**
   - Extend `ModelDraft` with `readonly reasoningEfforts: readonly ReasoningEffort[]` (default `[]` in `EMPTY_MODEL_DRAFT`, populated from `model.reasoningEfforts ?? []` in `modelDraftFrom`).
   - Pass `connectionKind?: ProviderKind` from `ConnectionCard.tsx` to `ModelForm`.
   - When `connectionKind === 'custom'` and `draft.reasoning === true`, render a compact multi-select toggle group of the 7 effort levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) right below the Capabilities switches, with a short hint explaining that selected levels appear in the composer and are sent as `reasoning_effort` (leaving all unchecked sends no reasoning parameter).
   - `toCreateModelBody` / `toUpdateModelBody`: include `reasoningEfforts` (canonical rank order, empty array when `reasoning === false` or non-custom).

2. **Composer component:** `apps/desktop/src/renderer/components/composer/ReasoningEffortMenu.tsx` (modeled directly on `ApprovalModeMenu.tsx` using HeroUI `Dropdown` + `Tooltip`, styled per `DESIGN.md`).
3. **Placement:** In `Composer.tsx` inside `[data-composer-slot="controls"]`, immediately beside `<ModelPicker />`.
4. **Visibility rule:**
   - Resolve the bot's active `ModelOption` from the catalog (using `resolveBotSelection` from `modelPickerState.ts` so `bot.modelId === 'default'` resolves to the actual default model!).
   - Render `ReasoningEffortMenu` **only** when:
     - `activeModel !== null`, AND
     - `activeModel.kind !== 'crewaid'`, AND
     - `activeModel.capabilities.reasoning === true`, AND
     - if `activeModel.kind === 'custom'`, `(activeModel.reasoningEfforts?.length ?? 0) > 0`.
   - Hide completely when the bot resolves to the included `Crewaid` model (`kind === 'crewaid'`), a `custom` model with no configured reasoning levels, or a non-reasoning model.
5. **Menu items:**
   - First item: **Auto** (`value: null`) — uses Crewaid's default per turn type (`medium` for chat, `high` for coding).
   - Effort items:
     - If `activeModel.reasoningEfforts` is provided and non-empty (OpenRouter from cached metadata, or Custom from Settings): render those exact levels (e.g., for `meta/muse-ember-1.1`: Minimal, Low, Medium, High, XHigh, Max — no Off!).
     - Otherwise (OpenAI, Anthropic, or OpenRouter before catalog warm-up): render `['off', 'low', 'medium', 'high']`.
   - If the bot currently has a saved `bot.reasoningEffort` that is not in the newly selected model's list (e.g. user switched from Muse Ember at `max` to Claude), display it cleanly or fall back to showing the current value as selectable until changed, while the backend safely clamps it at call time.
6. **Persistence:**
   - Selecting an option optimistically updates local state and calls `PATCH /bots/:id` (`updateBot(client, botId, { reasoningEffort })`), reverting on error and notifying the parent shell so bot state stays in sync (identical to `ApprovalModeMenu` and `ModelPicker`).
7. **i18n:**
   - Add strings in `apps/desktop/src/renderer/i18n/messages/en.ts` under `composer.reasoning.*` and `settings.model.reasoningEfforts*` (button tooltip/label, Auto, Off, Minimal, Low, Medium, High, Extra High, Max, custom settings hint, error fallback).

## 5. What's Left to the Builder

- Exact icon choice from `@tabler/icons-react` (e.g. `IconBrain` or `IconSparkles` consistent with `DESIGN.md`) and compact trigger sizing inside the composer control row.
- Exact wiring of `activeModel` / catalog sharing between `ModelPicker` and `ReasoningEffortMenu` in `Composer.tsx` so `GET /models` is not fetched twice per mount.
- Exact TanStack OpenAI adapter effort types (confirming whether `'xhigh'` is passed through or clamped to `'high'`).
- Checking whether `IncludedModelsService.ensureFor()` or `ModelResolutionService.options()` should reflect the live `contextWindow` from OpenRouter metadata or keep the existing DB row value (keeping DB row value avoids DB churn on restarts).
- Running `pnpm i18n:translate` / `pnpm i18n:check` if required for shipped locales, plus full `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

## 6. Verification Plan

- **Shared schema tests (`packages/shared/src/schemas.test.ts`):** Verify all 7 `ReasoningEffort` values and `ModelOptionSchema.reasoningEfforts` valid/invalid fixtures.
- **Billing config tests (`apps/orchestrator/test/ee/billing-config.test.ts` & `worker-billing.module.test.ts`):**
  - `meta/muse-ember-1.1` → clean model, `null` effort
  - `meta/muse-ember-1.1:free` → preserves `:free`, `null` effort
  - `meta/muse-ember-1.1:max` → strips `:max`, effort `'max'`
  - `meta/muse-ember-1.1:free:max` → preserves `:free`, strips `:max`, effort `'max'`
  - Invalid values (`:max`, `"meta/muse-ember-1.1"`, `bad model`) fail closed at boot.
- **OpenRouter catalog service tests:** Parsing `reasoning` (`mandatory`, `supported_efforts`, `'none'` → `'off'`), `vision`, `pricing`, `:free` base-model fallback, TTL caching, in-flight dedupe, timeout/failure fail-open, stale-while-error.
- **Reasoning policy tests (`wave-a-reasoning-policy.test.ts`, `p1-compaction-and-tiering.test.ts`):**
  - Mandatory reasoning clamps `'off'` → `'minimal'` (or lowest supported) without hardcoded model IDs.
  - Unsupported upper levels clamp downward to nearest supported effort.
  - `included: true` ignores user `override` (`overrideSource: 'user'`) and uses `forcedReasoningEffort ?? DEFAULT_REASONING_EFFORT[turnKind]`, while `overrideSource: 'internal'` (used by `askModelText`, e.g. `memory-dream`) applies `forcedReasoningEffort ?? override ?? DEFAULT_REASONING_EFFORT[turnKind]`.
  - `resolveUtility()` on cloud with `meta/muse-ember-1.1` sends `effort: 'minimal'` by default (not `'none'`, not omitted `'max'`), and honors `CREWAID_UTILITY_MODEL=meta/muse-ember-1.1:low`.
- **Custom provider tests:**
  - `ProviderConnectionsService` persists/clears `reasoningEfforts` on `createModel` / `updateModel`, and `ModelResolutionService` exposes `reasoningEfforts` on `options()` and `reasoningConstraints` on `resolveText()`.
  - `mod-ai-01-adapters.test.ts`: `custom` with no configured `reasoningEfforts` sends neither `reasoning` nor `reasoning_effort`; `custom` with configured `supportedEfforts: ['low', 'medium', 'high']` sends `reasoning_effort` (clamping `'off'` → `'low'` and `'max'` → `'high'`); with `'off'` included, sends `reasoning_effort: 'none'`.
- **Desktop tests (`renderToStaticMarkup`):**
  - `ModelForm`: renders reasoning effort multi-select toggles only when `connectionKind === 'custom'` and `reasoning` is enabled, and submits selected levels.
  - `ReasoningEffortMenu` is hidden when active model is `kind === 'crewaid'`, `capabilities.reasoning === false`, or `kind === 'custom'` with no configured `reasoningEfforts`.
  - Shown for BYOK reasoning models (OpenAI, Anthropic, OpenRouter, and Custom with configured `reasoningEfforts`) with `reasoningEfforts` filtering (`meta/muse-ember-1.1` omits `Off`, includes `Minimal`..`Max`; custom model shows exact configured levels) and default fallback (`Off`, `Low`, `Medium`, `High`).
  - Persists via `PATCH /bots/:id` and reverts on error.
