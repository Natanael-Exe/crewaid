# Self-Hosted Post-Signup Model Setup Modal — Design

**Date:** 2026-12-06
**Branch:** `feat/single-included-model` (combined PR with single built-in Crewaid model + Pro $20 allowance bump)
**Scope:** Desktop renderer (`apps/desktop`) only; zero backend schema or REST API changes.

## Problem

On self-hosted builds (`edition === 'selfhosted'`), `PlanGate` opens immediately after sign-up and drops the user onto the Welcome screen with zero models configured. Users can click a welcome prompt or start typing a message before discovering no model is available, forcing them to hunt for Settings → Connections and complete two separate steps (create a provider connection with an API key, then add a model and set it as default).

## Goals

1. Automatically surface a **dismissible** modal over the app shell on `selfhosted` whenever the signed-in account has zero usable (`available: true`) models.
2. Provide a **streamlined 1-step setup flow** inside the modal so the user can pick a provider, paste an API key, select a starter model preset (or enter a custom model ID), and save in one click — creating/updating the connection, adding the model, setting it as `UserSettings.defaultModelId`, refreshing the shell catalog, and closing the modal so the very first message works immediately.
3. Let users dismiss the modal (**Set up later**, close button, Escape, or backdrop) to inspect Welcome, Templates, or Settings first, keeping the composer's existing **Add model** action intact.
4. Keep `cloud` builds untouched (never show this modal on `cloud` or while `edition === null`).

## Design

### 1. Trigger & Dismissal Policy (`shouldShowModelSetupPrompt`)

In `AppShell` (`apps/desktop/src/renderer/App.tsx`):
- When `edition === 'selfhosted'`, fetch `fetchModelCatalog(client)` on mount and whenever `credentialRevision` or `modals.catalogVersion` bumps (e.g. after Settings closes or credentials are saved).
- Track catalog readiness as `'idle' | 'has_usable' | 'needs_setup' | 'error'`:
  - Network/server errors transition to `'error'` and **never** trigger the modal.
  - A successful catalog response with `catalog.models.some((m) => m.available)` transitions to `'has_usable'` (modal stays closed).
  - A successful catalog response with zero `available: true` models transitions to `'needs_setup'`.
- Pure predicate `shouldShowModelSetupPrompt`:
  - Returns `true` iff `edition === 'selfhosted'`, `catalogStatus === 'needs_setup'`, `dismissedUserId !== session.user.id`, and `!settingsOpen`.
- Session dismissal is kept in component state keyed by `session.user.id`:
  - Clicking **Set up later** (or closing the modal) sets `dismissedUserId = session.user.id` for the current session.
  - Clicking **Manage in Settings** dismisses the modal for the session and opens Settings → Connections (`modals.openModels()`).
  - Restarting the app or switching to another user re-evaluates cleanly.

### 2. Streamlined 1-Step Form (`modelSetupState.ts` + `ModelSetupModal.tsx`)

