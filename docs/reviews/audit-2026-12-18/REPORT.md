# Crewaid audit — final report

Repository: `/data/home/crewaid`, commit `a6ef57d` (not modified). Inputs: 300 merged findings (`_merged.md`), 55 independent verdicts (`_verified/M-*.md`), area reports A01–A42, cross-cutting reports X1–X6.

Verdicts applied: **M-198 is Refuted** and moved to the appendix. **24 High findings were downgraded to Medium** (M-001, M-007, M-015, M-028, M-033, M-035, M-037, M-041, M-045, M-071, M-072, M-126, M-127, M-133, M-134, M-137, M-167, M-168, M-206, M-246, M-255, M-281, M-291, M-294); **M-141 was downgraded from Critical to High**; **M-084 remains Low** (downgraded from a High-value replacement claim). No Critical, High or built-in-replacement finding is Unverified. Effective totals: 0 Critical, 25 High, 178 Medium, 89 Low, 7 Info (299 active findings).

## 1. Executive summary

- The hard parts of the harness are real and mostly well built: install libraries are used where they fit, ownership checks are total, lease fencing and encryption are sound, and the ordinary test suite is green (X1, X2, X5, X6).
- The largest remaining risk is the untrusted sandbox boundary: recordings, browser discovery, seat/process/skill-run bridges and the skill bridge fence all trust sandbox responses or addresses too far (M-055, M-143, M-278, M-224, M-138, M-150).
- Secrets still escape at several write points: delegated turns skip the vault, Stripe keys are not matched, typed passwords reach recording rows plaintext, and typed secrets land in skill failures and `MemoryLesson` rows (M-036, M-019, M-141, M-142, M-158, M-106).
- The next security gap is network validation: guarded fetch validates DNS and then lets the socket re-resolve (M-190), auth routes sit outside throttling and trust XFF (M-186), and several MCP/OAuth paths lose or mis-handle credentials (M-082–M-097).
- Agent quality is mainly a context-retention problem, not a model problem: delegated handoffs discard tool evidence at `maxSteps` or clip at 4,000 chars (M-281, M-283), repeated call IDs rewrite history (M-007), and compaction can be a no-op on one large result (M-282).
- Reliability failures are concentrated at boot and in failure transitions: Redis down aborts startup (M-033), a brief Postgres outage drops inter-bot deliveries (M-290), silent provider streams hang forever (M-291), transient heartbeat errors abort runs (M-292), and schedule reconciliation is one-shot (M-293).
- Product-imposed caps and silent loss are still present: coding/delegated caps (M-015, M-038, M-167), PDF truncation at page 100 (M-212), active memories disappearing from injector context (M-100), and rejected edits clearing good reads (M-008).
- Destructive scripts and tests are not safe on a populated database: `db-reset` can wipe `MIGRATION_DATABASE_URL` (M-197), `db-clean` deletes referenced screenshots (M-196), and memory suites wipe the seeded account's memories (M-294).
- Built-in replacement value is modest and bounded: replace `ioredis` health probe (M-200), `node:path` normalizer (M-062) and desktop reconnect tracker (M-243); partially adopt MCP OAuth/compatible adapter/JSON parser with wrappers (M-084, M-276, M-277); keep the rest (X1).
- Test health is green but under-guarded: 402 files / 4,899 passed / 275 skipped with no flaky repository test, but D-017's skip guard is missing, the Telegram queue suite never runs, and `pnpm pre-review` omits four CI checks (M-295–M-299, M-300).
- The implementation backlog is grouped into 38 coherent chunks in section 10, ordered security → data safety → reliability → agent correctness → product surfaces → cleanup/tests.

## 2. Top 15 issues

Ranked by effective severity × user impact × confidence.

| # | M-ID | Issue | Severity / confidence | Why it ranks | Source report IDs |
|---:|---|---|---|---|---|
| 1 | M-141 | Password typed before a click is persisted plaintext when its CDP report lands while the recording batch is draining | High (Critical→High) / Confirmed, reproduced | Credentials reach Postgres and later the model provider | A24-F01 |
| 2 | M-190 | Guarded fetch validates DNS then lets undici re-resolve, enabling DNS-rebinding SSRF | High / Confirmed | Affects all provider/MCP/OAuth fetches; reaches metadata/internal services | A31-F01 |
| 3 | M-278 | Seat, machine-process and skill-run bridge clients follow redirects and read unbounded bodies, forwarding endpoint headers | High / Confirmed, reproduced | Sandbox-controlled SSRF from orchestrator network position plus memory exhaustion | X2-F01 |
| 4 | M-224 | Skill-run bridge fence bypassed via container's own non-loopback address | High / Confirmed | A skill without the token reaches `/exec`, `/seats/control`, `/screen/key` | A36-F01 |
| 5 | M-036 | Delegated specialist turns bypass `PrivacyVault` entirely | High / Confirmed | Raw secrets/PII from tool results go to another model provider | A07-F03 |
| 6 | M-019 | PrivacyVault misses Stripe `sk_live_`/`sk_test_` and `whsec_` secrets | High / Confirmed, reproduced | Credentials sent raw to providers and logs | A04-F01 |
| 7 | M-106 | Capture `ADD_LESSON` resolves vault token from `triggerPattern` and persists raw secret | High / Confirmed | Durable plaintext secret in unsealed `MemoryLesson` row | A17-F02 |
| 8 | M-158 | Failed desktop skill commands leak full argv including typed secrets into failure detail | High / Confirmed | Passwords become skill failure text, then telemetry/DB | A27-F01 |
| 9 | M-142 | Without timely top-frame CDP reporting, X11 keystrokes store passwords plaintext | High / Confirmed | Degraded recording and iframe/shadow-DOM paths bypass redaction | A24-F02 |
| 10 | M-115 | Relayed result messages are mistaken for requests, so peer follow-up never starts a turn | High / Confirmed | Multi-bot conversations silently stall; user must repeat | A19-F01 |
| 11 | M-116 | Delivery reports success without receiver turn when admission fails; dedupe retries skip wake/side effects | High / Confirmed | Sender sees "delivered" while receiver never runs | A19-F02 |
| 12 | M-197 | `db-reset` confirms `DATABASE_URL` but Prisma resets `MIGRATION_DATABASE_URL` | High / Confirmed | Can drop a remote production database after local confirmation | A32-F02 |
| 13 | M-196 | `db-clean` deletes still-referenced recording screenshots because it reads the wrong field | High / Confirmed | Irreversible loss of live user recordings' pixels | A32-F01 |
| 14 | M-290 | Inter-bot deliveries are dropped after a ~500 ms Postgres outage, including failure notice | High / Confirmed, reproduced | Delegated work vanishes silently on a short DB blip | X5-F02 |
| 15 | M-294 | Memory integration suites wipe all saved memories of seeded account `usr_crewaid_singleton_v1` | Medium (High→Medium) / Confirmed, reproduced | Running tests against a populated dev DB destroys real memories with exit 0 | X6-F01 |

## 3. Built-in replacement table

From X1 and independent verdicts, ordered by replacement value (replace, partial/adopt, keep). "Lines removable" includes replacement wrappers where noted.

