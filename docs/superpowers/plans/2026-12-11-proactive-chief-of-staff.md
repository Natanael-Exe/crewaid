# Proactive Chief of Staff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn Crewaid's permanent Main Assistant (`Bot.kind = 'MAIN'`) into an on-by-default proactive Chief of Staff that reflects across crew context on a configurable schedule, runs bounded safe prep in `HYBRID` mode, delivers curated check-ins and briefings to Desktop and Telegram with one-click feedback and specialist handoffs, and exposes user controls in **Settings → Proactive**.

**Architecture:** `packages/shared` owns the Zod enums, settings/initiative schemas, REST routes, `MessageSchema.initiativeId`, and `proactive.updated` WS frame. `apps/orchestrator` adds `ProactiveSettings`, `Initiative`, and `Message.initiativeId` in Prisma, builds a dedicated `proactive/` Nest module (schedule math, vault-scrubbed `CrewDigestService`, `utilityModelId` `ProactiveGateService`, fail-silent `ProactiveRunnerService`, BullMQ/interval sweep, and REST controller), enforces a prep-only policy ceiling + attachment staging in `DelegateTaskService.runBackgroundPrep`, propagates `initiativeId` and staged deliverables through turn settlement, and wires Telegram inline callbacks (`p:a:`, `p:s:`, `p:d:`). `apps/desktop` adds **Settings → Proactive**, a Main Bot profile link, and the transcript `ProactiveInitiativeBar` with specialist chat handoff.

**Tech Stack:** Zod 4 (`packages/shared`), NestJS + Prisma + Postgres + BullMQ + TanStack AI (`apps/orchestrator`), React 19 + HeroUI v3 + Tailwind v4 (`apps/desktop`), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-11-proactive-chief-of-staff-design.md`

---

## Global Constraints

- Defaults pinned from spec: `enabled = true`, `cadence = 'DAILY'`, `customDays = [1, 3, 5]`, `preferredHour = 9`, `quietStartHour = 22`, `quietEndHour = 8`, `mode = 'HYBRID'`, `maxPerWeek = 5` (`1..14`), `pauseAfterIgnored = 2` (`0..5`), new-account grace window `12 hours`, existing-account jitter `[0..29]` minutes, `SKIPPED`/`IGNORED` cooldown `14 days`, implicit ignore threshold `24 hours`, manual run cooldown `5 min` (`PROACTIVE_MANUAL_COOLDOWN_MS = 300_000`), digest budget `16_000` chars, Stage 1 timeout `60_000 ms`, Stage 2 prep `maxSteps = 12` (`PROACTIVE_PREP_MAX_STEPS`), `timeoutMs = 180_000` (`PROACTIVE_PREP_TIMEOUT_MS`), sweep interval `15 * 60_000` (`PROACTIVE_SWEEP_INTERVAL_MS`, `0` disables).
- No `allowSandboxPrep` column or toggle; `HYBRID` allows full safe research and workspace drafting while `CHECKIN_ONLY` never runs prep or wakes containers. **Settings → Proactive** displays a muted text note explaining token and computer-time consumption.
- No circular foreign key between `Message` and `Initiative`: `Message.initiativeId` is the FK (`onDelete: SetNull`, indexed); `Initiative.mainMessageId` is a plain nullable indexed `String?` with no Prisma relation back to `Message`.
- `Bot.kind = 'MAIN'` is resolved dynamically via `{ userId, kind: 'MAIN' }`, never stored on `ProactiveSettings`.
- Strict TypeScript (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never`), exact dependency pins (`node scripts/check-pins.mjs`), core never imports `ee/` (D-238).
- `Message.content` and `Message.parts` are sealed at rest: never query ciphertext by value (`where: { content: ... }`, except `{ not: '' }`) and never write messages as nested writes.
- Every new `process.env` variable is registered in `apps/orchestrator/src/config/environment.ts` and `infra/compose/.env.example` (otherwise `environment-schema.test.ts` fails).
- Every exported `packages/shared` schema requires a valid/invalid fixture pair in `packages/shared/src/schemas.test.ts`; parameterized Nest routes use `@OwnedResource('initiative')` (`ownership-route-coverage.test.ts`); every Prisma call site is registered in `apps/orchestrator/test/prisma-allowlist.test.ts`.
- Desktop strings live in `apps/desktop/src/renderer/i18n/messages/en/*.ts` (never edit generated locale JSONs directly); UI follows `DESIGN.md`; desktop tests render with `renderToStaticMarkup` (no jsdom).
- Comments explain *why*, never who asked or internal ticket IDs. Do not commit (shared checkout).

## Review Focus

1. Overnight quiet-hours wrap (`22 → 8`) in non-UTC IANA zones, equal quiet hours disabling quiet mode, `CUSTOM_DAYS` ISO weekdays `1..7`, and 12h new-account grace + deterministic `[0..29]` min jitter → pinned in **Task 3**.
2. Prep-only policy ceiling overrides `approvalMode: 'FULL'` and `DEFAULT_AUTO_REVIEW_RULES` (`shell` allow), unconditionally blocking `shell`, `send_email`, `run_skill`, `browser_click`/`browser_type`, non-read MCP, `task_create`/`remember`, and `use_identity` while permitting `browser_navigate`/`browser_read`, `fs_write`, staged `attach_file`, and read-only MCP → pinned in **Task 5**.
3. Two-phase fail-silent staging and atomic deliverable commit: prep failures, blocked-only output, mid-prep Main Bot busyness, or failed `startStored` delete unclaimed attachments and leave zero `Initiative`/`Deliverable` rows; successful delivery attaches files to `replyMessageId` and credits `Deliverable.botId` to the prep specialist before `announceSettled` → pinned in **Task 6**.
4. `CrewDigestService` vault scrubbing and filtering: specialist/Main messages pass through `PrivacyVault`, drop snippets still holding `[[SECRET|OTP|CARD|SSN_...]]`, skip `isHiddenOperatorMessage` and `mutedBotIds`, and respect the `16_000`-char ceiling → pinned in **Task 4**.
5. Implicit backoff pause, direct-reply reactivation across Desktop and Telegram, and 64-byte Telegram callbacks: 2 ignored `PROPOSED` initiatives >24h old set `pausedByBackoffAt`; sending a normal message to `MAIN` via `ChatSendService.admit` marks `PROPOSED` → `ENGAGED`, resets `consecutiveIgnored = 0`, clears `pausedByBackoffAt`, and advances `nextDueAt`; Telegram `p:a:<id>`, `p:s:<id>`, `p:d:<id>` callbacks stay ≤64 bytes and handle duplicates idempotently → pinned in **Tasks 7 and 8**.

---

## File Structure

