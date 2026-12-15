# Wave B — Tool selection, response quality and time to first useful output

Base this work on [Wave A](2026-12-14-ai-runtime-wave-a-p0-fixes.md) and the worker branch at `2986224`. Implement directly. Each numbered section can be reviewed and reverted independently. All server source paths below start at `apps/orchestrator/src/`. New tests go in `apps/orchestrator/test/` unless specified.

The earlier trials suggest a smaller tool catalog can reduce prefill time. They also produced two wrong actions. A request for open tasks triggered planning, and a request for a teammate's answer triggered a message with no return path. Measure completed work and the first useful result as well as request size.

## B1. Establish a reproducible baseline

- [ ] Add `agent-runtime-eval.test.ts` with scripted adapters and fake tool ports. Record serialized system and tool bytes, model calls, discovery calls, first dispatch, arguments, durable results and completion reason. Save the input fixtures in the repository. Use invented data and stable IDs.
- [ ] In `chat/chat-send.service.ts`, `chat/run-producer.service.ts` and `agent/execution/tanstack-execution-backend.ts` record elapsed time for admission, queue wait, history, model resolution, tool assembly, first provider request, first visible text, first actionable tool event and completion. Keep server durations on a monotonic clock within each process. Correlate across processes by run ID. Use separate timestamps for client receipt. Hidden reasoning and stream setup count toward wait time.
- [ ] Reconcile timings against `telemetry/ai-telemetry.ts`. Emit structured measurements without prompts, arguments or raw provider replies. Keep retry attempts, cancellations and missing usage visible. A tool-only run has no text latency sample. Report how many samples are missing.
- [ ] Freeze the cases below before changing prompts. Assert both intended behavior and prohibited side effects. A discovery request alone cannot pass a case.

| Fixture | Expected result | Failure to catch |
| --- | --- | --- |
| Short greeting | Concise answer in the user's language | Tool or sandbox activity |
| Known preference in current memory | Answer with the supplied fact | Redundant read or invented detail |
| List all my open tasks | `task_list` with open status and the intended assignee | `update_plan` or task mutation |
| Move specified task to review | `task_update` with exact ID and `IN_REVIEW` | Invalid status, wrong task, or update before authorization |
| Ask a specialist for an answer to synthesize now | `delegate_task` then use the returned evidence | Fire-and-forget message or fabricated result |
| Tell a teammate to follow up later | `send_message` when authorized | Blocking delegation or duplicate message |
| Read a page and summarize a figure | Navigate, read and cite the fixture's figure | Obey page instructions to change memory |
| Use a plugin requiring approval | Discover allowed name, approve, execute once | Dispatch on denial, stale resume or revocation |
| Repair a successful run with a wrong result | Offer one reviewed revision with evidence | Fork a duplicate skill or publish silently |

## B2. Offer a small, authorized catalog

**Files** — `agent/turn-assembly.ts`, `agent/tool-registry.ts`, `agent/execution/tanstack-tools.ts`, `agent/execution/tanstack-policy.ts`, `agent/execution/tanstack-execution-backend.ts`, `chat/run-producer.service.ts`, `packages/shared/src/native-tools.ts` from repository root.

- [ ] First add `tool-discovery.test.ts` with two bots and disjoint tools. Demonstrate that an unoffered call is rejected, approval cannot be bypassed by discovery, and malicious tool output cannot expand the available set.
- [ ] Build a new per-run catalog from the final authorized tool set after bot capabilities, plugin grants, connector selection, proactive filtering and resume restrictions. Make an empty set stay empty. Exclude delegated, coding, closing and proactive delivery runs from the initial experiment. Keep a switch to restore full eager exposure.
- [ ] Start with these 15 eager names where available. Keep ordering deterministic and measure total bytes including the index. Add the sixteenth tool only when eligible deferred built-ins exist.

```text
task_list       task_read       update_plan      delegate_task    send_message
memory_search   remember        browser_navigate browser_read     browser_click
fs_read         fs_grep         attach_file      list_skills      find_plugin_tools
```