| Hand-built module | Built-in (package@version · export) | Covers / doesn't cover | Lines removable | Risk | Verdict |
|---|---|---|---|---|---|
| `health/redis-health.ts` RESP/AUTH/PING probe | `ioredis@6.0.0` · `Redis` | Covers URL/TLS/IPv6 parsing, RESP framing, timeouts, no-reconnect; does not cover boolean `/health` contract or malformed-URL false guard | ~110–130 (+ rewrite raw-wire tests) | Low–Medium (behavioral tests) | **Replace** — M-200 (A32-F05) |
| `apps/desktop/.../crewaidChat.ts` outer reconnect loop | `@tanstack/ai-client@1.6.0` · `createReconnectTracker`, `ReconnectOptions`, `StreamReconnectLimitError` | Covers jittered exponential backoff, no-progress budget/reset, `Retry-After`, abort-aware wait; not SSE read/replay or terminal classification | ~22 | Low (error type/fake-timer tests) | **Replace** — M-243 (A38-F07) |
| `agent/workspace-paths.ts` `normalizePosix` | Node `node:path` · `posix.resolve` | Covers `.`/`..`, duplicate/trailing slash, backslash as character; not NUL/empty checks or policy prefix | ~11 | Low (edge-case table) | **Replace** — M-062 (A10-F08) |
| `mcp/mcp-oauth.ts` low-level OAuth wire plumbing | `@modelcontextprotocol/client@2.3.0` · discovery/start/exchange/refresh/register/extract exports | Covers RFC discovery, PKCE, token/refresh grants, DCR, OAuth errors; not Crewaid single-use state/callback, exact resource equality, S256 enforcement, form-encoded token response, Google/GitHub extras, SSRF/timeout wrappers | ~300–450 | Medium (direct pin; security wrappers/tests) | **Partial** — M-084 (A14-F03), downgraded Low |
| `models/tanstack/text-adapter.ts` `CompatibleChatAdapter.extractReasoning` + `ReasoningChunkSchema` | `@tanstack/ai-openai@1.5.0` · `OpenAICompatibleChatAdapter`, `openaiCompatibleText` from `/compatible` | Covers custom Chat Completions config, `max_tokens`, `reasoning_content`/`reasoning`/`reasoning_text`, optional `replayReasoningAs`; not DSML wrapper, guarded fetch, binding validation | ~25–35 | Low (adapter name/wire assertions) | **Partial** — M-276 (X1-F01) |
| Two JSON-from-model-text parsers (`parseJsonAnswer`, `parsePreCheckDecision`) | `@tanstack/ai@1.15.0` · `parseJsonFromAssistantText` from `/adapter-internals` | Covers fences, last balanced object/array, braces in strings, throws on empty/invalid; not object-only wrapper, zod validation, pre-check null, prompt wording | ~30–35 | Low (internal-named subpath, exact pin) | **Partial** — M-277 (X1-F02) |
| `mcp-connection.ts` `openMcpConnection`/`listTools` | `@tanstack/ai-mcp@1.5.0` · `MCPClient.instructions`, `createMCPClient({signal, requestOptions, onClose})`, `client.tools({signal})` | Covers instructions, cancellation and request timeouts, close event; not Crewaid redaction/bounding/policy | 0 (adopts missing capability) | Low | **Adopt/Partial** — M-092, M-093 (A15-F05/F06) |
| Compaction/summarizer pipeline | `@tanstack/ai-compaction@1.1.2` · `evictOldest`, `composeStrategies`, `clearToolResults`, `summarizeOldest`, `projectCompaction` | Covers generic strategy composition/middleware; not pinned request, Findings prompt, PrivacyVault, recall hints, screenshot stubs, Prisma state, envelope, clip/timeout | 0 (~120 conditional) | Medium–High (persisted v1, cache digests) | **Keep** — M-014 (A02-F08) |
| Cache-aware Anthropic/OpenRouter + `prompt-cache.ts` | `@tanstack/ai@1.15.0` `promptCache`; adapter auto-markers | Built-in lacks rolling breakpoint, Google breakpoints, array-shape preservation, nested `tool_result` hoist, bounded retry, DSML recovery | 0 | High (cache misses/400s) | **Keep** — M-081 (A13-F07) |
| Delegated/coding runners | `defineAgent`, `SubagentBudget`, `chat({subagents})`, spawn/route | Covers typed wrappers/routing/abort/usage; lacks claim/lease/busy refusal, policy/approval ledger, persona/memory/seat assembly, coding compaction/stall/handoff, DB lifecycle | 0–20 | High (events/policy/usage/tests) | **Keep** — M-040 (A07-F07) |
| Dream/reflect judges | `@tanstack/ai` `decide`/`choice`/`score`/`boolean` evaluate activity | Covers typed decisions; not free-form schema outputs, custom chat endpoints, or chat models | 0 | N/A | **Keep** — M-110 (A17-F07) |
| MCP turn pool (`McpConnectionPool`) | `@tanstack/ai-mcp@1.5.0` · `createMCPClients` | Eager fan-out only; lacks lazy connect, failure isolation, token-keyed entries, 401 retry, status/circuit breaker, policy classification | 0 | High (one bad plugin breaks a turn) | **Keep** — M-098 (A15-F11) |
| `tool-result-projection.ts` `capToolOutput` | `@tanstack/ai` projection builders | Builders are declarative only; core does not execute them and optimize package is placeholder | 0 | N/A | **Keep** (evaluated) |
| Policy argument validator (Ajv+formats) | `@tanstack/ai` `validateJsonSchema` | Built-in treats `format` as annotation (tested), would loosen `uri`/`email` checks; no bounded field messages | ~90 only after moving format checks | Medium | **Keep** |
| `tool-history-dedupe.ts`, `tool-history-projection.ts` | `transformMessagesForReplay`, `parseToolOutput` | Built-in drops failed messages and rewrites foreign IDs, conflicting with stored-history preservation; no repeated-ID dedupe | 0 | N/A | **Keep** |
| `tool-contract.ts` `formatZodIssues`/`inlineJsonSchemaRefs` | zod 4.6.6 `z.toJSONSchema`, `z.prettifyError` | Cycles still emit `$ref`; raw plugin schemas need generic inlining; bounded single-line messages differ | 0 | N/A | **Keep** |
| Tool approval interrupt + persistence stores + SSE response | `@tanstack/ai` `defineInterrupt`, `withPersistence`, `resumeServerSentEventsResponse` | Already delegates to library; custom code is owned proposal/lease/fencing policy | 0 | N/A | **Keep** (already uses) |
| Retry loops, reasoning policy, vault, telemetry, auth/Desktop wrappers, Nest/BullMQ/Prisma/Better Auth/Electron primitives | Installed library APIs | Already use the relevant library piece; custom parts are product/security policy or accounting | 0 | N/A | **Keep** (X1 checked-and-fine list) |
| `answerInstructions` strong JSON prompt | `appendOutputSchemaInstruction` | Built-in wording is weaker ("unless you must") and pretty-printing differs; text-extractor adoption is separate | 0 | Low if changed | **Keep** |
| Test fakes (`MockLanguageModelV4` etc.) | `@tanstack/ai/testing` · `FakeTextAdapter` | Existing fake scripts provider quirks/prompt assertions; migration is test-only churn | <100 initially | Low–Medium | **Partial/Keep** (prefer for new tests) |

## 4. Security

### Critical and High findings (effective after verdicts)

No Critical remains (M-141 downgraded Critical→High). The 25 effective High findings are:

- **Untrusted sandbox / bridge:** M-055 (A10-F01 browser discovery follows redirects and forwards relay headers), M-143 (A24-F03 sandbox HTTP responses follow redirects/read without cap), M-278 (X2-F01 three more bridge clients do the same), M-224 (A36-F01 skill-run fence bypass via container non-loopback address), M-138 (A23-F02 unbounded RFB server-message buffering), M-147 (A25-F01 short bridge EXIT frame throws uncaught `RangeError` and crashes orchestrator), M-150 (X5-F05 ← A25-F04 bridge exec has no deadline/abort before upgrade).
- **Credentials, secrets and privacy:** M-141 (A24-F01 draining-batch password plaintext), M-142 (A24-F02 X11 keystrokes plaintext without top-frame CDP report), M-036 (A07-F03 delegated specialist bypasses `PrivacyVault`), M-019 (A04-F01 vault misses Stripe `sk_live_`/`sk_test_` and `whsec_`), M-106 (A17-F02 `ADD_LESSON` persists resolved secret from `triggerPattern`), M-158 (A27-F01 failed desktop command leaks argv secrets), M-186 (A30-F01 auth routes bypass `RATE_LIMIT_PER_MINUTE`; XFF spoofable), M-190 (A31-F01 DNS-rebinding SSRF in guarded fetch), M-234 (Medium, desktop `basic_text` weak backend — see gaps).
- **Destructive actions / user data:** M-196 (A32-F01 `db-clean` deletes referenced recording screenshots), M-197 (A32-F02 `db-reset` resets `MIGRATION_DATABASE_URL`), M-187 (A30-F02 memory reset leaves DreamChange/DreamRun/MemoryLesson/MemoryJob rows).
- **Inter-bot delivery integrity:** M-115 (A19-F01 result mistaken for request), M-116 (A19-F02 success without receiver turn), M-117 (A19-F03 relay suppression skips result row, requester waits forever).
- **Reliability/security exposure:** M-290 (X5-F02 inter-bot deliveries dropped after ~500 ms DB outage), M-152 (A26-F01 Instabox raw REST uses wrong auth header and omits idempotency), M-205 (A33-F01 concurrent call starts both pass one-open-call gate and reserve full allowance), M-265 (A41-F01 hang-up while call starting connects line and leaves call unreported).

Also High-relevant but downgraded to Medium by verdicts: M-001, M-007, M-015, M-028, M-033, M-035, M-037, M-041, M-045, M-071, M-072, M-126, M-127, M-133, M-134, M-137, M-167, M-168, M-206, M-246, M-255, M-281, M-291, M-294 (reasons in each `_verified/M-*.md`).

### Threat-model gaps from X2

- **X2-F01 / M-278 (High):** seat, machine-process and skill-run bridge clients follow sandbox redirects and read unbounded responses; endpoint headers (`x-provider-token`) survive cross-origin redirect and 307/308 forwards the skill POST body. Fix with one shared untrusted-sandbox fetch helper (manual redirect refusal, byte cap, endpoint-scoped headers) across `SeatService.bridge`, `MachineProcessService.bridge`, `SkillRunService.runOnBridge`, agent-browser discovery (M-055) and recording fetch sites (M-143).
- **X2-F02 / M-279 (Medium):** untrusted page/tool text can be persisted as auto-active highest-authority memory because `remember` is `effect: draft` and AUTO allows it, writing `source: TOLD`, `status: ACTIVE`; D-261 extractor citations can also cite non-user content. Fix by deriving provenance from user-authored messages/taint, requiring confirmation or CANDIDATE state for model-written or tainted memory, and verifying D-261 citations.
- **Cross-boundary chains (composed, no new root cause):**
  - C1: M-036 + M-019 + M-020 + M-011 → credentials/PII reach provider even with vault on on delegated turns. Fix M-036 first, then M-019/M-020.
  - C2: M-158 + M-106 + M-141/M-142 + M-144 + M-199 → secrets become durable plaintext at rest across recordings, lessons, logs. Fix write-time screening/redaction and retention.
  - C3: M-224 + M-143/M-055/M-278 + M-190 + M-194 + M-138 + M-147 → sandbox-originated SSRF/exhaustion/crash. Fix shared fetch helper and address pinning.
  - C4: M-186 + M-234 + M-242 + M-187/M-188 → account-takeover preconditions and incomplete erasure. Fix throttling/IP trust first, then desktop weak-backend/plaintext draft handling and erasure completeness.
  - C5: M-279 + M-074 + M-172 + M-111 → injected content promoted to standing memory/trusted framing and reused shared login. Keep untrusted output framed; never treat model-written memory as user-authored.
  - C6: M-190 + M-085 + M-089 + M-091 + M-176 → hostile MCP/OAuth server reaches internal services, leaks token in status, drives GitHub mutations outside safeguards. Requires installed server, but fix at MCP layer (section 10 chunk 24).
- **Other X2-verified gaps owned by area findings:** A37-F04/M-234 (Linux `basic_text` accepted as encryption), A37-F01/M-231 and A37-F02/M-232 (deep-link callback/fetch timeout), A38-F06/M-242 (sessionStorage drafts survive sign-out), A31-F02/M-191 (nested-write guard skipped for Message/RunEvent), A31-F05/M-194 (IPv6 non-public ranges), A31-F04/M-193 (keyring error echoes config), A32-F04/M-199 (log-redaction suffix leak), A24-F01/F02/M-141/M-142, A10-F05/M-059 (lexical path guard), A22-F02/M-134 (silent empty re-provision), A15-F02/M-089, A15-F07/M-094, A28-F10/M-176, A14-F04/M-085.
- **Checked and fine (X2):** Electron main/renderer isolation, `guardedIpc` sender/main-frame fence, https-only `openExternal`, CSP + sanitized Streamdown, permission allowlist, Better Auth sessions/PKCE/sign-in page escaping, WS pre-upgrade auth/control revalidation, ownership finder map/404 behavior, screen tickets, bridge Origin refusal and D-252 token scope (apart from M-224 loopback bug), container capability drop/no host secrets, AES-GCM AAD credentials, Telegram sender binding/webhook HMAC/rate limits, webhook framing neutralization, peer directory/group SQL scoping, chain budgets. Open questions: model-authored `remember` approval vs provenance; refusing non-loopback HTTP `BETTER_AUTH_URL`; treating Linux `basic_text` as unavailable.

## 5. Agent quality

The six symptoms, with concrete causes and ranked fixes (X3 plus A02/A03/A07/A08/A09/A20/A35).

### Slow

**Causes:** redundant per-step DB round trips before first token (`M-006`: `assertLive` + `drainSteeredMessages` plus carried-step save); compaction summary runs synchronously on hot path with raw adapter and no pre-output retry (`M-013`, measured as 2 blocking utility calls in a 7-call trace, X3); ~12.4k-char shared prefix on every call repeating workspace/file prose (`M-044`), plus 64 tools / 51,070 bytes when eager (`M-054`) and unconditional tool playbook on tool-less turns (`M-043`); summary input sized for 1M model (`M-012`); single oversized recent tool result defeats compaction so later summaries repeat (`M-282`); desktop transcript re-stringifies every message per streaming snapshot (`M-239`) and `TranscriptRow` memoization is defeated by full `peers` array (`M-253`); `readResumedDefinitionNames` and other sequential pre-assembly phases (X3 trace; A08 handoff).

**Ranked fixes:** (1) M-013/M-012 background/precomputed summary with retry and correct utility-window sizing; (2) M-282/M-014 compaction guaranteed bound + fix single-result no-op; (3) M-006 reduce per-step fence/query round trips and cache projection/redaction per message hash (A01 handoff); (4) M-043/M-044/M-054 trim duplicate static prompt prose and evaluate built-in deferral default; (5) M-239/M-253 renderer projection/memo fixes; (6) measure `turn.timings` summary/compaction latency (M-280).

### Forgets mid-task

**Causes:** cross-run repeated tool-call IDs fold earlier observation and rewrite history order (`M-007`); rejected/failed edits clear earlier reads (`M-008`); persisted compaction checkpoints drop thinking, message metadata and replay metadata (`M-009`); `estimateTokens` ignores replayed thinking so compaction fires late (`M-010`); summarizer 12k clip drops old attachment/PDF content not covered by recall (`M-011`); sub-loop compaction clears tool output with no recall path (`M-037`); maxSteps delegated handoff returns only last narration (`M-281`) and completed handoffs clip at 4k with no pointer (`M-283`); memory injection prefetch drops TOLD facts before ranking (`M-105`); 40 candidates crowd active memories out of extractor context (`M-100`); transcript mapper drops `blockOrder`/`midConversationChange` (`M-025`); unanswered-call repair skips later run on reused call ID (`M-024`); session summary usage/accounting invisible (`M-280`).