| Area | Create | Modify | Responsibility |
|---|---|---|---|
| Shared contracts | `packages/shared/src/proactive.ts` | `packages/shared/src/index.ts`, `models.ts`, `rest.ts`, `ws.ts`, `schemas.test.ts` | Proactive enums, schemas, REST DTOs/routes, `MessageSchema.initiativeId`, `proactive.updated` WS frame |
| DB & Core wiring | `apps/orchestrator/prisma/migrations/<ts>_proactive_chief_of_staff/migration.sql` | `apps/orchestrator/prisma/schema.prisma`, `ownership/owned-resource.decorator.ts`, `ownership/ownership.service.ts`, `config/environment.ts`, `infra/compose/.env.example`, `agent/turn-event.bus.ts`, `test/schema-contract.test.ts` | `ProactiveSettings`, `Initiative`, `Message.initiativeId`, `'initiative'` ownership finder, env vars, `proactive.updated` WS emit |
| Proactive module | `apps/orchestrator/src/proactive/proactive.config.ts`, `proactive-schedule.ts`, `proactive.service.ts`, `crew-digest.service.ts`, `proactive-gate.service.ts`, `proactive-runner.service.ts`, `proactive.queue.ts`, `proactive.controller.ts`, `proactive.module.ts` | `apps/orchestrator/src/app.module.ts`, `experience/onboarding.service.ts`, `account/account.service.ts`, `bots/bots.service.ts`, `chat/chat-send.service.ts`, `test/prisma-allowlist.test.ts` | Schedule math, CRUD, Crew Digest, Stage 1 utility gate, Stage 2 orchestration, sweep queue, REST API, hooks |
| Prep & settlement | `apps/orchestrator/src/interbot/prep-policy.ts` | `apps/orchestrator/src/interbot/delegate-task.service.ts`, `agent/tool-registry.ts`, `agent/skill-tools.ts`, `agent/agent-attachment.service.ts`, `work/workspace-file-capture.service.ts`, `messages/messages.service.ts`, `agent/tanstack-turns.ts`, `chat/chat-run.types.ts`, `chat/run-producer.service.ts`, `agent/persistence/prisma-message-store.ts`, `owned-chat-steps.ts`, `owned-chat-hydration.ts`, `transcript.ts` | Hard prep-only policy ceiling, `runBackgroundPrep`, two-phase staged attachments, `initiativeId` propagation, atomic deliverable commit |
| Telegram | — | `apps/orchestrator/src/telegram/telegram-messaging.service.ts`, `telegram.module.ts` | Compact inline action buttons (`p:a:`, `p:s:`, `p:d:`) & callback routing |
| Desktop UI | `apps/desktop/src/renderer/api/proactive.ts`, `settings/proactiveState.ts`, `settings/ProactivePane.tsx`, `components/transcript/ProactiveInitiativeBar.tsx` | `apps/desktop/src/renderer/api/index.ts`, `settings/settingsPanes.ts`, `settings/SettingsModal.tsx`, `bots/BotProfilePane.tsx`, `state/chatReducer.ts`, `chat/messageMetadata.ts`, `chat/uiMessage.ts`, `chat/crewaidChat.ts`, `chat/ChatThread.tsx`, `components/Transcript.tsx`, `App.tsx`, `i18n/messages/en/{settings,bots,transcript}.ts` | Settings → Proactive, Main Bot summary link, transcript Proactive badge & action bar, specialist handoff |

---

### Task 1: Shared Proactive Contracts & Wire Frames

**Files:**
- Create: `packages/shared/src/proactive.ts`
- Modify: `packages/shared/src/index.ts`, `packages/shared/src/models.ts:220-250`, `packages/shared/src/rest.ts` (around `CrewaidMessageMetadataSchema` ~line 541 and `ROUTES`), `packages/shared/src/ws.ts` (`ServerEventSchemas` & `ServerFrameSchema`), `packages/shared/src/schemas.test.ts`

**Interfaces:**
- Produces in `packages/shared/src/proactive.ts` (re-exported from `index.ts`):
  - `PROACTIVE_CADENCES = ['DAILY', 'EVERY_2_DAYS', 'EVERY_3_DAYS', 'WEEKLY', 'CUSTOM_DAYS'] as const`, `ProactiveCadenceSchema`
  - `PROACTIVE_MODES = ['CHECKIN_ONLY', 'HYBRID'] as const`, `ProactiveModeSchema`
  - `INITIATIVE_KINDS = ['CHECK_IN', 'SUGGESTION', 'PREPARED_BRIEF'] as const`, `InitiativeKindSchema`
  - `INITIATIVE_STATUSES = ['PROPOSED', 'ACCEPTED', 'ENGAGED', 'SKIPPED', 'DISMISSED_ANGLE', 'IGNORED'] as const`, `InitiativeStatusSchema`
  - `PROACTIVE_RESPOND_ACTIONS = ['accept', 'skip', 'dismiss_angle', 'undismiss'] as const`, `ProactiveRespondActionSchema`
  - `ProactiveSettingsSchema` (no `allowSandboxPrep`), `UpdateProactiveSettingsBodySchema` (rejects empty `customDays` when `cadence === 'CUSTOM_DAYS'`, enforces integers `0..23` for hours, `1..14` for `maxPerWeek`, `0..5` for `pauseAfterIgnored`, ISO weekdays `1..7` unique for `customDays`, optional `resumeBackoff: z.literal(true).optional()`), `ProactiveSettingsResponseSchema` (includes `settings`, `effectiveTimezone`, `modelReady`, `crew: { id, name, role }[]`)
  - `InitiativeSummarySchema`, `ProactiveInitiativesQuerySchema` (`limit` 1..50 default 20, optional `status`), `ProactiveInitiativesResponseSchema`
  - `ProactiveRespondBodySchema`, `ProactiveRunOutcomeSchema = z.enum(['delivered', 'silent', 'suppressed', 'prep_empty', 'busy', 'no_model'])`, `ProactiveRunResponseSchema`, `ProactiveHandoffResponseSchema`
- Modifies:
  - `MessageSchema.initiativeId`: `CuidSchema.nullable().default(null)`
  - `CrewaidMessageMetadataSchema.initiativeId`: `CuidSchema.nullable().default(null)`
  - `ProactiveUpdatedPayloadSchema`: `{ initiativeId: CuidSchema.optional(), reason: z.enum(['created', 'resolved', 'settings']) }` added to `ServerEventSchemas` and `ServerFrameSchema` as `'proactive.updated'`
  - `ROUTES.proactive`: `settings`, `run`, `initiatives`, `respond(id)`, `handoff(id)` under `/proactive`

- [ ] **Step 1: Write failing schema fixture pairs in `packages/shared/src/schemas.test.ts`**

