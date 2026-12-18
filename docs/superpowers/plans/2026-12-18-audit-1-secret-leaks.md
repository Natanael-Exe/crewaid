# Audit plan 1: secret leaks — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop six confirmed paths by which a secret the user typed, pasted or read reaches a model provider or a stored row in plain text.

**Architecture:** Each fix sits where the secret enters: the vault's pattern list, the delegated runner's provider copy and tool inputs, the lesson writer's field screen, the skill host's failure text, the recording tee's write buffer, and the in-page capture script. No new module boundaries; one small test helper for scripting a model.

**Tech Stack:** TypeScript (strict), NestJS, Prisma 7, `@tanstack/ai` 1.15, Vitest 4.

**Spec:** `docs/reviews/audit-2026-12-18/merged-findings.md` — entries M-019, M-036, M-106, M-158, M-141, M-142 (summary in `docs/reviews/audit-2026-12-18/REPORT.md` §4 and §6). Audited at `a6ef57d`; `main` had not moved when this plan was written.

## Global Constraints

- Strict TypeScript: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- No new dependencies; exact pins only (`node scripts/check-pins.mjs`).
- Code comments explain why the code has its shape. They never name audit IDs (M-…), tickets or who asked.
- `AGENT_PRIVACY_VAULT=false` keeps disabling the vault everywhere, exactly as the main backend and coding runner do today.
- A value the vault would turn into `[[SECRET_n]]`, `[[OTP_n]]`, `[[CARD_n]]` or `[[SSN_n]]` never lands in a provider request, a stored row, a log line or telemetry.
- Test literals that look like real provider keys are built at runtime (`'sk_' + 'live_' + 'a'.repeat(24)`), so GitHub push protection does not block the commit.
- Orchestrator unit tests: `pnpm --filter @crewaid/orchestrator exec vitest run <file>`. DB-backed suites also need `DATABASE_URL` (see `CLAUDE.md`) and `--no-file-parallelism`.

## Review Focus

1. A Stripe key split across two streamed chunks or wrapped in quotes/backticks — expect it redacted like an `sk-proj-` key (pinned in Task 1).
2. A delegated tool whose input carries a vault token inside a nested object or array — expect the tool to receive the real value (pinned in Task 2).
3. A lesson whose `domain`, `failureClass` or `toolName` (not only the trigger) carries a token — expect the lesson dropped (pinned in Task 3).
4. A failing command whose stderr echoes its own argument — expect the argument replaced, not printed (pinned in Task 4).
5. Typing that ended more than 2 s before the page's password report — expect it left as typed, so the fix does not over-redact ordinary text (pinned in Task 5).

**Known limit, not fixed here:** a recording that starts before the bot's seat browser exists never attaches CDP (the browser is not started by recording, and nothing re-attaches), so X11 keystrokes in that browser are stored as typed. Closing that needs an attach-when-the-browser-appears design, which is a separate plan. Typing into desktop apps (a terminal `sudo` prompt) has no password signal at all and is also out of scope.

---

