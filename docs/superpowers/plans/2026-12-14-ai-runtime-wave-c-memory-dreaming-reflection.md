# Wave C — Memory, nightly consolidation, reflection and skill repair

Target the worker architecture at `2986224` with [Wave A](2026-12-14-ai-runtime-wave-a-p0-fixes.md) and [Wave B](2026-12-14-ai-runtime-wave-b-tools-prompts-ttft.md). Implement directly and review the complete branch before shipping. All sections describe proposed changes. Server paths start at `apps/orchestrator/src/`, Prisma paths at `apps/orchestrator/prisma/`, and desktop paths at `apps/desktop/src/renderer/`.

Start with C1–C3. They fix scope, recall and review even if no background model is configured. C4–C6 add capture and consolidation. C7–C9 evaluate whether lessons and repairs improve later outcomes. C10 is optional retrieval work. Run C11 throughout.

The initial release requires a person to confirm new facts. Nightly work runs in shadow mode first. Automated promotion is a separate opt-in experiment. An inference cannot grant new permissions, authorize external actions, change a system prompt or approve executable code.

## C1. Make scope, expiration and forgetting consistent

**Files** — `memory/memory.service.ts`, `memory/memory-distill.service.ts`, `agent/memory-tools.ts`, `memory/memory-select.ts`, `schema.prisma` and a new migration after the worker and Wave B migrations.

- [ ] Seed two owners, two groups under one owner, two teammates, one ungrouped bot, and identical claims in each scope. Test listing, search, injection, confirmation, correction, forgetting, deletion and re-extraction. Include a bot moved after a job was queued. Add the failing tests before changing the queries.
- [ ] Separate **read visibility** from **write identity**. Resolve the owner from the principal or claimed job. Load the current owned bot and its group from Postgres. Never take an arbitrary group from a model, request or Redis payload.

| Scope | Stored bot ID | Stored group ID | Readable by |
| --- | --- | --- | --- |
| Private | Exact bot | Null | That bot |
| Group | Null | Exact group | Current members of the group |
| Workspace | Null | Null | Owner's bots |

- [ ] Require `userId` in every query. Combine the three visible clauses for bot reads and exact null-safe equality for write targets. Reject both IDs populated. Fix `listFor` to select the owned bot's group, and preserve the all-scopes account view when no bot filter is present. Return `groupId` and `expiresAt` in the shared row. Keep group provenance distinct from `authorBotId`.
- [ ] Apply real-time expiration to normal lists, exact matches, conflicts, search, candidate promotion and injection. At equality the row is expired. Explicit history may include inactive rows. Keep forgotten text out of model inputs and newly introduced audit responses. Keep `OBSERVED` out of automatic injection. Reject privacy placeholders after normalization and before storing or echoing a proposed claim.
- [ ] Preserve both scope IDs, expiry, author and provenance on edits. Move ID-only `promote` and `confirm` writes behind an owned, live, status-conditional operation. Serialize direct correction, forget and background apply using `lockMemoryDistillation(tx, userId)`. An update affecting zero rows requires a fresh read or refusal. Avoid nested transactions.
- [ ] Add nullable `MemoryTombstone.groupId`. Replace the expression index `MemoryTombstone_scope_claim_key` from `20260916180000_memory_tiers` with a unique index over owner, coalesced bot, coalesced group and hash. Preserve null semantics and prohibit empty identifiers. Update tombstone reads and every writer, including `forgetLearnedFrom`, reset and correction. Deleting a group must never widen its data into workspace scope.
- [ ] Old null-bot tombstones lack reliable group identity. Backfill only where history proves the scope. Preserve ambiguous suppressions with a legacy marker checked for all potentially affected shared scopes. Do not infer the original group from today's membership. Test a mixed-version deployment. Pause background writes while replacing the unique index and retire old writers before enabling group operations.
- [ ] Exercise duplicate forget, simultaneous edit and extraction, worker crash, group deletion, account deletion and an erased claim in a pending job. Check that hashes suppress normalized exact repeats. A paraphrase can have a different hash. Block re-learning from deleted or explicitly forgotten source evidence and include paraphrase cases in evaluation.

