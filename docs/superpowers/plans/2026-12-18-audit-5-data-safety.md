# Audit plan 5: data-safety quick fixes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Developer tooling stops destroying data it promises to keep: `db-clean` keeps referenced recording screenshots, `db-reset` cannot wipe a different database from the one it confirmed, and the test suite stops deleting the seeded account's memories.

**Architecture:** Three small, independent changes. `db-clean` gets an importable, tested key collector. `db-reset` refuses a split target and gives Prisma only the confirmed URL. Three memory suites move to the per-run user pattern `memory-tools.integration.test.ts` already uses, with a guard test that stops the pattern from coming back.

**Tech Stack:** Node 22 ESM scripts (`node:test`), Prisma 7, Vitest 4.

**Spec:** `docs/reviews/audit-2026-12-18/merged-findings.md` — entries M-196, M-197, M-294 (context in `docs/reviews/audit-2026-12-18/REPORT.md` §6 "Misplaced user data" and §9). Audited at `a6ef57d`.

## Global Constraints

- No new dependencies. Comments explain why; never audit IDs, tickets or who asked.
- Script tests use `node:test` and run from CI (`.github/workflows/ci.yml`, the step that runs `node --test scripts/db-reset.test.mjs`).
- Script tests never inherit the developer's environment: build the child `env` from `PATH` plus explicit values, as `scripts/db-reset.test.mjs` does.
- The seeded account id is `usr_crewaid_singleton_v1` (`apps/orchestrator/prisma/seed.ts`). No test deletes rows keyed only by it.
- Orchestrator DB suites: `DATABASE_URL=… pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism <file>`.

## Review Focus

1. An artifact directory with nested date folders and a file referenced by both an attachment and a screenshot — expect it kept, and empty folders removed only when empty (pinned in Task 1).
2. `MIGRATION_DATABASE_URL` equal to `DATABASE_URL` but spelled differently (no port vs `:5432`, extra query string) — expect it accepted as the same target (pinned in Task 2).
3. `MIGRATION_DATABASE_URL` set but empty — expect it ignored, like unset (pinned in Task 2).
4. A memory suite run twice in a row, or two suites in parallel workers — expect no collision between per-run users (pinned in Task 3).
5. A memory suite that fails half-way — expect its per-run user cleaned up in `afterAll` anyway, cascading its rows (pinned in Task 3).

---

### Task 1: `db-clean` keeps the screenshots recordings still reference

**Files:**
- Modify: `scripts/db-clean.mjs` (`cleanArtifacts`, lines 295–304; `sweepDir`, 278–293; the top-level `await main()`)
- Create: `scripts/db-clean.test.mjs`
- Modify: `.github/workflows/ci.yml` (run the new test next to `db-reset.test.mjs`)

**Interfaces:**
- Produces (exports from `scripts/db-clean.mjs`):
  - `export function referencedArtifactKeys(attachmentRows: Array<{ storageKey: string | null }>, screenshotRows: Array<{ screenshotKey: string | null }>): Set<string>` — every non-null key from both.
  - `export function sweepDir(dir, referenced, relBase = '')` — unchanged behaviour, now exported.
  - `main()` runs only when the file is executed directly: `if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();`. Importing it for tests must not connect to Postgres or touch Docker.

- [ ] **Step 1: Write the failing tests** (`scripts/db-clean.test.mjs`):

```js
test('collects screenshot keys under their own column name', () => {
  const keys = referencedArtifactKeys([{ storageKey: 'att/1.bin' }, { storageKey: null }], [{ screenshotKey: '2026-12-01/shot-1.png' }]);
  assert.deepEqual([...keys].sort(), ['2026-12-01/shot-1.png', 'att/1.bin']);
});
test('sweeps only unreferenced files and prunes folders left empty', () => {
  // mkdtemp; write 2026-12-01/shot-1.png (referenced), 2026-12-01/orphan.png, 2026-12-02/gone.png
  // sweepDir(dir, new Set(['2026-12-01/shot-1.png'])) === 2; shot-1.png exists; 2026-12-02 folder removed
});
test('importing the script does not run it', async () => {
  // spawn `node --input-type=module -e "await import('./scripts/db-clean.mjs')"` with env { PATH } only → exit 0, no output
});
```

- [ ] **Step 2: Run and see them fail**

Run: `node --test scripts/db-clean.test.mjs`
Expected: FAIL — no exports, and the import runs `main()` and exits on the missing `DATABASE_URL`.

- [ ] **Step 3: Implement.** `cleanArtifacts` uses `referencedArtifactKeys(attachmentKeys, screenshotKeys)`, which fixes reading `storageKey` off screenshot rows. Export `sweepDir` and add the direct-run guard (`pathToFileURL` from `node:url`).

- [ ] **Step 4: Run the test** — Expected: PASS. Add `node --test scripts/db-clean.test.mjs` to the CI step that already runs `scripts/db-reset.test.mjs`.

- [ ] **Step 5: Commit** — `git commit -m "fix(scripts): db-clean keeps recording screenshots that rows still reference"`

---

### Task 2: `db-reset` resets the database it confirmed, and only that one

**Files:**
- Modify: `scripts/db-reset.mjs` (`main`, `run`, lines 117–148)
- Test: `scripts/db-reset.test.mjs`

**Interfaces:**
- Produces (module-private):
  - `function sameDatabase(a: URL, b: URL): boolean` — same hostname (case-insensitive), same port (empty read as `5432`), same database name. Query string ignored.
  - `function assertSingleTarget(env)` — when `MIGRATION_DATABASE_URL` is set and non-empty and does not name the same database as `DATABASE_URL`, `fail` with exactly:
    `MIGRATION_DATABASE_URL names a different database than DATABASE_URL.\n  Prisma would reset that one while you confirmed this one. Unset it for a local reset.`
    Runs after `assertLooksLocal` and before `confirm`. It never prints either URL's password.
  - `run(command, args)` passes `env` with `MIGRATION_DATABASE_URL` removed, so `prisma migrate reset` and `db:seed` both use the confirmed `DATABASE_URL` (`apps/orchestrator/prisma.config.ts` prefers `MIGRATION_DATABASE_URL` when present).

