# AI runtime Wave A verification

The runtime changes end at `5a406b5`, based on the split-worker code at `2986224`. They require no schema migration or new dependency. The [implementation plan](../../superpowers/plans/2026-12-14-ai-runtime-wave-a-p0-fixes.md) describes the original test proposals.

## What changed

- Run budgets include delegated usage. The daily report prices specialist calls under their own model keys and counts a settled coding run once. Previously stored rows were left unchanged.
- Chat defaults to low reasoning, coding to high, and utility work to off. Explicit bot settings still take precedence. For the exact OpenRouter model `meta/muse-ember-1.1:free`, an off request uses minimal reasoning. The DeepSeek utility fixture sends none.
- Automatic work stops after four continuations by default. Approval pauses do not spend extra segments. A closing summary gets one step and cannot dispatch tools. Use `AGENT_MAX_CONTINUATIONS=unlimited` for the previous unbounded behavior. Unset that value before rolling back to the old parser.
- Compaction budgets include the system prompt and tool schemas. The seventh screenshot triggers cleanup even when the token ceiling has room. A coding task keeps its goal if summarization fails.
- A delegated task cancelled during model retry backoff reports cancellation and stops before the next attempt. Workspace mutations run in order within a turn.

## Controlled experiment

Two clean source snapshots ran the same scripted turn through the execution test harness. The first response requested the fixture tool `ping` and the second finished the turn. Both executions completed with one tool action, two model calls, and the scripted totals of 246 input and 42 output tokens. The baseline progress callback lacked a billing key. The candidate reported `openai:fake-model`. The model name identifies an in-process fixture.

For the prompt comparison, the two profiles were named Quill and Atlas. Both had role `tester` and each prompt contained its own name followed by ` test`. The UTF-8 prefix shared by the two outputs of `agentInstructions` grew from 8 bytes to 10,050 bytes. This measures prompt layout. Provider routing, cache hits, cost and user-visible latency remain unmeasured.

## Recovery checks

The local split-worker tests exercised pre-dispatch recovery, a worker killed after paid dispatch, duplicate jobs, lease takeover, and return to combined mode. The post-dispatch test checks that the failure is visible and the paid request is never automatically repeated. A separate database test failed the final ownership check after writing progress and a compaction checkpoint and verified rollback of both writes.

## Validation scope

Across the workspace, 8,518 tests passed and 285 were skipped. The first workspace command stopped before the orchestrator finished. Its other 15 packages reported 3,861 passing tests. Four isolated orchestrator groups then covered all 382 files exactly once, with 4,657 passing and 256 skipped tests. The skipped cases include optional provider, sandbox and persistence conformance tests. The cancellation regression also passed in a focused run covering 50 tests.

Lint, typechecking, build, all 41 guard probes and all 34 dependency pins passed.

Use a disposable PostgreSQL database, Redis namespace and artifact directory per test group. Run `pnpm db:deploy` and `pnpm db:seed` for each database, then build the workspace before running compiled worker tests. The memory tools suite assumes the development user already exists. The orchestrator runs serially within each group using `pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism --shard=N/4` for N from 1 through 4.

The staging VPS rejected SSH authentication. There was no deployment or paid inference in this verification. Live checks still need to compare completion quality, cache read tokens, time to the first useful response, and tool actions using the configured Muse and DeepSeek endpoints.