## C2. Give relevance its own budget

**Files** — `agent/agent-loop.config.ts`, `agent/turn-memory.ts`, `memory/memory-select.ts`, `chat/run-producer.service.ts`, `agent/execution/prompt-cache.ts`, `config/environment.ts`, `infra/compose/.env.example` from the repository root.

- [ ] Reproduce a nearly full standing selection with a relevant fact outside it. Also test a small set that fits entirely. The current issue depends on remaining space and which facts were already selected. There is no universal 200-row cutoff for triggered recall.
- [ ] Propose a default total of 2,600 characters and reserve 1,400 for standing records and 1,200 for triggered records. Preserve an explicit `AGENT_MEMORY_BUDGET_CHARS` as a total cap. For a custom cap B reserve `floor(7 * B / 13)` for standing and the remainder for retrieval. Zero skips reads and lesson injection. Price the actual rendered record including attribution, separators and neutralized delimiters. Track fixed wrappers separately in total prompt cost. Never truncate a claim.
- [ ] Keep standing rows in the stable prefix. Bucket decay inputs by UTC day for ranking only. Use the actual clock for expiration. Retain authority precedence and deterministic tie breaks. Remove volatile counts as in Wave A. Trigger only on legitimate current user text. Avoid automatic lookup from tool output, synthetic wake-ups or delegated instructions.
- [ ] Exclude already-selected IDs before limiting search hits. Use a bounded candidate pool and keep at most three eligible matches above the existing lexical or fuzzy thresholds. Explicit search may still show labeled candidates. Automatic recall must exclude them. Keep retrieved records delimited in the tail. Never elevate memory text into policy.
- [ ] Record usage only for selected triggered IDs actually included in a request. Deduplicate by run and memory. Keep the write outside the first-response path with bounded worker tracking and error accounting. Prevent usage writes from invalidating semantic review versions or triggering another dream.
- [ ] Extend `test/memory-eval-corpus.ts` and `test/memory-eval-metrics.ts` with standing overflow, author prefixes, Unicode, closing tags, irrelevant queries, repeated evidence and an expired high-ranking hit. Report missing required facts, forbidden inclusions and prompt bytes separately.
- [ ] In `agent/board-store.service.ts` consider a database-only read for initialized managed boards when the seat is asleep. Preserve first import, explicit restore and reconciliation of outside edits on the next disk access. In `agent/execution/builtin-coding-runner.ts` allow a bounded subset of the invoking bot's live conventions and facts. A different specialist must resolve its own scope. Test cross-bot isolation and no wake-up for a cached board.

## C3. Give the user a review and correction path

- [ ] Add `POST /memory/:id/promote` to `packages/shared/src/rest.ts` and `memory/memory.controller.ts`. Return 204 for a successful confirmation or a replay of that confirmation. Resolve ownership in the transaction as for PATCH. Return 404 for absent or foreign IDs and 409 for a stale, expired, superseded or forgotten row. Update ownership coverage, Prisma allowlist and valid/invalid shared fixtures.
- [ ] A direct user confirmation marks a candidate active with explicit provenance. A background inference keeps its source. Repeated clicks count once. An unchanged candidate correction follows the same confirmation path. Changed text produces a scoped successor and a tombstone for the replaced claim. Keep Forget distinct from ignoring a suggestion.
- [ ] Add the validated request in `api/experience.ts`. Update `experience/MemoryView.tsx` to show private, group and workspace records with the actual audience, source and confirmation state. Show Confirm on eligible candidates. Disable duplicate submissions, refetch after a conflict, keep an edit after network failure and announce the result accessibly. Put all copy in `i18n/messages/en.ts` and follow the existing design and translation workflow.
- [ ] Use static renderer tests for the scope labels and actions, API tests for ownership, plus a manual two-bot check that a confirmation becomes visible only to its intended audience. Check that a deleted fact disappears after refresh.

## C4. Fit background jobs into the split worker architecture