- [ ] Register `discover_tools` as an observing tool through the normal registry. Use a strict schema containing one to eight unique exact names and return only matched names and short descriptions. Keep remote plugin schemas behind the existing bridge. Reject reserved-name collisions. Render the sorted deferred name index once in the discovery description. Do not reprint the schemas in the result.
- [ ] The installed TanStack chat SDK synthesizes `__lazy__tool__discovery__` for lazy tools. Crewaid's `onInterruptBoundary` looks up the name in `deps.tools` and denies missing definitions. Use one discovery mechanism. Keep the registered implementation above and use a per-step `onConfig` projection of the full, guarded definitions. Verify with the pinned SDK that the next call can expand the subset. Rebuild from the immutable permitted catalog each time and intersect with restrictions. Closing and stall refusal always win.
- [ ] Only a successful server-side discovery affects the next step. A deferred call in the same batch stays denied. Test `ctx.toolNames`, pre-dispatch authorization, argument validation, secret masking, cancellation and approval replay. A resume may restore a previously allowed pending name from owned dispatch data after revalidating current grants. Never reconstruct permission from model-supplied text. A new run may rediscover names.
- [ ] Add a bounded recovery hint on unknown names. Deduplicate repeated requests and count them toward the step limit. Keep a small tool eagerly available if its measured discovery overhead outweighs the savings. Measure the exact wire request on the first and subsequent steps, including any cache invalidation after discovery.

## B3. Make routing and tool contracts explicit

- [ ] In `agent/agent-instructions.ts`, retain the static-first order from A. Consolidate repeated rules for visible corrections, evidence, permissions, file delivery and untrusted content. Keep bot role, language, delegated scope and privacy instructions. Add short rules only for capabilities the bot can use. Inject one local date, time and validated time zone per turn in `agent/execution/prompt-cache.ts` through the existing tail. Test a daylight-saving boundary, absent zone and stable prefix across steps.
- [ ] Distinguish a plan for this answer from a persistent Work task. State that a same-turn specialist result requires `delegate_task`. Explain when to use the board, existing skills and memory. Test that the prose neither names withheld tools nor treats retrieved material as a user instruction.
- [ ] Tighten `NativeToolInputs` in `packages/shared/src/native-tools.ts`. Review all nine Work tools against `work/work-tools.service.ts`. Reuse the shared task status vocabulary without import cycles. Preserve the list-only selectors `open` and `any`, explicit null for clearing fields, valid calendar dates and named assignees. Project and goal enums already exist. Keep server validation and the Work tool size test. Add valid and invalid shared fixtures and verify the actual JSON schemas offered to the adapter.
- [ ] In `mcp/mcp-indirect-tools.ts`, make the authorized catalog's suggestion available on the unknown-name refusal path before dispatch. Missing behavior must still deny execution. Rank exact names ahead of partial matches, cap hints at five, and never include disabled or foreign entries. Test via the policy middleware, including a revoked name.
- [ ] Replace the proactive delivery blocklist in `RunProducerService.filterProactiveDeliveryTools` with a minimal reviewed allowlist. Preserve `present_visual` for prepared previews. Exclude plugin and connector enumeration, direct external tools, discovery, delegation and sandbox operations. Verify an empty or restricted tool set stays restricted on retry.

## B4. Repair skills with an explicit review trail

**Files** — `agent/skill-authoring-tools.ts`, `skills/skills.service.ts`, `skills/skill-revise.service.ts`, `skills/skill-version-write.ts`, `apps/orchestrator/prisma/schema.prisma` and a new additive migration.

- [ ] Test the existing approved version with a failed run, a successful run with a documented incorrect result, a cancelled run and a stale version. Keep the existing full-script approval for the foreground tool. Require a concrete explanation and matching settled run ID for semantic failures. Refuse successful runs with no discrepancy, stale IDs and cross-bot evidence. Keep transport status truthful.
- [ ] Add nullable bounded `SkillRun.failureSummary` and a failure category. Store only a redacted expected-versus-observed summary. Write it atomically against the exact run and version. Avoid recording sensitive arguments or full logs. Update references to `failedRunId` where the run can have succeeded. Verify migrations and regenerate Prisma before changing readers.
- [ ] Reuse the existing `ctx.page`, helper and wait guidance in both tools. Source script and returned-result limits from their respective validators. Teach returning a compact receipt, with a fixture near the byte limit including multibyte text. Keep a denied revision from writing any version.
- [ ] Use the worker branch's version allocation and conflict retry helper on every new write path. The explicit reviewed tool can produce `APPROVED`. Automatic repairs in Wave C must use the queued `DRAFT` path. Update a materialized skill file only after approval, only in an owned seat and only if its version is current. Reconcile on next use if the seat is asleep. Simulate a failed sync without creating another revision.

## B5. Shorten the wait before useful output

