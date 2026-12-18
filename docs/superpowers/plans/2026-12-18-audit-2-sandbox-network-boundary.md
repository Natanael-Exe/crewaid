# Audit plan 2: sandbox network boundary — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A compromised sandbox can no longer steer the orchestrator's HTTP requests elsewhere or exhaust its memory, a skill script can no longer reach the bridge by its container address, and a hostile DNS answer can no longer move a guarded provider request onto an internal address.

**Architecture:** One helper, `sandboxFetch`, owns every orchestrator-to-sandbox HTTP request: redirects are refused (so endpoint headers never leave the endpoint), and bodies are read up to a per-call byte cap. Six call sites move onto it. The bridge's skill-run fence stops assuming that a skill script connects through loopback. The provider/MCP guarded fetch moves its address check into the socket's own DNS lookup, so the address it validates is the address it connects to.

**Tech Stack:** TypeScript (strict), NestJS, Node 22 `fetch`, `undici` 7.30.5, Python 3 (`http.server`, `unittest`) for the bridge, Vitest 4.

**Spec:** `docs/reviews/audit-2026-12-18/merged-findings.md` — entries M-055, M-143, M-278, M-224, M-190 (summary and the chain they form in `docs/reviews/audit-2026-12-18/REPORT.md` §4, "C3"). Audited at `a6ef57d`.

## Global Constraints

- Strict TypeScript: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code.
- Exact pins only. This plan adds one direct dependency, `"undici": "7.30.5"`, to `apps/orchestrator/package.json` — the version the lockfile already resolves and overrides to. `node scripts/check-pins.mjs` must pass.
- Comments explain why; they never name audit IDs, tickets or who asked.
- Sandbox responses are untrusted input: no redirect is ever followed, and no body is read past its cap.
- Byte caps (from what the bridge itself can send): control JSON and CDP `/json/version` 1 MiB; machine-process responses 4 MiB (the bridge buffers 512 KiB per stream, JSON-escaped); skill-run outcome 5 MiB (the bridge caps the outcome file at 4 MiB); screenshot 25 MiB (unchanged).
- `bridge.py` ships in the sandbox image; its change needs the image rebuilt (`.github/workflows/sandbox-image.yml`).
- Orchestrator tests: `pnpm --filter @crewaid/orchestrator exec vitest run <file>`. Bridge tests: `python3 -m unittest discover -s infra/sandbox-image/agent-bridge/tests -v`.

## Review Focus

1. A sandbox answering `307` to a POST (skill run) — expect a refusal, the body never re-sent (pinned in Task 3).
2. A sandbox streaming an endless body with no `content-length` — expect the read to stop at the cap and the socket released (pinned in Task 1).
3. A bridge error body that is huge — expect the error path to be capped too, not only the success path (pinned in Task 1).
4. DNS answering IPv4 and IPv6 where only one is private, with `autoSelectFamily` asking for all addresses — expect a refusal, never a connect to the public half (pinned in Task 5).
5. A remote orchestrator request whose client port happens to match nothing local — expect it served as before (pinned in Task 4).

---

### Task 1: `sandboxFetch` — one bounded, redirect-refusing client for sandbox HTTP

**Files:**
- Create: `apps/orchestrator/src/sandbox/sandbox-fetch.ts`
- Test: `apps/orchestrator/test/sandbox-fetch.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const SANDBOX_JSON_MAX_BYTES = 1024 * 1024;
  export class SandboxResponseError extends Error {
    readonly code: 'REDIRECT_REFUSED' | 'BODY_TOO_LARGE';
  }
  export interface SandboxFetchOptions {
    readonly method?: 'GET' | 'POST' | 'DELETE';
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly maxBytes: number;
  }
  export interface SandboxResponse {
    readonly status: number;
    readonly ok: boolean;
    readonly body: Buffer;
    text(): string;
    /** `undefined` when the body is not JSON. */
    json(): unknown;
  }
  export function sandboxFetch(
    url: string | URL,
    options: SandboxFetchOptions,
    fetchImpl?: typeof fetch,
  ): Promise<SandboxResponse>;
  ```
  `fetchImpl` defaults to the global `fetch`, looked up at call time (so tests that `vi.stubGlobal('fetch', …)` keep working).

- [ ] **Step 1: Write the failing tests**