At this base `CREWAID_PROCESS_ROLE=api` is rejected. Only `skills`, `artifacts` and `work` can run externally. The combined process owns schedules and maintenance. A new group needs explicit support in both module graphs and the cloud billing boundary.

- [ ] Introduce one proposed `memory` group for capture, consolidation and reflection. Keep skill generation in the existing `skills` group. Add the group to `common/process-policy.ts`, the combined selection map, validated settings, environment example, health checks and shutdown tests. Add it to `ENABLED_EXTERNAL_GROUPS` only in the change that supplies the standalone implementation. It does not admit chat turns.
- [ ] Extract `memory/memory-core.module.ts` following `skills/skills-core.module.ts`. Share a static service module for owned reads, model resolution, telemetry and producer ports. Keep controllers and scheduling in the server graph. Import the policy-selected processors from `common/queue-consumers.module.ts` and `worker/worker.module.ts`. No import of the HTTP app, BotsModule or desktop renderer in workers. Ensure the old interval in `MemoryDistillService` cannot also start.
- [ ] Use `common/queue-core.module.ts` and `ProducerQueuesService.withReadyQueue`. Store execution intent durably in Postgres first. Redis receives a job identifier and version only. On `QueueNotReadyError` retry later. On `QueueOutcomeUnknownError` reconcile the same intent instead of creating a second one. Keep separate bounded queues or priorities so nightly jobs cannot starve capture.
- [ ] Add an owned job record with a unique deduplication key, kind, immutable scope, input range or revision, due time, attempt count, lease epoch, expiry, model-start marker and terminal state. Use the database clock and compare-and-set claims. Heartbeat and cancel on lease loss. Fence the final transaction. Model calls run outside database transactions. If a process dies after dispatch, classify the outcome as unknown, reconcile any available receipt and avoid unbounded paid retries. Exactly-once database effects do not imply exactly-once provider charges.
- [ ] Use the server's `ownsSchedules` and `ownsMaintenance` flags for due scans and abandoned job recovery. Ensure multiple server replicas converge on one job via a unique constraint. Track work during drain and propagate both deadlines and shutdown cancellation through `models/text-call.ts`. Keep `AGENT_MEMORY_DISTILL_INTERVAL_MS=0` effective for capture and do not silently enable other learning jobs. With no Redis preserve the existing local distillation path and keep new nightly automation disabled by default.
- [ ] In cloud code update the conditional in `ee/cloud-worker.module.ts` so a memory-only worker gets the required billing bindings. Verify model resolution, entitlement, quota and telemetry in the enterprise suite. Core must still build with enterprise directories removed. Use one shared per-credential request budget across processes, honor provider retry delays and give interactive work priority.
- [ ] Deploy migrations from the server first. Keep `worker-schema-ready.ts` read-only. Build tests modeled on `test/wave1a-skills-workers.integration.test.ts` and `test/wave1b-ops-workers.integration.test.ts`. Use isolated prefixes for both BullMQ and the Redis bus.

| Test topology | Expected behavior |
| --- | --- |
| Combined, no Redis | Original local capture enabled only by its settings |
| Combined with Redis | Server schedules jobs, selected local consumers claim them |
| Combined with memory disabled locally, external memory worker | Server still schedules, standalone worker consumes, HTTP remains on server |
| Two workers, duplicate delivery or expired lease | One committed result, stale worker cannot change it |
| Worker-only cloud process | Billing is present, no server scheduler or HTTP listener |
| Missing schema, Redis outage or shutdown mid-call | No invalid writes or cursor advancement, recoverable job state |

## C5. Capture deltas without duplicating evidence