**Ranked fixes:** (1) M-281 closing tool-free handoff/structured partial result + M-283 full artifact pointer; (2) M-007 key dedupe by run/call identity preserving observations; (3) M-009/M-010/M-011 compaction checkpoint and estimator/clip fixes; (4) M-282 oversized-result recall stub; (5) M-037/M-008 sub-loop recall and success classification; (6) M-100/M-105 memory ranking/prefetch; (7) M-025/M-024 transcript/replay integrity.

### Doesn't feel smart

**Causes:** all the context-loss findings above (M-007, M-008, M-009, M-011, M-037, M-281, M-283) remove facts the model needs; compaction no-op keeps huge tool results and triggers repeated summaries (M-282); prompt tells the model to use nonexistent `board_write` (`M-047`); tool descriptions claim "always ask" when FULL/allow bypass (`M-053`); palette `/tool` mention support is dead (`M-046`); 17 built-ins lack vocabulary entries (`M-052`) and fallback truncates at `e.g.`/`i.e.` (`M-051`); public-speech allowlist leaks XML markup/doesn't abort (`M-045`); tool-less turns get tool playbook (`M-043`); DSML parser silently drops malformed parameter blocks (`M-077`); PDF extraction drops pages past 100 and caches gap as complete (`M-212`); `isHiddenOperatorMessage` hides genuine user messages (`M-218`); `toolResultFailed` misses current code_task error shape (`M-219`); stall guard blocks legitimate recurring observations (`M-016`); 500/501 provider errors not retried (`M-076`); memory dream authority disagrees with D-074 (`M-108`).

**Ranked fixes:** (1) M-281/M-283/M-009/M-011/M-037 restore lost context; (2) M-282 compaction bound; (3) M-047/M-053/M-043/M-045 prompt/speech truthfulness; (4) M-046/M-051/M-052 tool palette/vocabulary; (5) M-212/M-218/M-219/M-077 boundary parsing; (6) M-016/M-076 retry/stall behavior; (7) M-108 authority consistency.

### Has to be told twice

**Causes:** delegated maxSteps evidence loss (`M-281`) and 4k truncation (`M-283`); peer relay result mistaken for request (`M-115`); delivery claims success without receiver turn (`M-116`); relay suppression skips result row and requester wait never clears (`M-117`); duplicate final answer relayed per owed request (`M-112`); pending-request hold process-memory only (`M-114`); approval resume retries refused (`M-031`) and scheduled-skill approval wait in-memory (`M-021`); scheduled-skill approvals rejected wrong-route (`M-041`); settlement swallows handoff failure and never retries (`M-070`); settlement/whole-run retry in-memory only (`M-071`); stop during continuation lost (`M-072`); routine prompt firing not idempotent (`M-126`); failed proactive turn retries digest and stages (`M-127`); routine PATCH rollback incomplete (`M-129`); proactive check-in not postponed by main reply (`M-128`).

**Ranked fixes:** (1) M-115/M-116/M-117/M-118 relay correctness and idempotency; (2) M-281/M-283 handoff preservation; (3) M-070/M-071/M-072 durable settlement/continuation; (4) M-021/M-031/M-041 approval lifecycle; (5) M-126/M-127/M-128/M-129/M-130/M-131/M-132 routine/proactive; (6) M-112/M-114 message dedupe/persistence.

### Not creative

**Causes:** no single "creativity" defect; the concrete causes are restricted/incorrect tool instructions and palette (M-046, M-047, M-052, M-053), unconditional tool playbook and duplicated static prose (M-043, M-044), stall guard stopping legitimate recurring observations (M-016), leaked XML in public speech (M-045), and lost historical detail from compaction/transports (M-007, M-009, M-011, M-037, M-281, M-283) that leaves less material to combine. PDF truncation (M-212) limits inputs.

**Ranked fixes:** same ordering as "Doesn't feel smart": (1) context-loss fixes M-281/M-283/M-009/M-011/M-037/M-282; (2) tool/prompt truth and palette M-043/M-044/M-045/M-046/M-047/M-052/M-053; (3) M-016/M-212/M-077 parsing and stall behavior.

### Not fun to talk to

**Causes:** leaked XML markup in public speech (M-045); nonexistent `board_write` instruction (M-047); chain notice names env variables contrary to D-254 copy rule (M-113); capability-mismatch refusal bypasses account language/translation (M-080); internal workspace path labels hard-coded English (M-273); truncated tool summaries at `e.g.` (M-051); hidden genuine user messages (M-218); slow pre-token/summary latency (M-006, M-013, M-044); provider 500 reported as generic failure instead of retry (M-076); assistant replies exposed XML/markup after stream (M-217).

**Ranked fixes:** (1) M-045/M-217/M-047 speech and prompt correctness; (2) M-080/M-113/M-273 translation/copy truthfulness; (3) M-006/M-013/M-044 latency and prompt overhead; (4) M-051/M-218 display/speech filtering; (5) M-076 error copy/retry.

## 6. Owner-principle violations

### Product-imposed caps

- `code_task` enforces 15-minute and 60-step caps (M-015; verified Medium) — the product decides when coding work stops rather than letting the owner/context decide.
- Delegated specialists are hard-capped at 8/20 steps and 120 seconds (M-038).
- `AGENT_CODING_MAX_MS=0` is documented as unlimited but sends an invalid dispatch frame and leaves the task stuck forever (M-167; verified Medium).
- Wrap-up notice never fires for a 4-step budget, so proactive delivery cannot honor the budget (M-018).
- Work/routine screens give no live time/spend or stop control for unlimited-continuation runs (M-269); this is an operator-control gap around long work.

### Information loss

- Repeated tool-call IDs fold and reorder history, losing an earlier observation (M-007; verified Medium).
- A failed/denied/invalid edit clears a good earlier read (M-008).
- Persisted compaction checkpoints drop thinking, metadata and replay metadata (M-009).
- `estimateTokens` ignores thinking blocks, so compaction triggers late and overflow is fatal (M-010).
- The summarizer's 12k clip drops old attachment/PDF content not covered by recall (M-011).
- A single oversized recent tool result defeats compaction (trigger fires, before == after) (M-282).
- Both sub-loops' compaction clears tool output with no usable recall path (M-037; verified Medium).
- Delegated maxSteps handoff discards all tool evidence, returning only last narration (M-281; verified Medium).
- Completed delegated handoffs are truncated at 4,000 characters with no recoverable pointer (M-283).
- PDF extraction drops everything past page 100 and caches the gap as complete (M-212).
- Injection prefetch drops TOLD facts before ranking (M-105); with 40 candidates active memories disappear from extractor context (M-100).
- Transcript mapper drops `blockOrder` and `midConversationChange` (M-025).
- Discard retains raw trace rows and screenshot crops forever; crops escape quota/retention (M-144) — also retention failure.
- Retention never deletes events of terminal runs whose log close failed/was unmarked (M-032).
- Process-exit wakeup leaves untrusted command raw in trusted framing (M-074) — trust/loss boundary.

### Misplaced user data

- Memory integration suites delete every `Memory` (and in one suite `MemoryTombstone`) row for the seeded developer account (`usr_crewaid_singleton_v1`) on every run (M-294; verified Medium).
- `db-clean` deletes recording screenshots still referenced by live `RecordingEvent` rows (M-196).
- `db-reset` confirms only `DATABASE_URL` while Prisma resets `MIGRATION_DATABASE_URL` (M-197).
- Memory reset leaves `DreamChange` snapshots, `DreamRun`, `MemoryLesson` and `MemoryJob` rows behind (M-187); account deletion misses case-variant magic-link rows (M-188).
- Typed passwords land plaintext in recording rows on draining batches and degraded/X11 paths (M-141, M-142); typed secrets land in skill failure text (M-158); resolved secrets land in unsealed `MemoryLesson` rows (M-106).
- Queued message drafts persist in unscoped plaintext `sessionStorage` and survive sign-out (M-242).
- Untrusted page/tool text is persisted as active `TOLD` standing memory (M-279).
- Background prep can reuse a bot's already-selected shared login (M-111).
- Deprecated DigitalOcean/Cloudflare providers still built/imported/tested/shipped (M-155).