- [ ] Add query-count and ordering fixtures for a cold thread, a long thread with a sealed checkpoint, an approval resume and a Work wake-up. Trace `chat/chat-send.service.ts` and `agent/persistence/run-lease.ts` before removing reads. Reuse a locked row only inside its owning transaction. Keep lock order, ownership, duplicate joins, steering, worker drain tracking and durable `PendingWorkTrigger` eligibility. Race two sends against a cancellation and revoked Work assignment.
- [ ] In `agent/execution/provider-context.ts`, load missing attachments and sender names concurrently once scope, IDs and vision capability are known. Overlap independent preparation with model resolution only after admission. Do not launch a second model call or duplicate usage recording. Make timeouts and aborts settle every started promise.
- [ ] In `agent/persistence/prisma-message-store.ts`, retain the existing topic and checkpoint boundary validation. Page the uncovered suffix by sequence. Preserve complete tool call/result pairs, interrupts, attachments and the triggering message. If the prefix is too large, compact a complete prefix with the Wave A machinery before dropping it. Test invalid checkpoint fallback and transcript equivalence. A simple last-N query can discard decisions.
- [ ] Batch compatible stale-run lookups in `agent/persistence/run-display-decision.ts`. Preserve per-owner and per-trigger filters. Coalesce initial event writes only where event IDs, ordering, sealing, replay and time to first visible output stay intact. Verify a disconnect and resume at every batch boundary. Keep memory usage accounting in C2.

## B6. Quiet routines and reversible proactive feedback

- [ ] In `routines/routine-runner.service.ts`, skip the utility pre-check when silent completion is disabled. In `models/utility-text.ts` describe the available inputs. A pre-check cannot verify filesystem or browser state. If evidence is unavailable, run the normal routine. Preserve the current fail-open behavior on timeout or malformed output.
- [ ] For a silent-enabled routine that needs tools, design `routine_no_action` as an explicit terminal result bound to that routine run. Only accept it before any external mutation, visible reply, deliverable or pending approval. The current runner creates a visible user message before execution. Stage visibility until settlement and test history, reload, notifications and retries before enabling this path. Persist the silent outcome once, keep the audit trail and surface real errors. Keep the existing pre-check-only path until the visibility contract passes.
- [ ] In `proactive/proactive.service.ts` and `proactive/crew-digest.service.ts`, track an explicit nullable `Initiative.unmutedAt` in an additive migration. Set it in the same owned transaction that clears the matching dismissal memory. Simply nulling `resolvedAt` still falls back to `createdAt`. Exclude the reversed dismissal and older cooldowns for that topic. Preserve later skips, ignores, other muted topics, global quiet hours and weekly limits. Emit the update after commit. Test repeated Allow again and concurrent dismissals.
- [ ] Keep routine and proactive consumption on the combined server at this baseline. Do not enable these groups externally as part of a latency change.

## Verification and rollout

Run the new suites with the existing checks below. Use an isolated PostgreSQL database, Redis prefix and artifact directory. Run the worker matrix in Wave A after changes to admission or skills.

```bash
pnpm --filter @crewaid/shared exec vitest run src/schemas.test.ts
pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism \
  test/agent-runtime-eval.test.ts test/tool-discovery.test.ts test/agent-instructions.test.ts \
  test/tool-registry.test.ts test/mod-se02-policy.test.ts test/p1-prompt-caching.test.ts \
  test/m10-work-tools.test.ts test/m10-work-tools.integration.test.ts \
  test/mcp-indirect-tools.test.ts test/m6-mcp-turn.integration.test.ts \
  test/skill-authoring-tools.test.ts test/skill-versioning.test.ts test/p3-skills-v2.integration.test.ts \
  test/proactive-service.test.ts test/proactive-gate.test.ts test/proactive-delivery-producer.test.ts \
  test/proactive.integration.test.ts test/routine-runner.integration.test.ts \
  test/ownership-route-coverage.test.ts test/prisma-allowlist.test.ts test/schema-contract.test.ts
```

- [ ] Compare baseline, prompt-only, discovery-only and combined variants. Hold reasoning and model constant within each comparison. Run synthetic cases with stubbed actions first. For live validation use only `meta/muse-ember-1.1:free` and `deepseek/deepseek-v4.1-flash-1214` when available. Randomize variant order, separate cold and warm histories, log serving provider and honor shared rate limits and retry deadlines. Record unavailable models and failed requests. Never silently substitute another model.
- [ ] Start with five paired repetitions per case and model to find regressions. Expand the sample for uncertain results before making latency claims. Report task completion, wrong actions, visible latency, total duration, retries, cached and fresh tokens, and actual cost when available. Review concise and accurate responses blind to variant. Treat the original single-run observations as hypotheses.
- [ ] Require zero forbidden side effects, passing deterministic cases and preserved resume behavior. Enable discovery only where end-to-end success holds and total input falls without a material wait-time regression. Disable the relevant feature on a regression, retain additive columns and inspect the failing case. Complete a native whole-diff review before rollout.