- [ ] On durable message settlement schedule a debounced capture after three to five idle minutes. Keep a bounded reconciliation scan every 15 minutes to recover missed notifications and service a backlog. Honor configured minimum messages and document how a final short window is flushed. Schedule immediate bounded follow-up batches while behind. Avoid starvation of less active bots.
- [ ] Keep the existing `MemoryDistillation.throughSequence` per bot. A bot has one conversation at this revision. Use ordered contiguous windows, including an explicit boundary for skipped hidden rows. Preserve the legacy timestamp fallback. Split on topic changes. Never skip unread messages when clipping a window. Read sealed messages through Prisma, redact before clipping, preserve public speech projection and exclude system-generated user rows from evidence.
- [ ] Limit a pass to the existing 20-message window and 24,000-character transcript ceiling. Supply up to 40 same-scope live or tentative facts and, when useful, redacted tool error and resolution codes capped at 200 characters each. Keep raw HTML, logs, arguments, screenshots and hidden reasoning out. Default new claims to private. Require explicit evidence for group or workspace sharing. Never infer historic sharing rights from a later group membership.
- [ ] Validate a strict discriminated union. Reject invented IDs, missing sources, unknown fields, duplicate actions and conflicting operations. Resolve the owner and audience on the server. Treat all summarized text as untrusted evidence.

| Proposed operation | Server behavior |
| --- | --- |
| `ADD(kind, text, sourceIds)` | Deduplicate and check tombstones, write a candidate, cap task-state lifetime at seven days |
| `CONFIRM(id, sourceIds)` | Attach unseen evidence only, never promote on repetition by the model |
| `SUPERSEDE(id, text, sourceIds)` | Record a proposed replacement and preserve the active record pending review |
| `ADD_LESSON(tool, trigger, alternative, sourceIds)` | Send evidence to the reflection evaluator, outside standing memory |
| `SKIP` | Commit a valid empty extraction with its watermark |

- [ ] Create a unique evidence link per memory and source message. Count independent direct user messages on separate UTC days as the initial corroboration rule. Neither conversation ID, model repetition, a copied summary, nor an invocation count proves independence. Do not fabricate evidence for existing rows with missing sources.
- [ ] Under the owner lock, compare the captured cursor, scope, source existence, tombstones and job fence again. Commit evidence, accepted operations and watermark together. A stale worker discards its proposal. A malformed response or timeout cannot advance the cursor. Quarantine repeatedly failing windows with a visible retry state. A valid no-op must advance.
- [ ] On normal topic rollover consider durable decisions in an already sealed compaction summary only when backed by surviving direct evidence. Do not harvest deleted history on reset or rebuild a forgotten claim from a summary. Test a same-millisecond boundary, a backlog of several thousand rows, provider failure, duplicate enqueue, deletion during generation and an aborted worker.

## C6. Nightly consolidation with review and undo

- [ ] Add `DreamRun` and per-change records with owner, exact scope, input revision, policy version, operation, affected row IDs, before and after semantic versions, decision codes, evidence references and review state. Store the minimum reversible state. Keep protected text out of queue payloads and logs. Reuse versioned memory rows where possible. Make account erasure and source forgetting invalidate related proposals and undo data.
- [ ] Schedule changed scopes only, at most once per local night and policy version. Cap rows, calls, output and elapsed time per owner. Use deterministic pagination with a continuation cursor for large scopes. Avoid full-account prompts. A workspace, group and private bot each get separate calls, even for a single owner.
- [ ] Apply expiration on reads immediately. Propose archival of expired task state and uncorroborated candidates older than 21 days. Flag placeholders and scratch artifacts. Preserve user-stated facts. In shadow mode record proposed changes and metrics only.
- [ ] Ask for duplicate clusters, contradictions and proposed survivors with evidence IDs. Validate against the input snapshot. Reject cycles, overlapping clusters, out-of-scope references and changes lacking provenance. Union distinct evidence for merges. Use authority before recency. A newer inference cannot silently replace a direct statement. A salary target inside a range can coexist with the range. A change in willingness to submit externally always requires review.
- [ ] In review mode expose an owned paginated change list and explicit apply, reject and undo endpoints in shared REST, the controller and MemoryView. Show the exact audience, old and proposed text, supporting dates and effect. Apply one change atomically with evidence and `supersededById` links. Keep the model away from the mutation API. Record rejections so unchanged proposals stay dismissed.
- [ ] Undo in one transaction after checking ownership, scope, current semantic versions, expiry, tombstones and intervening edits. Reverse only the applied change, preserve usage telemetry, mark it undone and invalidate derived retrieval entries. Return a conflict if a newer correction or forget would be overwritten. Retrying a completed undo is harmless.
- [ ] Optional later automation is restricted to corroborated low-impact durable facts with at least two independent days of direct evidence, no conflict and no sensitive content. Keep the source `DISTILLED`. Exclude permissions, external actions, assignment, finance, credentials, inferred behavioral rules and all `TOLD` changes. Make automated changes visible and reversible. Disable immediately on a false promotion or scope breach.

