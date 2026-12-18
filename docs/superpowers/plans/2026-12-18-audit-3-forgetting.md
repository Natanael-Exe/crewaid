# Audit plan 3: forgetting — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove five confirmed ways a bot loses facts it already gathered, which users experience as "it forgets mid-task" and "I have to tell it twice".

**Architecture:** Three fixes are in the delegated runner and two in the provider-copy pipeline. A delegated specialist that runs out of steps gets one tool-free closing call to write its handoff, with a deterministic evidence digest as the fallback. Handoffs are no longer cut at 4,000 characters, because the parent's own tool-output cap, compaction and `recall_tool_output` already bound and page large results. Compaction stops treating a refused edit as a real edit, and bounds a single oversized result instead of giving up. Reused provider call ids get a deterministic suffix on the provider copy, so they are no longer merged. Stored history is never rewritten.

**Tech Stack:** TypeScript (strict), `@tanstack/ai` 1.15 (`chat`, middleware), `@tanstack/ai-compaction` 1.1.2 (`composeStrategies`), Vitest 4.

**Spec:** `docs/reviews/audit-2026-12-18/merged-findings.md` — entries M-281, M-283, M-008, M-007, M-282 (context in `docs/reviews/audit-2026-12-18/REPORT.md` §5 "Forgets mid-task" and §6 "Information loss"). Audited at `a6ef57d`.

## Global Constraints