- [ ] **Step 1: Write the failing tests**

```js
test('refuses when MIGRATION_DATABASE_URL names a different database', () => {
  const { code, output } = reset({
    DATABASE_URL: LOCAL,
    MIGRATION_DATABASE_URL: 'postgresql://u:secretpw@db.example.com:5432/crewaid_main',
    CREWAID_DB_RESET_YES: 'crewaid_dev',
  });
  assert.equal(code, 1);
  assert.match(output, /MIGRATION_DATABASE_URL names a different database than DATABASE_URL/);
  assert.doesNotMatch(output, /secretpw/);
});
test('treats a same-database MIGRATION_DATABASE_URL as the same target', () => {
  // MIGRATION_DATABASE_URL = LOCAL with '?sslmode=disable' appended, no CREWAID_DB_RESET_YES
  // → refuses with "Not a terminal, and nothing confirmed" (it got past the target check)
});
test('ignores an empty MIGRATION_DATABASE_URL', () => {
  // MIGRATION_DATABASE_URL: '' → same "nothing confirmed" refusal
});
```

- [ ] **Step 2: Run and see them fail**

Run: `node --test scripts/db-reset.test.mjs`
Expected: the first test FAILS (the script asks to confirm instead of refusing).

- [ ] **Step 3: Implement** `sameDatabase`, `assertSingleTarget` and the stripped child `env`.

- [ ] **Step 4: Run the test file** — Expected: PASS, including every existing refusal case.

- [ ] **Step 5: Commit** — `git commit -m "fix(scripts): db-reset refuses a migration URL that points somewhere else"`

---

### Task 3: Memory suites use their own user, and a guard keeps it that way

**Files:**
- Modify: `apps/orchestrator/test/memory-eval.integration.test.ts` (`OWNER`, line 23; cleanup, line 124)
- Modify: `apps/orchestrator/test/memory-distill.integration.test.ts` (`OWNER`, line 19; `afterEach`, lines 123–126)
- Modify: `apps/orchestrator/test/memory.service.integration.test.ts` (`OWNER`, line 7; cleanup, line 144)
- Create: `apps/orchestrator/test/seeded-account-guard.test.ts`

**Interfaces:**
- Consumes: the pattern in `test/memory-tools.integration.test.ts:18–19,77–83,115`: `const RUN_ID = randomUUID(); const OWNER = \`usr_<suite>_${RUN_ID}\`;`, then `prisma.user.create({ data: { id: OWNER, email: \`${OWNER}@test.local\`, name: '<suite>' } })` in `beforeAll` and `prisma.user.deleteMany({ where: { id: OWNER } })` in `afterAll`.
- Produces: `seeded-account-guard.test.ts` — a plain Vitest unit test (no database). It walks `apps/orchestrator/test/**/*.ts`. In each file it collects the `const` names bound to `'usr_crewaid_singleton_v1'` or to `SINGLETON_USER_ID`, and fails if the file calls `deleteMany({ where: { userId: <one of those names> } })` with nothing else in the `where`. The regexes are:

```ts
const BOUND = /const\s+(\w+)\s*=\s*(?:'usr_crewaid_singleton_v1'|SINGLETON_USER_ID\b)/g;
const DELETE_ALL_FOR = /deleteMany\(\{\s*where:\s*\{\s*userId:\s*(\w+)\s*\}\s*\}\)/g;
```

  On `a6ef57d` this flags exactly `memory-eval` (1 call), `memory-distill` (2) and `memory.service` (1). `SINGLETON_USER_ID` itself always counts as a bound name.

- [ ] **Step 1: Write the guard test and see it fail**

```ts
it('no test deletes every row the seeded developer account owns', () => {
  expect(offenders()).toEqual([]); // offenders(): Array<`${file}: ${name}`>
});
```

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/seeded-account-guard.test.ts`
Expected: FAIL listing the three files.

- [ ] **Step 2: Move each suite to a per-run user.** Create the user (and the bots, conversations and messages each suite already creates) under the per-run `OWNER`. Keep each suite's cleanup scoped to `OWNER`, and delete the user in `afterAll` (Prisma relations cascade, as `memory-tools` relies on). `memory-eval` writes its report exactly as before. Any assertion that named the singleton id now names `OWNER`.

- [ ] **Step 3: Run the guard and the three suites**

Run: `DATABASE_URL=… pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/seeded-account-guard.test.ts test/memory-eval.integration.test.ts test/memory-distill.integration.test.ts test/memory.service.integration.test.ts`
Expected: PASS.

- [ ] **Step 4: Prove the seeded account is untouched.** Insert a sentinel `Memory` for `usr_crewaid_singleton_v1` (any bot of that user), run the three suites, check the sentinel still exists, then delete it. Record the commands and output in the PR description.

- [ ] **Step 5: Commit** — `git commit -m "test(memory): stop memory suites wiping the seeded account's memories"`

---

### Task 4: Full gate

- [ ] `pnpm lint && pnpm typecheck && pnpm test && pnpm build` with `DATABASE_URL`, `REDIS_URL` and `ARTIFACT_DIR` set; `node --test scripts/db-reset.test.mjs scripts/db-clean.test.mjs`; `node tools/guard-probes/run-probes.mjs`; `node scripts/check-pins.mjs`. All pass.
- [ ] `git grep -nE "M-(19[67]|294)" -- apps packages scripts` returns nothing.