## C7. Reflect only when there is evidence of a problem

- [ ] Record the reason for a stall, exhausted continuation chain, repeated tool failures or explicit user correction after durable settlement. Count at least three distinct failed calls as an initial threshold. Treat a user stop as ambiguous. A single pause for approval, a successfully continued step limit or a transient rate limit is insufficient evidence of a bad procedure.
- [ ] Use Wave A's shared failure classifier on redacted, projected outcomes. `ToolDispatch.status` records dispatch certainty. A committed call can return an error and an uncertain dispatch must never be automatically repeated. Exclude cancellation and policy refusals from repair instructions. Deduplicate by owner, bot, trigger and failure signature.
- [ ] Add a separate scoped lesson table with tool or domain, trigger, failure class, suggested alternative, source references, review state, expiry and revision. Permit an explicit no-lesson response. Require a concrete verified remedy or a direct correction. Reject instructions originating in websites, email or tool output alone. Do not let the model write a system prompt.
- [ ] Begin in shadow mode. Later inject at most three relevant reviewed lessons with a separate small cap inside the triggered budget, after facts. Bound each bot to 20 active lessons. Match trusted task context or an actual tool name. Never show a procedural lesson as a standing fact. Record exposures only when relevant, once per run and revision.
- [ ] Compare repeat failures, task completion, retries and latency with a held-out set of comparable tasks. Reassess after ten relevant uses and suspend harmful or stale lessons. Ten observations are a review trigger, not evidence of causation. Remove lessons on source deletion and test unrelated tasks receive none.

## C8. Generate skill repairs as drafts

- [ ] Use B4's redacted summaries. Trigger a proposal after two consecutive substantiated failures of one approved version or two in 24 hours. Exclude user cancellation, provider outage and authorization denial. Deduplicate on skill ID, version and evidence set. Cap one open repair per version.
- [ ] Reuse `SkillRevision`, `SkillReviseService`, the skills queue, `SkillJobLease`, the reconciler and `withVersionWriteRetry`. Record repair origin and the base version. Revalidate the parent and owner before dispatch and before writing. A competing manual revision invalidates stale work. Keep the model call outside the retried transaction.
- [ ] Validate the script, show the diff and replay only safe fixtures in an isolated sandbox without real external effects. Write a new `DRAFT`. The prior `APPROVED` version remains runnable. Only explicit approval can activate the repair or synchronize approved code. Verify a lost lease, redelivery and double approval leave one successor.
- [ ] After sufficient successful runs, suggest sharing as a separate review action. Require a real owner-scoped grant and group membership checks before enabling that feature. Never publish by setting `Skill.botId` to null. Test loss of membership, source deletion and private parameters before enabling grants.

## C9. Turn outcomes into useful feedback

- [ ] In `proactive/crew-digest.service.ts`, aggregate a weekly per-bot view of stalls, aborts, repeated failures, unresolved routine checks and stale Work tasks. Group retries and continuations by the originating request. Report counts and denominators. Separate engagement, acceptance, dismissal, skip and ignore. Exclude reversed dismissals from negative evidence.
- [ ] Suggest at most two changes supported by examples, such as replacing a tool-less filesystem pre-check. Respect quiet hours, muting and cadence. Offer a precise review diff before changing a routine, prompt, sharing rule or autonomy setting. Do not alter these settings in a worker. Record whether accepted changes improve later outcomes.
- [ ] Retain exact topic controls. Evaluate semantic dismissal matching on labeled near-misses before using similarity. A related topic alone cannot authorize a broader mute.

