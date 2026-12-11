# Proactive Chief of Staff Design

## Intent & Why

Crewaid's AI bots can browse, execute skills, use MCP plugins, message each other, track Work (`Project`, `Goal`, `Task`, `Deliverable`), and run user-authored cron `Routine`s (D-249). Yet like almost every AI assistant today, they still feel **reactive**: they wait to be asked, or run a fixed prompt a human had to script in advance.

A real teammate does not wait for a ticket on every small opening. Knowing the context, recent discussions, and what the team is trying to achieve, they spot opportunities unprompted, do initial read-only prep (checking competitors, surfacing leads, drafting outreach, suggesting networking angles), and either show up with concrete work to review or ask a brief check-in question when priorities are unclear.

This design turns the user's permanent **Main Assistant (`Crewaid`, `Bot.kind = 'MAIN'`)** into a proactive **Chief of Staff** — **on by default (`enabled: true`)** so users feel the difference from day one, while giving full control over cadence, quiet hours, autonomy level, included specialists, and auto-backoff in **Settings → Proactive** (and the ability to switch it off at any time).

- **Routing through the Main Bot prevents notification fatigue:** one coordinator filters across the whole crew and brings a single curated briefing or check-in into the Main Bot's thread (and Telegram if linked), instead of six bots pinging the user independently.
- **Hybrid initiative balances "wow" with trust:** when goals/context are thin, the Main Bot asks a short check-in question; when context clearly points to a high-leverage opening, it runs bounded read-only research/drafting first and presents ready-to-review results — never taking external side effects without approval.
- **Two-way steering without friction:** the user can act via one-click feedback buttons (*Green-light*, *Continue with [Specialist]*, *Not now*, *Skip this angle*) in chat or Telegram, or simply reply naturally to the Main Bot — or jump directly into any specialist's thread with context preserved.
- **One code path for both editions:** `selfhosted` (BYOK) and `cloud` (included models / plans) use the same engine, respecting existing model configuration, `COMPUTE_POLICY`, and `INCLUDED_MODELS` metering.

---

## Goals, Non-Goals, Anti-Goals

### Goals
- **Single proactive coordinator per account:** always resolved by `{ userId, kind: 'MAIN' }` (never hardcoded by `Bot.id`), so account bootstrap and selective bot resets (`AccountService`) work seamlessly.
- **Cost-controlled two-stage reflection:** a cheap `utilityModelId` gate evaluates a compact **Cross-Crew Digest** (Work items, shared & bot memories, vault-scrubbed recent discussions across non-muted specialists and the Main Bot, and prior `Initiative` history) and stays `SILENT` by default unless something fresh, specific, and high-leverage warrants interrupting.
- **Bounded read-only prep:** when `mode = 'HYBRID'` and the gate chooses `PREP_AND_PROPOSE`, Crewaid delegates bounded research/drafting (`DelegateTaskService`) with approval-requiring tools automatically blocked (D-250) and delivers finished drafts/deliverables only if prep succeeded with concrete, actionable output (**fail-silent** on empty or failed prep).
- **In-chat & Telegram delivery with quick feedback:** proactive turns land in the Main Bot's chat (triggered by a hidden `[System Event]` operator message per `isHiddenOperatorMessage`) and flow through `TurnEventBus` → `TelegramQueueService` automatically, badged subtly as **Proactive** with one-click feedback controls on Desktop and compact inline buttons on Telegram.
- **Seamless specialist handoff:** clicking **Continue with [Specialist]** bridges the initiative summary and deliverables into that specialist's thread (`expectReply: false`, zero extra LLM cost until the user speaks) and navigates straight to that specialist's chat.
- **Full user controls in Settings → Proactive:** enable/disable toggle, cadence (`DAILY`, `EVERY_2_DAYS`, `EVERY_3_DAYS`, `WEEKLY`, `CUSTOM_DAYS`), preferred hour, quiet hours, mode (`HYBRID` vs `CHECKIN_ONLY`), muted usage note explaining token/compute consumption, weekly delivery cap, auto-pause threshold after ignored pings, per-specialist mute toggles, recent initiative history (with **Allow again** to un-dismiss an angle), and a manual **"Run check-in now"** button.
- **First-class `Initiative` ledger:** prevents duplicate pitches across runs, enforces server-side cooldowns (14 days on `SKIPPED`/`IGNORED`) and permanent bans (`DISMISSED_ANGLE`), powers implicit ignore/engagement detection, and drives automatic backoff.

### Non-Goals
- Specialist bots independently initiating unprompted user-facing chats (all proactivity routes through the Main Bot in this release).
- A separate "Suggestions Inbox" tab, sidebar section, or new Work board.
- Unapproved external side effects (sending emails/DMs, posting on social media, submitting job applications, running destructive commands).
- Bottom-up per-specialist LLM reflection passes (Approach C — can be layered later if needed).
- Mutating, hiding, or hijacking user-created `Routine`s or `BotFollowup`s.

### Anti-Goals
- **No generic Clippy spam:** `SILENT` must be the common outcome when nothing concrete has changed; never invent filler suggestions just because a timer fired.
- **No runaway background spend or cold-boot storms:** Stage 1 never boots sandboxes or calls frontier models; Stage 2 caps steps, wall-clock duration, and weekly deliveries; dormant accounts auto-pause via `pauseAfterIgnored` (default `2`); unconfigured or quota-exhausted accounts skip quietly with zero errors posted to chat.
- **No nagging:** a `SKIPPED` or `IGNORED` topic enters a 14-day cooldown; a `DISMISSED_ANGLE` topic is blocked at the server boundary (not merely hinted to the prompt) and persisted as an explicit `PREFERENCE` memory (`source: TOLD`) so neither the Main Bot nor specialists bring it up again.
- **No credential or secret leakage:** every message excerpt entering the Cross-Crew Digest passes through `PrivacyVault` before reaching the reflection model, and any snippet still containing masked `[[SECRET|OTP|CARD|SSN_...]]` placeholders is dropped (mirroring `MemoryDistillService`); raw transcripts are never logged.
- **No architectural invariant violations:** core never imports `ee/` (D-238); `Message.content` is never queried by value or written as a nested write; zero `any` or `as never` in production code; exact dependency pins (`node scripts/check-pins.mjs`); passes `ownership-route-coverage`, `prisma-allowlist`, `schema-contract`, and `prisma migrate diff`.

---

## Constraints