## 7. Dead code and simplifications

From X4 plus area dead-code findings.

- **Configuration contract drift:** `turbo.json` `globalEnv` omits 16 orchestrator variables (M-285); `PHOTON_KEY` and `NEXT_PUBLIC_BETTER_AUTH_URL` are dead documented config (M-202); `SANDBOX_HEALTH_INTERVAL_MS` bypasses boot validation (M-286); `AGENT_HISTORY_MESSAGES`/`AGENT_HISTORY_CHARS` documented/read but nothing calls/validates them (M-017); `MEMORY_JOB_LEASE_SECONDS` dead while SQL hard-codes `interval '30 seconds'` (M-288).
- **Dead desktop helpers:** `listApprovals`, `readTemplate`, `deleteTaskSeries`, `parseRunTrigger` have no callers (M-287); dead exports/stale comments in desktop main (M-236); dead `canSendWithAttachments` helper (M-254); unused `PlannedPane`/settings scaffold and copy (M-264); 18 dead English i18n keys translated into every locale (M-274); `ThreadStore` stale tracking wired but never read (M-244).
- **Dead production paths kept only for tests:** `decideAutoReview` matcher and `normalizePolicyDestinations` (M-022); file-backed board implementation `shared-document` retained only for tests (M-067); `AttachmentsService.forModel` duplicate (M-214); retired-path test suites `auto-review.test.ts`/`board-tools.test.ts`/`model-attachments.test.ts` exercise these (M-299).
- **Other dead exports:** `publicEventWriter` reasoning translation unreachable (M-005); `/tool` mention support server code dead (M-046); unused MCP exports (M-097); shared exports with no consumers (M-223); `BoardStoreService.restore()` unused and rewrites disk only (M-065); dead shared helpers/WS constants (part of M-288).
- **Dependencies and guards:** unused direct `zod` dependencies in `@crewaid/acp-core` and `@crewaid/connector-cli` (M-289); `check-pins.mjs` doesn't enforce exact pins for non-`^`/`~` ranges (M-203); IPC guard probe only proves direct `ipcMain.handle` shape (M-204).
- **Built-in simplifications:** replace health Redis probe (M-200), desktop reconnect loop (M-243), `normalizePosix` (M-062); partial MCP OAuth/compatible adapter/JSON parsers (M-084, M-276, M-277). See section 3 for line counts.
- **Other cleanups:** `BoardStoreService.restore()` dead; event bus keeps owners forever/unbounded bot frames while owner read pending (M-068); template catalog parses all 36 localized catalogs at module load pinning ~39 MB heap (M-215); `@crewaid/brand` publishes nonexistent `masters/` (M-228).

## 8. Reliability matrix

From X5 and the reliability-related area findings.

| Failure / boundary | Current behavior | Finding | Effective severity | Status |
|---|---|---|---|---|
| Redis unavailable at orchestrator boot | `RunEventWakeupsService`/`TelegramQueueService` reject; `bootstrap` process exits instead of degraded serving | M-033 (X5-F01 ← A06-F06) | Medium | Gap |
| Postgres down ~2 s during inter-bot delivery | 3 attempts at fixed 250 ms (~500 ms total), job removed, inline failure notice also fails; delivery lost | M-290 (X5-F02) | High | Gap |
| Provider returns HTTP 500/501 | Normalizes to `UNKNOWN`; both retry layers treat as non-retryable | M-076 (X5-F03 ← A13-F02) | Medium | Gap |
| Provider starts stream then goes silent | No inactivity deadline; run stays `running`, bot `THINKING` until Stop/restart | M-291 (X5-F04) | Medium | Gap |
| Sandbox bridge accepts TCP but never answers upgrade | No upgrade/exec deadline; abort signal only attached after spawn resolves | M-150 (X5-F05 ← A25-F04) | High | Gap |
| One transient heartbeat renewal DB error | `renew()` rejection calls `lost()` immediately, aborting live run though lease still valid ~20 s | M-292 (X5-F06) | Medium | Gap |
| Redis unavailable/flushed at boot or replaced | One-shot swallowed boot reconcile; routines/tasks/proactive/reaper stay unscheduled until restart; proactive/reaper local timers disabled | M-293 (X5-F07) | Medium | Gap |
| Short bridge EXIT frame | Uncaught `RangeError` crashes orchestrator | M-147 (A25-F01) | High | Gap |
| Oversized RFB server message | Unbounded buffering allows sandbox-side memory exhaustion | M-138 (A23-F02) | High | Gap |
| Worker drain / late claim | Move-to-wait, pause/drain/graceful close, follow-on propagation sound | — | — | Checked fine |
| Worker health | Atomic temp rename, synchronous draining flag, stale/future/draining rejection sound (external platform restart question open) | — | — | Checked fine |
| Run lease / recovery | Postgres clock, epoch fence, only expired leased rows recover; only transient renew error gap | M-292 | — | Mostly fine |
| Queue producer/bus readiness | Offline queue disabled, bounded connects/waits, typed readiness errors, credential-safe listeners | — | — | Checked fine |
| Schedule/firing recovery | `TaskStartService`/`MemoryJobReconciler`/`SkillJobReconciler` periodic; task-series exponential retries + unique dedupe; routine overlap guard sound; routine prompt firing not idempotent (M-126) | M-126, M-127 | Medium | Mixed |
| Sandbox services | CAS/health idle/reconciliation/workspace provisioning sound apart from M-133/M-134/M-135/M-136; seat/process bridge redirect gap in M-278 | M-133–M-136, M-278 | — | Mixed |
| Crash recovery | Approved/auto-allowed mid-dispatch process deaths reclaimed without replay; settlement crash durability gap M-071/M-070 | M-070, M-071 | Medium | Mixed |
| Provider error retry classification | 429/502/503/529 retry; 500/501/505 miss; connection-refused misclassified `CONTENT_REFUSED` (M-075); 400 DSML drops (M-077) | M-075–M-077 | Medium | Gap |
| Boot/runtime schedule ownership | No periodic reconciliation in every replica; open question owner | M-293 | Medium | Open question |

## 9. Test gaps and suite health

- **Destructive memory suites wipe saved data (M-294, X6-F01, verified Medium):** `memory-eval`, `memory-distill` and `memory.service` integration suites delete all `Memory` rows (and tombstones) for `usr_crewaid_singleton_v1`; reproduced with a sentinel memory deleted while exiting 0. Fix per-run user/ids like `memory-tools.integration.test.ts`.
- **D-017 skip guard not implemented (M-295, X6-F02):** full run exits 0 with 275 pending out of 5,174 tests (201 conformance exclusions, 37 Docker, 30 live/parity, 7 Telegram); no reporter/gate/allowlist. Add failing reporter/JSON parse plus annotate/allowlist.
- **Telegram durable-queue suite never runs (M-296, X6-F03):** `TELEGRAM_TEST_REDIS_URL` is set nowhere in CI/pre-review; 7 tests skipped in CI, 7/7 pass in 2.8 s when supplied. Set in CI and pre-review; add two-update ordering case for A29-F01/M-178.
- **`pnpm pre-review` not CI-equivalent (M-297, X6-F04):** omits Cloudflare release test, `db-reset.test.mjs`, `prisma migrate diff --exit-code` shadow DB drift guard, `db:seed` idempotency; does not require `REDIS_URL`/`ARTIFACT_DIR`, so 39 Redis files skip branches. Share one step manifest and add parity test.
- **CC-37 eval rewrites tracked evidence (M-298, X6-F05):** every run modifies `docs/reviews/evidence/cc-37/report.{txt,json}` with timestamp/tie-order changes. Default output to `ARTIFACT_DIR`; gate explicit updates; deterministic ordering.
- **Retired implementations still tested (M-299, X6-F06):** `auto-review.test.ts` (693 lines/38 tests) calls dead `decideAutoReview`; `board-tools.test.ts` exercises file-backed fallback; `model-attachments.test.ts` tests `forModel`. Migrate/delete with M-022/M-067/M-214.
- **Repo test health (M-300, X6-F07 Info):** 402 files, 4,899 passed, 275 skipped, 0 failed across two identical runs; no repository flakiness observed. Wall time 613 s/581 s; ~53% between-file startup. Consider parallel unit project while keeping DB/Redis suites serial.
- **Other gaps:** `PortTunnels` relay/backpressure/close untested (M-151); PDF worker abort test aborts before worker starts (M-216); baseline eval computes metrics but never asserts them, no continuity/compaction/recall fixture (M-284); D-017/D-42 i18n completeness test skipped (M-275); `API_ROUTES` no parity test (M-222); `check-pins`/IPC guard gaps (M-203, M-204); M4-QA-03 emission oracle stale (M-166); capacity benchmark always fails (M-227); desktop i18n 15 passed/1 skipped.
- **Checked and fine (X6):** setup files neutralize background work; ownership/route/Prisma allowlist guards real with negative fixtures; `vi.mock` confined to external seams; `behavior-eval` scripted subject intentional; `pre-review-gate.test.mjs` 19 pass; `memory-tools` per-run isolation is the model pattern.
- **Open questions:** nightly workflow for 37 Docker/E2E-gated tests; pre-review parity/REDIS_URL requirement; explicit evidence-update command; per-run memory fixture users.