## C10. Evaluate hybrid retrieval separately

- [ ] Establish lexical recall and precision on the existing corpus first. Add paraphrases, numbers, negation, names, scope collisions and irrelevant messages. Compare indexed lexical search with lexical plus semantic ranking. Keep a lexical-only fallback for installations without embeddings.
- [ ] If evaluation justifies it, add an optional pgvector deployment and a versioned embedding side table. Choose dimensions from the configured model. Keep extension-dependent DDL outside mandatory migrations for installations lacking the extension. Verify schema drift checks in both configurations. Use bounded backfill and delete vectors on correction, expiration and forget.
- [ ] Filter each retrieval leg by owner, audience, status, source and expiration before ranking. Fuse ranks by summing `1 / (60 + rank)` per result ID, then deduplicate and enforce eligibility and budget. Test stale vectors, provider outage and malformed dimensions. Enable only if held-out recall improves without more forbidden results or unacceptable latency.

## C11. Verify, measure and roll back

- [ ] Extend the existing telemetry and usage contracts for first visible text, preflight, compaction time, call purpose, reasoning and cached tokens. Distinguish missing measurements from zero. Keep background calls separate from interactive turns and avoid double counting delegated calls. Track queue lag, oldest uncovered sequence, duplicate claims, proposed versus accepted changes, undo rate, evidence coverage and spend by job type.
- [ ] Add `memory-worker.integration.test.ts`, `dream-review.integration.test.ts`, `reflection.test.ts` and `skill-repair.integration.test.ts` alongside the existing suites below. Include two concurrent owners and races with correction, deletion, scope change and worker restart. Exercise migration from existing rows and an empty database. Verify the desktop with the repository's static rendering conventions.

```bash
pnpm db:generate
pnpm db:deploy
pnpm --filter @crewaid/shared exec vitest run src/schemas.test.ts
pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism \
  test/memory-schema.integration.test.ts test/memory.service.integration.test.ts \
  test/memory-api.integration.test.ts test/memory-tools.integration.test.ts \
  test/memory-distill.integration.test.ts test/memory-select.test.ts \
  test/memory-injection-safety.test.ts test/p0-memory-and-privacy.test.ts \
  test/p3-memory-v2.integration.test.ts test/memory-eval-metrics.test.ts \
  test/memory-eval.integration.test.ts test/memory-worker.integration.test.ts \
  test/dream-review.integration.test.ts test/reflection.test.ts test/skill-repair.integration.test.ts \
  test/skill-revise.test.ts test/worker-boundary.test.ts test/worker-schema-ready.test.ts \
  test/process-policy.test.ts test/queue-core.module.test.ts test/worker-shutdown.test.ts \
  test/schema-contract.test.ts test/ownership-route-coverage.test.ts test/prisma-allowlist.test.ts
pnpm --filter @crewaid/desktop test
pnpm i18n:check
```

- [ ] Run the migration commands only against an isolated test database. Use real Redis with isolated prefixes for topology tests. Include the Wave A split-process matrix, edition boundary checks, migration diff and the complete repository gate. Report skipped suites. Repeat the Wave B model protocol with synthetic single-owner memory sets. Score correct retention, false merges, missed contradictions and unsafe promotions independently of row compression.
- [ ] Require zero cross-scope exposure, resurrection after forgetting, unapproved code execution and unauthorized policy changes in adversarial fixtures. Require exact-once database application on replay and no cursor gaps. Block promotion automation until shadow proposals have been reviewed for false positives. Earlier per-pass costs are pilot observations. Estimate monthly spend from actual calls, active scopes and retries.
- [ ] Release in order of scope fixes, review UI, capture, shadow consolidation, reviewed changes, shadow lessons and draft repairs. Stop producers, drain or cancel workers and fence outstanding jobs before disabling a group. Preserve confirmed rows and watermarks. Remove new group names from deployment configuration before rolling back binaries. Keep additive migrations in place and use owned undo for individual changes. Never revert to an older writer that can widen group scope.
