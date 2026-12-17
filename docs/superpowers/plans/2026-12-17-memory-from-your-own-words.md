# Memory From Your Own Words Implementation Plan

**Goal:** A preference, correction or fact the user states once is eligible for later prompts in its scope without the user having to confirm it or say it again.

**Architecture:** Background distillation (`MemoryDistillService`) already decides whether a proposed memory is backed by a user-authored message. Before this change both writers saved all distilled claims as candidates. Candidates are excluded from prompts (`eligibleForInjection` in `memory/memory-select.ts`). This plan writes user-backed rows `ACTIVE` in both distill writers, applies user-backed corrections immediately, raises the per-prompt memory budget, and tells bots to call `remember` in the same turn when the user states a standing preference.

**Tech Stack:** NestJS 12, Prisma 7 (adapter-pg) on Postgres 16, BullMQ/Redis, Vitest, TypeScript strict.

**Spec:** The decisions below are the spec. They were made by the product owner on 2026-12-17 and replace part of D-251 ("every distilled write is a CANDIDATE").

1. **Auto-activate everything the user said.** A distilled memory whose evidence includes at least one user-authored message is written `ACTIVE`, whatever its kind (`PREFERENCE`, `CONVENTION`, `FACT`, `DECISION`, `RESOURCE`). Exception: `TASK_STATE` stays `CANDIDATE` (it describes the bot's own progress and expires).
2. Claims backed only by bot/tool messages stay `CANDIDATE`, exactly as today.
3. A user-backed correction (`SUPERSEDE`) replaces the old row immediately: replacement `ACTIVE`, old row `SUPERSEDED`, old claim tombstoned. A user-backed `CONFIRM` of an existing `CANDIDATE` promotes it to `ACTIVE`.
4. **Memory budget per prompt: 16,000 characters** (was 2,600).
5. Bots call `remember` in the same turn when the user states a standing preference or corrects how something should be done.

**Reviewed base** — `fix/compaction-memory-and-tanstack-1.15` at `c6bdab7`. Work in a separate worktree on `feat/memory-from-your-own-words`.

## Review and revisions

- Activation means eligibility. Scope, expiry, ranking and budget determine which memories reach each prompt. The same-turn instruction preserves tool approval controls.
- The extractor reads a snapshot. Recheck targeted rows under the owner's lock so concurrent corrections and erasures win. Resolve proposals with `supersedeTargetOf` and an owner- and scope-constrained lookup even outside the 40 rows supplied to the model. If the target has changed, is newer than the window or belongs to another scope, leave the proposal tentative. Discard the extraction if the bot has left its group.
- The existing deduplication shortcut loses corrections when the replacement already exists. Reuse matching live rows in the same scope, promote eligible candidates, attach evidence once and avoid self-supersession. Check tombstones on promotion too. Retire an old claim only when its replacement is usable. A bot-only confirmation in the same window must not block a later correction from the user.
- The sweep has one source per claim and no correction operations. Preserve the last visible message fallback for omitted sources. Reject explicit out-of-window IDs. Capture can cite several messages. Validate them before checking for any user author.
- Standing memory is stable within a turn. Triggered memories travel in the turn tail. Cache hits depend on the provider. The 16,000-character limit covers records including attribution with the existing 7/13 standing split.
- Run `pnpm install --frozen-lockfile`, `pnpm db:generate`, `pnpm db:deploy` and `pnpm db:seed` against isolated services. The sweep fixtures require the seeded owner.

## Global Constraints

- Strict TypeScript: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- No Prisma schema or migration changes. `MemoryStatus` and `MemorySource` are used as they are.
- No new runtime dependencies (`node scripts/check-pins.mjs` must pass).
- Every new Prisma call site must be listed in `apps/orchestrator/test/prisma-allowlist.test.ts`, scoped by `userId` (`policy: 'scoped'`, `ownershipToken: 'userId'`). The test's failure message names any missing entry.
- Tombstones still win: a tombstoned claim is never written, in any status.
- Distilled rows keep `source: 'DISTILLED'` and `confirmedAt: null` even when `ACTIVE`. Only the user's own confirmation sets `source: 'TOLD'`. The desktop already labels such rows "learned in conversation" and offers edit and forget (`apps/desktop/src/renderer/experience/MemoryView.tsx`); no desktop change is needed.
- `OBSERVED` rows are never injected (unchanged).
- Comments explain *why* the code has its shape, never who asked or ticket IDs.
- Integration suites need `DATABASE_URL`, `REDIS_URL` and `ARTIFACT_DIR`, and run with `--no-file-parallelism`.

## Implementation checklist

### 1. Capture and sweep

- [x] Add failing PostgreSQL tests for user, mixed, bot-only, task-state and invalid evidence. Cover confirmation counts and provenance, immediate corrections, confirmed proposals, stale windows, scope isolation, tombstones, duplicate replacements and a target changed during extraction. Age the window to avoid deferral.
- [x] In `memory-distill.service.ts`, apply one activation rule to both writers. Preserve the lease, watermark, vault, TTL and transaction boundaries. Keep bot-only corrections as proposals. Clear the marker on promotion, preserve unrelated detail, and atomically link and tombstone a retired claim.
- [x] Update worker expectations and Prisma allowlist. Verify capture, worker, sweep, Prisma allowlist, memory v2 and dream review suites serially.
- [x] Update distillation comments, compose example and decision D-261 amending D-251.

### 2. Prompt budget and same-turn saving

- [x] Add failing tests for the 16,000 default, 2,600 override, zero opt-out and ordering of the new instruction.
- [x] Update `DEFAULT_MEMORY_BUDGET_CHARS` and the example configuration. Preserve the 7/13 split and existing ranking and cache boundaries.
- [x] Insert the following bullet before the one-fact rule in `MEMORY_INSTRUCTIONS`.

  > When the person tells you how they want something done, corrects how you did it, or states a preference, rule or fact that will matter again, call remember in the same turn — do not wait to be asked, and do not make them say it twice. Then carry on with the task.

- [x] Run the memory defaults, memory eval, privacy, instructions, latency and both prompt-cache suites.

### 3. Verification

- [x] Review implementation against the rules and check the full diff.
- [x] Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `node tools/guard-probes/run-probes.mjs` and `node scripts/check-pins.mjs`. Record any remaining failures.
