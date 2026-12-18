# TanStack AI built-ins implementation plan

Use TanStack AI 1.15.0 where its behavior matches Crewaid's policy and lifecycle. Start from main after the compaction, reasoning and memory changes. Work in the orchestrator on NestJS 12, with the pinned adapters and @tanstack/ai-mcp 1.5.0. Keep strict TypeScript, the existing dependencies, Prisma schema, approval ledger and storage boundaries.

## Review findings

- The SDK checks unknown and unloaded calls before the execution hook. An unloaded tool can even skip the interrupt boundary. Assert the actual SDK refusal and absence of dispatch. Keep policy fail-closed for calls it sees. Reserve `DISCOVERY_TOOL_NAME` so an ordinary tool can never use its exemption.
- Search operates on every lazy definition passed into chat. Apply authorization, prep and proactive restrictions first. A fresh conversation has no listing. The SDK may rehydrate previously discovered authorized names from history. Keep pending authorized definitions available even when their search result has left history.
- MCP bindings already own classification, validation, cancellation, GitHub normalization and execution. Preserve those paths and the generic unwrap hook. Keep shared bridge decoding for old transcripts. A pending legacy wrapper must fail closed if its definition has been retired.
- Test the outgoing adapter payload. OpenAI short retention is host-sensitive, OpenRouter serializes its own field names, and automatic markers must leave the existing pre-tail breakpoints intact.
- OAuth parity is a decision gate. Run against a guarded stub, distinguish explicit refusals from unrelated transport failures and record unsupported behavior. Leave production OAuth in place.
- The step ceiling checkpoints work. A separate opt-in cap controls automatic continuations. Keep stall detection, cancellation, billing, recovery, privacy, output trimming, error normalization and retry policy intact.

## Review Focus

1. Early and same-batch lazy calls must get actionable discovery guidance without approval or execution.
2. A fresh runtime must resume a direct plugin approval once without searching again. A revoked tool must stay unavailable.
3. A background prep search must never expose or dispatch a write tool.
4. Real provider compaction must preserve the active tool set.
5. Hundreds of plugin definitions must add only search and server-level instructions to the first request.

## Global constraints

Use the installed SDK exports, including the discovery name constant. Run focused Vitest suites in apps/orchestrator with --no-file-parallelism against isolated Postgres 16, Redis and an artifact directory. Add failing regression tests before implementation, verify each task, and commit focused changes. No live model benchmark without an available key.

### Task 1: Loop backstop

- [x] Test the boundary and natural finish in loop-strategy.test.ts. Combine maxIterations(maxSteps + 2) with the current tool-call predicate in the main runner. Leave the middleware in charge of cumulative ceilings and closing.
- [x] Run loop-strategy, mod-ai05-execution, p0-capping-and-stall and wave-a-subloop-hardening.

### Task 2: Built-in discovery

- [x] Replace the custom controller with lazyToolNames, lazy definitions and search-only configuration. Keep the existing core set eager, default AGENT_DEFERRED_TOOLS to false and support pending approvals. Calculate initial overhead from eager definitions. Gate instructions on actual availability.
- [x] Allow only SDK discovery to skip vault resolution and operator policy. Test the reserved name, isolation, same-batch refusal, unknown tools, compaction, closing, approval and eager-only behavior. Remove the old implementation.
- [x] Run lazy-tools, agent-runtime-eval, agent-instructions, mod-ai05-execution, mod-ai16-chat-send and p1-tools-and-latency.

### Task 3: Direct lazy plugin tools

- [x] Bind namespaced tools once in catalogue order. Send only authorized lazy definitions to standard and delegated chat. Filter prep per tool before search. Name connected servers in instructions without listing definitions. Remove the bridge implementation.
- [x] Reuse the existing MCP stub, turn and database suites for search, real schema validation, read/write policy, restart, edits, revocation, large catalogues and failure isolation. Exercise delegated prep through the runner. Keep legacy wire fixtures where they test historical data.
- [x] Run m6-mcp-turn, mod-ai09-plugin-tools, bot-plugins, mcp-namespace, mcp-readonly, prep-policy, delegate-prep, github-git, agent-instructions, agent-runtime-eval, p1-prompt-caching, proactive-runner, stall-guard and mod-ai06-restored-plans.