## 10. Backlog in plan-sized chunks

Each chunk is one coherent change (1–6 tasks). Sizes: S ≤ 1 engineer-day, M ~2–4 days, L > 4 days. Dependencies refer to chunk numbers. Open questions marked **Owner?**

| # | Chunk | M-IDs resolved | Size | Depends on | Suggested order |
|---:|---|---|---|---|---|
| 1 | One untrusted-sandbox HTTP fetch helper (manual redirect refusal, byte cap, endpoint-scoped headers) used by browser discovery, recordings and bridge clients | M-055, M-143, M-278 | M | — | 1 |
| 2 | Bridge hardening: upgrade/exec deadlines + abort signal threading, short EXIT frame validation, skill-run fence using peer/identity not loopback-only, `present_visual` timeout/cancel, fs abortSignals, health error classification | M-060, M-147, M-148, M-149, M-150, M-224 | M | 1 | 2 |
| 3 | Vault/secret coverage: Stripe keys/webhook secrets, provider-visible thinking content, delegated-runner vault, lesson `triggerPattern` resolution, skill argv redaction, keyring/log/error leaks | M-019, M-020, M-036, M-106, M-158, M-193, M-199 | M | — | 3 |
| 4 | Recording secret capture and retention: in-flight batch password rewrite, degraded/X11 password handling, discard retention/crop quota | M-141, M-142, M-144 | M | 3 | 4 |
| 5 | Auth/SSRF/desktop credential security: trusted-proxy/auth throttling, DNS-pinned guarded fetch, IPv6 ranges, WS control frame budget, desktop weak safeStorage, draft storage | M-186, M-189, M-190, M-194, M-234, M-242 | M | — | 5 |
| 6 | Account erasure and destructive tooling: reset/delete completeness, `db-clean` reference field, `db-reset` target guard, retention close-failure | M-032, M-187, M-188, M-196, M-197 | M | — | 6 |
| 7 | Boot and delivery resilience: Redis boot degraded mode, inter-bot exponential/durable retry, heartbeat transient tolerance, periodic schedule reconciliation | M-033, M-290, M-292, M-293 | M | — | 8 |
| 8 | Provider failure handling: retryable 5xx classification, stream inactivity deadline, connection-refused/DSML classification, stall guard recurrence | M-016, M-075, M-076, M-291 | M | — | 9 |
| 9 | Computer seats and machine processes: close seat on bot delete, legacy workspace re-provision safety, `process_output` watch settlement, boot recovery on unhealthy/starting | M-133, M-134, M-135, M-136 | M | — | 12 |
| 10 | Screen streaming/RFB: bounded RFB buffering, failed late-join upstream preservation, display replacement epoch, renewal ordering, CDP attach scheme/port, page trace-binding forgery | M-137, M-138, M-139, M-140, M-145, M-146 | M | 1 | 13 |
| 11 | Run lifecycle/terminal events: pre-model budget abort terminal/step count, lifecycle tool-call fence ordering, failed releaseForApproval semantics, live reader terminal race, interrupt failure marking, resume acceptance proof, database-clock timestamps, pre-output error accounting | M-001, M-002, M-003, M-004, M-028, M-029, M-030, M-031, M-034, M-206 | M | — | 10 |
| 12 | Settlement/continuation/approvals: durable settlement/retry, continuation stop propagation, manual continue fencing, raw command wakeup framing, sticky scheduled-skill approvals and route validation | M-021, M-041, M-070, M-071, M-072, M-073, M-074 | M | 11 | 14 |
| 13 | Transcript/checkpoint integrity: dedupe by run/call identity, unanswered-call reuse, transcript field retention/fallback, partial-save log level, unmatched-row mapper, nested-write sealing for Message/RunEvent, commit refusal state | M-007, M-023, M-024, M-025, M-026, M-027, M-191 | M | 11 | 15 |
| 14 | Compaction/summary: success classification, checkpoint metadata preservation, token estimation overflow retry, attachment clip, utility-window sizing, background/retry summary, sub-loop recall path, summary usage accounting, single oversized-result bound | M-008, M-009, M-010, M-011, M-012, M-013, M-037, M-280, M-282 | L | 13 | 16 |
| 15 | Delegated/coding runners: saves/continuations and cap policy (owner question M-015/M-038), `AGENT_CODING_MAX_MS=0` validity, sub-loop telemetry, maxSteps closing handoff, 4k truncation artifact pointer | M-015, M-035, M-038, M-039, M-167, M-281, M-283 | L | 14 | 17 |
| 16 | Prompt assembly and tool surface: pre-token round trips, conditional tool playbook, deduplicated prefix, speech allowlist/guard, `board_write` prompt truth, vocabulary/truncation, tool descriptions honesty, paired markup guard, hidden user message, failed-result shape, native-tool recall contract | M-006, M-043, M-044, M-045, M-047, M-051, M-052, M-053, M-217, M-218, M-219, M-221 | M | — | 18 |
| 17 | Tool registry/mutation scheduling: `/tool` mentions or delete, `run_skill` mutation queue, per-tool build failure isolation, context-aware `/tools`, dead policy/board/attachment paths and `attach_file` MIME | M-022, M-046, M-048, M-049, M-050, M-069 | S | 16 | 19 |
| 18 | Memory pipeline/provenance: stale supersede, candidate crowding, interval/job scheduling, capture debounce/sweep, ranking prefetch, promote conflict, dream authority/clip/window, background prep login reuse, untrusted remember provenance/taint | M-099, M-100, M-101, M-102, M-103, M-104, M-105, M-107, M-108, M-109, M-111, M-279 | L | 13 | 20 |
| 19 | Inter-bot relay and delivery: result-vs-request classification, admission success reporting, suppression/result row, idempotency gate order, duplicate final answer, env-name copy, process-memory pending hold | M-112, M-113, M-114, M-115, M-116, M-117, M-118 | L | 7 | 21 |
| 20 | Proactive/routines: wrap-up notice budget, idempotent firing, failed-delivery due state, main-reply postponement, PATCH rollback, initiative closeout, cooldown race, digest query bound | M-018, M-126, M-127, M-128, M-129, M-130, M-131, M-132 | M | — | 22 |
| 21 | Work/tasks/deliverables: parent move cascades, bad schedule rollback, pending trigger cancellation, filing conflict validation, cursor restart, series goal history, closed-task delete events, rank growth | M-119, M-120, M-121, M-122, M-123, M-124, M-125, M-220 | M | — | 23 |
| 22 | Model adapters and capability copy: DSML malformed drops, ElevenLabs logger, included-model provisioning, language/translation on refusal, rotation entry point, duplicate model conflict | M-077, M-078, M-079, M-080, M-192, M-195 | M | — | 24 |
| 23 | Built-in replacements: ioredis health probe, `node:path` normalizer, desktop reconnect tracker, compatible adapter reasoning, shared JSON parser | M-062, M-200, M-243, M-276, M-277 | S | — | 36 |
| 24 | MCP OAuth/connections/pool: scope/refresh persistence, metadata/body limits, credential errors/status, structured content, error text token leak, server status on direct dispatch, instructions/signal adoption, stale pool/connection liveness, superseded flow, strike reset, dead exports | M-082, M-083, M-084, M-085, M-086, M-087, M-088, M-089, M-090, M-091, M-092, M-093, M-094, M-095, M-096, M-097 | L | 5 | 25 |
| 25 | Skills: revision conflict, validator/default-export, prompt contradictions, save_skill naming, navigation abort, validator generator, telemetry, oracle | M-159, M-160, M-161, M-162, M-163, M-164, M-165, M-166 | M | — | 26 |
| 26 | Connectors/ACP/local harness: reconnect loop, resume busy state, task result schema caps, WS upgrade retry, ANSI/path control chars, stderr/code redaction, Windows paths, GitHub MCP safeguards, superseded CLI | M-168, M-169, M-170, M-171, M-172, M-173, M-174, M-175, M-176, M-177 | M | 3 | 27 |
| 27 | Hosted providers and infra: Instabox REST auth/idempotency and readiness/upgrade cleanup, deprecated provider decision, env helpers, health tunnel errors, selfhost root/privileges, init compose guard, health-wait timeout, image bloat, benchmark target | M-152, M-153, M-154, M-155, M-156, M-157, M-225, M-226, M-227, M-228, M-229, M-230 | L | — | 28 |
| 28 | Telegram/voice/email/webhooks: retry ordering, non-JSON webhook body, webhook replay idempotency, partial speech meter, TTS chunk consumer, email newline, whitespace validation, timezone scan | M-178, M-179, M-180, M-181, M-182, M-183, M-184, M-185 | M | — | 29 |
| 29 | Cloud billing/metering: concurrent call-start gate, unknown price entitlement, reservation schema/output limits, dead billing forwarding methods | M-205, M-207, M-208, M-209 | M | 11 | 30 |
| 30 | Attachments/files/shared contracts: reaper ordering and failing candidate, PDF 100-page drop, onboarding lock, template catalog memory, `API_ROUTES` completeness | M-210, M-211, M-212, M-213, M-215, M-222 | M | — | 31 |
| 31 | Desktop auth/transport: macOS deep-link ready order, sign-in timeout, login-shell blocking, sign-out token cleanup, reconnect roster resync, WS subpath, snapshot re-stringify, socket leak, protocol errors, dead `ThreadStore`, polling cancel | M-231, M-232, M-233, M-235, M-237, M-238, M-239, M-240, M-241, M-244, M-245 | L | 5 | 32 |
| 32 | Desktop screens/settings/components: markdown nesting, approval args, copy failure, needs-you token, forced-colors/blur, SVG accessibility, peers memo, sign-in busy fallback, provider endpoint state, connection actions, test race, token save, local-harness partial failure, key validation, plugin resume, command quoting | M-246, M-247, M-248, M-249, M-250, M-251, M-252, M-253, M-255, M-256, M-257, M-258, M-259, M-260, M-261, M-262, M-263 | L | — | 33 |
| 33 | Desktop voice/tasks/UI state: hang-up race, recorder leak, task dialog draft, add&start duplicate, unlimited-run controls, Run Now race, stale alert, Load-more race | M-265, M-266, M-267, M-268, M-269, M-270, M-271, M-272 | M | — | 34 |
| 34 | Translation/copy: workspace path labels, dead English keys | M-273, M-274 | M | 32 | 35 |
| 35 | Config/dead code: turbo globalEnv + validation, dead env/docs, unused zod deps, dead exports/components/scaffolds, `LOG_LEVEL` validation, `MEMORY_JOB_LEASE_SECONDS` interpolation | M-005, M-017, M-067, M-202, M-201, M-214, M-223, M-236, M-254, M-264, M-285, M-286, M-287, M-288, M-289 | S | — | 37 |
| 36 | Test suite health and coverage: per-run memory users, skip guard/allowlist, Telegram Redis wiring, CI-equivalent pre-review, CC-37 artifact output, retire dead-path suites, PortTunnels/PDF/API route/pin/IPC guard tests, baseline metric assertions | M-151, M-203, M-204, M-216, M-275, M-284, M-294, M-295, M-296, M-297, M-298, M-299, M-300 | L | 17,35 | 38 |
| 37 | Sandbox/computer tool correctness: `release()` vs in-flight `ensure()`, read-after failure reporting, ffmpeg start/stop truth, symlink path guards, shell startup guard | M-042, M-056, M-057, M-058, M-059, M-061 | M | 2 | 11 |
| 38 | Board/events/artifact process state: board serialization across replicas, save_skill cold boot, restore dead write, post-commit projection failure, event bus owner/frame bounds | M-063, M-064, M-065, M-066, M-068 | M | 17 | 7 |

