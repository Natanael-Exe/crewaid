# AI runtime Waves B and C verification

This branch sits on Wave A (`4d6bb0e`, PR #89). It covers routing, tools, memory capture, consolidation, reflection and skill repair. The plans are [Wave B](../../superpowers/plans/2026-12-14-ai-runtime-wave-b-tools-prompts-ttft.md) and [Wave C](../../superpowers/plans/2026-12-14-ai-runtime-wave-c-memory-dreaming-reflection.md). It adds three migrations: memory review scope, skill repair and proactive unmute, and the Wave C memory jobs, dreams and lessons tables. Consolidation, reflection and skill repair are off by default.

## What changed

### Routing, tools and prompts (Wave B)

- Routing and Work tool contracts are stricter, and recalled memory is limited to the bot's own audiences. Recall triggered by a message has its own path, and the Memory view lets the owner confirm candidate memories (`e7b4cd8`).
- Built-in tools outside a 16-tool core can be deferred behind `discover_tools`, and each model call can end with the person's local time. Both are opt-in, as explained under [Regressions the full suite found](#regressions-the-full-suite-found). An unknown plugin tool is refused before approval, with ranked near-name suggestions, and an evaluation harness tests routing and tool choice offline (`a467e0f`).
- A bot can repair a failed skill after a run with a wrong result, using an expected-versus-observed summary. Time to the first token, board reads and coding memory were optimised, and proactive messages honour `unmutedAt` (`375d21e`).

### Memory capture (Wave C)

- Memory work runs in its own worker group. `MemoryJob` rows hold the durable intent, with fenced leases and a paid-call marker so a paid extraction is never silently repeated. Capture reads only new messages since a per-bot watermark (`efbac00`).
- Fixes found while reviewing that capture code (`8cd3206`):
  - A capture key that failed once, or completed without advancing, blocked that bot permanently. Settled keys now re-open: failures retry with backoff up to a quarantine ceiling.
  - Short open windows wait for `AGENT_MEMORY_DISTILL_MIN_MESSAGES` or 30 quiet minutes. Before, they cost a utility call after every turn.
  - The model alone could widen a memory to group or workspace scope. Sharing now needs a user-authored source message.
  - Confirming a proposed replacement now retires and tombstones the old claim. Before, both stayed active.

### Nightly consolidation (`242ce00`)

- Set `AGENT_MEMORY_DREAM_MODE=off|shadow|review`.
- Between 02:00 and 06:00 in the owner's time zone, each memory audience that changed gets one job: a single bot, a group or the workspace.
- **Deterministic proposals:** rows that have expired, carry placeholders or secrets, are stale uncorroborated candidates, or are candidates the user stated on two separate days.
- **Model proposals:** one utility-model pass over redacted claims, looking for duplicates and contradictions. A grouping is refused if it mixes kinds, ranks a lower authority above a higher one, or reuses a row.
- **Shadow mode** records the proposals only.
- **Review mode** lists them in the bot's Memory view with Apply, Dismiss and Undo:
  - Apply requires every target to be unchanged since the proposal.
  - Undo requires the result to be untouched and nothing forgotten since.
  - A dismissed proposal stays dismissed until its targets change.
- Nothing is applied automatically.

### Reflection (`37655c2`)

- Set `AGENT_MEMORY_REFLECT_MODE=off|shadow`.
- **When it runs:** after a stall stop or after continuations are exhausted, settlement queues one job per run, separately from settlement itself.
- **What it reads:** the request's tool calls and results across its runs, redacted and clipped, plus the bot's known lessons.
- **What it answers:** one lesson, `KNOWN <n>`, or `NO_LESSON`.
- **Refusals:** an answer is refused if it names a tool the run never called, contains private detail, or only says to retry.
- **Storage:** new lessons are stored as `SHADOW`, and a recurring failure increments the known lesson's revision.
- **Limits:** lessons are never added to a prompt. A run with no failures and fewer than three calls costs nothing. Each bot gets at most six reflections in any 24 hours.

### Skill repair drafts (`a6286bb`)

- Set `SKILL_AUTO_REPAIR=true`.
- **What counts as a failure:** runs whose own script failed are now stored with `failureCategory=script_error`. Cancellations, refusals and sandbox outages go through other paths and are never counted.
- **When a repair is queued:** when the two newest settled runs of the approved version both failed in the script, or two such failures happened within one day.
- **What the repair is:** one `AUTO_REPAIR` revision whose instruction contains the redacted errors and log lines, marked as data. It goes through the existing revise job and is saved as a DRAFT.
- **Guards:** the approved version keeps running until the owner approves the draft. There is at most one automatic repair per version, none while a newer version exists, and the job drops the draft if a newer version appears before it runs.

### Regressions the full suite found (`523cfcb`)

The first full orchestrator run had 45 failures in 15 files. All of them reproduced in isolation and came from earlier commits on this branch:

- **Tool deferral (32 failures across approval, identity, steering, Telegram and chat-send suites):** deferral replaces the call's tool set. A tool the bot is authorized to use, called by name before `discover_tools` loads it, is refused as unknown. Scripted models call tools directly, and so would a real model reading instructions that name a deferred tool, at the cost of a step. `AGENT_DEFERRED_TOOLS` now defaults to `false`. Turning it back on is safe once a direct call to an authorized deferred tool is let through instead of refused.
- **Turn clock (10 failures in transcript, delivery, compaction and chain suites):** the local-time notice is a user row added after the history on every model call. The last thing the model reads is therefore the clock, not the person's message or the tool results. Suites that find the current turn from the newest user row saw none of its tool calls. `AGENT_TURN_CLOCK` is now opt-in. A design that keeps the person's message last and the cache prefix fixed would store a timestamp on each message instead.
- **Stale tests (3):** the crew-digest fixtures predate the selected `unmutedAt` column, and the behaviour eval still looked for the old `task_create` wording.

## Tests added

| Suite                                  | Covers                                                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory-worker.integration.test.ts`    | Re-open with backoff and quarantine, the difference between finished and failed keys, defer-then-flush of short windows, user-sourced sharing, and replacement retiring the old claim                                                       |
| `dream-review.integration.test.ts`     | Shadow proposals hidden and idempotent; bad model groupings refused; apply, replay and undo; foreign owner and cross-bot isolation; a newer correction blocks apply and undo; dismissals hold through the next night; the local-night window |
| `memory-reflect.integration.test.ts`   | One job per run, the daily cap, a redacted shadow lesson, KNOWN counting, refusal of unseen tools, private detail and retry-only answers, no paid call without evidence, and foreign runs                                                    |
| `skill-auto-repair.integration.test.ts` | Off by default; two failures in a row; once per version; redaction; infrastructure failures, cancellations and older flaky failures ignored; drafts never written over newer versions; the draft sits beside the approved version            |
| `skills-api.integration.test.ts`       | A script that threw carries `script_error`; a bridge refusal does not                                                                                                                                                                       |
| Settlement suites                      | A stall and an exhausted request each queue one reflection; work that is still continuing queues none                                                                                                                                       |
| `environment-schema.test.ts`           | The three new settings validate at boot; reflection rejects `review`                                                                                                                                                                        |
| Shared and desktop                     | Every new REST schema has a valid and an invalid fixture. The `MemoryChangeList` rendering and its API calls are tested                                                                                                                     |

## Validation

On a disposable PostgreSQL and Redis pair:

- Lint, typechecking and build passed.
- All 41 guard probes demonstrated their guards, and all 34 dependency pins were exact.
- `prisma migrate diff --exit-code` reported no drift.
- **Workspace suite:** see the [results](#workspace-test-results) below.
- **Formatting:** `pnpm format:check` still reports files on the base that were already unformatted. This branch formats every file the runtime waves introduced or changed (`c5080a6`), and none of the remaining warnings is in a file whose formatting it broke.

### Workspace test results

| Run                                         | Files                     | Tests                                |
| ------------------------------------------- | ------------------------- | ------------------------------------ |
| 14 packages other than the orchestrator      | all passed                | 3,863 passed, 29 skipped             |
| Orchestrator, first run (`c5080a6`)          | 15 failed, 351 passed     | 45 failed, 4,655 passed, 277 skipped |
| Orchestrator, after the fixes (`523cfcb`)    | 366 passed, 23 skipped    | 4,721 passed, 256 skipped            |

The orchestrator ran with `--no-file-parallelism` against one PostgreSQL database and one Redis instance. The skipped cases are optional provider, sandbox and Docker conformance suites. The fixes in `523cfcb` change only orchestrator code, so the other packages were not run again.

## Not done

- **Weekly per-bot scorecard (C9):** not started.
- **Lessons in prompts:** reflection lessons stay in shadow. Their quality has been measured on 12 labelled stalls, but only one real stall has produced a lesson so far.
- **Desktop indicator for automatic repairs:** the desktop does not yet mark a draft as an automatic repair. It shows as an ordinary draft version.
- **Translations:** the new Memory view strings are English only, and every locale falls back to English. `pnpm i18n:check` fails on this branch and on `main` because of seven untranslated `plugins.custom.*` keys. Run `pnpm i18n:translate`, which needs an OpenRouter key, before release.
- **Live testing:** consolidation, reflection, capture and six end-to-end weeks have run against DeepSeek V4.1 Flash; see [ai-learning-live.md](ai-learning-live.md). Skill repair has not run live, and no repair-draft approval rate exists yet.