Add valid/invalid fixture pairs for `ProactiveSettingsSchema`, `UpdateProactiveSettingsBodySchema` (invalid: `cadence: 'CUSTOM_DAYS'` with `customDays: []`, `preferredHour: 24`, `maxPerWeek: 15`, `pauseAfterIgnored: 6`, `allowSandboxPrep` unknown key rejected by `z.strictObject`), `InitiativeSummarySchema`, `ProactiveRespondBodySchema` (`note` max length), `ProactiveRunResponseSchema`, `ProactiveHandoffResponseSchema`, and `ServerFrameSchema` (`proactive.updated`), plus `MessageSchema` and `CrewaidMessageMetadataSchema` defaulting missing `initiativeId` to `null`.

- [ ] **Step 2: Run `pnpm --filter @crewaid/shared test` to verify it fails**

Expected: FAIL with missing exports from `@crewaid/shared`.

- [ ] **Step 3: Implement `packages/shared/src/proactive.ts` and wire into `index.ts`, `models.ts`, `rest.ts`, and `ws.ts`**

Ensure zero external runtime dependencies beyond `zod`, `z.strictObject` on request bodies, and `default(null)` on `MessageSchema.initiativeId` and `CrewaidMessageMetadataSchema.initiativeId` so older servers parse cleanly.

- [ ] **Step 4: Run `pnpm --filter @crewaid/shared test && pnpm --filter @crewaid/shared typecheck && pnpm --filter @crewaid/shared lint`**

Expected: PASS.

---