### Crewaid Architecture & Existing Primitives
- **Main Assistant lookup:** `OnboardingService.bootstrap` creates one pinned `Bot` with `kind: 'MAIN'` per user. Any background worker must look up the Main Bot dynamically by `{ userId, kind: 'MAIN' }` (never store its ID on `ProactiveSettings`), and exit quietly if none exists at that moment.
- **Hidden trigger turns & provenance:** `isHiddenOperatorMessage(author, content)` ([packages/shared/src/public-speech.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/packages/shared/src/public-speech.ts#L1062-L1073)) hides `author: 'USER'` messages prefixed with `[System Event]` from desktop transcripts, sidebar previews, transcript search, memory distillation, and WebSocket `message.created` (`TurnEventBus.emitCreated`), while `TanStackTurns.startStored` runs the turn and delivers the bot's reply to Desktop and Telegram.
- **Trigger-to-reply metadata:** `prisma-message-store.ts` constructs `MessageStoreScope` per run (similar to `chainColumns` in [apps/orchestrator/src/agent/persistence/prisma-message-store.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/orchestrator/src/agent/persistence/prisma-message-store.ts#L145-L148)), `owned-chat-hydration.ts` + `fromTranscriptRowForOperator` ([apps/orchestrator/src/agent/persistence/transcript.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/orchestrator/src/agent/persistence/transcript.ts#L470-L522)) project product columns (`taskId`, `routineId`) into `CrewaidMessageMetadata` (`MessageSchema` in [packages/shared/src/models.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/packages/shared/src/models.ts#L220-L250)). Adding `initiativeId` follows this exact pattern, defaulting to `null` for backward compatibility.
- **Isolated delegation gap to extend:** `DelegateTaskService.run` ([apps/orchestrator/src/interbot/delegate-task.service.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/orchestrator/src/interbot/delegate-task.service.ts#L406-L493)) already claims a bot's `activeKey`, runs in an isolated sub-context without polluting its chat, excludes `delegate_task` and `send_message`, enforces `createPolicyRuntime`, and captures deliverables. However:
  1. `DelegateTaskService.run` requires an active turn (`ToolContext.runId`) and excludes `context.botId` via `PrismaPeerDirectory`.
  2. Standard `ToolPolicyStateService` + `assessPolicy` auto-allows `shell` (via `DEFAULT_AUTO_REVIEW_RULES`), auto-allows `CONTAINED_BUILTIN` mutations (`task_create`, `remember`, `create_followup`, `board_add`) in `AUTO` mode, and auto-allows `AUTHORITY_BUILTIN` / non-read MCP tools in `FULL` mode.
  3. `AgentAttachmentService.storeFromBot` + `recordFileDeliverable` currently require an already-persisted `Message` (`replyId`) and immediately publish `Deliverable` rows.
  Stage 2 background prep therefore needs a dedicated `DelegateTaskService.runBackgroundPrep` entrypoint accepting `{ userId, targetBotId, goal, maxSteps, signal }`, enforcing a hard prep-only policy ceiling regardless of the target bot's `approvalMode` / `autoReviewRules`, and staging attachments without creating `Deliverable`s until Main Bot delivery commits.
- **Two-way user message ingestion:** Both Desktop chat sends and inbound Telegram messages (`TelegramMessagingService` line 256) enter through `ChatSendService.admit` ([apps/orchestrator/src/chat/chat-send.service.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/orchestrator/src/chat/chat-send.service.ts#L143)), giving a single place to detect direct user replies to the Main Bot.
- **Model resolution & utility calls:** `UserSettings` stores `timezone`, `systemTimezone`, and `utilityModelId` (`ModelResolutionService.resolveUtility`, throwing `ModelSetupError` if no model is configured and `ModelAllowanceExhaustedError` on exhausted cloud allowance). One-shot utility text calls use `askModelText` + `answerInstructions` / `parseJsonAnswer` with unique `threadId`s (D-255) and `AI_TELEMETRY` tracking (`MemoryDistillService` pattern).
- **Telegram callback limit:** Telegram inline button `callback_data` is capped at **64 bytes** (`TelegramMessagingService` handles `b:`, `a:`, `r:`; `p:<action>:<initiativeId>` with a 25-char CUID is ~29 bytes).
- **Queueing & multi-replica safety:** Uses BullMQ when Redis is configured with an in-process interval fallback (matching `routines/routine.queue.ts`), and Postgres advisory locks / conditional atomic updates so multi-replica orchestrators never double-evaluate or double-deliver for one user.
- **Open-core, contracts, and tests:** Cloud metering/plan logic lives behind existing core ports (`INCLUDED_MODELS`, `COMPUTE_POLICY`); `packages/shared` schemas require valid/invalid fixture pairs in `src/schemas.test.ts`; new Nest routes require `@OwnedResource` + `ResourceOwnershipGuard` (`ownership-route-coverage.test.ts`); new Prisma queries must register in `test/prisma-allowlist.test.ts`; new UI strings live in `apps/desktop/src/renderer/i18n/messages/en.ts` and follow [DESIGN.md](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/DESIGN.md).

---

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A** | **System Routine + Prompt Heuristics:** Piggyback on `Routine` (`RoutineRunnerService`) with a hidden Main Bot routine, store cadence/quiet-hours on `UserSettings`, and rely on `Memory` for deduplication. | Minimal schema changes, **but** no structured `Initiative` lifecycle: duplicate prevention, strict `DISMISSED_ANGLE` blocking, implicit ignore/backoff accounting, and **"Continue with [Specialist]"** handoff buttons become brittle; also muddies `Routine` semantics and `AccountService` cleanup. |
| **B (chosen)** | **Dedicated Proactive Engine + `Initiative` Ledger:** Dedicated `proactive/` module with `ProactiveSettings` + `Initiative` tables, zero-token pre-filtering, cheap `utilityModelId` Stage 1 gate over a vault-scrubbed Cross-Crew Digest, bounded `DelegateTaskService` Stage 2 prep, Main Bot chat/Telegram delivery with quick actions, and **Settings → Proactive**. | More schema, API, and UI surface than A, **but** cleanly prevents duplicate/nagging pitches, guarantees cost & privacy bounds, keeps `Routine`s purely user-owned, and supports two-way feedback + specialist continuity. |
| **C** | **Bottom-Up Crew Standup:** Approach B plus periodic reflection passes per specialist bot over each specialist's full transcript feeding a Main Bot curation queue. | Highest domain granularity per specialist, **but** multiplies background LLM spend across every bot on every cycle even when nothing is actionable. Can be layered onto Approach B later if needed. |

Chosen by the user: **B**.

---

## Decided Design

### Overview & Behavioral Loop

1. **Observe & Pre-filter (zero tokens, zero sandbox wake):** On each sweep tick, find accounts whose `ProactiveSettings` is enabled, not paused by backoff, past `nextDueAt`, outside quiet hours, under `maxPerWeek`, with an `IDLE` `MAIN` bot and no pending approvals. First reconcile any open `PROPOSED` initiative older than 24 hours (marking it `ENGAGED` or `IGNORED` and triggering backoff if threshold reached).
2. **Stage 1 — Cheap Reflection Gate (`utilityModelId`):** Assemble a compact, vault-scrubbed **Cross-Crew Digest** (Work, Memories, non-muted specialist takeaways, Main Bot recent messages, recent Initiatives) and run one structured JSON call returning `SILENT`, `CHECK_IN`, `SUGGESTION`, or `PREP_AND_PROPOSE`.
3. **Server-side Guardrails:** Enforce `DISMISSED_ANGLE` bans, 14-day `topicKey` cooldowns, `mode` limits (`CHECKIN_ONLY` coerces `PREP_AND_PROPOSE` → `SUGGESTION`), and valid `IDLE` non-muted `targetBotId`. Rejections fail silently.
4. **Stage 2 — Bounded Prep & Curated Delivery:**
   - For `PREP_AND_PROPOSE` (when `mode = 'HYBRID'`), invoke an isolated, bounded background run (`DelegateTaskService.runBackgroundPrep`, `maxSteps: 12`, `180s` timeout, external side-effect tools blocked) using the bot's safe research and drafting capabilities. In `CHECKIN_ONLY` mode, no background prep runs and no computer wakes up. If prep fails or produces nothing actionable, **abort silently** without messaging the user.
   - Post one hidden `[System Event]` trigger in the Main Bot's thread (carrying `initiativeId` and optional `goalId`) and invoke `TanStackTurns.startStored` with sandbox/re-delegation tools disabled for delivery so the Main Bot presents one concise message (and optional `present_visual` handoff card for prepared deliverables) to Desktop and Telegram.
5. **Two-way Steering & Feedback:** The user can click **Green-light**, **Continue with [Specialist]**, **Not now**, or **Skip this angle** (in Desktop or Telegram), or reply naturally in the Main Bot's chat to steer priorities, approve execution, or adjust constraints.

---

### Data Model (Prisma)

> **No circular foreign keys (our call):** `Message.initiativeId` holds the optional foreign key to `Initiative` (`onDelete: SetNull`, indexed). `Initiative.mainMessageId` is stored as a plain nullable indexed `String?` (pointing to the primary visible `BOT` reply ID for UI deep-linking and Telegram/Desktop status matching) **without** a second Prisma `@relation` / DB FK back to `Message`, avoiding circular insert/delete constraints between `Message` and `Initiative`.

#### `ProactiveSettings` (1:1 with `User`, created lazily on read/bootstrap/first sweep)

| Column | Type & Default | Notes |
|---|---|---|
| `userId` | `String @id` | FK → `User.id`, `onDelete: Cascade` |
| `enabled` | `Boolean @default(true)` | **User decision:** on by default for day-one "wow" effect; user can toggle off anytime |
| `cadence` | `ProactiveCadence @default(DAILY)` | `DAILY \| EVERY_2_DAYS \| EVERY_3_DAYS \| WEEKLY \| CUSTOM_DAYS` |
| `customDays` | `Int[] @default([1, 3, 5])` | ISO weekdays `1` (Mon)–`7` (Sun); validated non-empty when `cadence = CUSTOM_DAYS` |
| `preferredHour` | `Int @default(9)` | `0..23` in user's effective timezone (`UserSettings.timezone ?? UserSettings.systemTimezone ?? 'UTC'`) |
| `quietStartHour` | `Int @default(22)` | `0..23`; wraps overnight when `quietStartHour > quietEndHour`; equal to `quietEndHour` disables quiet hours |
| `quietEndHour` | `Int @default(8)` | `0..23` |
| `mode` | `ProactiveMode @default(HYBRID)` | `CHECKIN_ONLY \| HYBRID` (`HYBRID` allows bounded background research & drafts) |
| `maxPerWeek` | `Int @default(5)` | `1..14`, rolling 7-day cap on delivered initiatives |
| `pauseAfterIgnored` | `Int @default(2)` | `0..5` (`0` disables auto-pause). **Our call:** critical safety rail so default-on never burns credits on dormant accounts |
| `mutedBotIds` | `String[] @default([])` | `STANDARD` specialist IDs excluded from digest observation and proactive prep |
| `lastEvaluatedAt` | `DateTime?` | Timestamp of last Stage 1 evaluation |
| `lastDeliveredAt` | `DateTime?` | Timestamp of last delivered Main Bot initiative |
| `nextDueAt` | `DateTime?` | Precomputed UTC timestamp for next eligible evaluation; indexed `[enabled, pausedByBackoffAt, nextDueAt]` |
| `pausedByBackoffAt` | `DateTime?` | Non-null when paused by `consecutiveIgnored >= pauseAfterIgnored` |
| `consecutiveIgnored` | `Int @default(0)` | Incremented on `IGNORED`, reset to `0` on any `ACCEPTED`/`ENGAGED`/`SKIPPED`/`DISMISSED_ANGLE` or direct user message to `MAIN` |
| `updatedAt` | `DateTime @updatedAt` | Standard Prisma timestamp |

#### `Initiative`

| Column | Type & Default | Notes |
|---|---|---|
| `id` | `String @id @default(cuid())` | Primary key |
| `userId` | `String` | FK → `User.id`, `onDelete: Cascade` |
| `kind` | `InitiativeKind` | `CHECK_IN \| SUGGESTION \| PREPARED_BRIEF` |
| `status` | `InitiativeStatus @default(PROPOSED)` | `PROPOSED \| ACCEPTED \| ENGAGED \| SKIPPED \| DISMISSED_ANGLE \| IGNORED` |
| `topicKey` | `String` | Normalized lowercase slug (`max 80` chars, e.g. `competitor-launch-watch`, `weekly-checkin`) |
| `title` | `String` | Short label (`max 120` chars) shown in Settings history & Telegram fallback |
| `summary` | `String @db.Text` | Compact pitch / check-in context / prep summary |
| `rationale` | `String? @db.Text` | Why Stage 1 considered this timely (shown in Settings history tooltip/expandable note, not chat spam) |
| `targetBotId` | `String?` | FK → `Bot.id`, `onDelete: SetNull` (specialist involved, if any) |
| `goalId` | `String?` | FK → `Goal.id`, `onDelete: SetNull` (linked Work goal, if any) |
| `mainMessageId` | `String?` | Plain indexed `String?` pointing to Main Bot's delivered `BOT` reply message ID (no circular DB FK) |
| `deliverableIds` | `String[] @default([])` | Deliverable IDs produced during Stage 2 prep |
| `feedbackNote` | `String? @db.Text` | Optional short user steering note (`dismiss_angle` reason) |
| `resolvedAt` | `DateTime?` | Timestamp when initiative left `PROPOSED` |
| `createdAt` | `DateTime @default(now())` | Indexed `[userId, createdAt]`, `[userId, status]`, `[userId, topicKey]` |
| `updatedAt` | `DateTime @updatedAt` | Standard Prisma timestamp |

#### `Message` Addition (nullable, additive)
- `initiativeId String?` (`Initiative?`, `onDelete: SetNull`, indexed `[initiativeId]`).
- Set on the hidden `[System Event]` trigger message via `MessagesService.createUserMessage` and propagated via `MessageStoreScope` (`prisma-message-store.ts`) onto the `BOT` reply row(s) written by that Main Bot turn, plus exposed via `CrewaidMessageMetadataSchema` (`MessageSchema.initiativeId`, defaulting `null`).

---

### Day-One Safety, Quiet Windows, and Backoff (Our Call)

Because the user chose **on by default (`enabled: true`)**, four safeguards prevent bad first impressions, thundering herds, or wasted background spend:

1. **New-account 12-hour grace window:** `OnboardingService.bootstrap` (or lazy `ProactiveSettings` initialization) schedules the initial `nextDueAt` for the first `preferredHour` occurring **at least 12 hours after `User.createdAt`**. New users never get interrupted by a background check-in while still exploring onboarding.
2. **Existing-account staggered rollout:** On first sweep after deploy (or when a user has no `ProactiveSettings` row yet), lazy provisioning computes `nextDueAt` at the user's next upcoming `preferredHour` (using a deterministic minute jitter derived from `userId` hash across `[0..29]` minutes) instead of firing all accounts simultaneously at boot.
3. **Quiet skip on missing model or exhausted cloud allowance:**
   - Before Stage 1, `ModelResolutionService.resolveUtility(userId)` is checked; `ModelSetupError` (e.g., BYOK user hasn't added a key yet) or `ModelAllowanceExhaustedError` (cloud quota spent / inactive subscription) skips silently without creating chat notices or incrementing `consecutiveIgnored`, advancing `nextDueAt` to the next cadence slot.
   - Stage 2 prep (`DelegateTaskService`) similarly respects `ModelAllowanceExhaustedError` and `COMPUTE_POLICY` (when waking a bot's computer for research/drafting), failing silently if denied.
4. **Dormancy protection (`pauseAfterIgnored: 2`):** If two proactive messages go unanswered for > 24h (`IGNORED`), `pausedByBackoffAt` is set and **zero** Stage 1/Stage 2 LLM calls occur until the user sends a message to the Main Bot or clicks **Resume** in Settings.

---

### Scheduling, Zero-Token Pre-Filter, and Implicit Engagement

- **Execution transport:** A repeatable sweep job (`PROACTIVE_SWEEP_INTERVAL_MS`, default `15 * 60_000`; `0` disables) registered on BullMQ when Redis is configured, with an `unref()`'d in-process interval fallback (matching `MemoryDistillService` / `RoutineQueue` patterns).
- **Concurrency & multi-replica exclusivity:**
  - The sweep selects candidate users (`enabled = true`, `pausedByBackoffAt IS NULL`, `nextDueAt <= now`) in bounded batches (e.g., 50 per tick) with bounded worker concurrency (e.g., 4).
  - Each user evaluation acquires a per-user Postgres advisory lock (`pg_try_advisory_xact_lock` keyed on a deterministic namespace + `userId`, similar to `lockMemoryDistillation`) or performs an atomic conditional update advancing `nextDueAt` / `lastEvaluatedAt` inside a transaction before invoking models, guaranteeing two replicas never evaluate the same user concurrently.
  - Because a user's Main Bot may have a `ProactiveSettings` row not yet created (default-on for newly upgraded accounts), a lightweight backfill/seeding pass on user bootstrap/first login/daily lazy sweep ensures active users (`User.bots` includes `MAIN`) receive their lazy `ProactiveSettings` row cleanly; **our call:** materialize `ProactiveSettings` in `OnboardingService.bootstrap` for new accounts and via a single bounded SQL query during the sweep for existing accounts with a `MAIN` bot and no `ProactiveSettings` row (seeded with the staggered future `nextDueAt` so nothing fires immediately at deploy).
- **Zero-token pre-filter checks (in order):**
  1. `settings.enabled && settings.pausedByBackoffAt === null`
  2. `now >= settings.nextDueAt`
  3. **Quiet hours:** current hour in effective timezone (`UserSettings.timezone ?? UserSettings.systemTimezone ?? 'UTC'`) is not inside `[quietStartHour, quietEndHour)`. If inside quiet hours, reschedule `nextDueAt` to `quietEndHour` (or next `preferredHour` after quiet hours) and stop.
  4. **Implicit ignore/engagement reconciliation:** look up the newest `Initiative` with `status = 'PROPOSED'` and `createdAt <= now - 24h`.
     - Check whether any non-hidden `USER` message (`!isHiddenOperatorMessage`) was created in the Main Bot's conversation since `initiative.createdAt`.
     - If yes → update `status = 'ENGAGED'`, `resolvedAt = now`, `consecutiveIgnored = 0`.
     - If no → update `status = 'IGNORED'`, `resolvedAt = now`, increment `consecutiveIgnored`. If `pauseAfterIgnored > 0 && consecutiveIgnored >= pauseAfterIgnored`, set `pausedByBackoffAt = now`, emit `proactive.updated`, and stop without calling any LLM.
  5. **Weekly cap:** count `Initiative` rows for `userId` created in the last 7 days (excluding failed/aborted internal attempts — only delivered initiatives exist in `Initiative`). If `count >= settings.maxPerWeek`, advance `nextDueAt` to the earliest timestamp when a slot opens at `preferredHour` and stop.
  6. **Main Bot readiness:** resolve `{ userId, kind: 'MAIN' }`. Must have a conversation, `status === 'IDLE'`, zero active `AgentTurn` (`activeKey !== null`), and zero pending `RunInterrupt`s. If busy/awaiting approval, leave `nextDueAt` untouched (retry next sweep, or delay 1 hour) and stop.
- **Direct-reply reactivation (`ChatSendService.admit` hook):** Whenever `ChatSendService.admit` persists a `USER` message to a bot with `kind === 'MAIN'` (covering both Desktop and Telegram), asynchronously (non-blocking) run `ProactiveService.noteUserReplyToMain(userId)`:
  - Any `PROPOSED` initiatives for `userId` → `status = 'ENGAGED'`, `resolvedAt = now`.
  - If `consecutiveIgnored > 0` or `pausedByBackoffAt !== null` → reset `consecutiveIgnored = 0`, clear `pausedByBackoffAt = null`, and ensure `nextDueAt` is at least 1 cadence interval out (or next `preferredHour`) so the bot does not proactively interrupt a user who just talked to it 5 minutes ago.

---

### Cross-Crew Digest (`CrewDigestService`)

Before calling the Stage 1 model, `CrewDigestService` builds a deterministic, purely DB-backed summary (zero sandbox wake, bounded to **16,000 characters** total). Every piece of conversation text is projected via `projectPublicSpeech` (for `BOT` rows), stripped of `isHiddenOperatorMessage` rows, and passed through `PrivacyVault` (`vault.redactText(...)`); any line or snippet retaining `[[(?:SECRET|OTP|CARD|SSN)_...]]` after sanitization is dropped rather than sent.

Sections included (with proportional truncation budgets):
1. **Account & Crew Context:** current local date/time + day of week in effective timezone; active `Project` names; active `Goal`s (`id`, `title`, `outcome`, `targetOn`); up to 20 active/blocked/overdue `Task`s (`title`, `status`, `blockedReason`, `assigneeBot`, `dueOn`); recent `Deliverable` titles from the last 14 days.
2. **Shared & Main Bot Memory:** up to ~2,500 chars of `ACTIVE` `workspace` and `MAIN`-scoped memories via `MemoryService` selection ranking.
3. **Included Specialists (`STANDARD` bots not in `mutedBotIds`):** for each active specialist (most recently active first, capped so digest fits budget):
   - `id`, `name`, `role`, `status`, last message timestamp.
   - Up to 8 recent `Memory` items (`ACTIVE` or `CANDIDATE` from last 7 days — **our call:** including recent 7-day `CANDIDATE`s lets Stage 1 spot fresh topics from specialist chats even before explicit `remember`, while clearly labeled tentative).
   - Up to 6 recent non-hidden `USER`/`BOT` messages from the last 7 days (max 300 chars each, vault-scrubbed), giving the Main Bot visibility into specialist discussions without reading full transcripts.
4. **Main Bot Recent Thread:** last 8 non-hidden `USER`/`BOT` messages from the last 14 days (max 300 chars each, vault-scrubbed) so the Main Bot knows what you and it already talked about.
5. **Initiative History & Hard Constraints:**
   - Last 15 `Initiative` rows (`kind`, `topicKey`, `title`, `status`, `targetBotId`, `feedbackNote`, `createdAt`).
   - Explicit list of **permanently blocked `topicKey`s** (`status = 'DISMISSED_ANGLE'`).
   - Explicit list of **cooldown `topicKey`s** (`status IN ('SKIPPED', 'IGNORED')` within last 14 days).
   - Explicit rule telling the model whether `CHECK_IN` is appropriate (e.g., when zero `Goal`s exist and memories/recent chats are sparse).

---

### Two-Stage Execution (`ProactiveRunnerService`)

#### Stage 1: Cheap Utility Gate
- Calls `askModelText` via `ModelResolutionService.resolveUtility(userId)` (`threadId: proactive-reflect:<uuid>`, 60s timeout, telemetry source `proactive-gate`).
- Structured JSON response validated with Zod:
  - `decision`: `'SILENT' | 'CHECK_IN' | 'SUGGESTION' | 'PREP_AND_PROPOSE'`
  - `topicKey`: normalized slug (`[a-z0-9-]+`, 3–80 chars)
  - `title`: short label (`<= 120` chars)
  - `reason`: 1–2 sentence internal rationale
  - `goalId`: optional CUID (validated against user's active goals)
  - `targetBotId`: optional CUID (validated against user's non-muted `STANDARD` bots)
  - `questionOrPitch`: required for `CHECK_IN` / `SUGGESTION` (concise core question or proposal)
  - `prepObjective`: required for `PREP_AND_PROPOSE` (clear, read-only/draft-only brief)
- **Server-side enforcement (never trusted purely to prompt compliance):**
  - If `decision === 'SILENT'` → record `lastEvaluatedAt`, advance `nextDueAt`, return `{ outcome: 'silent' }`.
  - If `topicKey` matches any `DISMISSED_ANGLE` row or any `SKIPPED`/`IGNORED` row in the past 14 days → reject silently (`outcome: 'suppressed'`), advance `lastEvaluatedAt` + `nextDueAt`.
  - If `mode === 'CHECKIN_ONLY'` and `decision === 'PREP_AND_PROPOSE'` → coerce to `SUGGESTION` (or `CHECK_IN` if context is empty).
  - If `targetBotId` is provided: verify it exists, belongs to `userId`, is not in `mutedBotIds`, and is `IDLE`. If muted or nonexistent, clear `targetBotId`; if `PREP_AND_PROPOSE` needs a busy specialist, downgrade to `SUGGESTION` (mentioning the angle without colliding with the specialist's active run) or skip until next sweep.

#### Stage 2: Bounded Prep + Curated Main Bot Delivery

1. **Optional Background Prep (only for `PREP_AND_PROPOSE` when `mode = 'HYBRID'`):**
   - Calls `DelegateTaskService.runBackgroundPrep({ userId, targetBotId: resolvedBotId ?? mainBot.id, goal, maxSteps: 12, timeoutMs: 180_000, goalId })`.
   - **Isolation & hard prep-only policy ceiling (our call — overrides bot `approvalMode` / `autoReviewRules`):**
     - Runs under the target bot's `activeKey` without writing any messages to the target bot's visible chat or Telegram.
     - Enforces a dedicated prep policy filter *before* `assessPolicy`, regardless of whether the target bot (or Main Bot fallback) is in `ASK`, `AUTO` (where `DEFAULT_AUTO_REVIEW_RULES` allows `shell`), or `FULL`:
       - **Unconditionally blocked** (omitted from the prep `ToolSet`, and refused with `PREP_READ_ONLY` + recorded in `blockedActions` if reached through a wrapper): all `authority: true` / `alwaysAsk: true` tools (`AUTHORITY_BUILTIN`, `LOCAL_CONNECTOR_BUILTIN`, `send_email`, `reply_email`, `create_bot`, `edit_bot`, `delete_bot`, `create_routine`, `save_skill`, `revise_skill`, `use_identity`, `local_code_task`), `shell`, `process_start`, `process_stop`, `code_task`, `run_skill` (arbitrary recorded scripts), interactive input/form tools (`browser_click`, `browser_type`, `browser_select`, `browser_press_key`, `mouse_move`, `mouse_click`, `mouse_scroll`, `keyboard`, `record_screen_*`), all MCP plugin tools (`origin.kind === 'mcp'`) with `behavior.effect !== 'read'`, and durable Work/Memory/Followup/Board/Team mutations (`delegate_task`, `send_message`, `task_create`, `task_update`, `goal_update`, `create_followup`, `cancel_followup`, `schedule_routine`, `remember`, `forget`, `board_add`, `board_update`).
       - **Allowed during `HYBRID` prep:** full safe research and workspace-drafting capabilities — in-process reads (`memory_read`, `memory_search`, `board_read`, `goal_list`, `goal_read`, `project_list`, `task_list`, `list_skills`, `read_skill`, `list_email_threads`, `read_email_thread`, read-only MCP tools `effect === 'read'`), sandbox/public-page inspection (`fs_read`, `fs_grep`, `fs_glob`, `process_output`, `browser_navigate`, `browser_read`, `browser_scroll`, `browser_wait`, `browser_tabs`, `screenshot`, `capture_screen`; note `use_identity` is blocked so browser inspection stays off shared logins), and workspace drafting (`fs_write`, `fs_edit`, staged `attach_file`, `present_visual`).
     - In `CHECKIN_ONLY` mode, Stage 2 background prep never runs and no container wakes up.
   - **Two-phase attachment & deliverable staging (our call):**
     - During `runBackgroundPrep`, `attach_file` and end-of-run `WorkspaceFileCaptureService` persist blobs via `AttachmentsService.store` (`messageId: null`) into an in-memory staged list (`{ attachmentId, filename, sourcePath, summary, searchText, fingerprint }`) **without** calling `recordFileDeliverable` or emitting `deliverable.changed` / `message.attachments`. Prep summaries and `present_visual` (`handoff.readyToReview`) can reference staged `attachmentId` and `filename`.
     - **Fail-silent invariant:** if `runBackgroundPrep` fails, throws (including `ModelAllowanceExhaustedError`), hits timeout/busy, or returns empty/unusable output (e.g. only `blockedActions` with no concrete findings or staged files), delete every staged unclaimed `Attachment` via `AttachmentsService.removeUnclaimed`, create **zero** `Initiative` / `Message` / `Deliverable` rows, advance `lastEvaluatedAt` + `nextDueAt`, and return `{ outcome: 'prep_empty' }`.
2. **Commit & Deliver on Main Bot:**
   - Re-verify Main Bot is still `IDLE` right after prep. If the user started chatting mid-prep, delete any staged `Attachment` rows (`removeUnclaimed`) and exit silently (`{ outcome: 'busy' }`).
   - Insert the `Initiative` row (`kind`: `CHECK_IN | SUGGESTION | PREPARED_BRIEF`, `status: 'PROPOSED'`) and hidden trigger `Message` via `MessagesService.createUserMessage(userId, mainBot.id, { content }, { goalId, initiativeId: initiative.id })`:
     - Content starts with `[System Event] Proactive check-in:` / `[System Event] Proactive initiative:` so `isHiddenOperatorMessage` hides it everywhere from the user.
     - Prompt instructs the Main Bot on persona & brevity: speak like a sharp teammate (never say *"As a proactive system event..."*), state the one focused question or curated finding, reference any staged findings/files (optionally via `present_visual` handoff block), and remind the Main Bot that external actions wait for the user's green-light.
   - Invoke `TanStackTurns.startStored(userId, mainBot.id, { id: trigger.id, content: trigger.content, chainId: null, hopCount: 0, initiativeId: initiative.id, proactiveDelivery: true, stagedAttachments })`.
     - **Delivery tool restriction (`proactiveDelivery: true` — our call):** Stage 2 Main Bot delivery is a *presentation* turn, not a second research loop. Withhold all sandbox/session/browser tools and `delegate_task`/`send_message` while allowing `present_visual` so delivery finishes in 1–2 fast steps with zero unexpected container wakeups.
   - Propagate `initiativeId` onto the Main Bot's `BOT` message(s) via `MessageStoreScope`.
   - **Atomic deliverable commit on reply settlement (our call):** Inside `executeOwned` / `RunProducerService` closing transaction — once the Main Bot's visible `replyMessageId` exists and **before** `RunSettlementService.announceSettled` emits `run.settled` to Desktop & Telegram — claim every `stagedAttachment` onto `replyMessageId` (`Attachment.messageId = replyMessageId`) and call `recordFileDeliverable` (`replyId = replyMessageId`, `publisherBotId = resolvedBotId ?? mainBot.id`, `goalId = initiative.goalId`, `triggerMessageId = trigger.id`), persisting `Initiative.deliverableIds` and `Initiative.mainMessageId = replyMessageId`. Consequently, Work → Deliverables credits the prep specialist as `publisherName`, while `Attachment.messageId` lives on the Main Bot's visible reply so Desktop cards, Telegram attachment delivery, and `"Open conversation"` (`conversationBotId`) all route cleanly to the Main Bot briefing!
   - If the Main Bot delivery turn fails or aborts without producing a visible reply (`replyMessageId === null`), roll back cleanly: delete the `Initiative` and hidden trigger `Message`, remove staged `Attachment`s (`removeUnclaimed`), and emit nothing (true fail-silent).
   - After settlement succeeds, update `ProactiveSettings` (`lastEvaluatedAt`, `lastDeliveredAt`, `nextDueAt`) and emit `proactive.updated` on `TurnEventBus`. Desktop receives live transcript + `proactive.updated`; Telegram receives the Main Bot's message and attachments automatically via `TurnEventBus` → `TelegramQueueService`.

---

### Two-Way Feedback, Steering & Specialist Continuity

#### Desktop Transcript Experience
- Any `BOT` message where `metadata.crewaid.initiativeId !== null` renders:
  - A subtle muted **"Proactive"** badge + quick link icon to **Settings → Proactive**.
  - When the matching `Initiative` (fetched via `GET /proactive/initiatives` and kept live via `proactive.updated` WS frames) has `status === 'PROPOSED'`, a compact action bar below the message:
    - **Green-light** *(shown on `SUGGESTION` / `PREPARED_BRIEF`)* — calls `POST /api/v1/proactive/initiatives/:id/respond { action: 'accept' }`. Marks `ACCEPTED`, resets `consecutiveIgnored = 0`, posts a clean `USER` confirmation message in the Main Bot's thread (e.g., *"Green-lit: [title]. Go ahead with this plan — delegate or queue tasks as needed, and ask before any external send."*) and triggers `TanStackTurns.startStored` so the Main Bot moves immediately (creating `Task`s, calling `send_message` / `delegate_task`, or drafting under normal approval rules).
    - **Continue with [Specialist]** *(shown whenever `targetBotId` is present and the specialist still exists)* — calls `POST /api/v1/proactive/initiatives/:id/handoff`. Marks `ACCEPTED`, resets `consecutiveIgnored = 0`, inserts a structured context-bridge `Message` into that specialist's conversation (`author: 'BOT'`, `fromBotId: mainBot.id`, `expectReply: false`, carrying the initiative summary + `deliverableIds`), and navigates the Desktop UI directly to that specialist's chat! Using `expectReply: false` ensures zero extra tokens are burned until the user types what they want to tweak.
    - **Not now** — calls `respond { action: 'skip' }`. Marks `SKIPPED` (14-day cooldown on `topicKey`), resets `consecutiveIgnored = 0`, and updates the bar quietly to a muted *"Skipped"* state.
    - **Skip this angle** — opens a tiny inline confirm/optional-reason popover (or one-click submit) calling `respond { action: 'dismiss_angle', note? }`. Marks `DISMISSED_ANGLE`, resets `consecutiveIgnored = 0`, and writes an `ACTIVE` `PREFERENCE` `Memory` (`source: TOLD`, `scope: targetBotId ?? 'workspace'`, e.g. *"Do not suggest or pursue '<title>' (<topicKey>)." + (note ? " Note: " + note : "")`), so both the server gate and the crew's standing memory respect it immediately.
- Once resolved (`ACCEPTED`, `ENGAGED`, `SKIPPED`, `DISMISSED_ANGLE`, `IGNORED`), the action bar collapses into a compact one-line status pill (with **Allow again** available in **Settings → Proactive** if `DISMISSED_ANGLE`).

#### Telegram Experience
- In `TelegramMessagingService.deliver` ([apps/orchestrator/src/telegram/telegram-messaging.service.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/orchestrator/src/telegram/telegram-messaging.service.ts#L745-L830)), when delivering a message with `message.initiativeId !== null`:
  - Check if its `Initiative` is still `PROPOSED`.
  - Prefix/badge subtly if helpful (alongside `[Crewaid]` when Crewaid is not the selected bot) and attach compact inline buttons whose `callback_data` stays well under Telegram's 64-byte limit (`29` bytes with a 25-char CUID):
    - `SUGGESTION` / `PREPARED_BRIEF`: `[Green-light] (p:a:<id>)` · `[Not now] (p:s:<id>)` · `[Skip angle] (p:d:<id>)` (plus `[Reply to Crewaid] (b:<mainBotId>)` on a second row if Crewaid is not currently selected).
    - `CHECK_IN`: `[Not now] (p:s:<id>)` · `[Skip angle] (p:d:<id>)` (replying in chat answers the check-in directly).
  - Callback handler routes `p:a:<id>`, `p:s:<id>`, `p:d:<id>` to `ProactiveService.respond`, updates/clears the inline buttons or answers the callback toast cleanly (*"Green-lit — Crewaid is on it"*, *"Skipped for now"*, *"Angle muted"*), and marks any `respond` already settled as idempotent (*"Already handled"*).

---

### Desktop UI (`Settings → Proactive` & Main Bot Profile Link)

Add a `'proactive'` entry to `SETTINGS_PANES` ([apps/desktop/src/renderer/settings/settingsPanes.ts](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/desktop/src/renderer/settings/settingsPanes.ts#L13-L20)) rendered by `ProactivePane.tsx`, plus a compact summary row inside `BotProfilePane.tsx` ([apps/desktop/src/renderer/bots/BotProfilePane.tsx](file:///Users/natanaelexe/Documents/Personal%20projects/crewaid-public/apps/desktop/src/renderer/bots/BotProfilePane.tsx)) when `bot.kind === 'MAIN'` that displays current status (e.g. *"Daily at 09:00 · Active"* or *"Paused after 2 ignored check-ins"*) and a button opening **Settings → Proactive**.

Controls inside **Settings → Proactive**:
1. **Status & Master Toggle:**
   - **Proactive check-ins & briefings** switch (`enabled`, default ON).
   - If `pausedByBackoffAt !== null`: prominent inline status banner (*"Auto-paused after [N] unanswered check-ins"*) with a **Resume now** button.
   - If no model is configured yet: inline link to **Settings → Connections** noting check-ins start once a model is connected.
2. **Schedule & Quiet Hours:**
   - **Frequency:** `Daily` | `Every 2 days` | `Every 3 days` | `Weekly` | `Specific days` (Mon–Sun day chips).
   - **Preferred time:** hour picker (`00:00` – `23:00` in the user's configured/detected timezone, displaying the active timezone label and link to General if auto-detected).
   - **Quiet hours:** start hour → end hour (with quick "Off" option when equal).
3. **Initiative & Safety Caps:**
   - **Initiative level:**
     - *Check-ins & suggestions only* (`CHECKIN_ONLY`) — asks focused questions and pitches ideas; never runs background research ahead of time.
     - *Research & draft ahead* (`HYBRID`, default) — quietly gathers read-only research and drafts deliverables before briefing you; always asks before sending or applying.
   - **Usage note (muted helper text):** clearly informs the user that proactive check-ins, background research, and drafted briefings consume model tokens and computer time (and that switching to *Check-ins & suggestions only* or turning proactive check-ins off avoids background computer wakeups).
   - **Max briefings per week:** `1` – `14` (default `5`).
   - **Auto-pause after ignored:** `Off` | `1` | `2` (default) | `3` | `5` unanswered check-ins.
4. **Crew Scope (`mutedBotIds`):**
   - List of the user's `STANDARD` bots with individual on/off switches (*Include in proactive crew digest & prep*). Muting a bot stops the Main Bot from reading its chat takeaways or delegating background prep to it.
5. **Run Now & Recent Activity:**
   - **"Run check-in now"** button (`POST /api/v1/proactive/run`) with loading state and plain-language feedback: either *"Nothing new needed right now — Crewaid stayed quiet"* or a link jumping straight to the new Main Bot message.
   - **Recent proactive activity** (last 10 `Initiative`s): title, kind badge, target specialist name, status chip (`Proposed`, `Accepted`, `Engaged`, `Skipped`, `Angle muted`, `No reply`), timestamp, and an **Allow again** button on `DISMISSED_ANGLE` rows (`respond { action: 'undismiss' }`).

---

### REST & WebSocket Contracts (`packages/shared`)

All endpoints sit behind `AuthGuard` + `@OwnedResource` / `userId` scoping:
- `GET /api/v1/proactive/settings` → returns `ProactiveSettings` (creating defaults lazily if missing) + effective timezone + model readiness status + crew member summary list for the mute toggles.
- `PATCH /api/v1/proactive/settings` → updates any subset of `{ enabled, cadence, customDays, preferredHour, quietStartHour, quietEndHour, mode, maxPerWeek, pauseAfterIgnored, mutedBotIds, resumeBackoff?: true }`. Recomputes `nextDueAt` (unless already paused and not resumed), prunes stale `mutedBotIds`, and emits `proactive.updated`.
- `POST /api/v1/proactive/run` → triggers an immediate Stage 1 (+ Stage 2 if warranted) pass for the signed-in user, bypassing cadence, quiet hours, weekly cap, and backoff, while still enforcing Main Bot idle state, model availability, and a **5-minute per-user cooldown** (`PROACTIVE_MANUAL_COOLDOWN_MS`, returning `429` with retry-after seconds if spammed). Returns `{ outcome: 'delivered' | 'silent' | 'suppressed' | 'prep_empty' | 'busy' | 'no_model', initiative?: InitiativeSummary }`.
- `GET /api/v1/proactive/initiatives` → returns recent `Initiative` records (`limit` default 20, max 50, optional `status` filter).
- `POST /api/v1/proactive/initiatives/:id/respond` → body `{ action: 'accept' | 'skip' | 'dismiss_angle' | 'undismiss', note?: string }`. Validates ownership (`userId`), enforces valid state transitions (`accept`/`skip`/`dismiss_angle` from `PROPOSED` or idempotent replay; `undismiss` from `DISMISSED_ANGLE` → `SKIPPED` + forgets matching tombstone/steering memory or marks it `FORGOTTEN` so the angle is unblocked), emits `proactive.updated`.
- `POST /api/v1/proactive/initiatives/:id/handoff` → validates ownership and `targetBotId` existence; marks initiative `ACCEPTED`, clears backoff, writes the context-bridge message (`expectReply: false`) in `targetBotId`'s conversation, emits `message.created` + `proactive.updated`, and returns `{ botId, threadId, messageId }`.
- **WebSocket (`packages/shared/src/ws.ts`):**
  - `MessageSchema` gains `initiativeId: CuidSchema.nullable().default(null)`.
  - New server → client frame `proactive.updated` (`{ initiativeId?: CuidSchema, reason: 'created' | 'resolved' | 'settings' }`) emitted via `TurnEventBus` to the owning user so open Desktop windows refresh initiative badges, action bars, and Settings state immediately.

---

### Selective Reset, Bot Deletion, and Account Erasure (`AccountService`)

- **Delete Account (`AccountService.remove`):** `User` deletion cascades `ProactiveSettings` and `Initiative` rows cleanly; in-flight sweep jobs verify ownership before every commit and drop safely.
- **Selective Reset — Bots (`items.has('bots')`):**
  - Deletes all `Initiative` rows for `userId` (before or alongside bot erasure).
  - **Our call:** resets runtime state on `ProactiveSettings` (`mutedBotIds: []`, `consecutiveIgnored: 0`, `pausedByBackoffAt: null`, `lastEvaluatedAt: null`, `lastDeliveredAt: null`, and schedules `nextDueAt` with a fresh 12-hour grace window) while preserving the user's chosen `enabled` / `cadence` / `quietHours` / `mode` settings so turning proactivity off survives a crew reset.
- **Selective Reset — Memories (`items.has('memories')`):**
  - **Our call:** clears `feedbackNote` and transitions/deletes `DISMISSED_ANGLE` `Initiative` rows so forgotten steering preferences do not silently remain enforced after the user chose to wipe memory.
- **Deleting a single specialist bot (`BotsService.delete`):**
  - `Initiative.targetBotId` sets to `null` automatically (`onDelete: SetNull`); Desktop disables **Continue with [Specialist]** when `targetBotId === null`.
  - Any stale ID in `ProactiveSettings.mutedBotIds` is ignored by `CrewDigestService` and pruned automatically on the next settings write (or bot delete cleanup).

---

## What Is Left to the Builder

- Exact system/user prompt phrasing for Stage 1 (`CrewDigestService` + reflection JSON schema instructions) and Stage 2 (`[System Event]` delivery instructions on the Main Bot).
- Exact `DelegateTaskService.runBackgroundPrep` implementation details (reusing `runClaimed` / `closeRun`, enforcing the prep-only policy ceiling, and staging attachments prior to Main Bot delivery).
- Exact BullMQ queue setup & worker concurrency constants (`PROACTIVE_SWEEP_INTERVAL_MS`, `PROACTIVE_PREP_MAX_STEPS`, `PROACTIVE_PREP_TIMEOUT_MS`, `PROACTIVE_MANUAL_COOLDOWN_MS`) following `routines/routine.queue.ts`.
- Exact HeroUI v3 component layout, Tailwind classes, icons, and `apps/desktop/src/renderer/i18n/messages/en.ts` strings for `ProactivePane.tsx`, `BotProfilePane.tsx`, and the transcript proactive action bar (following `DESIGN.md`).
- Exact migration SQL (`prisma migrate dev`), `test/prisma-allowlist.test.ts` entries, `packages/shared/src/schemas.test.ts` valid/invalid fixtures, and unit/integration test suites covering Stage 1 suppression, Stage 2 fail-silent prep, backoff/engagement transitions, Telegram callbacks, and `AccountService` selective resets.