```ts
it('refuses a redirect instead of following it, and never contacts the target', async () => {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    expect(init?.redirect).toBe('manual');
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
  }) as typeof fetch;
  await expect(sandboxFetch('http://box:7070/seats', { signal: AbortSignal.timeout(1000), maxBytes: 10, headers: { 'x-relay-auth': 't' } }, impl))
    .rejects.toMatchObject({ code: 'REDIRECT_REFUSED' });
  expect(calls).toEqual(['http://box:7070/seats']);
});
it('stops reading at the cap, on an error status too, and cancels the stream', async () => { /* ReadableStream that enqueues 64 KiB chunks forever, status 500; maxBytes 128 KiB → BODY_TOO_LARGE; assert the stream's cancel() was called */ });
it('reads a body up to exactly the cap', async () => { /* 10-byte body, maxBytes 10 → ok, text() === body */ });
it('answers json() as undefined for a non-JSON body', async () => { /* "nope" → json() === undefined */ });
```

- [ ] **Step 2: Run and see them fail** — `pnpm --filter @crewaid/orchestrator exec vitest run test/sandbox-fetch.test.ts` → FAIL (module missing).

- [ ] **Step 3: Implement `sandboxFetch`.** Always send `redirect: 'manual'`. Treat any 3xx status, or `response.type === 'opaqueredirect'`, as `REDIRECT_REFUSED` (after cancelling the body). Read the body with the same chunked loop as `readCapped` in `click-screenshot.service.ts:281` (reader released in `finally`; one byte past the cap is the refusal). A `null` body is an empty buffer.

- [ ] **Step 4: Run the file again** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat(sandbox): one bounded, redirect-refusing client for sandbox HTTP"`

---

### Task 2: CDP discovery and click screenshots use `sandboxFetch`

**Files:**
- Modify: `apps/orchestrator/src/agent/agent-browser.service.ts` (`/json/version`, lines 102–112)
- Modify: `apps/orchestrator/src/recordings/cdp-attach.service.ts` (`debuggerUrl`, lines 332–345)
- Modify: `apps/orchestrator/src/recordings/click-screenshot.service.ts` (`fetchScreenshot`, lines 229–237; delete the local `readCapped`)
- Test: `apps/orchestrator/test/agent-browser-seat.test.ts`, `apps/orchestrator/test/cdp-attach.test.ts`, `apps/orchestrator/test/click-screenshot.test.ts`

**Interfaces:**
- Consumes: `sandboxFetch`, `SANDBOX_JSON_MAX_BYTES`, `SandboxResponseError` (Task 1).
- Produces: no new exports. `click-screenshot.service.ts` keeps exporting `MAX_SCREENSHOT_BYTES`.

- [ ] **Step 1: Write the failing tests** — one per call site, each with the stubbed fetch answering `302` to `http://169.254.169.254/latest/meta-data/` and recording every URL it is called with:
  - `agent-browser-seat.test.ts`: `'refuses a /json/version redirect and opens no browser connection'` — the call rejects, the fetch spy saw only the relay URL, and `open` was never called.
  - `cdp-attach.test.ts`: `'degrades instead of following a /json/version redirect'` — `connectionFor` resolves `null`, and the unavailable listener fires once.
  - `click-screenshot.test.ts`: `'refuses a screenshot redirect and stores no crop'` — `capture` resolves `null` and the spy saw one URL.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/agent-browser-seat.test.ts test/cdp-attach.test.ts test/click-screenshot.test.ts`
Expected: FAIL — the spies saw the metadata URL.

- [ ] **Step 3: Move the three requests onto `sandboxFetch`**, keeping their headers, timeouts and `connection: 'close'`; caps `SANDBOX_JSON_MAX_BYTES` for both `/json/version` reads and `MAX_SCREENSHOT_BYTES` for the screenshot. Keep each site's existing error wording for a non-2xx status.

- [ ] **Step 4: Run the three files again** — Expected: PASS, with every existing case still green.

- [ ] **Step 5: Commit** — `git commit -m "fix(sandbox): CDP discovery and screenshots refuse sandbox redirects"`

---

### Task 3: Seat, machine-process and skill-run bridge clients use `sandboxFetch`

**Files:**
- Modify: `apps/orchestrator/src/sandbox/seat.service.ts` (`bridge`, lines 505–550)
- Modify: `apps/orchestrator/src/sandbox/machine-process.service.ts` (`bridge`, lines 660–710; keep the `fetchImpl` seam and pass it through)
- Modify: `apps/orchestrator/src/skills/skill-run.service.ts` (`runOnBridge`, lines 568–598)
- Test: `apps/orchestrator/test/seat-allocation.test.ts`, `apps/orchestrator/test/machine-process.service.test.ts`, `apps/orchestrator/test/skill-run-bridge.test.ts` (create)

**Interfaces:**
- Consumes: `sandboxFetch`, `SANDBOX_JSON_MAX_BYTES`, `SandboxResponseError` (Task 1).
- Produces: `export const MACHINE_PROCESS_MAX_BYTES = 4 * 1024 * 1024;` in `machine-process.service.ts`; `export const SKILL_OUTCOME_MAX_BYTES = 5 * 1024 * 1024;` in `skill-run.service.ts`.

- [ ] **Step 1: Write the failing tests**
  - `seat-allocation.test.ts`: `'refuses a bridge redirect instead of allocating from the redirected answer'` — fetch answers `302`; the call rejects with a `SeatError` and the spy saw one URL.
  - `machine-process.service.test.ts`: `'refuses a redirect and an oversized response'` — `fetchImpl` answering `302` rejects without a second call; a 5 MiB body rejects with `BODY_TOO_LARGE` wrapped in `MachineProcessError`.
  - `skill-run-bridge.test.ts`: `'refuses a 307 rather than re-sending the script'` — build `SkillRunService` with stubs for everything but the HTTP call (copy the construction in `test/skills-api.integration.test.ts` without the database) and stub global `fetch` to answer `307` with a `location`. Expect a rejection whose message names the sandbox, and exactly one POST seen.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/seat-allocation.test.ts test/machine-process.service.test.ts test/skill-run-bridge.test.ts`