### Task 4: Prompt cache routing

- [x] Set short retention and the existing bot, delegate and coding keys through chat. Remove the tail's modelOptions merge. Preserve manual Anthropic and Gemini breakpoints, custom endpoint compatibility and the ephemeral tail.
- [x] Verify serialized requests in mod-ai-01-adapters, p1-prompt-caching, wave-a-prompt-cache and openai-plan-compat. Record whether live cache share was measured.

### Task 5: MCP OAuth parity

- [x] Drive redirect, callback and refresh using guarded fetch, a stub authorization server and an in-memory store. Test the following matrix in mcp-oauth-parity.integration.test.ts.

| Case (from `mcp-oauth.test.ts` / `mcp-oauth.integration.test.ts`) | Crewaid outcome |
| --- | --- |
| resource document names a different resource | refused |
| authorization server issuer differs from the one asked | refused |
| no PKCE S256 in `code_challenge_methods_supported` | refused |
| non-https endpoint inside a trusted document | refused |
| registration returns a client secret for a public client | refused |
| registration echoes a different `redirect_uri` | refused |
| authorize URL carries PKCE, `state`, and the RFC 8707 `resource` | present |
| replayed or forged `state` on callback | refused, nothing stored |
| token response with no access token | refused |
| refresh grant rotates the refresh token | new token stored |
| refresh uses stored endpoints with no re-discovery | no metadata fetch |
| operator-configured client id/secret (`operatorClientOf`) used instead of registration | used |
| loopback / private address reached through discovery | refused by guarded fetch |

- [x] Record every row and a go only on full parity in docs/reviews/evidence/mcp-oauth-parity.md. On no-go, keep the matrix opt-in for the next SDK release. Verify Crewaid's OAuth suites too.

### Task 6: Continuation defaults

- [x] Make unset, blank and unlimited yield null, keep zero and positive caps, reject invalid values. Exercise settlement beyond four continuations, configured limits and final summaries. Update the example environment, runbook and next decision amending D-047.
- [x] Run turn-limits, wave-a-compaction-continuity, run-settlement-summary, run-settlement-retry and mod-ai05-execution.

## Outcomes

- Direct plugin approvals now resolve the native interrupt ID within the parent run, conversation and owner. A fresh runtime executed an edited write once after both saved copies of the search result were removed. Revoked definitions stayed unavailable. See [D-263](../../DECISIONS.md#d-263--search-for-plugin-tools-and-call-them-directly-2026-12-17).
- A 300-tool catalogue added no plugin definitions to the first request. Search guidance also disappears for text-only models and when all remaining tools are already available.
- Wire tests verified the OpenAI key, OpenRouter session ID, custom endpoint omission and manual breakpoints. The included provider rejected the scripted baseline with HTTP 403 before reporting usage. No before-and-after cache hit rate was measured.
- [OAuth parity](../../reviews/evidence/mcp-oauth-parity.md) was a no-go. Seven cases passed and six failed, including the forged state check. Production continues to use Crewaid's flow.
- Unset and blank continuation limits now allow long tasks to continue. Set `AGENT_MAX_CONTINUATIONS=4` to keep the previous behavior. See [D-262](../../DECISIONS.md#d-262--long-tasks-continue-unless-the-operator-sets-a-cap-2026-12-17).

## Final verification

- [x] Run pnpm lint, pnpm typecheck, pnpm test, pnpm build, node tools/guard-probes/run-probes.mjs and node scripts/check-pins.mjs. Review the whole branch and record any limitations.

All six checks passed against isolated Postgres and Redis. The orchestrator ran 371 test files (4,816 tests passed, 275 skipped) and the other 29 packages passed. The branch review found no blocking issues. The Anthropic and OpenRouter adapters add no automatic cache markers when Crewaid's manual breakpoints are present, OpenAI receives the key only on its own host, and every resume carries the parent run that the approval lookup is scoped to.

Limitations: the live cache hit rate is unmeasured, an approval still pending for the retired wrapper must be retried, and unlimited continuations by default can add provider charges until an operator sets `AGENT_MAX_CONTINUATIONS`.