**Info-only / no implementation task:** M-014 (compaction built-in partial overlap — see section 3), M-040 (agents built-in partial), M-054 (64 tools/51KB measurement), M-081 (promptCache keep), M-098 (MCP eager fan-out keep), M-110 (evaluate activity keep). **Refuted:** M-198.

## 11. Checked and fine

Merged from all reports (A01–A42, X1–X6).

- **Execution middleware/instrumentation (A01, A03):** `chat()` options match installed `@tanstack/ai@1.15.0`; `runLoopStrategy` bounds; middleware order (persistence first, stall/policy ordering, context→compaction→cache tail); abort/cancellation wiring and pre-aborted paths; interception terminal persistence; sealing of `saveThread`/`MESSAGES_SNAPSHOT`/public event stripping of reasoning/RAW; `chat-request` validation; policy cache/proposal ledger fail-closed paths; `promptCacheTail` registration last; pre-output retry suppression of duplicate start/error handling; turn-limit boundary/approval suspension; stall-guard hashing; checkpoint dirty-partial behavior (A01, A03).
- **Compaction/recall (A02, X3):** pinned request survives; recall scoping/redaction/paging/source-index bounds; screenshot 1–6 preservation and synthetic placement; prompt-cache prefix stability; persisted checkpoint validation/sealing; terminal compaction behavior; recall works after two compactions; approval interrupt/resume two-call path; continuation history/notice; cache-tail ordering; prompt-cache budget math.
- **Policy/vault/persistence (A04, A05, A06, A31):** vault argument/result coverage (apart from Stripe/thinking); step cache/invalidation; approval ownership/replay/no expiry; `saveThread` ownership/locks/staleness; transcript reverse mapper; message sequence ordering/hydration; lease takeover predicates; wake-before-read event log; SSE response delegation; run/interrupt store scoping; native interrupt binding equality; AES-256-GCM AAD credential/message encryption, HKDF domain separation, idempotent sealing, transcript search scoping, message deletion ownership.
- **Runners/delegation/prep (A07, A08, A18):** pinned first message in coding/delegated; coding path/search safety; coding policy/seat/cancel; output caps; coding runner vault; `code_task` ownership; instruction blocks deterministic and cache-stable; memory rendering neutralization; trigger/inter-bot framing; team/plugin blocks sanitized; browser/computer turn lifecycle; chain defaults/unlimited; prep allowlist twice; delegation claim/active-key/refusal/release; basic relay flows covered.
- **Tool surface/registry (A09, A10, A11):** approval classifications and seat reach; registry resolve/filtering; argument transform guard; Work tool token cap; workspace path prefix/NUL guards; shell quoting/timeout/abort; pointer/schema coordinate validation; screenshot/bbox projection; snapshot refs; memory tool owner scoping; attachment filing/binding transaction; event bus audience/seq ordering; event bridge whitelist; board version CAS; skill discovery/reachability.
- **Persistence/settlement/workflows/workers (A12, A19, A20, A22):** chat admit ownership; lease fencing and single settlement; continuation accounting; waiting-trigger bounds; work-trigger lock order; bot-message ownership/authority and FYI semantics; queue failure accounting/bounds; chain arithmetic; Work ownership/placement; start/series/deliverable/search rules; SandboxService CAS/idle/lease/health/reconciliation/workspace provisioning (apart from reported seat/process gaps); worker drain and health state.
- **Model/MCP (A13, A14, A15, A31):** model ownership scoping and credential binding; custom endpoint guarded fetch; option/default consistency; status mappings outside 500 gap; DSML streaming state machine; no key on resolved model; OAuth parity rows and PKCE/state/resource/issuer checks; encrypted/bound MCP tokens; refresh coalescing/locking; guarded MCP fetches; MCP ownership/credential storage/SSRF/OAuth/read-only/namespacing; endpoint guard shape/DNS policy (except pinning); keyring/message cipher checks.
- **Memory (A16, A17, A31):** capture activation baseline; worker lease winner/expiry; capture/sweep vault redaction and sensitive fact drop; prompt citation rules; ownership scoping; memory-select authority/scope/budget/search/group SQL/tombstones/supersession/dream review/apply/undo; no raw injection; memory search parameterized.
- **Sandbox/infra/hosted (A22–A26, A36):** `run_skill`/seat state machines; RFB input/protocol/upstream ACK/tickets/gateway auth; CDP connection/events/selectors/png crop/recording event limits; seccomp/admission/supervisor HMAC/docker engine no-host-secrets/workspace marker; Instabox SSH pinning/tunnel mux/credential single-reader/snapshot/workspace transfer; selfhost compose secrets/dockerignore/egress fence/Cloudflare downloads worker; provider deprecated flags documented in packages; no dead whole packages; selfhost compose copies identical.
- **Skills/connectors/Telegram/webhooks (A27–A29):** skill validator parser-only; compile correlated inputs; skill lease/fencing; skill run owner scope/gating; SkillsService versioning; compile retry/deadlines; GitHub Git exact-ref approval; Composio SDK redaction; connector WS bearer auth; ACP permissions fail-closed; webhook HMAC timing-safe/rate limit/prompt framing; Telegram secrets/pairing/dedupe/delivery; local connector verified.
- **Auth/account/ownership/WS (A30, A31):** Better Auth config/guard/public markers; account email lock; ownership total finder map; WS pre-upgrade auth/control revalidation; throttler elsewhere; encryption/keyring/message cipher transcript search/message service scoping.
- **Infra/telemetry (A32):** environment schema/test coverage (except documented drift); telemetry closed schema and cost arithmetic; structured logging correlation/redaction (except suffix leak); health semantics; queue/worker plumbing; usage cost arithmetic excluding refuted double count; `db-clean` only screenshot-key bug.
- **Billing/attachments/shared/desktop (A33–A42):** entitlements, billing config, single-live-checkout, compute/voice meters, reservation atomicity; upload limits/MIME/ownership/quota/PDF worker setup; schema fixture coverage/strictness/public speech encoding/screen binary frames/WS event parity; auth/edition/route/UI claims across settings and features; Electron isolation/IPC/openExternal/tokenStore/mediaPermission/update controller; renderer reducer/client/schema validation/markdown sanitization/accessibility/styles; i18n completeness and locale loading.
- **Built-ins/security/reliability/tests (X1–X6):** X1 checked-and-fine list and §2 decisions respected; X2 trust boundaries verified (see section 4); X5 drain/health/lease/queue/scheduler/sandbox crash paths fine; X6 suite execution, setup neutralization, guard fixtures, mock confinement, behavior-eval intent, Telegram queue 7/7 when enabled, `memory-tools` isolation pattern.