- [ ] **Step 3: Move the three clients onto `sandboxFetch`.** Each keeps its method, headers, timeout and abort wiring and its existing status handling. They now read `res.text()`/`res.json()` from the bounded body: seat errors still slice the detail to 200 characters, and machine-process keeps its 404 codes. A `SandboxResponseError` surfaces as the site's own error type (`SeatError`, `MachineProcessError`, or the skill-run "the sandbox could not run the skill" sentence) with the code in the message.

- [ ] **Step 4: Run the three files again plus `test/mod-br-02-seat-control.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(sandbox): bridge clients refuse redirects and bound what they read"`

---

### Task 4: The skill-run fence no longer depends on the client being loopback

**Files:**
- Modify: `infra/sandbox-image/agent-bridge/bridge.py` (`_fence_skill_runs`, lines 882–922; `LOOPBACK_HOSTS`, line 93; `_tcp_inode` docstring, line 163)
- Test: `infra/sandbox-image/agent-bridge/tests/test_skill_run_fence.py`

**Interfaces:**
- Produces: no new names. `_fence_skill_runs` refuses any token-less request whose client socket belongs to a live skill run's session, whatever address it came from. `LOOPBACK_HOSTS` is deleted if nothing else uses it.

- [ ] **Step 1: Write the failing tests** in `PeerFenceTests` and the `peer_skill_session` tests:

```python
def test_a_process_inside_a_live_run_is_refused_on_the_containers_own_address(self):
    token = bridge.SKILL_TOKENS.mint(SEAT)
    bridge.SKILL_TOKENS.bind_session(token, 4242)
    try:
        # An empty loopback set makes 127.0.0.1 look like the container's eth0 address.
        with Server() as server, mock.patch.object(bridge, "LOOPBACK_HOSTS", frozenset(), create=True), \
                mock.patch.object(bridge, "peer_skill_session", return_value=4242), \
                mock.patch.object(bridge.SEATS, "ensure_browser") as ensure:
            status, body = server.request("POST", "/seats/browser", json.dumps({"botId": "bot-a"}),
                                          {"Content-Type": "application/json"})
        self.assertEqual((status, body["code"]), (403, "SKILL_RUN_REFUSED"))
        ensure.assert_not_called()
    finally:
        bridge.SKILL_TOKENS.revoke(token)

def test_finds_the_client_socket_when_it_is_not_on_loopback(self):
    # fake proc root whose net/tcp row has local address 0A00000F (10.0.0.15) and the run's pid holding the inode
    ...
```

- [ ] **Step 2: Run and see the first fail**

Run: `python3 -m unittest discover -s infra/sandbox-image/agent-bridge/tests -v`
Expected: FAIL — status 200 (or the seat call) instead of 403.

- [ ] **Step 3: Implement.** In `_fence_skill_runs`, drop the `str(self.client_address[0]) not in LOOPBACK_HOSTS` condition: while any run is live, look up `peer_skill_session(client_port, server_port, sessions)` for every token-less request. The lookup only finds sockets held by processes in this container, so a request from the orchestrator still answers `None` and is served as before. Update the docstrings that say "loopback". `test_no_peer_lookup_happens_while_no_run_is_live` must stay green.