### Task 2: Prisma Schema, Ownership Kind, Environment Config & `TurnEventBus`

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`, `apps/orchestrator/src/ownership/owned-resource.decorator.ts`, `apps/orchestrator/src/ownership/ownership.service.ts`, `apps/orchestrator/src/config/environment.ts`, `infra/compose/.env.example`, `apps/orchestrator/src/agent/turn-event.bus.ts`, `apps/orchestrator/test/schema-contract.test.ts`
- Create: `apps/orchestrator/prisma/migrations/<timestamp>_proactive_chief_of_staff/migration.sql`

**Interfaces:**
- Produces in Prisma:
  - Enums `ProactiveCadence`, `ProactiveMode`, `InitiativeKind`, `InitiativeStatus`
  - Model `ProactiveSettings` (PK `userId`, `enabled @default(true)`, `cadence @default(DAILY)`, `customDays Int[] @default([1, 3, 5])`, `preferredHour @default(9)`, `quietStartHour @default(22)`, `quietEndHour @default(8)`, `mode @default(HYBRID)`, `maxPerWeek @default(5)`, `pauseAfterIgnored @default(2)`, `mutedBotIds String[] @default([])`, `lastEvaluatedAt?`, `lastDeliveredAt?`, `nextDueAt?`, `pausedByBackoffAt?`, `consecutiveIgnored @default(0)`, `updatedAt`, `@@index([enabled, pausedByBackoffAt, nextDueAt])`; **no** `allowSandboxPrep` column)
  - Model `Initiative` (`id @id @default(cuid())`, `userId`, `kind`, `status @default(PROPOSED)`, `topicKey`, `title`, `summary`, `rationale?`, `targetBotId?` → `Bot` `SetNull`, `goalId?` → `Goal` `SetNull`, `mainMessageId String?` plain indexed field with **no** FK to `Message`, `deliverableIds String[] @default([])`, `feedbackNote?`, `resolvedAt?`, `createdAt`, `updatedAt`, `@@index([userId, createdAt])`, `@@index([userId, status])`, `@@index([userId, topicKey])`, `@@index([mainMessageId])`)
  - `Message.initiativeId String?` → `Initiative?` (`onDelete: SetNull`), `@@index([initiativeId])`
- Produces in `OwnershipService` / `OwnedResource`: `'initiative'` kind (`this.prisma.initiative.findFirst({ where: { id, userId } })`).
- Produces in `TurnEventBus`: `emitProactiveUpdated(userId: string, payload: ProactiveUpdatedPayload): void` emitted via the existing `FrameAudience` `{ userId }` path as a validated `'proactive.updated'` frame.

- [ ] **Step 1: Update `apps/orchestrator/test/schema-contract.test.ts` with expected scalar fields for `ProactiveSettings`, `Initiative`, and `Message.initiativeId`**

Run `pnpm --filter @crewaid/orchestrator test -- test/schema-contract.test.ts` → Expected: FAIL (missing models/column in `schema.prisma`).

- [ ] **Step 2: Add enums, `ProactiveSettings`, `Initiative`, `User`/`Bot`/`Goal` relations, and `Message.initiativeId` to `apps/orchestrator/prisma/schema.prisma`, and generate migration**

Create the migration SQL (`prisma migrate dev --name proactive_chief_of_staff` if `DATABASE_URL` is running, or generate SQL matching `prisma migrate diff` cleanly) and run `pnpm db:generate`.

- [ ] **Step 3: Add `'initiative'` to `OWNED_RESOURCE_KINDS` and `OwnershipService.finders`, register `PROACTIVE_SWEEP_INTERVAL_MS`, `PROACTIVE_PREP_MAX_STEPS`, `PROACTIVE_PREP_TIMEOUT_MS`, `PROACTIVE_MANUAL_COOLDOWN_MS` in `environment.ts` and `infra/compose/.env.example`, and add `emitProactiveUpdated` to `TurnEventBus`**

- [ ] **Step 4: Run `pnpm --filter @crewaid/orchestrator test -- test/schema-contract.test.ts test/environment-schema.test.ts && pnpm --filter @crewaid/orchestrator typecheck`**

Expected: PASS.

---

### Task 3: Schedule Math, Config & `ProactiveService`

**Files:**
- Create: `apps/orchestrator/src/proactive/proactive.config.ts`, `apps/orchestrator/src/proactive/proactive-schedule.ts`, `apps/orchestrator/src/proactive/proactive.service.ts`
- Test: `apps/orchestrator/test/proactive-schedule.test.ts`, `apps/orchestrator/test/proactive-service.test.ts`

**Interfaces:**
- Produces in `proactive.config.ts`: `readProactiveSweepIntervalMs`, `readProactivePrepMaxSteps` (default `12`), `readProactivePrepTimeoutMs` (default `180_000`), `readProactiveManualCooldownMs` (default `300_000`).
- Produces in `proactive-schedule.ts`:
  - `effectiveTimezone(settings?: { timezone?: string | null; systemTimezone?: string | null } | null): string`
  - `isWithinQuietHours(now: Date, timezone: string, startHour: number, endHour: number): boolean`
  - `computeNextDueAt(input: { now: Date; timezone: string; cadence: ProactiveCadence; customDays: readonly number[]; preferredHour: number; quietStartHour: number; quietEndHour: number; minAt?: Date; jitterMinutes?: number }): Date`
  - `initialNextDueAt(userId: string, createdAt: Date, timezone: string): Date` (applies 12h grace window after `createdAt` + deterministic `[0..29]` min jitter from `userId` hash)
- Produces in `proactive.service.ts`:
  - `getSettings(userId: string): Promise<ProactiveSettingsResponse>` (lazily inserts `ProactiveSettings` if missing, prunes stale `mutedBotIds` on return, checks `ModelResolutionService.resolveUtility` readiness without failing on `ModelSetupError`, lists `STANDARD` crew bots)
  - `updateSettings(userId: string, input: UpdateProactiveSettingsBody): Promise<ProactiveSettingsResponse>` (recomputes `nextDueAt`, clears `pausedByBackoffAt` & `consecutiveIgnored` when `resumeBackoff: true`, emits `proactive.updated`)
  - `listInitiatives(userId: string, query: ProactiveInitiativesQuery): Promise<ProactiveInitiativesResponse>`
  - `respond(userId: string, initiativeId: string, body: ProactiveRespondBody): Promise<{ ok: true; status: InitiativeStatus; idempotent: boolean }>` (`accept` posts confirmation `USER` message on `MAIN` & triggers `TanStackTurns.startStored`; `skip` sets 14-day cooldown; `dismiss_angle` writes `ACTIVE` `PREFERENCE` `Memory` with `source: 'TOLD'` and sets `DISMISSED_ANGLE`; `undismiss` moves `DISMISSED_ANGLE` → `SKIPPED` and marks matching steering `Memory` rows `FORGOTTEN`)
  - `handoffToSpecialist(userId: string, initiativeId: string): Promise<ProactiveHandoffResponse>` (inserts context-bridge `BOT` message `expectReply: false` into specialist's thread, marks initiative `ACCEPTED`, resets backoff, emits `message.created` & `proactive.updated`)
  - `reconcilePendingInitiatives(userId: string, now?: Date): Promise<{ backoffPaused: boolean }>` (checks `PROPOSED` initiatives >24h old for any non-hidden `USER` message on `MAIN` since `createdAt` → `ENGAGED` or `IGNORED`, sets `pausedByBackoffAt` at `pauseAfterIgnored`)
  - `noteUserReplyToMain(userId: string, now?: Date): Promise<void>` (marks open `PROPOSED` initiatives `ENGAGED`, resets `consecutiveIgnored = 0`, clears `pausedByBackoffAt`, pushes `nextDueAt` forward by at least 1 cadence slot)

- [ ] **Step 1: Write failing tests in `proactive-schedule.test.ts` and `proactive-service.test.ts`**

Pin **Review Focus #1** in `proactive-schedule.test.ts`:
- `isWithinQuietHours`: overnight `22 → 8` in `'America/New_York'` (`23:30` local = true, `07:59` local = true, `08:00` local = false); equal `22 → 22` = always false.
- `computeNextDueAt`: `CUSTOM_DAYS` `[1, 3, 5]` (Mon/Wed/Fri) skips Tue/Thu/Sat/Sun; `DAILY` skips past quiet hours when `preferredHour` falls inside `[quietStartHour, quietEndHour)`.
- `initialNextDueAt`: guarantees `>= createdAt + 12h` and adds deterministic `[0..29]` minute jitter per `userId`.
Pin `respond` (`accept` / `skip` / `dismiss_angle` / `undismiss`, idempotent replay) and `handoffToSpecialist` (`expectReply: false`, resets backoff) in `proactive-service.test.ts`.

- [ ] **Step 2: Run `pnpm --filter @crewaid/orchestrator test -- test/proactive-schedule.test.ts test/proactive-service.test.ts` (expect FAIL)**

- [ ] **Step 3: Implement `proactive.config.ts`, `proactive-schedule.ts`, and `proactive.service.ts`**

Note: In `respond('accept')` and `handoffToSpecialist`, use `MessagesService.createInboundBotMessage` / `createUserMessage` as appropriate and lookup `{ userId, kind: 'MAIN' }` dynamically. Inject `@Optional()` `TanStackTurns` to avoid circular module dependency (`BotsModule`/`ChatDeliveryModule` pattern).

- [ ] **Step 4: Run tests and typecheck (`pnpm --filter @crewaid/orchestrator test -- test/proactive-schedule.test.ts test/proactive-service.test.ts && pnpm --filter @crewaid/orchestrator typecheck`)**

Expected: PASS.

---

### Task 4: Cross-Crew Digest & Stage 1 Reflection Gate

**Files:**
- Create: `apps/orchestrator/src/proactive/crew-digest.service.ts`, `apps/orchestrator/src/proactive/proactive-gate.service.ts`
- Test: `apps/orchestrator/test/crew-digest.test.ts`, `apps/orchestrator/test/proactive-gate.test.ts`

**Interfaces:**
- Produces in `crew-digest.service.ts`:
  - `CREW_DIGEST_MAX_CHARS = 16_000`
  - `SENSITIVE_DIGEST_TOKEN = /\[\[(?:SECRET|OTP|CARD|SSN)_T?\d+(?::[^\]\s]{1,80})?\]\]/`
  - `CrewDigest` type (`digestText`, `blockedTopicKeys`, `cooldownTopicKeys`, `activeGoalIds`, `eligibleBotIds`, `busyBotIds`)
  - `CrewDigestService.build(userId: string, settings: { mutedBotIds: readonly string[] }, timezone: string, now?: Date): Promise<CrewDigest>`
- Produces in `proactive-gate.service.ts`:
  - `GateOutcome` discriminated union (`silent`, `suppressed`, `decision` with coerced `CHECK_IN | SUGGESTION | PREP_AND_PROPOSE`, sanitized `topicKey`, validated `goalId` / `targetBotId`)
  - `ProactiveGateService.evaluate(userId: string, mode: ProactiveMode, digest: CrewDigest, now?: Date): Promise<GateOutcome>`

- [ ] **Step 1: Write failing tests in `crew-digest.test.ts` and `proactive-gate.test.ts`**

Pin **Review Focus #4** in `crew-digest.test.ts`:
- Passes message text through `PrivacyVault` and drops snippets retaining `[[SECRET_...]]`, `[[OTP_...]]`, `[[CARD_...]]`, `[[SSN_...]]` while keeping ordinary text.
- Excludes `isHiddenOperatorMessage` rows (`[System Event]...`), excludes specialists in `mutedBotIds`, caps output at `16_000` chars, and collects `DISMISSED_ANGLE` (`blockedTopicKeys`) and 14-day `SKIPPED`/`IGNORED` (`cooldownTopicKeys`).
Pin Stage 1 guardrails in `proactive-gate.test.ts`:
- Forces `suppressed` when LLM returns a `topicKey` in `blockedTopicKeys` or `cooldownTopicKeys`.
- Coerces `PREP_AND_PROPOSE` → `SUGGESTION` when `mode === 'CHECKIN_ONLY'`, or when `targetBotId` is currently busy/invalid (`PREP_AND_PROPOSE` for a busy specialist downgrades to `SUGGESTION` with `targetBotId: null` or keeps `targetBotId` per spec — keeps `targetBotId` if valid & non-muted so user can still hand off after green-light, while skipping Stage 2 prep).

- [ ] **Step 2: Run tests (expect FAIL)**

- [ ] **Step 3: Implement `CrewDigestService` and `ProactiveGateService`**

Use `askModelText` + `answerInstructions` / `parseJsonAnswer` (`models/structured-answer.ts`) on `ModelResolutionService.resolveUtility(userId)` with `threadId: proactive-reflect:${randomUUID()}`, `60_000 ms` timeout, and `AI_TELEMETRY` reporting (`MemoryDistillService` pattern).

- [ ] **Step 4: Run `pnpm --filter @crewaid/orchestrator test -- test/crew-digest.test.ts test/proactive-gate.test.ts && pnpm --filter @crewaid/orchestrator typecheck`**

Expected: PASS.

---

### Task 5: Prep-Only Policy Ceiling, `DelegateTaskService.runBackgroundPrep` & Attachment Staging

**Files:**
- Create: `apps/orchestrator/src/interbot/prep-policy.ts`
- Modify: `apps/orchestrator/src/interbot/delegate-task.service.ts`, `apps/orchestrator/src/agent/tool-registry.ts`, `apps/orchestrator/src/agent/skill-tools.ts`, `apps/orchestrator/src/agent/agent-attachment.service.ts`, `apps/orchestrator/src/work/workspace-file-capture.service.ts`
- Test: `apps/orchestrator/test/prep-policy.test.ts`, `apps/orchestrator/test/delegate-prep.test.ts`

**Interfaces:**
- Produces in `prep-policy.ts`:
  - `StagedPrepAttachment = { readonly attachmentId: string; readonly filename: string; readonly sizeBytes: number; readonly sourcePath?: string | undefined; readonly summary?: string | undefined; readonly searchText: string | null; readonly fingerprint: string }`
  - `isPrepToolAllowed(name: string, behavior: ToolBehavior | undefined): { readonly allowed: true } | { readonly allowed: false; readonly reason: string }`
- Produces on `ToolContext` (`tool-registry.ts`):
  - `readonly stageAttachment?: ((input: { readonly filename: string; readonly bytes: Buffer; readonly sourcePath?: string | undefined; readonly summary?: string | undefined }) => Promise<StagedPrepAttachment>) | undefined;`
- Produces on `AgentAttachmentService`:
  - `stageFromBot(input: { userId: string; filename: string; bytes: Buffer; sourcePath?: string; summary?: string }): Promise<StagedPrepAttachment>` (stores blob via `AttachmentsService.store`, `messageId: null`, computes SHA-256 `fingerprint` + `extractSearchText`, creates zero `Deliverable`s)
  - `commitStagedToReply(input: { userId: string; replyId: string; triggerMessageId: string; publisherBotId: string; goalId?: string | undefined; staged: readonly StagedPrepAttachment[] }): Promise<{ deliverableIds: readonly string[]; attachmentIds: readonly string[] }>` (claims `Attachment.messageId = replyId` & calls `recordFileDeliverable` inside one transaction)
  - `discardStaged(userId: string, staged: readonly StagedPrepAttachment[]): Promise<void>` (calls `attachments.removeUnclaimed`)
- Produces on `DelegateTaskService`:
  - `runBackgroundPrep(input: { userId: string; targetBotId: string; goal: string; goalId?: string | undefined; maxSteps?: number | undefined; timeoutMs?: number | undefined; signal?: AbortSignal | undefined }): Promise<BackgroundPrepResult>` (does **not** require `ToolContext.runId` or `PrismaPeerDirectory`; accepts `MAIN` or `STANDARD` target bot; filters tools + wraps `ToolDispatchPort` with `isPrepToolAllowed` **before** `assessPolicy`, recording blocked calls in `blockedActions` with `PREP_READ_ONLY`; captures `attach_file` and `WorkspaceFileCaptureService` output into `stagedAttachments: StagedPrepAttachment[]`).

- [ ] **Step 1: Write failing tests in `prep-policy.test.ts` and `delegate-prep.test.ts`**

Pin **Review Focus #2** in `prep-policy.test.ts` and `delegate-prep.test.ts`:
- Even when target bot has `approvalMode: 'FULL'` and `DEFAULT_AUTO_REVIEW_RULES` (`shell` allow), `isPrepToolAllowed` + `runBackgroundPrep` refuse `shell`, `process_start`, `run_skill`, `code_task`, `send_email`, `reply_email`, `use_identity`, `browser_click`, `browser_type`, `task_create`, `remember`, `create_followup`, `board_add`, `delegate_task`, `send_message`, and any MCP tool with `effect !== 'read'`.
- Allows `memory_read`, `memory_search`, `goal_list`, `task_list`, `list_skills`, `read_skill`, `list_email_threads`, `read_email_thread`, read-only MCP (`effect === 'read'`), `fs_read`/`fs_grep`/`fs_glob`, `browser_navigate`/`browser_read`/`browser_scroll`/`browser_wait`/`browser_tabs`/`screenshot`, `fs_write`, `fs_edit`, staged `attach_file`, and `present_visual`.
- `runBackgroundPrep` stages `attach_file` and implicit written files via `stageFromBot` with `Deliverable` count `=== 0`.

- [ ] **Step 2: Run `pnpm --filter @crewaid/orchestrator test -- test/prep-policy.test.ts test/delegate-prep.test.ts` (expect FAIL)**

- [ ] **Step 3: Implement `prep-policy.ts`, `AgentAttachmentService.stageFromBot` / `commitStagedToReply` / `discardStaged`, `ToolContext.stageAttachment` wiring in `skill-tools.ts` & `WorkspaceFileCaptureService`, and `DelegateTaskService.runBackgroundPrep`**

Keep existing `DelegateTaskService.run` and `storeFromBot` behavior unchanged for normal turns (`captureImplicit` checks an optional `stageAttachment` on `ImplicitCaptureRequest` and skips `recordFileDeliverable` when present).

- [ ] **Step 4: Run tests and typecheck (`pnpm --filter @crewaid/orchestrator test -- test/prep-policy.test.ts test/delegate-prep.test.ts && pnpm --filter @crewaid/orchestrator typecheck`)**

Expected: PASS.

---

### Task 6: `ProactiveRunnerService`, Main Bot Delivery Provenance & Atomic Deliverable Commit

**Files:**
- Create: `apps/orchestrator/src/proactive/proactive-runner.service.ts`
- Modify: `apps/orchestrator/src/messages/messages.service.ts`, `apps/orchestrator/src/agent/tanstack-turns.ts`, `apps/orchestrator/src/chat/chat-run.types.ts`, `apps/orchestrator/src/chat/chat-send.service.ts`, `apps/orchestrator/src/chat/run-producer.service.ts`, `apps/orchestrator/src/agent/turn-assembly.ts`, `apps/orchestrator/src/agent/persistence/prisma-message-store.ts`, `apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts`, `apps/orchestrator/src/agent/persistence/owned-chat-steps.ts`, `apps/orchestrator/src/agent/persistence/transcript.ts`
- Test: `apps/orchestrator/test/proactive-runner.test.ts`

**Interfaces:**
- Modifies provenance across turn pipeline:
  - `MessagesService.createUserMessage(..., provenance: { routineId?: string; goalId?: string; initiativeId?: string })`
  - `StoredTrigger` (`tanstack-turns.ts`) and `ProducedTrigger` (`chat-run.types.ts`) gain optional `initiativeId?: string`, `proactiveDelivery?: true`, `stagedPrep?: { publisherBotId: string; goalId?: string; attachments: readonly StagedPrepAttachment[] }`
  - `MessageStoreScope` (`prisma-message-store.ts`) gains optional `initiativeId?: string`, stamping `initiativeId` onto `BOT` rows inserted by that run (matching `chainColumns`)
  - `OPERATOR_ROW` (`owned-chat-steps.ts`), `fromTranscriptRowForOperator` / `toCrewaidMetadata` (`transcript.ts`), and `prisma-message-store.ts` operator `select` project `initiativeId` into `CrewaidMessageMetadata`
  - `RunProducerService.execute`: when `trigger.proactiveDelivery === true`, excludes sandbox/session/browser tools (`use_identity`, `fs_*`, `shell`, `process_*`, `browser_*`, `screenshot`, `capture_screen`, `run_skill`, `code_task`) and `delegate_task`/`send_message` while keeping `present_visual`; upon `outcome.status === 'completed'` and visible `reply.id` found, calls `AgentAttachmentService.commitStagedToReply(...)`, sets `Initiative.deliverableIds` + `Initiative.mainMessageId = reply.id` before `RunSettlementService.settle` emits `run.settled`
- Produces in `proactive-runner.service.ts`:
  - `ProactiveRunnerService.runForUser(userId: string, options: { manual?: boolean; now?: Date }): Promise<{ outcome: ProactiveRunOutcome; initiative?: InitiativeSummary }>`

- [ ] **Step 1: Write failing tests in `proactive-runner.test.ts`**

Pin **Review Focus #3** + core runner flow:
- Stage 2 fail-silent when `runBackgroundPrep` fails, throws `ModelAllowanceExhaustedError`, times out, or returns empty/blocked-only summary → calls `discardStaged`, creates zero `Initiative` / `Message` / `Deliverable` rows, advances `lastEvaluatedAt` + `nextDueAt`.
- Stage 2 fail-silent if Main Bot stops being `IDLE` right after prep or if `startStored` aborts without a visible reply → deletes tentative `Initiative` + trigger `Message`, calls `discardStaged`, leaves zero orphan rows.
- Successful `PREP_AND_PROPOSE` delivery commits `stagedAttachments` onto Main Bot's visible `replyMessageId`, creates `Deliverable`s with `botId = targetBotId` (`publisherName = specialist`) and `Attachment.messageId = replyMessageId`, sets `Initiative.mainMessageId` and `Message.initiativeId` on the `BOT` reply, updates `ProactiveSettings.lastDeliveredAt`, and emits `proactive.updated`.
- `proactiveDelivery: true` withholds `shell`/`browser_*`/`fs_*`/`delegate_task`/`send_message` while keeping `present_visual`.

- [ ] **Step 2: Run `pnpm --filter @crewaid/orchestrator test -- test/proactive-runner.test.ts` (expect FAIL)**

- [ ] **Step 3: Wire `initiativeId`, `proactiveDelivery`, and `stagedPrep` through `MessagesService`, `TanStackTurns`, `ChatSendService` (`runStored` copying fields to `ProducedTrigger`), `RunProducerService`, `prisma-message-store.ts`, `transcript.ts`, and `owned-chat-steps.ts`, and implement `ProactiveRunnerService`**

Be sure hidden triggers always start with `[System Event] Proactive ...` so `isHiddenOperatorMessage` hides them everywhere. Inject `AgentAttachmentService` into `RunProducerService` (`@Optional()` so existing unit tests building `RunProducerService` without it stay compatible).

- [ ] **Step 4: Run `pnpm --filter @crewaid/orchestrator test -- test/proactive-runner.test.ts test/owned-chat-hydration.test.ts && pnpm --filter @crewaid/orchestrator typecheck`**

Expected: PASS.

---

### Task 7: Sweep Queue, REST Controller, Direct-Reply Hook, Onboarding Seed & Selective Reset

**Files:**
- Create: `apps/orchestrator/src/proactive/proactive.queue.ts`, `apps/orchestrator/src/proactive/proactive.controller.ts`, `apps/orchestrator/src/proactive/proactive.module.ts`
- Modify: `apps/orchestrator/src/app.module.ts`, `apps/orchestrator/src/experience/onboarding.service.ts`, `apps/orchestrator/src/chat/chat-send.service.ts`, `apps/orchestrator/src/account/account.service.ts`, `apps/orchestrator/src/bots/bots.service.ts`, `apps/orchestrator/test/prisma-allowlist.test.ts`
- Test: `apps/orchestrator/test/proactive.integration.test.ts`

**Interfaces:**
- Produces in `proactive.queue.ts`: BullMQ repeatable job (`crewaid-proactive-sweep`) when `REDIS_URL` is set, with `unref()`'d in-process interval fallback when absent, claiming due accounts under per-user Postgres advisory lock (`pg_try_advisory_xact_lock`) and batching up to 50 due users with bounded concurrency 4; lazily seeds `ProactiveSettings` for any existing `User` that has a `MAIN` bot and no `ProactiveSettings` row using staggered `initialNextDueAt`.
- Produces in `proactive.controller.ts` (`@Controller('proactive')`):
  - `GET /settings` → `proactive.getSettings(userId)`
  - `PATCH /settings` (`UpdateProactiveSettingsBodySchema`) → `proactive.updateSettings(userId, body)`
  - `POST /run` → `runner.runForUser(userId, { manual: true })`, enforcing 5-min per-user cooldown (throws `HttpException` 429 with `retryAfterSeconds`)
  - `GET /initiatives` (`ProactiveInitiativesQuerySchema`) → `proactive.listInitiatives(userId, query)`
  - `@OwnedResource('initiative') @Post('initiatives/:id/respond')` → `proactive.respond(userId, id, body)`
  - `@OwnedResource('initiative') @Post('initiatives/:id/handoff')` → `proactive.handoffToSpecialist(userId, id)`
- Hooks:
  - `OnboardingService.bootstrap`: creates `ProactiveSettings` with `enabled: true` and `nextDueAt = initialNextDueAt(...)` (12h grace window) when creating the `MAIN` bot.
  - `ChatSendService.admit`: after persisting a non-hidden user message to `bot.kind === 'MAIN'`, asynchronously calls `proactive?.noteUserReplyToMain(userId)` (swallowing errors so chat sends never fail).
  - `AccountService.reset`: `items.has('bots')` deletes `Initiative` rows and resets `ProactiveSettings` runtime fields (`mutedBotIds: []`, `consecutiveIgnored: 0`, `pausedByBackoffAt: null`, `lastEvaluatedAt: null`, `lastDeliveredAt: null`, fresh `initialNextDueAt`) while preserving `enabled`/`cadence`/`quietHours`/`mode`; `items.has('memories')` deletes `DISMISSED_ANGLE` `Initiative` rows (`status: 'DISMISSED_ANGLE'`) so forgotten steering preferences don't persist.
  - `BotsService.delete`: removes deleted `botId` from `ProactiveSettings.mutedBotIds`.

- [ ] **Step 1: Register all new Prisma call sites in `apps/orchestrator/test/prisma-allowlist.test.ts` and write failing integration tests in `apps/orchestrator/test/proactive.integration.test.ts`**

Pin **Review Focus #5** (part 1) + REST + reset behavior:
- `GET/PATCH /api/v1/proactive/settings`, `POST /run` 429 cooldown, `POST /initiatives/:id/respond` & `/handoff` returning 404 for foreign user IDs (`@OwnedResource('initiative')`).
- Two unanswered `PROPOSED` initiatives >24h old mark `IGNORED` and set `pausedByBackoffAt` (`pauseAfterIgnored: 2`); sending a `USER` message via `ChatSendService.admit` to `MAIN` marks `PROPOSED` → `ENGAGED`, resets `consecutiveIgnored = 0`, clears `pausedByBackoffAt`, and advances `nextDueAt`.
- Selective reset `bots` preserves `enabled`/`cadence` while clearing initiatives & runtime backoff; selective reset `memories` removes `DISMISSED_ANGLE` rows.

- [ ] **Step 2: Implement `proactive.queue.ts`, `proactive.controller.ts`, `proactive.module.ts`, and wire `AppModule`, `OnboardingService`, `ChatSendService`, `AccountService`, and `BotsService`**

- [ ] **Step 3: Run `pnpm --filter @crewaid/orchestrator test -- test/ownership-route-coverage.test.ts test/prisma-allowlist.test.ts test/proactive.integration.test.ts`**

Expected: PASS.

---

### Task 8: Telegram Proactive Inline Buttons & Callback Routing

**Files:**
- Modify: `apps/orchestrator/src/telegram/telegram-messaging.service.ts` (around lines 110–136 and 745–860), `apps/orchestrator/src/telegram/telegram.module.ts`
- Test: `apps/orchestrator/test/telegram-proactive.test.ts`

**Interfaces:**
- Consumes: `ProactiveModule` / `ProactiveService.respond(userId, initiativeId, body)` (injected `@Optional()` in `TelegramMessagingService` so existing test wiring without `ProactiveModule` keeps compiling).
- Callback data wire format (max ~29 bytes for CUIDs, strictly `<= 64` bytes):
  - `p:a:<initiativeId>` → `{ action: 'accept' }`
  - `p:s:<initiativeId>` → `{ action: 'skip' }`
  - `p:d:<initiativeId>` → `{ action: 'dismiss_angle' }`

- [ ] **Step 1: Write failing tests in `apps/orchestrator/test/telegram-proactive.test.ts`**

Pin **Review Focus #5** (part 2):
- Delivering a `MAIN` bot message with `initiativeId !== null` whose `Initiative` is `PROPOSED` attaches inline buttons (`p:a:<id>`, `p:s:<id>`, `p:d:<id>` for `SUGGESTION`/`PREPARED_BRIEF`; `p:s:<id>`, `p:d:<id>` for `CHECK_IN`), each strictly `<= 64` bytes, plus `b:<mainBotId>` when `MAIN` is not currently selected.
- Clicking `p:a:<id>`, `p:s:<id>`, `p:d:<id>` routes to `ProactiveService.respond`, answers callback query cleanly, clears inline keyboard on the message (`editMessageReplyMarkup` best-effort), and clicking a second time returns *"Already handled"* idempotently without duplicate actions.

- [ ] **Step 2: Run `pnpm --filter @crewaid/orchestrator test -- test/telegram-proactive.test.ts` (expect FAIL)**

- [ ] **Step 3: Update `TelegramMessagingService` (`deliver` inline keyboard builder + `handleUpdate` `/^p:([asd]):([A-Za-z0-9_-]+)$/` callback branch) and import `ProactiveModule` in `TelegramModule`**

Add `initiativeId: true` to the message `select` in `TelegramMessagingService.deliver` and batch-load open `PROPOSED` `Initiative` kinds per delivered batch so there is zero N+1 querying.

- [ ] **Step 4: Run `pnpm --filter @crewaid/orchestrator test -- test/telegram-proactive.test.ts test/telegram-visuals.test.ts && pnpm --filter @crewaid/orchestrator typecheck`**

Expected: PASS.

---

### Task 9: Desktop Proactive API, State & Settings → Proactive Pane

**Files:**
- Create: `apps/desktop/src/renderer/api/proactive.ts`, `apps/desktop/src/renderer/settings/proactiveState.ts`, `apps/desktop/src/renderer/settings/ProactivePane.tsx`
- Modify: `apps/desktop/src/renderer/api/index.ts`, `apps/desktop/src/renderer/settings/settingsPanes.ts`, `apps/desktop/src/renderer/settings/SettingsModal.tsx`, `apps/desktop/src/renderer/bots/BotProfilePane.tsx`, `apps/desktop/src/renderer/components/RightRail.tsx`, `apps/desktop/src/renderer/state/chatReducer.ts`, `apps/desktop/src/renderer/App.tsx`, `apps/desktop/src/renderer/i18n/messages/en/settings.ts`, `apps/desktop/src/renderer/i18n/messages/en/bots.ts`
- Test: `apps/desktop/test/proactivePane.test.tsx`, `apps/desktop/test/proactiveState.test.ts`

**Interfaces:**
- Produces in `api/proactive.ts`: `getProactiveSettings`, `updateProactiveSettings`, `runProactiveCheckNow`, `listProactiveInitiatives`, `respondToInitiative`, `handoffInitiative` (all using `apiClient` + Zod schemas from `@crewaid/shared`).
- Produces in `ProactivePane.tsx`: full Settings UI following `DESIGN.md` and `HeroUI v3` patterns — master toggle, backoff pause banner + **Resume now**, no-model notice → Connections, cadence (`DAILY`/`EVERY_2_DAYS`/`EVERY_3_DAYS`/`WEEKLY`/`CUSTOM_DAYS` with Mon–Sun day chips), preferred hour (`00:00–23:00` + effective timezone label), quiet hours (`start` / `end`), initiative mode (`CHECKIN_ONLY` / `HYBRID`), **muted usage note** (token & computer-time usage), weekly cap (`1–14`), auto-pause threshold (`Off/1/2/3/5`), per-bot include toggles (`mutedBotIds`), **"Run check-in now"** button with inline outcome summary / jump-to-chat link, and last 10 initiatives with **Allow again** on `DISMISSED_ANGLE` rows. No `allowSandboxPrep` toggle anywhere.
- Modifies `chatReducer.ts`: bumps `proactiveVersion` on `'proactive.updated'` WS frame so `ProactivePane` and `ChatThread` stay in sync across windows.
- Modifies `BotProfilePane.tsx` & `RightRail.tsx`: when `bot.kind === 'MAIN'`, shows compact proactive status summary + button (`onOpenProactiveSettings` threaded from `App.tsx` via `RightRail.tsx`) opening **Settings → Proactive**.

- [ ] **Step 1: Write failing tests in `proactiveState.test.ts` and `proactivePane.test.tsx`**

Assert static markup via `renderToStaticMarkup`: renders cadence options, backoff banner when `pausedByBackoffAt !== null`, muted token/compute usage note, crew mute switches, **Allow again** button only on `DISMISSED_ANGLE` rows, and **absent** `allowSandboxPrep` control; `proactiveState.ts` pure helpers validate custom days and hour labels.

- [ ] **Step 2: Run `pnpm --filter @crewaid/desktop test -- test/proactiveState.test.ts test/proactivePane.test.tsx` (expect FAIL)**

- [ ] **Step 3: Implement `api/proactive.ts`, `proactiveState.ts`, `ProactivePane.tsx`, i18n keys in `en/settings.ts` and `en/bots.ts`, and wire into `settingsPanes.ts`, `SettingsModal.tsx`, `BotProfilePane.tsx`, `RightRail.tsx`, `chatReducer.ts`, and `App.tsx`**

- [ ] **Step 4: Run `pnpm --filter @crewaid/desktop test -- test/proactiveState.test.ts test/proactivePane.test.tsx && pnpm --filter @crewaid/desktop typecheck`**

Expected: PASS.

---

### Task 10: Desktop Transcript Proactive Badge, Action Bar, Specialist Handoff & Full Gate

**Files:**
- Create: `apps/desktop/src/renderer/components/transcript/ProactiveInitiativeBar.tsx`
- Modify: `apps/desktop/src/renderer/chat/messageMetadata.ts`, `apps/desktop/src/renderer/chat/uiMessage.ts`, `apps/desktop/src/renderer/chat/crewaidChat.ts`, `apps/desktop/src/renderer/chat/ChatThread.tsx`, `apps/desktop/src/renderer/state/viewTypes.ts`, `apps/desktop/src/renderer/components/Transcript.tsx`, `apps/desktop/src/renderer/components/transcript/MessageGroup.tsx`, `apps/desktop/src/renderer/App.tsx`, `apps/desktop/src/renderer/i18n/messages/en/transcript.ts`
- Test: `apps/desktop/test/proactiveTranscript.test.tsx`

**Interfaces:**
- Produces in `ProactiveInitiativeBar.tsx`:
  - Renders on `BOT` messages with `msg.initiativeId`: subtle **"Proactive"** badge + Settings icon button (`onOpenProactiveSettings`).
  - While `initiative.status === 'PROPOSED'`: renders **Green-light** (when `kind !== 'CHECK_IN'`), **Continue with [Specialist]** (when `targetBotId` matches a live bot), **Not now**, and **Skip this angle** (with optional 1-line note popover).
  - When resolved: collapses into a muted one-line status pill (`Accepted`, `Engaged`, `Skipped`, `Angle muted`, `No reply`).
- Modifies `ChatThread.tsx` & `App.tsx`: loads recent initiatives for the `MAIN` bot (`proactiveVersion`-keyed), passes `initiativesById` + `onRespondInitiative` + `onHandoffInitiative` + `onOpenProactiveSettings` down into `Transcript` → `ProactiveInitiativeBar`; `onHandoffInitiative` calls `handoffInitiative(client, id)` and navigates to the returned `botId` (`onSelectBot(res.botId)`).

- [ ] **Step 1: Write failing tests in `proactiveTranscript.test.tsx`**

Assert via `renderToStaticMarkup`:
- `BOT` message with `initiativeId` and `status: 'PROPOSED'` (`PREPARED_BRIEF` with `targetBotId`) renders Proactive badge, **Green-light**, **Continue with [Specialist]**, **Not now**, and **Skip this angle**.
- `CHECK_IN` omits **Green-light**; missing/deleted `targetBotId` omits **Continue with [Specialist]**.
- `SKIPPED` / `DISMISSED_ANGLE` renders collapsed status pill without action buttons.

- [ ] **Step 2: Run `pnpm --filter @crewaid/desktop test -- test/proactiveTranscript.test.tsx` (expect FAIL)**

- [ ] **Step 3: Wire `initiativeId` across `messageMetadata.ts`, `uiMessage.ts`, `crewaidChat.ts`, `viewTypes.ts`, `ChatThread.tsx`, `Transcript.tsx`, `MessageGroup.tsx` (`TranscriptRow`), `App.tsx`, `en/transcript.ts`, and implement `ProactiveInitiativeBar.tsx`**

- [ ] **Step 4: Run full local verification suite**

```bash
pnpm --filter @crewaid/desktop test -- test/proactiveTranscript.test.tsx
pnpm i18n:check
node scripts/check-pins.mjs
node tools/guard-probes/run-probes.mjs
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

