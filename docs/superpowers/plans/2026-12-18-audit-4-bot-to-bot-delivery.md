# Audit plan 4: bot-to-bot delivery — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A message one bot sends another either starts the receiver's work or tells the sender it did not, and a requester never waits forever for an answer that already arrived.

**Architecture:** Four fixes in `apps/orchestrator/src/interbot/`. A relayed result no longer counts as a peer's question, so a follow-up to it expects a reply by default. A failed turn admission is retried through the job's own retries, and a deduplicated retry admits the turn it missed. A request answered by the teammate's own `send_message` counts as answered. Deliveries survive a Postgres outage of about a minute, and their failure notice gets its own retries.

**Tech Stack:** TypeScript (strict), NestJS, BullMQ 6.3.4, Prisma 7 / Postgres 16, Vitest 4.

**Spec:** `docs/reviews/audit-2026-12-18/merged-findings.md` — entries M-115, M-116, M-117, M-290 (context in `docs/reviews/audit-2026-12-18/REPORT.md` §5 "Has to be told twice" and §8). Audited at `a6ef57d`.

**Decision recorded here (M-116):** the owner asked to keep the current design only if it holds up. It does not. Its premise is that the message "is in the history of the next turn anyone starts there". In a bot-to-bot chain nobody else starts that turn, so the sender waits on a receiver that never runs. The fix keeps the design's real constraint: a retry must never write the message twice. It retries only the admission. A run's own failure still never retries the job.

## Global Constraints

- Strict TypeScript: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code. No new dependencies.
- Comments explain why; never audit IDs, tickets or who asked.
- A delivery is written once: the only throw before the row exists is the row's own creation, and nothing after it may create the row again (existing invariant, kept).
- Prisma calls are audited by enclosing function: any new or changed call site updates `test/prisma-allowlist.test.ts` in the same task. Never filter on sealed columns (`Message.content`, `Message.parts`).
- Nullable column filters: `NOT: { deliveryKey: { startsWith: … } }` drops rows whose `deliveryKey` is `NULL`; write `OR: [{ deliveryKey: null }, { NOT: { deliveryKey: { startsWith: … } } }]` where nulls must stay.
- Retry schedule (from the outage the spec describes): `DELIVERY_ATTEMPTS = 8`, `backoff: { type: 'exponential', delay: 500 }` — waits of 0.5, 1, 2, 4, 8, 16, 32 s, about 63 s in all — for both delivery and workflow-deadline jobs.
- DB-backed suites: `DATABASE_URL=… REDIS_URL=… pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism <file>`.

## Review Focus

1. A bot that answers a relayed result with a plain "thanks" and no `expectReply` — expect a turn for the peer, still bounded by the chain's hop and pester limits (pinned in Task 1).
2. A receiver that is mid-turn when the retried admission arrives — expect the message deferred, as a first delivery would be, not a second turn (pinned in Task 2).
3. A request whose teammate messaged the requester before the request row existed, e.g. a reply that raced the request — expect it not counted as the answer (pinned in Task 3).
4. Postgres down for the whole retry window — expect the sender's failure notice posted once Postgres returns, within the notice's own retries (pinned in Task 4).
5. A worker drain during the notice retries — expect the drain to wait for them, bounded (pinned in Task 4).

---

### Task 1: A relayed result is not a peer's question

**Files:**
- Modify: `apps/orchestrator/src/interbot/chain-budget.service.ts` (`isDirectReturn`, lines 98–117)
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts` (only if the audited shape changes)
- Test: `apps/orchestrator/test/m7-qa-02-round-trip.integration.test.ts`

**Interfaces:**
- Produces: `isDirectReturn(userId, chainId, triggerMessageId, fromBotId, toBotId): Promise<boolean>` keeps its signature and now also requires the trigger not to be a relayed result: `OR: [{ deliveryKey: null }, { NOT: { deliveryKey: { startsWith: 'result:' } } }]` added to its `where`. Result keys are built by `resultKey` in `bot-result-relay.service.ts:342` as `result:<requestId>:<botId>`.

- [ ] **Step 1: Write the failing test** next to `'carries a question to B and its answer back to A, in both conversations'`:

```ts
it('starts B again when A follows up on B’s relayed result without saying it expects a reply', async () => {
  // A asks B (request row), B answers → result row in A's conversation with deliveryKey `result:<R>:<A>`.
  // A's next turn calls send_message to B with no expectReply.
  // Expect: the stored row in B's conversation has expectReply true, and B gets an AgentTurn triggered by it.
});
it('still treats a reply to a genuine peer question as a reply', async () => {
  // B messages A with expectReply true (not a result). A answers with send_message, no expectReply.
  // Expect: A's row in B's conversation has expectReply false.
});
```

- [ ] **Step 2: Run and see the first fail** — expected `expectReply` false and no turn for B.

- [ ] **Step 3: Add the result-key exclusion** to `isDirectReturn` (nulls kept, per Global Constraints).

- [ ] **Step 4: Run the file, `test/m10-work-tools.test.ts` and `test/prisma-allowlist.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(interbot): a follow-up to a relayed result expects a reply"`