### Task 1: The vault recognises Stripe secret, restricted and webhook-signing keys

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/privacy-vault.ts` (`SECRET_PATTERNS`, lines 99–109)
- Test: `apps/orchestrator/test/privacy-vault.test.ts`

**Interfaces:**
- Produces: no new exports; `PrivacyVault.redactText` now maps the new key shapes to `[[SECRET_n]]`.

- [ ] **Step 1: Write the failing test** in `describe('PrivacyVault')`:

```ts
it('redacts Stripe secret, restricted and webhook-signing keys', () => {
  const tail = 'a1B2c3D4e5F6g7H8i9J0k1L2';
  const keys = [`sk_${'live'}_${tail}`, `sk_${'test'}_${tail}`, `rk_${'live'}_${tail}`, `whsec_${tail}${tail}`];
  const vault = new PrivacyVault();
  const out = vault.redactText(`keys: ${keys.map((k) => `"${k}"`).join(' `')}`);
  for (const key of keys) expect(out).not.toContain(key);
  expect(out.match(/\[\[SECRET_\d+\]\]/g)).toHaveLength(4);
  expect(vault.resolveText(out)).toContain(keys[0]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/privacy-vault.test.ts`
Expected: FAIL — the output still contains `sk_live_…`.

- [ ] **Step 3: Extend `SECRET_PATTERNS`**: widen the underscore prefix pattern to `(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}` and add `\bwhsec_[A-Za-z0-9]{24,}\b`. Keep both global (`/g`) like their neighbours.

- [ ] **Step 4: Run the file again**

Expected: PASS, including the existing "without false positives" case.

- [ ] **Step 5: Commit** — `git commit -m "fix(vault): recognise Stripe secret and webhook-signing keys"`

---

### Task 2: Delegated specialist turns go through the vault

**Files:**
- Create: `apps/orchestrator/test/scripted-text-adapter.ts`
- Modify: `apps/orchestrator/src/agent/execution/delegated-turn-runner.ts`
- Test: `apps/orchestrator/test/delegated-turn-vault.test.ts`

**Interfaces:**
- Produces (test helper, reused by audit plan 3):
  ```ts
  export type ScriptedStep = {
    /** Assistant text streamed before any tool calls in this step. */
    readonly text?: string;
    readonly toolCalls?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: Record<string, unknown> }>;
  };
  export function scriptedTextModel(steps: readonly ScriptedStep[]): {
    readonly resolved: ResolvedTextModel;
    /** The messages the model received on each call, in call order. */
    readonly seen: ModelMessage[][];
    /** Tool names offered and `toolChoice` on each call, in call order. */
    readonly offered: Array<{ readonly tools: readonly string[]; readonly toolChoice: unknown }>;
  };
  ```
  Build it on `BaseTextAdapter` exactly like `FlakyVisionAdapter` in `test/wave-a-subloop-hardening.test.ts`. A step emits RUN_STARTED, then TEXT_MESSAGE_* for `text`, then TOOL_CALL_START/ARGS/END per call. It ends with RUN_FINISHED: `finishReason: 'tool_calls'` when it made calls, `'stop'` otherwise. Calls past the last step repeat the last step. Audit plan 3 uses the same helper; whichever plan lands second reuses it unchanged.
- Produces (runner): `runDelegatedTurn` keeps its signature. Internally it adds `function withResolvedInputs(tools: ToolSet, vault: PrivacyVault): ToolSet` (module-private).

- [ ] **Step 1: Write the helper and the failing test** `delegated-turn-vault.test.ts`:

```ts
it('keeps a secret a tool returned out of the next model call, and still hands real values to tools', async () => {
  const key = `sk-${'proj'}-${'abcdefghijklmnopqrstuvwxyz1234'}`;
  const echoed: unknown[] = [];
  const { resolved, seen } = scriptedTextModel([
    { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.env' } }] },
    { toolCalls: [{ id: 'c2', name: 'echo', input: { nested: { value: '[[SECRET_1]]' } } }] },
    { text: 'Used [[SECRET_1]].' },
  ]);
  const res = await runDelegatedTurn({ /* userId, botId, botName, systemPrefix as in wave-a-subloop-hardening */
    resolved, userPrompt: 'Read a.env', maxSteps: 5,
    toolSet: {
      fs_read: { description: 'r', inputSchema: z.object({ path: z.string() }), execute: async () => `API_KEY=${key}` },
      echo: { description: 'e', inputSchema: z.object({ nested: z.object({ value: z.string() }) }), execute: async (i) => { echoed.push(i); return 'ok'; } },
    },
  });
  expect(JSON.stringify(seen.slice(1))).not.toContain(key);
  expect(JSON.stringify(seen[1])).toContain('[[SECRET_1]]');
  expect(echoed).toEqual([{ nested: { value: key } }]);
  expect(res.summary).toBe(`Used ${key}.`);
});

it('sends raw values when AGENT_PRIVACY_VAULT is false', async () => { /* same script, env stubbed with vi.stubEnv; seen[1] contains key */ });
```

- [ ] **Step 2: Run and see it fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/delegated-turn-vault.test.ts`
Expected: FAIL — `seen[1]` contains the raw key.

- [ ] **Step 3: Wire the vault into `runDelegatedTurn`**
  - Create `const vault = process.env['AGENT_PRIVACY_VAULT'] === 'false' ? undefined : new PrivacyVault();` at the top, like `builtin-coding-runner.ts:462`.
  - `lifecycle.onConfig`: return `providerMessages: vault === undefined ? placed : vault.redactMessages(placed)` where `placed = placeToolImages(projected, placement)`.
  - Redact the strings that bypass `providerMessages`: `input.systemMemory` and `input.sharedPrefix` before `buildDelegatedSystemPrompts`, and each string `readTail` returns (`pendingNotices` and `input.triggeredMemory`) with `vault.redactText`.
  - Pass `withResolvedInputs(input.toolSet, vault)` (or `input.toolSet` when the vault is off) to `tanstackTools`. `withResolvedInputs` wraps each `execute` so it receives `vault.resolveValue(rawInput)`; definitions without `execute` pass through unchanged.
  - Resolve the handoff before trimming: `projectPublicSpeech(vault === undefined ? lastStreamedText : vault.resolveText(lastStreamedText))`, matching `builtin-coding-runner.ts:1037`. The parent's own vault redacts it again for the parent's provider.

- [ ] **Step 4: Run the new file and the existing delegated suites**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/delegated-turn-vault.test.ts test/wave-a-subloop-hardening.test.ts test/delegate-prep.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(delegation): run delegated specialist turns through the privacy vault"`

---

### Task 3: Lessons are dropped when any stored field would carry a secret

**Files:**
- Modify: `apps/orchestrator/src/memory/memory-distill.service.ts` (ADD_LESSON branch, lines 674–711)
- Test: `apps/orchestrator/test/memory-worker.integration.test.ts`

**Interfaces:**
- Produces (module-private): `function lessonFieldIsSafe(value: string): boolean` — `true` only when `value` has no vault placeholder (`containsVaultPlaceholder`) and `new PrivacyVault().redactText(value)` contains no `SENSITIVE_TOKEN`.

- [ ] **Step 1: Write the failing test** next to the existing C5 case, using `distill.processCaptureJob({ userId, botId, lease, deltaExtractor })` the same way:

```ts
it('drops a lesson whose trigger or labels would store a secret', async () => {
  // seed one user message containing `sk-proj-…` (built at runtime) in the capture window
  // deltaExtractor: read the [[SECRET_n]] token from `messages` and return two ADD_LESSON ops:
  //   A: triggerPattern `Calling the API with ${token} failed`, safe suggestedAlternative
  //   B: safe triggerPattern, domain `${token}`
  const lessons = await prisma.memoryLesson.findMany({ where: { userId, botId } });
  expect(lessons).toEqual([]);
  expect(JSON.stringify(lessons)).not.toContain('sk-proj-');
});
```

- [ ] **Step 2: Run and see it fail**

Run: `DATABASE_URL=… pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/memory-worker.integration.test.ts`
Expected: FAIL — lesson A is stored with the raw key.

- [ ] **Step 3: Screen every persisted field.** Resolve `triggerPattern` and `suggestedAlternative` as today, then `continue` unless all of `cleanTrigger`, `cleanAlt`, `op.domain`, `op.failureClass` and `op.toolName ?? ''` pass `lessonFieldIsSafe` (the empty-string checks stay). Labels are screened unresolved: a placeholder there is never a legitimate label.

- [ ] **Step 4: Run the file again** — Expected: PASS, and C5's ordinary lesson is still created.

- [ ] **Step 5: Commit** — `git commit -m "fix(memory): never persist a lesson that carries a vaulted value"`

---

### Task 4: A failed desktop command never echoes its arguments

**Files:**
- Modify: `packages/skill-runtime/src/host.ts` (`execFileCommand`, `describeExecFailure`, lines 110–140)
- Test: `packages/skill-runtime/src/host.test.ts`

**Interfaces:**
- Produces: `export function describeExecFailure(program: string, args: readonly string[], timeoutMs: number, error: Error & { killed?: boolean; code?: number | string | null; signal?: NodeJS.Signals | null }, stderr: string): string` (exported for the test).

- [ ] **Step 1: Write the failing tests** (they use the real `execFile`, so `false`, `true` and `sh` must exist — true on Linux and macOS CI):

```ts
it('never puts a command’s arguments in its failure when stderr is empty', async () => {
  await expect(createDesktopHost().runCommand('false', ['hunter22-secret'])).rejects.toThrow(/^false exited with code 1$/);
});
it('refuses an argument with a NUL byte without echoing it', async () => {
  const err = await createDesktopHost().runCommand('true', ['pass\u0000word']).catch((e: Error) => e);
  expect(String(err)).not.toContain('pass');
});
it('replaces an argument that a failing command printed to stderr', async () => {
  const err = await createDesktopHost().runCommand('sh', ['-c', 'echo "bad $0" >&2; exit 3', 'hunter22-secret']).catch((e: Error) => e);
  expect(String(err)).toContain('bad [argument]');
  expect(String(err)).not.toContain('hunter22-secret');
});
```

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/skill-runtime exec vitest run src/host.test.ts`
Expected: FAIL — messages contain `Command failed: false hunter22-secret` and the NUL value.

- [ ] **Step 3: Implement.** `describeExecFailure` never reads `error.message`. Order: `killed` → `${program} timed out after ${timeoutMs}ms`; non-empty stderr → `${program} failed: ${detail}` where `detail` is stderr trimmed, every argument of 4+ characters replaced by `[argument]`, then sliced to 300; numeric `code` → `${program} exited with code ${code}`; `signal` → `${program} was stopped by ${signal}`; otherwise `${program} failed`. Wrap the `execFile(...)` call in `try/catch` and reject a synchronous throw with `new Error(`${program} could not start: an argument was refused`)`.

- [ ] **Step 4: Run the file again** — Expected: PASS, including "propagates a scrot failure".

- [ ] **Step 5: Commit** — `git commit -m "fix(skills): keep typed arguments out of desktop command failures"`

---

### Task 5: A late password report also redacts typing already handed to the database

**Files:**
- Modify: `apps/orchestrator/src/recordings/recording-tee.service.ts` (`ActiveRecording`, `keepTypingSecret`, `drain`)
- Test: `apps/orchestrator/test/recording-tee.test.ts` (`describe('RecordingTeeService — the keystroke coalescer (M3-BE-03)')`)

**Interfaces:**
- Produces (service-private):
  - `ActiveRecording.inFlight: PendingEvent[] | null` — the batch `drain` has detached and not yet finished writing.
  - `function redactRecentTyping(rows: PendingEvent[], elapsedMs: number): void` — replaces, in place, each X11 `type` row with `payload.secret !== true` and `tsOffsetMs >= elapsedMs - SECRET_LOOKBACK_MS` by a row whose payload is `{ text: SECRET_TYPING_TEXT, secret: true }`.
  - `private async redactWrittenTyping(entry: ActiveRecording, elapsedMs: number): Promise<void>` — `prisma.recordingEvent.updateMany({ where: { recordingId, layer: 'X11', type: 'type', tsOffsetMs: { gte: elapsedMs - SECRET_LOOKBACK_MS } }, data: { payload: { text: SECRET_TYPING_TEXT, secret: true } } })`; logs and swallows a failure, like `drain`.

- [ ] **Step 1: Give `fakePrisma` an `updateMany`** that rewrites matching rows inside `batches` (match `recordingId`, `layer`, `type`, `tsOffsetMs >= gte`) and records its calls. Then write the failing tests:

```ts
it('redacts a run whose batch is being written when the page reports the password field', async () => {
  const { tee, batches, shots } = build();
  shots.control.hold = true;
  typeWord(tee, 'hunter22');
  tee.tee('bot-1', pointer(640, 400, 1));
  await vi.advanceTimersByTimeAsync(250); // drain has detached the batch and waits on the crop
  tee.teeCdp('bot-1', passwordInput());
  shots.release();
  await tee.end('bot-1');
  expect(JSON.stringify(batches)).not.toContain('hunter22');
});

it('rewrites a run that was already written when the report arrives within the lookback', async () => {
  // as above without hold; advance 250 ms, settle(), advance 300 ms, then teeCdp; end
  // expect stored rows redacted and updateMany called once with layer 'X11', type 'type'
});

it('leaves typing older than the lookback alone', async () => {
  // type 'hello', click, advance 3000 ms, password report, end → typed row is still { text: 'hello' }
});
```

- [ ] **Step 2: Run and see the first two fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/recording-tee.test.ts`
Expected: FAIL — `hunter22` is in `batches`.

- [ ] **Step 3: Implement.** `drain` sets `entry.inFlight = batch` right after detaching it and clears it in a `finally`; because `createMany`'s `data` is built from `batch` after the crops resolve, an in-place rewrite before then keeps plain text off the wire. `keepTypingSecret` keeps `markTypingSecret`, calls `redactRecentTyping` on `entry.pending` and on `entry.inFlight` (when set), and, when the recording has a row id, appends `redactWrittenTyping` to `entry.flushing` so it runs after any write already in progress and before any later batch.

- [ ] **Step 4: Run the file again** — Expected: PASS, including the three existing password cases.

- [ ] **Step 5: Commit** — `git commit -m "fix(recordings): redact a password run that is already on its way to the database"`

---

### Task 6: Password fields inside iframes and shadow DOM still mark typing secret

**Files:**
- Modify: `apps/orchestrator/src/recordings/cdp-capture-script.ts` (`installCaptureScript`, `CaptureScriptEvent`, `handle`)
- Modify: `apps/orchestrator/src/recordings/cdp-events.ts` (`BOOLEAN_FIELDS`)
- Modify: `apps/orchestrator/src/recordings/recording-tee.service.ts` (`teeCdp`)
- Test: `apps/orchestrator/test/cdp-capture-script.test.ts`, `apps/orchestrator/test/recording-tee.test.ts`

**Interfaces:**
- Produces: `CaptureScriptEvent.composedPath?(): unknown[]`; `BOOLEAN_FIELDS` gains `'subframe'`; a subframe marker report is exactly `{"type":"input","inputType":"password","subframe":true}`.

- [ ] **Step 1: Write the failing tests**
  - Replace `'installs nothing in a subframe, and leaves the declined marker'` with `'in a subframe, reports only that a password field received input'`: with `fakeWindow({ subframe: true })`, the declined marker is still set; firing `input` on a password element yields exactly one report equal to `{ type: 'input', inputType: 'password', subframe: true }`; firing `click`, or `input` on a text element, yields none.
  - `'judges the real target of an event retargeted out of a shadow root'`: top frame; `input` whose `target` is a host element and whose `composedPath()` starts with a password element → the report carries `inputType: 'password'` and no `value`.
  - In `recording-tee.test.ts`: `'treats a subframe password marker as a signal, not a trace step'` — type `hunter22`, `teeCdp` the parsed marker, end → typed row is the secret payload and no CDP row is stored.
  - In the `CAPTURE_SCRIPT_SOURCE` describe: the existing "carries no identifier from this module" test must stay green.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/cdp-capture-script.test.ts test/recording-tee.test.ts`

- [ ] **Step 3: Implement.**
  - Subframe branch of `installCaptureScript`: keep the declined marker, then, if the binding is a function and the window can listen, add one capture-phase `input` listener that reports the marker when the event's real target has a password `type`. No URL, selectors, text or value. Register it under the teardown key so a reinstall replaces it. All of this stays inside the function body, because the function is serialized into the page.
  - Real target: `typeof event.composedPath === 'function' ? event.composedPath()[0] ?? event.target : event.target`, used by both branches.
  - `teeCdp`: when `event.payload['subframe'] === true`, call `keepTypingSecret` and return without appending, scheduling or notifying; the marker has nothing a compiled skill could replay.

- [ ] **Step 4: Run both files and the docker capture suite if Docker is available**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/cdp-capture-script.test.ts test/recording-tee.test.ts test/cdp-capture.test.ts`
Expected: PASS. (`test/cdp-capture-docker.integration.test.ts` runs with `CREWAID_DOCKER_TESTS=1`.)

- [ ] **Step 5: Commit** — `git commit -m "fix(recordings): see password fields in subframes and shadow roots"`

---

### Task 7: Full gate

- [ ] Run `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, `node tools/guard-probes/run-probes.mjs` and `node scripts/check-pins.mjs` with `DATABASE_URL`, `REDIS_URL` and `ARTIFACT_DIR` set. Expected: all pass, no new skips.
- [ ] `git grep -nE "M-0(19|36)|M-1(06|41|42|58)" -- apps packages` returns nothing (no audit IDs in code).
