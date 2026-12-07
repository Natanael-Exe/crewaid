# Self-Hosted Post-Signup Model Setup Modal — Implementation Plan

> **For agentic workers:** Follow strict TDD (RED → GREEN per task). Keep all UI copy in `apps/desktop/src/renderer/i18n/messages/en/settings.ts` (enforced by `d234-literal-copy.probe.tsx`).

**Goal:** Show a dismissible 1-step model setup modal automatically on `selfhosted` whenever the signed-in user has no usable (`available: true`) model, with quick-pick starter presets (including the 9 OpenRouter presets) plus custom model/endpoint support.

**Architecture:** Pure state & orchestration in `apps/desktop/src/renderer/settings/modelSetupState.ts`, presentational HeroUI v3 dialog (`ModelSetupBody` + `ModelSetupModal`) in `apps/desktop/src/renderer/settings/ModelSetupModal.tsx`, shell trigger/dismissal wired in `apps/desktop/src/renderer/state/useShellModals.ts`, `apps/desktop/src/renderer/components/AppModals.tsx`, and `apps/desktop/src/renderer/App.tsx`. Zero backend changes.

---

### Task 1: i18n keys + `modelSetupState.ts` (presets, trigger predicate, validation, resilient save)
- **Files:**
  - Modify: `apps/desktop/src/renderer/i18n/messages/en/settings.ts`
  - Create: `apps/desktop/src/renderer/settings/modelSetupState.ts`
  - Create: `apps/desktop/test/modelSetupState.test.ts`
- **TDD Steps:**
  1. Write failing unit tests in `apps/desktop/test/modelSetupState.test.ts` covering:
     - `shouldShowModelSetupPrompt` across `selfhosted`/`cloud`/`null`, `'idle'`/`'has_usable'`/`'needs_setup'`/`'error'`, `dismissedUserId`, and `settingsOpen`.
     - `STARTER_MODEL_PRESETS` containing exact IDs/context windows for OpenAI (2), Anthropic (3), and OpenRouter (9: Terra, Sonnet 5.5, Haiku 5.5, DeepSeek V4.1 Flash 1017, MiniMax M3.1 Flash, Kimi K3.1 Pro, GLM 5.3 Flash, GLM 5.4, Gemini 4 Hydrogen).
     - `initialModelSetupDraft` selecting first preset for a provider (and preferring an existing unconfigured built-in connection's kind when present).
     - `modelSetupDraftIssue` validating missing key, allowing blank key when existing built-in connection already has `hasCredential: true`, rejecting invalid custom endpoint URLs, rejecting invalid custom model IDs / context windows, and defaulting blank custom context window to `128000` and blank custom label to `upstreamModelId`.
     - `submitModelSetup`:
       - Fresh OpenAI/OpenRouter setup → `createConnection` + `createModel` + `setDefaultModel`.
       - Existing `NEEDS_CREDENTIAL` built-in connection → reuses connection, calls `setCredential` + `createModel` + `setDefaultModel` (no duplicate `createConnection`).
       - Existing `DISABLED` built-in connection with saved key → leaves key alone when blank, calls `activateConnection` + reuses existing matching model + `setDefaultModel`.
       - Custom provider → creates connection named from endpoint hostname (fallback `'Custom'`), creates model, sets default.
       - Surfaces normalized failure message via `actionFailureMessage` when a step fails.
  2. Run `pnpm --filter @crewaid/desktop exec vitest run test/modelSetupState.test.ts` — verify RED.
  3. Add `settings.modelSetup.*` keys to `apps/desktop/src/renderer/i18n/messages/en/settings.ts` and implement `apps/desktop/src/renderer/settings/modelSetupState.ts`.
  4. Re-run `pnpm --filter @crewaid/desktop exec vitest run test/modelSetupState.test.ts test/i18n-catalog.test.ts test/i18n-locales.test.ts` — verify GREEN.
  5. Commit.

### Task 2: `ModelSetupModal.tsx` (`ModelSetupBody` + HeroUI v3 `Modal`)
- **Files:**
  - Create: `apps/desktop/src/renderer/settings/ModelSetupModal.tsx`
  - Create: `apps/desktop/test/modelSetupModal.test.tsx`
- **TDD Steps:**
  1. Write failing static-markup component tests in `apps/desktop/test/modelSetupModal.test.tsx` covering:
     - Renders provider buttons (`OpenAI`, `Anthropic`, `OpenRouter`, `Custom`), preset chips for the selected provider (including all 9 OpenRouter presets when `kind: 'openrouter'`), API key field, and action buttons (**Set up later**, **Manage in Settings**, **Save & start chatting**).
     - Shows Anthropic credits hint only when `kind === 'anthropic'`.
     - Shows existing-key reuse hint (and never a key value) when `existingConnection?.hasCredential === true`.
     - Shows `Base URL` + custom model inputs (`Model ID`, `Label`, `Context window`) when `kind === 'custom'` or custom model mode is selected.
     - Renders validation/submission error alert when `problem` is non-null.
  2. Run `pnpm --filter @crewaid/desktop exec vitest run test/modelSetupModal.test.tsx` — verify RED.
  3. Implement `apps/desktop/src/renderer/settings/ModelSetupModal.tsx` (zero literal JSX copy — all via `t(...)`, HeroUI v3 `Modal` / `Button` / `Input` / `Alert`).
  4. Re-run `pnpm --filter @crewaid/desktop exec vitest run test/modelSetupModal.test.tsx test/modelSetupState.test.ts` — verify GREEN.
  5. Commit.

### Task 3: Wire auto-trigger, session dismissal, and shell refresh into `useShellModals`, `AppModals`, and `App`
- **Files:**
  - Modify: `apps/desktop/src/renderer/state/useShellModals.ts`
  - Modify: `apps/desktop/src/renderer/components/AppModals.tsx`
  - Modify: `apps/desktop/src/renderer/App.tsx`
- **Steps:**
  1. Add `bumpCatalog` to `useShellModals.ts`.
  2. Add optional `modelSetup` slot to `AppModalsProps` and render `<ModelSetupModal />` inside `AppModals.tsx`.
  3. In `AppShell` (`App.tsx`), when `edition === 'selfhosted'`, fetch `fetchModelCatalog(client)` on mount + `credentialRevision` + `modals.catalogVersion` changes, compute `shouldShowModelSetupPrompt`, wire `onDismiss` (per-user session dismissal), `onOpenSettings` (dismiss + `modals.openModels()`), and `onCompleted` (same credential refresh + `modals.bumpCatalog()` + mark catalog `'has_usable'`).
  4. Verify all desktop tests pass (`pnpm --filter @crewaid/desktop test`).
  5. Commit.

### Task 4: Full verification & fresh review
- Run `pnpm lint`, `pnpm typecheck`, `pnpm build`, `node tools/guard-probes/run-probes.mjs`, `node scripts/check-pins.mjs`, `@crewaid/desktop`, `@crewaid/shared`, and affected `@crewaid/orchestrator` tests.
- Run one fresh whole-diff code review on the new commits, resolve any Critical/Important findings via TDD, and prepare the combined PR.