---

### Task 2: A delivery whose turn could not start is retried until it starts

**Files:**
- Modify: `apps/orchestrator/src/interbot/bot-message.delivery.service.ts` (dedupe branch at lines 348–355; admission block at lines 431–462)
- Modify: `apps/orchestrator/src/interbot/bot-message.processor.ts` (`notifyFailure` copy for this case)
- Modify: `apps/orchestrator/src/interbot/chain.ts` (add `turnNotStartedNotice` beside `deliveryFailedNotice`, line 235)
- Test: `apps/orchestrator/test/m7-delivery.integration.test.ts`, `apps/orchestrator/test/bot-message-processor.test.ts`

**Interfaces:**
- Produces:
  - `export class TurnAdmissionError extends Error` (in `bot-message.delivery.service.ts`): thrown when `dispatchStored` rejects for a stored row; carries `messageId: string`.
  - `private async admit(job: BotMessageJobData, receiverId: string, row: { id: string; content: string }, options?: { awaitTurn?: boolean }): Promise<void>` — the existing admission block, moved. With `awaitTurn` (or no `dispatchStored`) it keeps today's catch-and-log, because `startStored` waits on the whole run and a run's own failure must not retry the job. With `dispatchStored` it rethrows as `TurnAdmissionError`.
  - `export function turnNotStartedNotice(receiverName: string): string` in `chain.ts`, returning exactly: `` `${receiverName} has your message but could not start working on it. It will read it the next time it runs.` ``
- Behaviour: on the deduplicated branch, when the stored row has `expectReply === true`, call `admit` again (frames, receipts and workflow side effects stay skipped, as today). `claimStored` already answers `joined` for a trigger a run has claimed and defers when the bot is busy, so a repeat admission never starts a second turn.