- [ ] **Step 4: Run the bridge suite again** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(bridge): fence skill scripts on every local address, not only loopback"`

---

### Task 5: The guarded fetch connects only to an address it validated

**Files:**
- Modify: `apps/orchestrator/package.json` (add `"undici": "7.30.5"` to `dependencies`), `pnpm-lock.yaml` (via `pnpm install`)
- Modify: `apps/orchestrator/src/providers/endpoint-guard.ts` (`createGuardedFetch`, lines 150–185)
- Test: `apps/orchestrator/test/endpoint-guard.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** A `dns.lookup`-shaped function that answers only addresses `classifyAddress` allows. */
  export function guardedLookup(resolve: AddressResolver): LookupFunction; // LookupFunction from 'node:net'
  ```
  `createGuardedFetch(resolve?, underlying?)` keeps its signature. When `underlying` is omitted it uses `undici`'s `fetch` with a shared `undici` `Agent({ connect: { lookup: guardedLookup(resolve) } })`. One Agent per resolver, held in a `WeakMap`, so keep-alive survives across calls. It always passes that Agent as `dispatcher`. `assertPublicHost` still runs first, for its clear error message.

- [ ] **Step 1: Write the failing tests**

```ts
it('answers only validated addresses, in both lookup shapes', async () => {
  const lookup = guardedLookup(async () => ['93.184.216.34']);
  await expect(lookupAll(lookup, 'h.example')).resolves.toEqual([{ address: '93.184.216.34', family: 4 }]);
  await expect(lookupOne(lookup, 'h.example')).resolves.toEqual({ address: '93.184.216.34', family: 4 });
});
it('refuses the whole answer when any address is private, even with all:true', async () => {
  const lookup = guardedLookup(async () => ['93.184.216.34', 'fd00::1']);
  await expect(lookupAll(lookup, 'h.example')).rejects.toBeInstanceOf(EndpointRefusedError);
});
it('refuses a name that rebinds to an internal address between the check and the connect', async () => {
  let calls = 0;
  const rebinding: AddressResolver = async () => (calls++ === 0 ? ['93.184.216.34'] : ['169.254.169.254']);
  const err = await createGuardedFetch(rebinding)('https://rebind.example/v1').catch((e: unknown) => e);
  expect(err).toBeInstanceOf(TypeError); // undici's fetch failure
  expect((err as TypeError).cause).toBeInstanceOf(EndpointRefusedError);
  expect(calls).toBe(2);
});
// lookupAll/lookupOne: promisify the callback with { all: true } and { all: false }.
```

Replace `'re-resolves on every request, not once at admission'` only if it now double-counts; its intent (no cached admission) must still hold.

- [ ] **Step 2: Run and see them fail** — `pnpm --filter @crewaid/orchestrator exec vitest run test/endpoint-guard.test.ts` → FAIL (`guardedLookup` missing; the rebinding test connects or errors without the refusal cause).

- [ ] **Step 3: Implement.** `guardedLookup` calls `resolve(hostname)` and refuses (callback with an `EndpointRefusedError`) when the answer is empty or any address fails `classifyAddress`. It honours `options.family` (4/6) by filtering, and answers `callback(null, addresses)` for `all: true` or `callback(null, first.address, first.family)` otherwise. Wire the default `underlying` and the shared Agent as above. Injected `underlying` functions still receive `dispatcher` in `init`, which existing fakes ignore.

- [ ] **Step 4: Run the guard tests and the call sites' suites**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/endpoint-guard.test.ts test/mod-ai-01-adapters.test.ts` plus every test file that imports `mcp-oauth` or `mcp-github-proxy` (`git grep -l "mcp-oauth\|mcp-github-proxy" apps/orchestrator/test`).
Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(endpoints): pin guarded requests to the address that passed the check"`

---

### Task 6: Full gate

- [ ] `pnpm install --frozen-lockfile` succeeds with the new direct pin; `node scripts/check-pins.mjs` passes.
- [ ] `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, `node tools/guard-probes/run-probes.mjs`, and the bridge suite all pass.
- [ ] `git grep -nE "await fetch\(|= await this\.fetchImpl\(" -- apps/orchestrator/src/sandbox apps/orchestrator/src/recordings apps/orchestrator/src/skills apps/orchestrator/src/agent/agent-browser.service.ts` shows no direct sandbox fetch left outside `sandbox-fetch.ts`.