## 12. Appendix

### Refuted findings

| M-ID | Original claim | Verdict | Reason | Source |
|---|---|---|---|---|
| M-198 | `/usage` double-counts delegated specialist turns | **Refuted** | Traced both delegation paths and ran rollup fixture: `delegate_task` child `AgentTurn` rows have zero counters/modelId (never written); parent's `crewaidDelegated` breakdown is subtracted/emitted once in `UsageService.billableRows`; `code_task` `CodingRun` is separately billed and excluded from synthetic row. Fixture results 150/50 counts, not 250/80; existing 10 rollup tests pass. | A32-F03; `_verified/M-198.md` |

### Open questions for the owner

- **Built-ins (X1):** rely on `@tanstack/ai/adapter-internals` for `parseJsonFromAssistantText`, or wait for public alias? Should custom OpenAI-compatible endpoints expose `replayReasoningAs` by default?
- **Security/memory (X2):** should model-authored `remember` in AUTO require approval or remain CANDIDATE until confirmed (fix policy vs provenance/taint)? Should orchestrator refuse non-loopback plain-HTTP `BETTER_AUTH_URL` rather than warn? Is Linux `basic_text` encrypted-with-hardcoded-key acceptable, or should token persistence be refused?
- **Sandbox providers (X4/A26):** remove deprecated DigitalOcean/Cloudflare providers now, or retain behind deprecation warning?
- **Reliability (X5):** stream inactivity threshold/configurability; all 5xx retryable or keep 501/permanent config errors; periodic schedule reconciliation in every replica or one owner, and local timer fallback for proactive/reaper until queue schedule confirmed.
- **Tests (X6):** nightly workflow for Docker/E2E-gated tests; should pre-review require `REDIS_URL`/`ARTIFACT_DIR` and include CI drift/seed checks; should CC-37 evidence update only by explicit command; per-run memory users acceptable.
- **Agent quality (X3):** pay one extra tool-free closing call on delegated maxSteps/timeout, or return structured partial facts without extra provider call? Count summary usage in `AgentTurn`/`/usage`/chain budget as well as cloud meter? Is bounded preview + `recall_tool_output` acceptable for a single oversized result, or must full result always be sent?
- **Execution/persistence (A01, A02):** on `releaseForApproval`/cleanup failure, keep durably `interrupted` with logged warning or fail and cancel pending interrupt? Should provider reasoning ever appear in live public SSE? Does 12k clip apply to user attachment text/PDFs, and is pre-output retry acceptable inside 20s summary timeout?
- **Deploy/drain (X5 handoff):** external platform restart behavior while draining; HTTP/WS cancel outside drain context can lose Stop during deploy; clarify RUNBOOK restart semantics vs lease recovery.

### Audit coverage

- **Area reports:** A01–A42 all present and substantive; no missing slice. Coverage ranges 10–168 files and 1,590–126,000 lines per report (A42 translation/copy wide; A18 smallest at 4 files/1,791 lines but 45 min and 4 findings).
- **Cross-cutting reports:** X1 (built-ins), X2 (threat model), X3 (agent quality end-to-end), X4 (config/dead code), X5 (reliability), X6 (test suite) all present.
- **Merged/verdicts:** 300 merged findings; 55 verdict files covering every 50 Critical/High finding and all 5 Low built-in-replacement findings (M-062, M-084, M-243, M-276, M-277). One Refuted (M-198), one downgraded replacement claim (M-084 Low), 24 High→Medium, one Critical→High (M-141). No Unverified Critical/High.
- **Scratch tests:** all reviewers deleted scratch tests; repository at `a6ef57d` was not changed. X6 noted transient `audit-scratch` module-not-found entries from another reviewer's deleted directory, not repository tests.