- [ ] **Step 1: Write the failing tests**
  - `m7-delivery.integration.test.ts`: `'retries a delivery whose turn admission failed, and starts the turn on the retry'`. Spy `TanStackTurns.dispatchStored` to reject once, then pass through. Run `deliver` twice with the same job (the second simulates BullMQ's retry). Expect the first call to reject with `TurnAdmissionError`, the second to return `{ kind: 'delivered', deduplicated: true }`, exactly one stored row, and one `AgentTurn` triggered by it.
  - Same file: `'defers, not doubles, a retried admission while the receiver is mid-turn'`. The receiver has a running turn; the retried admission is deferred (no second `AgentTurn`).
  - `bot-message-processor.test.ts`: `'tells the sender the receiver has the message but could not start, on the last attempt'`. With `job(DELIVERY_ATTEMPTS)` and a `TurnAdmissionError`, the posted notice equals `turnNotStartedNotice('B')`, not the "could not be delivered" copy.

- [ ] **Step 2: Run and see them fail**

Run: `DATABASE_URL=… REDIS_URL=… pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/m7-delivery.integration.test.ts test/bot-message-processor.test.ts`

- [ ] **Step 3: Implement** `admit`, the dedupe-branch re-admission and the processor's copy choice (`error instanceof TurnAdmissionError`). Rewrite the comment above the admission block: it currently says a turn that never started "is not lost". Say instead that admission is retried by the job because no other turn may come.

- [ ] **Step 4: Run both files plus `test/p2-multiagent-and-channels.integration.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(interbot): retry a delivery until the receiver's turn is admitted"`

---

### Task 3: A request answered by the teammate's own message is answered

**Files:**
- Modify: `apps/orchestrator/src/interbot/bot-result-relay.service.ts` (`awaitingOwnRequests`, lines 139–163)
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`
- Test: `apps/orchestrator/test/m7-qa-02-round-trip.integration.test.ts`

**Interfaces:**
- Produces: `awaitingOwnRequests(userId, chainId, botId): Promise<boolean>` keeps its signature. A request row `R` (sent by `botId` to teammate `T`) is answered when **either** the `result:R:<botId>` row exists in `botId`'s conversation **or** `T` wrote a BOT message in this chain into `botId`'s conversation with `createdAt > R.createdAt`. The second test is the same one `messagedRequester` (line 312) uses for suppression, seen from the requester's side. Select `{ id, createdAt, conversation: { select: { botId: true } } }` for the asked rows, and keep the query count bounded by the asked set.

- [ ] **Step 1: Write the failing test**

```ts
it('lets A answer its own asker once B replied by message and the result relay was suppressed', async () => {
  // Root R0 → A asks B (request R). B replies to A via send_message (FYI), then ends its turn with an empty final reply.
  // The relay suppresses result:R:A (messagedRequester true).
  // A's turn ends with a final answer → expect that answer relayed to whoever asked A (result row for R0 exists).
});
it('keeps waiting when B’s only message to A predates the request', async () => { /* createdAt ordering → still awaiting */ });
```

- [ ] **Step 2: Run and see the first fail** — A's answer is held (`awaitingOwnRequests` true forever).

- [ ] **Step 3: Implement** the either-or check and update the allowlist entry for `awaitingOwnRequests`.

- [ ] **Step 4: Run the file and `test/prisma-allowlist.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(interbot): a teammate's direct reply counts as the answer to a request"`

---

### Task 4: Deliveries and their failure notice survive a minute of database outage

**Files:**
- Modify: `apps/orchestrator/src/interbot/bot-message.queue.ts` (`DELIVERY_ATTEMPTS` and its comment, line 110; delivery `backoff`, line 183; workflow-deadline `backoff`, line 201)
- Modify: `apps/orchestrator/src/interbot/bot-message.processor.ts` (`notifyFailure`)
- Test: `apps/orchestrator/test/bot-message-processor.test.ts`

**Interfaces:**
- Produces:
  - `export const DELIVERY_ATTEMPTS = 8;` and `export const DELIVERY_BACKOFF = { type: 'exponential', delay: 500 } as const;`, used by both `queue.add` calls.
  - `export const FAILURE_NOTICE_ATTEMPTS = 6;` and `export const FAILURE_NOTICE_FIRST_DELAY_MS = 1_000;` (in the processor). `notifyFailure` posts the notice and the model notification through `async function withRetries<T>(work: () => Promise<T>, attempts: number, firstDelayMs: number): Promise<T>`, which doubles the delay each time (1, 2, 4, 8, 16 s). When every attempt fails it logs `interbot.delivery.notice-lost` with job id, chain id and sender id, never the message content.

- [ ] **Step 1: Update and add tests**
  - Change `'bounds attempts so a blip recovers and a real failure still ends'` to assert `attempts === 8` and `backoff` equals `{ type: 'exponential', delay: 500 }`.
  - `'posts the failure notice once the database is back'` (fake timers): `notice.post` rejects twice, then resolves. After advancing 1 s + 2 s the notice has been posted exactly once.
  - `'logs, and does not throw, when the notice can never be written'` — six rejections give one `notice-lost` log and a resolved promise.
  - `'a drain waits for the notice retries'` — with a fake `WorkerDrainService` whose `followOn` records the promise, the recorded promise settles only after the retries.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/bot-message-processor.test.ts`

- [ ] **Step 3: Implement** the constants, both `backoff` values and `withRetries`. Rewrite the `DELIVERY_ATTEMPTS` comment around the new window: about a minute of machinery failure is absorbed, and what outlasts it reaches the sender through retried notices.

- [ ] **Step 4: Run the file and `test/m7-delivery.integration.test.ts`** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "fix(interbot): ride out a minute of database outage before giving up on a delivery"`

---

### Task 5: Full gate

- [ ] `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, `node tools/guard-probes/run-probes.mjs` and `node scripts/check-pins.mjs` pass with `DATABASE_URL`, `REDIS_URL` and `ARTIFACT_DIR` set.
- [ ] `git grep -nE "M-(11[567]|290)" -- apps packages` returns nothing.
