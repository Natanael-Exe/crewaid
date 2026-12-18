# Recall cleared tool output

Revised 2026-12-18 against main after the compaction and lazy discovery changes.

## Goal and limits

A chat bot can recover a detail from an earlier tool observation after compaction, even when the utility model missed it. A recalled page describes a past observation. The bot must refresh a page before acting on current UI elements. Normal file re-read advice and screenshot handling stay in place.

Reuse the conversation's sealed transcript. No new database schema, sandbox files, external calls or dependencies. A recall call and its answer are themselves ordinary transcript messages. Deletion, topic changes, unavailable tools, the original model-output cap and the bounded source list limit what can be recovered.

## Contract

- Offer `recall_tool_output({ ref, offset?, maxChars? })` eagerly on tool-capable main chat turns. Use the read-only built-in policy and the normal dispatch path. Delegated and coding loops have no conversation-backed recall. Suppress new hints and citations when recall is unavailable.
- Use the canonical tool result message ID as the opaque reference. Provider call IDs can repeat across runs. Resolve unnamed live results using the same originating-run rules as persistence, including resumed approvals. Keep the reference on the provider copy through checkpoint reuse.
- Scope every lookup to the authenticated user, bot, conversation and messages after the latest `/new`. This is an explicit limit on tool recall. Existing memory search retains its own semantics. Missing, deleted, foreign, uncommitted and malformed references give the same short answer.
- Validate stored rows through `fromTranscriptRow`. Verify the originating assistant call and apply its authorized model projection without executing it. Never fall back to raw media, private plugin metadata or an unavailable projection. Return a one-line explanation for images. Reject recursive lookups of recall pages.
- Redact the projected text with the active run's privacy vault before slicing. Preserve the existing vault opt-out. Offsets are zero-based in the redacted text, default page size 12,000 UTF-16 units, allowed range 1,000–20,000. Keep Unicode pairs and vault placeholders intact. Include a human-readable range, total and a numeric next offset when needed. Report the end without throwing.
- Emit a structured outcome per lookup and estimated page tokens without logging arguments, identifiers or result text.

## Implementation and verification

### 1. Scoped retrieval and paging

- [ ] Add realistic sealed transcript tests for repeated call IDs, ownership, topic changes, deleted rows, screenshot JSON, plugin projection, revoked tools, paging and split secrets.
- [ ] Implement the tool in `agent/tool-output-recall.ts`. Use indexed lookup by message ID and bounded caller lookup. Audit Prisma calls in `test/prisma-allowlist.test.ts`. No filters on sealed columns.
- [ ] Register the tool in `agent/turn-assembly.ts` and bind the active redactor at execution. Verify deferred discovery and ASK mode.

### 2. Compaction and summaries

- [ ] Test the production browser fallback, both file stub paths, screenshots, failure tails, repeated compaction, determinism and budget accounting. A compacted recall page points to the original result and offset.
- [ ] Build hints as part of stub creation before token accounting. Keep canonical messages untouched. Gate on actual tool availability in the execution backend.
- [ ] Mark eligible results for the utility model and request exact citations only when recall is enabled. Include a deterministic, bounded list of recent sources in the handoff independent of the utility model's wording and input clipping. Deduplicate across successive checkpoints and count it inside the summary budget.

### 3. End-to-end verification and delivery

- [ ] Exercise the chat route with a scripted provider, real persistence and a fact beyond the summary input limit. Resume in a later turn, follow a reference from the saved handoff and recover the fact without repeating the original action.
- [ ] Run targeted Vitest suites and the repository lint, typecheck, tests, build, guard probes and dependency pin checks. Use an isolated PostgreSQL database.
- [ ] Review the diff, commit only the plan and recall changes, push the feature branch and open a PR against main.