#### Providers
- Supported kinds: `openai`, `anthropic`, `openrouter`, `custom` (`ModelSetupProviderKind`).
- Speech-only kinds (`elevenlabs`, `fish`) and hosted-only `crewaid` are excluded.
- Default provider: `openai` (or, if the user already has a built-in connection without usable models, default to that connection's kind when the modal opens so fixing an unkeyed/empty connection takes even fewer clicks).

#### Starter Model Presets (`STARTER_MODEL_PRESETS`)
All presets use `{ tools: true, vision: true, reasoning: true }` and verified context windows:
- **OpenAI (`openai`):**
  - `gpt-6.1-terra` — **GPT-6.1 Terra** (`1_050_000`) *(default)*
  - `gpt-6.2-sol` — **GPT-6.2 Sol** (`1_050_000`)
- **Anthropic (`anthropic`):**
  - `claude-sonnet-5-5` — **Claude Sonnet 5.5** (`1_000_000`) *(default)*
  - `claude-haiku-5-5` — **Claude Haiku 5.5** (`1_000_000`)
  - `claude-opus-5-5` — **Claude Opus 5.5** (`1_000_000`)
- **OpenRouter (`openrouter`):**
  - `openai/gpt-6.1-terra` — **GPT-6.1 Terra** (`1_050_000`) *(default)*
  - `anthropic/claude-sonnet-5.5` — **Claude Sonnet 5.5** (`1_000_000`)
  - `anthropic/claude-haiku-5.5` — **Claude Haiku 5.5** (`1_000_000`)
  - `deepseek/deepseek-v4.1-flash-1017` — **DeepSeek V4.1 Flash 1017** (`1_048_576`)
  - `minimax/minimax-m3.1-flash` — **MiniMax M3.1 Flash** (`1_048_576`)
  - `moonshotai/kimi-k3.1-pro` — **Kimi K3.1 Pro** (`1_048_576`)
  - `z-ai/glm-5.3-flash` — **GLM 5.3 Flash** (`1_048_576`)
  - `z-ai/glm-5.4` — **GLM 5.4** (`1_048_576`)
  - `google/gemini-4-hydrogen` — **Gemini 4 Hydrogen** (`1_048_576`)
- **Custom (`custom`):**
  - Always enters custom model mode (no fixed presets), with `Base URL` (`https://...`), `Model ID`, optional `Label` (defaults to trimmed `Model ID`), and `Context window` (defaults to `128000`).
- Every built-in provider also includes a **Custom model** chip that reveals the custom `Model ID`, optional `Label`, and `Context window` inputs.

#### Validation (`modelSetupDraftIssue`)
- `custom` provider: validates `endpoint` via `ProviderEndpointSchema` (same rules as `connectionDraftIssue`).
- API key: required (`apiKeyIssue`) **unless** an existing built-in connection of the selected `kind` already has `hasCredential: true` (write-only per D-083: never pre-filled or displayed; shows a hint that leaving it blank keeps the saved key).
- Model:
  - Preset mode: must match a preset for the selected provider.
  - Custom model mode: validates `upstreamModelId` via `UpstreamModelIdSchema`, optional `label` (max 128 chars; defaults to `upstreamModelId`), and `contextWindow` via `parseContextWindow` (defaults to `128000` when blank).

#### Resilient 1-Click Save (`submitModelSetup`)
Accepts an injectable action port (`ModelSetupActions`) for deterministic unit testing and live wiring via existing REST helpers (`listConnections`, `createConnection`, `setCredential`, `updateConnection`, `createModel`, `updateSettings`):
1. Fetch latest connections via `listConnections` (so retries after a failed model call see the connection created in attempt 1 and never collide with `409 Conflict`).
2. **Resolve connection:**
   - For built-in kinds (`openai`, `anthropic`, `openrouter`), look up an existing connection matching `kind`:
     - If found:
       - If user typed a non-empty API key → `setCredential(existing.id, apiKey)`.
       - If `existing.state === 'DISABLED'` → `updateConnection(existing.id, { state: 'ACTIVE' })`.
     - If not found:
       - `createConnection({ kind, name: providerLabel(kind), apiKey })`.
   - For `custom`, always `createConnection({ kind: 'custom', name: customConnectionName(endpoint), endpoint, apiKey })` (hostname fallback when valid URL, else `providerLabel('custom')`).
3. **Resolve model:**
   - If reusing an existing connection that already has a model with the exact `upstreamModelId`, reuse that model's `id`.
   - Otherwise `createModel(connectionId, modelBody)`.
4. **Set default model:**
   - Call `updateSettings({ defaultModelId: model.id })` so `Crewaid` (main assistant, `modelId: 'default'`) and `ModelPicker` work immediately.
5. **Refresh shell & close:**
   - Call `onCompleted()` in `AppShell`, which clears preview cache, bumps `credentialRevision` and `catalogVersion`, remounts thread, calls `chatController.applyCredentialChange()`, marks catalog `'has_usable'`, and closes the modal.

### 3. Localization & Guardrails
- All UI text lives under `settings.modelSetup.*` in `apps/desktop/src/renderer/i18n/messages/en/settings.ts` (reusing existing `settings.connections.*` and `settings.model.*` strings where appropriate) so `d234-literal-copy.probe.tsx` and `i18n-locales.test.ts` pass cleanly.
- `ModelSetupBody` is exported separately from `ModelSetupModal` so `renderToStaticMarkup` tests can verify all rendered UI states without React Aria portals.

## Verification Plan
- Unit tests in `apps/desktop/test/modelSetupState.test.ts`: trigger predicate, starter presets (including all 9 OpenRouter presets), draft validation, custom connection naming, and `submitModelSetup` flows (fresh account, existing `NEEDS_CREDENTIAL` reuse, existing `DISABLED` reactivation, existing model reuse, retry without 409, error normalization).
- Component tests in `apps/desktop/test/modelSetupModal.test.tsx`: renders provider buttons, OpenRouter presets, custom provider endpoint + model inputs, Anthropic credits hint, existing-key hint, error alert, and **Set up later** / **Manage in Settings** / **Save & start chatting** actions.
- Full verification: `pnpm lint`, `pnpm typecheck`, `pnpm build`, `node tools/guard-probes/run-probes.mjs`, `node scripts/check-pins.mjs`, and `@crewaid/desktop` + `@crewaid/shared` + affected `@crewaid/orchestrator` test suites.