Expected: All tests, lint, typecheck, build, i18n check, pin check, and architectural guard probes PASS (including DB-backed integration tests when `DATABASE_URL` is configured; note `pnpm pre-review` if Postgres is running locally).

---

## Self-Review Notes

- **Spec coverage:** Every section of `docs/superpowers/specs/2026-12-11-proactive-chief-of-staff-design.md` maps cleanly across Tasks 1–10 (`ProactiveSettings` & `Initiative` schema without `allowSandboxPrep` or circular FKs, 12h grace + stagger, zero-token pre-filter, `CrewDigestService`, Stage 1 `utilityModelId` gate, Stage 2 `runBackgroundPrep` with prep-only policy ceiling & two-phase staging, Main Bot delivery with `proactiveDelivery` & atomic deliverable commit, Desktop + Telegram feedback, `Settings → Proactive` with muted usage note, and `AccountService` selective resets).
- **Type & name consistency:** `ProactiveSettings`, `Initiative`, `Message.initiativeId`, `Initiative.mainMessageId`, `ProactiveCadence`, `ProactiveMode`, `InitiativeKind`, `InitiativeStatus`, `StagedPrepAttachment`, `runBackgroundPrep`, `proactive.updated`, `p:a:`, `p:s:`, `p:d:` match identically across all 10 tasks.
- **Review Focus coverage:** Every one of the 5 failure modes is pinned by named assertions in Tasks 3, 4, 5, 6, 7, and 8.