- Strict TypeScript: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- No new dependencies. Comments explain why; never audit IDs, tickets or who asked.
- Owner principle: nothing the bot read is silently lost. Where something must be shortened, the bot is told it was shortened, and a recall reference is attached where recall exists.
- Stored transcripts are never rewritten; every change here acts on the provider copy or the returned handoff.
- The provider copy stays deterministic for the same stored history (prompt-cache stability): renamed call ids and bounded previews must come out identical on every turn.
- Step limits themselves are unchanged in this plan (lifting `delegate_task`/`code_task` caps waits for save points, per the owner's no-caps decision). This plan only stops a limit from losing work.
- Audit plan 1 Task 2 also edits `delegated-turn-runner.ts` and adds `test/scripted-text-adapter.ts`. If it landed first, reuse the helper as is. If not, create the helper with exactly the interface below, and rebase whichever plan lands second.
- Orchestrator tests: `pnpm --filter @crewaid/orchestrator exec vitest run <file>`.

## Review Focus

1. A specialist whose closing call itself tries to call a tool — expect the call skipped with `TOOL_CANCELLED` and the text kept (pinned in Task 1).
2. A specialist stopped by its wall-clock limit before any closing call — expect the evidence digest in the failed handoff (pinned in Task 1).
3. A handoff exactly at, and one character over, the new limit — expect no marker at the limit and the marker one over (pinned in Task 2).
4. A call id reused three times across three turns, with the same tool and arguments as in an earlier turn — expect folding only for the true repeat (pinned in Task 4).
5. Two oversized results in the kept tail — expect both bounded, newest last, and the total under budget (pinned in Task 5).

---

### Task 1: A specialist that hits its step limit writes a real handoff

**Files:**
- Create (if absent): `apps/orchestrator/test/scripted-text-adapter.ts`
- Modify: `apps/orchestrator/src/agent/execution/delegated-turn-runner.ts` (`onShouldContinue`, `agentLoopStrategy`, handoff assembly at lines 376–395)
- Test: `apps/orchestrator/test/delegated-handoff.test.ts` (create)

**Interfaces:**
- Consumes/Produces (test helper, shared with audit plan 1):
  ```ts
  export type ScriptedStep = {
    readonly text?: string;
    readonly toolCalls?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: Record<string, unknown> }>;
  };
  export function scriptedTextModel(steps: readonly ScriptedStep[]): {
    readonly resolved: ResolvedTextModel;
    readonly seen: ModelMessage[][];
    readonly offered: Array<{ readonly tools: readonly string[]; readonly toolChoice: unknown }>;
  };
  ```
  Built on `BaseTextAdapter` like `FlakyVisionAdapter` in `test/wave-a-subloop-hardening.test.ts`. A step streams `text` first, then its tool calls, and finishes `tool_calls` or `stop`. Calls past the last step repeat it.
- Produces (runner, module-level):
  - `export const STEP_LIMIT_HANDOFF_NOTICE = "You have reached this task's step limit. Write your handoff now, without tools: what you found (keep the exact facts, figures and names from your tool results), what is still open, and where you stopped.";`
  - `export function evidenceDigest(messages: readonly ModelMessage[], maxChars: number): string` — the last 8 tool results, newest last. Each line is `- <tool name>: <first 400 characters, newlines collapsed>`, the whole digest at most `maxChars`. Empty string when there are none.
  - `const EVIDENCE_DIGEST_CHARS = 4_000;`

- [ ] **Step 1: Write the failing tests** (`delegated-handoff.test.ts`)

```ts
const reads = {
  fs_read: { description: 'r', inputSchema: z.object({ path: z.string() }),
    execute: async ({ path }: { path: string }) => (path === 'a.md' ? 'FACT board deadline Thursday' : 'RESULT revenue $4.2M') },
};

it('spends one tool-free call on the handoff when the step limit is reached', async () => {
  const { resolved, seen, offered } = scriptedTextModel([
    { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }] },
    { text: 'Checking the second file now.', toolCalls: [{ id: 'c2', name: 'fs_read', input: { path: 'b.md' } }] },
    { text: 'Board deadline is Thursday; revenue was $4.2M. Nothing left open.' },
  ]);
  const res = await runDelegatedTurn({ ...base, resolved, toolSet: reads, maxSteps: 2 });
  expect(res.status).toBe('max_steps');
  expect(res.summary).toBe('Board deadline is Thursday; revenue was $4.2M. Nothing left open.');
  expect(seen).toHaveLength(3);
  expect(offered[2]?.toolChoice).toBe('none');
  expect(JSON.stringify(seen[2])).toContain(STEP_LIMIT_HANDOFF_NOTICE);
});

it('falls back to the evidence it gathered when the closing call writes nothing', async () => {
  // same script, closing step { text: '' }
  // summary contains 'Checking the second file now.', 'FACT board deadline Thursday', 'RESULT revenue $4.2M'
});

it('skips a tool the closing call tries to use and keeps its text', async () => {
  // closing step { text: 'Done: Thursday, $4.2M.', toolCalls: [{ id: 'c3', name: 'fs_read', input: { path: 'c.md' } }] }
  // fs_read called exactly twice; summary 'Done: Thursday, $4.2M.'
});

it('carries the evidence digest on a timed-out handoff', async () => {
  // maxDurationMs small, an fs_read execute that resolves after the timer → status 'failed'
  // summary contains 'FACT board deadline Thursday'
});
```

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/delegated-handoff.test.ts`
Expected: FAIL — `seen` has 2 calls and the summary is `Checking the second file now.`

- [ ] **Step 3: Implement**
  - `onShouldContinue`: when `stepsDone >= maxSteps` and not yet `closing`, set `hitMaxSteps = true` and `closing = true`, push `STEP_LIMIT_HANDOFF_NOTICE` onto `pendingNotices`, and return `!controller.signal.aborted`. The existing `if (closing) return false` ends the loop after that one call, as it does for the stall path.
  - `agentLoopStrategy`: allow the closing iteration: `lastTurnToolCallCount > 0 && (stepsDone < maxSteps || closing) && !controller.signal.aborted`.
  - Keep the latest `config.messages` seen in `lifecycle.onConfig` in a local `lastMessages`.
  - Handoff text: `cleaned` as today. When it is empty, or the result is `failed`, append `\n\nTool results so far:\n${evidenceDigest(lastMessages, EVIDENCE_DIGEST_CHARS)}` (only when the digest is non-empty). Tool names come from the assistant `toolCalls` that precede each result.
  - `steps` keeps counting every model call, the closing call included.

- [ ] **Step 4: Run the new file and the existing delegated suites**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/delegated-handoff.test.ts test/wave-a-subloop-hardening.test.ts test/delegate-prep.test.ts`
Expected: PASS. Fix any existing assertion that pinned the old two-call behaviour only if it asserted the loss itself.

- [ ] **Step 5: Commit** — `git commit -m "fix(delegation): a specialist out of steps writes its handoff instead of losing its findings"`

---

### Task 2: Handoffs are no longer cut at 4,000 characters

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/delegated-turn-runner.ts` (`MAX_HANDOFF_SUMMARY_CHARS`, line 51; truncation at 376–381)
- Test: `apps/orchestrator/test/delegated-handoff.test.ts`

**Interfaces:**
- Produces: `export const MAX_HANDOFF_SUMMARY_CHARS = 32_000;` and the truncation marker `\n[handoff cut at 32,000 characters]` (formatted from the constant). The parent receives the handoff as a tool result, which is capped at `MODEL_RESULT_MAX_BYTES` (100 KiB) and is recallable after compaction, so 32,000 always fits.

- [ ] **Step 1: Write the failing tests**

```ts
it('returns a 6,000-character handoff whole, tail included', async () => {
  const report = `${'finding. '.repeat(660)}TAIL_NUMBER 42`; // ~6,000 chars
  // script: one step { text: report } → res.summary === report
});
it('marks a handoff cut at the limit, and only past it', async () => {
  // text of exactly MAX_HANDOFF_SUMMARY_CHARS → no marker; one char more → endsWith('[handoff cut at 32,000 characters]')
});
```

- [ ] **Step 2: Run and see them fail** — the summary ends in `…` at 4,000 characters.

- [ ] **Step 3: Raise the constant and replace the ellipsis with the marker.** The marker is appended after `slice(0, MAX_HANDOFF_SUMMARY_CHARS)`, so the kept text is exactly the limit.

- [ ] **Step 4: Run** `test/delegated-handoff.test.ts` and `git grep -l "delegate_task" apps/orchestrator/test` suites. Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(delegation): stop cutting specialist handoffs at 4,000 characters"`

---

### Task 3: A refused edit no longer clears a good read

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/context-compaction.ts` (`isRefusalOrFailure`, `isSuccessfulFsRead`, `isSuccessfulMutation`, lines 246–266)
- Test: `apps/orchestrator/test/p1-compaction-and-tiering.test.ts`

**Interfaces:**
- Consumes: `toolResultFailed(name: string, output: unknown, input?: unknown): boolean` from `@crewaid/shared` (`packages/shared/src/run-display.ts:233`). It already recognises `INVALID_ARGUMENTS:`, `POLICY_DENIED:`, `POLICY_UNAVAILABLE:`, `APPROVAL_REQUIRED`, `TOOL_CANCELLED` and the `<tool> failed:` / `<tool> refused:` / `<tool> "…" failed:` forms.
- Produces: `isRefusalOrFailure(toolName, text)` returns `toolResultFailed(toolName, text)`; the two callers keep their names.

- [ ] **Step 1: Write the failing test**

```ts
it.each([
  'INVALID_ARGUMENTS: path: Required',
  'POLICY_DENIED: this tool is not offered.',
  'APPROVAL_REQUIRED: waiting for the owner',
  'TOOL_CANCELLED: write the final answer without tools.',
])('keeps an earlier read when the later edit came back %s', async (refusal) => {
  // history: fs_read src/queue.ts (large content) → fs_edit src/queue.ts answered `refusal` → filler to exceed budget
  // after compaction the fs_read result is NOT '[earlier fs_read of src/queue.ts cleared (re-read or edited later)]'
});
```

- [ ] **Step 2: Run and see it fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/p1-compaction-and-tiering.test.ts`
Expected: FAIL — the read is replaced by the "cleared" stub.

- [ ] **Step 3: Delegate to `toolResultFailed`** and delete the now-duplicate string checks. Keep `isSuccessfulFsRead`'s extra `fs_read: ` prefix rule.

- [ ] **Step 4: Run the file plus `test/compaction-keeps-what-the-bot-learned.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(compaction): a refused or cancelled edit never clears an earlier read"`

---

### Task 4: A call id reused in a later turn by a different call keeps both observations

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/tool-history-dedupe.ts`
- Test: `apps/orchestrator/test/duplicate-tool-output.test.ts`

**Interfaces:**
- Produces:
  - `export function disambiguateReusedCallIds(messages: readonly ModelMessage[]): ModelMessage[]` — exported for the test. It walks forward; the first call with an id keeps it. A later assistant call with the same raw id is the **same call** when its `function.name` and its arguments parsed as JSON (compared key-order-independently; raw strings when unparseable) match the previous occurrence. Otherwise it is renamed `${id}_r${n}` (n = 1, 2, … per raw id, in order). Every `tool` message with that raw id, up to the next assistant call carrying the raw id, takes the current effective id. Ids are letters, digits, `_` and `-` only, which every provider accepts.
  - `dedupeToolHistory` runs `disambiguateReusedCallIds` first, then folds as today; `droppedCalls`/`droppedResults` count only true repeats.

- [ ] **Step 1: Write the failing tests**

```ts
it('keeps both observations when a later turn reuses a call id for a different call', () => {
  const out = dedupeToolHistory([
    user('u1'), assistantCalls([{ id: 'call_0', name: 'fs_read', args: { path: 'a' } }]), toolResult('call_0', 'FILE A: secret fact alpha'),
    user('u2'), assistantCalls([{ id: 'call_0', name: 'shell', args: { cmd: 'cat b' } }]), toolResult('call_0', 'FILE B'),
  ]).messages;
  expect(out.map(roleAndId)).toEqual([
    ['user', undefined], ['assistant', 'call_0'], ['tool', 'call_0'],
    ['user', undefined], ['assistant', 'call_0_r1'], ['tool', 'call_0_r1'],
  ]);
  expect(JSON.stringify(out)).toContain('secret fact alpha');
});
it('still folds a true repeat of the same call across an overlap', () => { /* same name+args twice → one call, latest result */ });
it('renames deterministically across three reuses', () => { /* call_0 x3 with different tools → call_0, call_0_r1, call_0_r2; second run of the function gives an identical array */ });
```

Helpers `user`, `assistantCalls`, `toolResult`, `roleAndId` are local to the test; follow the message shapes the existing cases in this file build.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/duplicate-tool-output.test.ts`
Expected: FAIL — `secret fact alpha` is gone and the order is rewritten.

- [ ] **Step 3: Implement `disambiguateReusedCallIds`** and call it at the top of `dedupeToolHistory`. Update the function's doc comment: ids that repeat across runs for different calls are renamed on the provider copy, and only a true repeat is folded.

- [ ] **Step 4: Run the file plus `test/compaction-recall-hints.test.ts` and `test/tool-output-recall.integration.test.ts` (with `DATABASE_URL`)** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(history): keep both results when a provider reuses a tool call id in a later turn"`

---

### Task 5: A single oversized recent result is bounded instead of defeating compaction

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/context-compaction.ts` (`compactTo`'s `clearToolOutput` composition, ~line 951)
- Test: `apps/orchestrator/test/compaction-keeps-what-the-bot-learned.test.ts`

**Interfaces:**
- Produces (module-private): `function boundOversizedToolResults(sources?: RecallSources): CompactionStrategy`. It runs last in `composeStrategies`, so only when the earlier passes left the history over `ctx.maxTokens`. Walking oldest to newest, it rewrites each `tool` message whose estimate exceeds half of `ctx.maxTokens` and stops once the total fits. The new content is its first `previewChars` characters, then `\n[<tool name> output shortened: showing ${previewChars} of ${total} characters]`, passed through `tryReplaceMessage(..., sources)`, so a recall reference is appended when the result is recallable. `previewChars = Math.min(8_000, Math.floor(ctx.maxTokens * 4 * 0.25))`. Image or array content is left to the existing screenshot handling.

- [ ] **Step 1: Write the failing tests** using the file's `compact()` pattern with a small window:

```ts
it('bounds one recent result larger than the trigger instead of sending it whole', async () => {
  const page = `Page: https://example.com\n${'row of data. '.repeat(1_700)}`; // ~21 KB
  const messages: ModelMessage[] = [
    { role: 'user', id: 'q', content: 'Summarise the page.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'b1', type: 'function', function: { name: 'browser_read', arguments: '{}' } }] },
    { role: 'tool', toolCallId: 'b1', content: page },
  ];
  const out = await compactWith(messages, { maxTokens: 4_000, targetTokens: 3_000, pinMessageId: 'q' });
  const tool = out.find((m) => m.role === 'tool');
  expect(String(tool?.content)).toMatch(/^Page: https:\/\/example\.com/);
  expect(String(tool?.content)).toMatch(/browser_read output shortened: showing \d+ of \d+ characters/);
  expect(out.reduce((n, m) => n + estimateTokens(m), 0)).toBeLessThanOrEqual(4_000);
  expect(out.some((m) => m.id === 'q')).toBe(true); // the request survives
});
it('bounds two oversized results and keeps them in order', async () => { /* two such results → both shortened, order kept, total within budget */ });
```

`compactWith` is the file's `compact()` with `maxTokens`/`targetTokens` taken from the options instead of the production `BUDGET`.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/compaction-keeps-what-the-bot-learned.test.ts`
Expected: FAIL — the tool content is the whole 21 KB page.

- [ ] **Step 3: Add `boundOversizedToolResults(sources)` as the last strategy** in `clearToolOutput`, so every path through `compactTo` (summarized `fitAfterState`, unsummarized, and the eviction fallback) can use it.

- [ ] **Step 4: Run the file plus `test/p1-compaction-and-tiering.test.ts`, `test/compaction-recall-hints.test.ts` and `test/p1-persisted-compaction.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(compaction): shorten an oversized recent result instead of sending it whole"`

---

### Task 6: Full gate

- [ ] `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, `node tools/guard-probes/run-probes.mjs` and `node scripts/check-pins.mjs` pass with `DATABASE_URL`, `REDIS_URL` and `ARTIFACT_DIR` set.
- [ ] No audit IDs in code: `git grep -nE "M-(00[78]|28[123])" -- apps packages` returns nothing.
