# Scale Crewaid queue workers independently

Proposed implementation plan · 12 December 2026 · reviewed against `1efcd18` · §3–4 rewritten 16 December 2026 after the staging measurement

**Status.** Phases 1 and 2 shipped in PR #88 (released in 0.1.24, Dokploy fix in 0.1.25): `skills`, `artifacts`, `work` and `memory` run in headless pools, and Work wake-ups are durable through `PendingWorkTrigger`. Sections 3 and 4 replace the earlier plan to move turn-producing groups out of the server.

## Decision

Build `@crewaid/orchestrator` once and deploy the same image as **one HTTP API and independently sized, headless NestJS worker pools**. Keep Redis, BullMQ, Prisma, the existing job names and the existing pnpm/Turbo workspace. Start with skill compilation and revision. They are substantial model workloads with durable inputs and results, and neither needs a live desktop.

The first release should demonstrate that a second skills worker can take jobs while the API stays up. Next move periodic artifact cleanup and task creation. **Measure before distributing agent turns.** The measurement is in: turns stay in the combined server, which keeps them beside the user's sockets, computers and approvals. To add turn capacity, run several complete servers ("cells") and place each user on one (§3). Keep single-process self-hosting as the default.

```text
Desktop, webhooks, connectors
             │
             ▼
   API × 1 ─────── enqueue and maintain schedules ──────► Redis / BullMQ
      ▲                                                        │
      │                                               claim selected jobs
      │                                                        ▼
      └──── owner-scoped notifications ────────────── Workers × N
             Both use Postgres and the same artifact store
```

Separate deployment units give us independent CPU, memory, replica counts and restarts. Keeping two entrypoints in one workspace also keeps DI providers, Prisma generation, the open-core boundary, lint probes and the Docker build together. An `apps/worker` workspace becomes worthwhile if the worker later needs its own build or release cycle. At that point extract server-only modules into workspace packages first. Keep Nest, Prisma and BullMQ out of the Zod-only `packages/shared`.

**Scope.** Direct desktop chat currently calls `ChatSendService.start()` and `RunProducerService.execute()` in the accepting process. The first three phases leave direct chat, scheduled skill execution, background turns, live computer control and connector sockets there. Compilation creates a skill definition. Executing that skill is a separate operation with approvals and computer access.

## Inventory and migration order

Source paths are relative to `apps/orchestrator/src` unless otherwise indicated. Concurrency values are current per-process settings except where marked global. Measure capacity before increasing them.

| Proposed group | Current queue and jobs | Concurrency | Migration gate |
| --- | --- | --- | --- |
| `skills` | `skill.compile`, `skill.revise` in `skills/skills.module.ts` | 4 + 2 | Owner receives recording, skill and cloud usage updates. Revision crash recovery, metering, artifact reads and drain work. |
| `artifacts` | `artifact.reap` in `attachments/attachments.module.ts` | 1 | All processes see the same objects. Only the schedule owner can disable or drain the schedule. |
| `work` | `task.series` in `work/work.module.ts` | 4 | Each occurrence creates one task. Auto-start survives a crash between task creation and dispatch. |
| `interbot` | `bot.message` also carries `workflow.deadline` | 16 | Acknowledged deliveries lead to recoverable turns. Deadlines, cancellation and result relay survive redelivery. |
| `routines` | `routine.run` also carries `followup.run` | 16 | Preserve overlap rules, follow-up claims, turn settlement and skill replay ownership. |
| `proactive` | `crewaid-proactive-sweep` in `proactive/proactive.queue.ts` | 1 sweep, up to 4 accounts at once | Preserve per-user claims, quiet hours, prep limits and notifications. |
| `telegram` | `telegram.channel.0` through `.7` and `telegram.channel.scan` | 1 globally per queue | Preserve lane ordering, deduplication, early push delivery, fallback scan, cleanup and reconciliation. |

Six feature modules register seven Nest-managed queues. Telegram creates nine raw BullMQ workers when enabled. The PDF parser uses a local Node worker thread and is outside this split. `SKILL_COMPILE_WORKER` currently controls both skills queues. `ROUTINE_WORKER` controls routines and task series, including their boot reconciliation. The other flags are `BOT_MESSAGE_WORKER` and `TELEGRAM_WORKER`. Artifact and proactive consumers depend on Redis and their intervals.

## 1. Define process ownership before moving code

- [ ] Add a pure policy reader in `common/queue-config.ts`. Register new variables in `ENVIRONMENT_VARIABLES` in `config/environment.ts`, document them in `infra/compose/.env.example` and pass them through `turbo.json` globalEnv. Include the existing `PROACTIVE_SWEEP_INTERVAL_MS` there. Preserve the combined-mode assertions in `environment-schema.test.ts`. Validate before creating the Nest module graph.
- [ ] Separate decisions for publishing, consuming, schedule reconciliation and global maintenance. Make registration conditional at the module boundary. Returning early from a processor can acknowledge and discard a job.
- [ ] Resolve policy once at the composition root. Pass it to Nest dynamic module factories instead of reading environment variables at file scope in six feature modules. Keep provider-only modules static and shared to avoid duplicate service instances. Test the matrix in-process, then boot compiled entrypoints in fresh processes to catch side effects from static imports. Isolate `vitest.config.mts` from developer queues and schedules.

| Proposed `CREWAID_PROCESS_ROLE` | HTTP and sockets | Enqueue | Consume | Global scheduling and recovery |
| --- | --- | --- | --- | --- |
| `combined` (default) | Yes | Yes | Current enabled groups, optionally narrowed during migration | Current behavior, including legacy opt-outs |
| `api` | Yes | Yes | Never | Yes, even with all consumers elsewhere |
| `worker` | No | Follow-on jobs as needed | Explicit `CREWAID_WORKER_GROUPS` only | Never |

Use a comma-separated group allowlist. In `combined`, an omitted list preserves current behavior. A list intersects with the currently enabled consumers, leaving scheduling intact. During migration use the list to move groups and leave legacy flags at their defaults. Require Redis when narrowing the list. Preserve current Redis-free combined behavior with no list, including inline revision, periodic fallback timers and explicit queue refusals.

In `api` and `worker` roles the role and group list are authoritative. Warn on conflicting legacy settings and remove them from split manifests. Reject an API with a group list, an empty or unknown worker selection, and missing Redis. A worker must reject groups that have yet to be migrated, disabled sweeps and unconfigured Telegram. Enable the final API-only deployment once every configured group can run externally.

**Never use an interval of zero to move a consumer.** Both `ArtifactReapScheduler.apply()` and `ProactiveSweepScheduler.apply()` remove their scheduler and call `drain(true)` when disabled. Only the scheduling owner may do this, and only for an intentional feature disable. Keep `ARTIFACT_REAP_ON_BOOT` on that owner.

### Queue registration and capacity

- [ ] Introduce one conditional `QueueCoreModule.forRoot(policy)` per Nest context. Remove all six feature-level Bull roots together. In `@nestjs/bullmq` 12.0.2, `BullRegistrar` reads one global extra-options token. Multiple roots make manual registration order-dependent. Include the same root in isolated feature test harnesses. No Redis in default combined mode means no Bull root.
- [ ] Keep feature queue contracts, job IDs, delays, retries and retention unchanged. Use [separate Redis connection policies](https://docs.bullmq.io/guide/connections) even in combined mode. Register the consumer queue once per name with blocking-compatible options (`maxRetriesPerRequest: null`). Give request-facing producers separate typed tokens and bounded Queue clients for the same name and prefix, using finite retries, offline queuing disabled and connection/command deadlines. Keep follow-on producers available until drain completes. Verify failed or ambiguous enqueue outcomes against durable state before retrying.
- [ ] Add a validated, positive `DATABASE_POOL_MAX` to `prisma/prisma-client.factory.ts`, the env inventory, example and Turbo. The installed pg pool defaults to 10 connections **per pool**, opened on demand. [Budget each pool](https://node-postgres.com/guides/pool-sizing) across peak replicas, including rollout overlap, separate Better Auth and temporary sealing clients, migrations and headroom. Check both client and server limits with pooled Postgres. Measure Redis connections including each worker's blocking connection, queue clients, bridges and all Telegram lanes against `maxclients`. Set replica ceilings before enabling autoscaling.

## 2. Build a standalone worker and ship the skills pool

- [ ] Add `worker.ts`, `worker/worker.module.ts`, `worker/bootstrap.ts` and the corresponding `ee/worker.ts` and `ee/cloud-worker.module.ts`. Add `start:worker` and `start:worker:cloud` scripts alongside the existing API scripts. Run compiled JavaScript. Validate role and edition against the entrypoint, retain the OSS edition guard and keep imports static. Use [NestFactory.createApplicationContext(WorkerModule)](https://docs.nestjs.com/standalone-applications) with structured logging and shutdown handling. Do not import `AppModule`, `CloudAppModule` or the HTTP bootstrap from the worker.
- [ ] Split configuration checks into common, HTTP and selected worker dependencies. A skills worker needs DB, Redis, the same credential keyring, artifact storage, model access and relevant cloud settings. Avoid requiring Better Auth secrets, the migration URL or sandbox control credentials for it. Ensure unused providers cannot initialize through module-level imports.
- [ ] Extract focused provider modules for skills producers, compile, revision, model resolution, artifacts, notifications and `AI_TELEMETRY` (currently provided by `BotsModule`). Add a transitive runtime-import probe from both worker entrypoints for Better Auth, HTTP roots, controllers, gateways and the Stripe client. Check the selected Nest provider graph at boot too. Keep the skills pool free of sandbox providers. Do not rely on environment defaults in tests to hide imports.
- [ ] Use [Nest BullMQ manual registration](https://docs.nestjs.com/application/queues) in consuming contexts. Install the shutdown coordinator, connect dependencies, verify the schedule owner's global limits and start event subscriptions before calling `BullRegistrar.register()` once when Nest processors are present. Start raw Telegram workers explicitly at the same barrier later. Verify a prequeued job cannot beat initialization.

### Cloud worker without Stripe credentials

- [ ] Extract `EntitlementLedgerService` in `ee/billing/`. Have the HTTP billing service and included-model meter share its database-backed entitlement calculation (user role and subscriptions), usage reads, reservation and settlement transactions over `UsageLedger` and `ModelCharge`. Preserve allowance checks, concurrent spend limits and settlement idempotency. Keep the production API's existing Stripe validation.
- [ ] Provide a narrow cloud worker configuration for `CREWAID_OPENROUTER_API_KEY`, `CREWAID_INCLUDED_MODEL` and `CREWAID_UTILITY_MODEL`, using the same defaults and validation as the API. Read speech configuration only for workloads that require it. Avoid importing `BillingModule`, constructing `BillingService` or running `readBillingConfig` on workers. Keep Stripe, subscriptions sync, cleanup, sandbox metering and voice controllers in the API. Bind `INCLUDED_MODELS` consistently across roles and fail closed on configuration mismatch. Test cloud with included models, bring-your-own models and development billing disabled. Keep core free of EE imports.

### Desktop and channel notifications

`agent/turn-event.bus.ts` returns early when no sockets are connected. Publish worker notifications before that early return. The existing `agent/persistence/run-event-log.ts` bridge covers SSE wakeups and cancellation only.

| Event class | Delivery rule |
| --- | --- |
| First release | Relay `recording.state`, `skill.compiled` and user-scoped `usage.notice`. Test the 80% and 100% model thresholds for two accounts, including a notice without a bot ID. |
| Transient changes and deleted rows | Carry a minimal snapshot captured at emission, including the authoritative audience when the row will disappear. Cover `message.deleted`, `bots.changed`, `error`, `sandbox.state` and `approval.resolved`. A later lookup can return a different state or no row. |
| Sensitive fields | Allowlist wire metadata per event. Rehydrate from sealed records when possible. Protect any required transient payload with authenticated encryption. Never put raw message bodies, replies, arguments, error details or credentials on an unprotected channel. |
| Business actions | Persist durable intents transactionally. A notification can wake a reader. Losing that notification must not lose the action. |

Use versioned, deployment-scoped envelopes with a stable event ID, source, explicit bot or account audience and protected routing metadata. Authenticate the source. Validate the envelope and `ServerFrameSchema`, resolve ownership where possible, enforce live socket session checks, preserve order per bot from a producer and deduplicate. Deliver locally once. A received frame must never republish or invoke internal listeners. [Redis Pub/Sub can lose messages](https://redis.io/docs/latest/develop/pubsub/), so reconcile durable state on reconnect and after detected gaps. Include discovery of new runs and outstanding approvals before moving turns.

### Crash recovery and drain are first-release requirements

- [ ] Preserve the recording and revision job IDs and terminal write checks. Today a redelivered revision sees `RUNNING`, returns successfully and can leave the operator waiting for the 15-minute stale-on-read fallback. Add a renewable, expiring claim with an attempt identifier. Check it on heartbeat and failure, and again inside the draft creation and settlement transaction. Protect active claims from stale readers and old failure callbacks.
- [ ] Give the API a bounded periodic reconciler for expired claims, even if BullMQ has removed the job. Fail an abandoned revision visibly within one lease plus a reconciliation interval. A redelivery counter such as `attemptsStarted` cannot prove owner death. Test simultaneous claims, stale completions and death after provider dispatch. For compilation, retain the `COMPILING` transaction check. Record the start of paid work before calling out so `recoverStrandedCompilations()` and stalled-job delivery can distinguish unstarted work from an uncertain charge. Require an explicit retry for uncertain results.
- [ ] In `worker/bootstrap.ts`, install one idempotent SIGTERM/SIGINT handler. Keep Nest's automatic signal hooks off in this context. The pinned Bull explorer awaits worker close during module destruction, but dependency teardown order and detached work need an explicit barrier. Mark unready, stop new intake on **all local** Nest and raw workers concurrently, await active jobs and tracked follow-on work, flush notifications, then call `app.close()` once. Keep Prisma, producer queues, Redis bridges and lease renewal alive until then. Avoid a global queue pause.
- [ ] Track admission, detached runs, task dispatch and async listeners from creation through settlement. Wait until no new work can be added and the registry is empty. `TaskStartService.settled()` alone snapshots the existing dispatches. Use the same pre-close barrier when draining combined consumers during cutover.
- [ ] Set an explicit [Compose stop_grace_period](https://docs.docker.com/reference/compose-file/container-spec/#stop_grace_period) in every split manifest. The 10-second default is too short. A compile can make a truncation check and two generation calls, each with a 180-second deadline. Size the grace period from the whole job and cleanup budget. [BullMQ close has no built-in TypeScript timeout](https://docs.bullmq.io/guide/workers/graceful-shutdown). Bound the drain below the platform deadline and test forced termination, abandoned claims and stale writes.

**First deployment gate** — Stop the skills pool, submit work, then start two replicas. Both must process distinct jobs while the API PID stays unchanged. Verify one durable version per success, correct metering and tenant isolation. Send SIGTERM during a final database write and SIGKILL after a revision claim. Prove clean completion in the first case and bounded recovery in the second. Boot cloud workers with Stripe and Better Auth credentials absent.

## 3. Scale turns with cells

**Why not move turns to workers.** The staging benchmark (2 vCPU, mock model) saturated one orchestrator at 20–30 concurrent turns: about 90% of one core, 25 MiB per active stream, with Postgres, Redis and RAM far from their limits. Direct desktop chat hit the same ceiling as background routines and is 83% of production turn time. Moving `interbot`, `routines`, `proactive` and `telegram` to workers would relieve about 17% of the load. It would also need a controller-free turn runtime, a computer-owner RPC for the Instabox and Runtime tunnels, the browser and machine processes, and cross-process approvals.

**The cell model.** A cell is one complete deployment: a `combined` orchestrator, its own Redis, and optionally its own `worker-skills` and `worker-ops` pools. Each user is placed on exactly one cell. All of that user's HTTP, SSE, WebSocket, screen-stream and connector traffic goes there, along with their turns, schedules and computers. A turn never needs anything from another cell, so turn ownership stays in one process as it is today. Hermes hosts the same way: one gateway per user, claimed from a warm pool. The schema has no cross-user data (no organization, team or sharing models), so cells share nothing a turn reads besides Postgres.

```text
Desktop ── sign-in ──► api.crewaid.io (home cell c1) ── session says: your cell is c2
   └── every request, SSE, WebSocket, screen stream, connector ──► c2.api.crewaid.io
External webhooks ──► api.crewaid.io ── forward to owner's cell ──► c2 (private network)

Per cell: orchestrator (combined) + Redis + optional worker pools
Shared:   Postgres, artifact store, credential keyring, model credentials, Better Auth secret
```

### Cell identity and placement

- [ ] Add a pure reader `common/cell-config.ts` beside `common/process-policy.ts`. It reads `CREWAID_CELL_ID` (`^[a-z][a-z0-9-]{0,15}$`), `CREWAID_HOME_CELL_ID`, `CREWAID_CELL_ORIGIN` (this cell's public https origin) and `CREWAID_CELLS` (`id=publicOrigin|internalUrl`, comma-separated). Register them in `ENVIRONMENT_VARIABLES`, `infra/compose/.env.example` and Turbo `globalEnv`. All unset means **single-cell mode**: every check in this section is a no-op and self-hosting is unchanged. Reject a partial set, a cell list without the home or current cell, a non-https public origin outside development, and duplicate ids.
- [ ] Add an additive `CellAssignment` model: `userId` (primary key, relation to `User` with a `cell CellAssignment?` back-relation), `cellId`, `epoch Int @default(0)`, `movingTo String?`, `updatedAt`. A missing row means the home cell, so existing users need no backfill. Update the Prisma allowlists and `schema-contract.test.ts`. Add `CellDirectory.cellFor(userId)` with an in-process cache of at most 5 seconds, keyed by epoch.
- [ ] Place new users in a Better Auth `user.create.after` hook in core `auth/`. When `CREWAID_CELL_PLACEMENT` lists open cells and the sign-in came from a cell-aware desktop (`X-Crewaid-Cell-Aware: 1`), assign the open cell with the fewest assigned users. Otherwise leave the user on home. Never auto-move existing users.

### Route every request to the owner's cell

- [ ] Add a global `CellGuard` after session authentication and before `ResourceOwnershipGuard`. A user whose cell is not this one gets `421 Misdirected Request` with `{ code: 'wrong_cell', cellOrigin }`. Define `WrongCellResponseSchema` in `packages/shared` with a valid/invalid fixture pair. A user with `movingTo` set gets `503` with `Retry-After`. A client without `X-Crewaid-Cell-Aware` gets `426 Upgrade Required` instead of 421, so an old desktop build shows an update prompt rather than failing silently.
- [ ] Apply the same decision before the WebSocket upgrade in `ws/ws.gateway.ts` and `connectors/connector-ws.host.ts`. In `screen/screen-stream.host.ts`, resolve the stream token's owner and check that cell. Refuse the handshake with the HTTP status instead of accepting and closing.
- [ ] Add `test/cell-route-coverage.test.ts`, modelled on the ownership route coverage test. Every route is authenticated (so `CellGuard` applies) or `@Public()` with a declared `@CellIngress('local' | 'any' | 'owner' | 'home')`. Current public ingress:

| Route | Policy | Reason |
| --- | --- | --- |
| `GET /health` | `local` | Reports this process only. |
| `/api/v1/auth/*`, including the Stripe webhook `auth/stripe/webhook` | `any` | Better Auth and subscription rows are database-only. |
| `GET /mcp/oauth/callback` | `any` | `McpOAuthFlow` is a row. Verify that completion has no in-memory effect on the owner's MCP connections; if it does, make it `owner`. |
| `POST /hooks/:botId/:hookId` | `owner`, forwarded | Users paste this URL into other services, so it stays on the home origin. |
| `POST /channels/telegram/bots/:telegramBotId/webhook` | `owner`, direct | The owner cell registers its own origin with `setWebhook`. Forward deliveries that still arrive at home during a move. |
| `POST /channels/telegram/manager/webhook` | `home` | There is one manager bot. Any per-user effect goes through durable state or is forwarded. |

- [ ] Add `CellForwarder` for `owner` routes on the home cell. It proxies to the owner's `internalUrl` with the raw body and signature headers unchanged (HMAC, `X-Telegram-Bot-Api-Secret-Token`) and adds `X-Crewaid-Cell-Hop: <home id>`. A request that already carries the hop header is handled locally or refused with 503, never forwarded twice. Handlers keep verifying their own signatures. Internal URLs are reachable only on the private network.
- [ ] Make every URL the server mints for itself use the cell origin. `telegramBotWebhookUrl` reads `config.publicUrl`, so set it to `CREWAID_CELL_ORIGIN`. Do the same for screen-stream URLs and connector `serverUrl`. Bot webhook URLs shown to users keep the home origin.

### Desktop follows its cell

- [ ] Sign-in stays on the packaged `crewaid.orchestratorUrl` (the home origin). Add an optional `cellOrigin` to the session response schema, so old servers and old desktops still parse it. Store it per account through `guardedIpc` in the main process. Use it for the `renderer/api/` client, `renderer/chat/crewaidChat.ts`, the WebSocket, screen streams and `localConnectorStore`'s `serverUrl`. On `421 wrong_cell`, adopt the returned origin and retry once.
- [ ] Accept a cell origin only if it is `https:` and its host is the home host or a subdomain of it (`c2.api.crewaid.io` under `api.crewaid.io`). Otherwise keep the home origin and log. The session token must never be sent to another site. Test this in `edition.ts`'s suite with a foreign host, plain http, a look-alike suffix (`api.crewaid.io.evil.com`) and a valid subdomain.
- [ ] Release the cell-aware desktop before opening any second cell for placement.

### Scope background work to the cell

Classify every timer, boot repair and BullMQ schedule:

| Class | Rule | Current sites |
| --- | --- | --- |
| Local | In-process state only. Unchanged. | WebSocket revocation sweep, connector heartbeats, SSE keepalive, lease renewals (run, skill job, memory job, sandbox, lifecycle), worker health |
| Owner | Per-user durable state. Queries are filtered to this cell's users, and schedules live in this cell's Redis. | Run recovery (`chat/run-recovery.service.ts`), delegated-run sweep (`interbot/delegate-task.service.ts`), workflow deadline recovery, routine and task-series boot reconciliation, `PendingWorkTrigger` dispatch, proactive sweep, Telegram lanes, scan and webhook registration, memory reconciler and distillation, skill job reconciler and recording recovery, sandbox pause recovery, health, idle and workspace sweeps, sandbox metering |
| Global | User-agnostic maintenance. Runs on the home cell only. | Run-event retention, artifact reaper, the artifact, sandbox, Stripe-customer and Composio deletion outboxes, account cleanup, message resealing |

- [ ] Add `cellUserWhere()` in `common/cell-scope.ts`. It returns a Prisma relation filter on `User.cell`: `cellId` equals this cell, or no assignment when this cell is home. In single-cell mode it returns `{}`. Apply it to every owner-class query. In integration tests, seed users on two cells and assert that each sweep on cell A leaves cell B's rows, schedules and computers untouched. Sandbox sweeps must never open a tunnel for another cell's user.
- [ ] Run the global class only where `CREWAID_CELL_ID === CREWAID_HOME_CELL_ID`. Check that each global sweep stays correct if two processes overlap during a deploy, using its row locks or conditional writes, and fix any that don't. If the home cell later needs failover or overlapping rollouts, move this gate to `@nestjs/locks` `@LeaderElection` with a Postgres store.
- [ ] Give each cell its own Redis, so queues, schedules, job IDs and the cross-process event bus cannot collide. Keep the default `CREWAID_BULL_PREFIX` and `CREWAID_REDIS_BUS_PREFIX`. If cells ever share a Redis, require a distinct prefix pair per cell at startup.

### Move a user between cells

Not needed for the first extra cell, because new users fill it. Build it before rebalancing existing users.

- [ ] Add `cell:move <userId> <cellId>` as a standalone Nest application context, like the worker entrypoint. The steps, each safe to rerun after a crash:
  1. Set `movingTo`. Both cells now answer 503 for that user.
  2. The source stops admitting the user's turns and waits for active turns, skill runs and approvals to settle within a drain budget. Otherwise it clears `movingTo` and aborts.
  3. The source removes the user's BullMQ schedules and Telegram webhook registrations, closes their sockets with a "moved" close code and closes their computer tunnels the pause-safe way.
  4. Flip `cellId`, increment `epoch` and clear `movingTo` in one conditional write.
  5. The target reconciles the user: schedules, Telegram `setWebhook` to its origin, and pending Work triggers.
- [ ] Test an idle move, a move during a running routine (waits or aborts), a crash before and after the flip, a Telegram update arriving mid-move, and a desktop that reconnects during the move.

### Scheduled skill approvals (independent of cells)

Fix the existing single-process approval path. Cells don't change it, because approvals stay in the owner's cell. Prototype steps 2–4 on `@nestjs/workflows`: a skill run as a workflow instance that waits for an approval signal or its expiry, with the decision signalled in the same transaction that records it. Adopt it only if it fits `PrismaService`'s sealing extension and the Prisma allowlist.

1. **Exercise the real client path.** `agent/policy/proposal-store.ts` stores a skill proposal in `RunInterrupt`. The policy prompt uses that row's ID. `TurnControlService.respondToApproval()` returns `wrong-route` for any owned matching row before checking the local waiter. The skills integration test calls the hub directly. The desktop reducer ignores `approval.requested` and `ChatThread` answers native interrupts. Add a combined-mode test from a scheduled ASK skill through actual desktop presentation and response, including reconnect. Explicitly distinguish skill and chat prompts. Preserve native chat resume and reject cross-route answers.
2. **Give the run a durable identity.** Link the standalone `SkillRun` to its policy-created `AgentTurn`, distinguish it from chat and delegated runs, and claim the bot atomically. Track owner, epoch and expiry from acceptance through approval and execution. Exclude its synthetic trigger ID from chat recovery, which reads a real message. Cover interrupted skill waits.
3. **Make decisions durable.** Persist the answer or cancellation against the pending proposal with an owner-scoped conditional write. Wake the waiter by ID and poll for missed signals. Revalidate edited arguments, current grants and skill revision before claiming dispatch once. Propagate Stop to the skill's abort signal and bridge, and serialize Stop against approval and dispatch. On shutdown, settle or durably park approval waits before the drain deadline.
4. **Recover deliberately.** Replace `SkillRunService.recoverInterruptedRuns()`'s blanket failure with expiry-based recovery for standalone and turn-owned skill runs. Settle the skill, its standalone turn and pending interrupts together, release only its own `activeKey` and restore bot status conditionally. Never replay uncertain desktop actions. Test process death during approval and execution, duplicate decisions, foreign users and a subsequent turn on the same bot.

## 4. Decide when to add a cell

- [ ] Emit a `cell.load` structured log every 60 seconds, with no customer content. Include it in the readiness heartbeat from §5. Fields: active turns by trigger (chat, routine, interbot, proactive, telegram), event-loop delay p99 from `perf_hooks.monitorEventLoopDelay`, process CPU, RSS, chat time-to-first-token p95 and `/health` p95. Keep public `/health` unchanged.
- [ ] Add a cell when any of these holds for 15 minutes at peak: at least 15 active turns, CPU at 70% of one core, event-loop delay p99 of 100 ms, chat time-to-first-token p95 of 2 s, or `/health` p95 of 100 ms.

**Sizing.** One orchestrator is one Node event loop, so it uses about one core however large the VPS is. A bigger VPS adds turn capacity only by hosting more cells, or through faster single cores. Budget one vCPU and about 1.5 GiB per cell, plus one vCPU and 2 GiB for Redis, Traefik, worker pools and the OS. These figures come from the mock-model benchmark. Real turns with tools, browser observation and screen streaming cost more, so re-derive them from `cell.load` before buying.

| Cells | VPS | Concurrent turns (mock model) |
| --- | --- | --- |
| 1 (today) | 2 vCPU, 8 GB | 20–30 |
| 2 | 4 vCPU, 8 GB | 40–60 |
| 4 | 8 vCPU, 16 GB | 80–120 |

Beyond one VPS, or for fault isolation, run cells on separate servers on a private network. Forwarding needs the internal URLs, and every cell must reach Postgres and the artifact store. Budget `DATABASE_POOL_MAX` across all cells and their workers.

**Rollout.**

1. Ship the cell-aware server with the cell variables unset. Nothing changes.
2. Ship the cell-aware desktop.
3. Set `CREWAID_CELL_ID=c1` and `CREWAID_HOME_CELL_ID=c1` on the current stack. Resize the VPS to 4 vCPU. Add `c2` as a second Dokploy Compose project from the same split Compose file, with its own Redis, its own domain `c2.api.crewaid.io` and the shared database and artifact settings. List `c2` in `CREWAID_CELL_PLACEMENT`.
4. Move existing users only when cells need rebalancing.

**Rollback.** Remove `c2` from `CREWAID_CELL_PLACEMENT`, move its users to `c1` with `cell:move`, then remove the project. `c1` depends on nothing in `c2`.

## 5. Deploy, observe and roll back

Apply these steps to the first skills release and repeat them for each group. The commands below illustrate the proposed interface once implemented. They assume an already-built self-hosted image, normal application configuration and Redis.

```sh
# First cutover. Keep other consumers in the existing server.
CREWAID_PROCESS_ROLE=combined CREWAID_WORKER_GROUPS=artifacts,work,interbot,routines,proactive,telegram node apps/orchestrator/dist/main.js

# Independent service. Start one replica, then increase to two under load.
CREWAID_PROCESS_ROLE=worker CREWAID_WORKER_GROUPS=skills node apps/orchestrator/dist/worker.js

# A second cell (§3): the same combined server with its own Redis and origin.
CREWAID_CELL_ID=c2 CREWAID_HOME_CELL_ID=c1 CREWAID_CELL_ORIGIN=https://c2.api.crewaid.io \
  CREWAID_CELLS='c1=https://api.crewaid.io|http://c1-orchestrator:3000,c2=https://c2.api.crewaid.io|http://c2-orchestrator:3000' \
  node apps/orchestrator/dist/main.js
```

- [ ] Add an opt-in split deployment using `infra/dokploy/Dockerfile` and a Compose override for the chosen provider. Keep the existing API service name and public health check. Select `dist/ee/worker.js` for cloud workers. Branch on role in `infra/dokploy/orchestrator-entrypoint.sh` before requiring the migration URL, preserving release version and edition checks. Run migrations once via the existing API entrypoint or a release job. Workers start after schema readiness, skip migrations and expose no public port. Keep the default self-host CLI and single-orchestrator templates working.
- [ ] Use a separate scalable service per workload that needs independent capacity. A worker may host several low-volume groups. Validate coverage for all enabled queues before cutover. Keep edition, queue namespace, DB, artifact storage and keyring consistent. Use a worker environment allowlist so API-only secrets never enter the container. Workers never take computer actions and never get the Docker socket.
- [ ] Report a per-instance readiness heartbeat with expiry, version, selected groups and consumer connection state. Use a local process health probe for the headless container. Mark unready during drain or lost dependencies. Alert on missing consumers, oldest ready job age, growing backlog, failures, stalls, delayed-job lateness, detached runs and schedule reconciliation errors. Log role, queue, job ID, duration and outcome without customer content. A healthy API Redis check cannot establish worker readiness.
- [ ] Run the Phase 2 drain tests on the actual deployment platform. Verify the signal reaches Node and the effective grace period covers cleanup. Scale down one replica while another continues taking jobs.
- [ ] Measure queue wait and service time, API p95 latency, DB pool usage, Redis connections, memory, model limits and sandbox capacity at one and two replicas. Two skills replicas allow up to eight compiles plus four revisions concurrently. Set fleet caps before autoscaling. Grow a pool on sustained ready-job age and backlog, shrink after a cooldown and drain. Keep at least one consumer for enabled scheduled work. Turn capacity grows by adding cells on the §4 triggers.
- [ ] Update `docs/DEVELOPMENT.md`, `docs/RUNBOOK.md`, `docs/TELEGRAM.md` and deployment instructions. Replace the existing single-orchestrator consumer advice only for groups proven safe at multiple replicas.

**Cutover.** Deploy compatible code in combined mode first. For each group, stop local intake and drain the old consumer, keep producers and schedules enabled, then start the new pool against the same Redis. A short queued backlog is acceptable. Check oldest job age and business outcomes before growing the pool. `interbot`, `routines`, `proactive` and `telegram` stay in the combined server; §3 scales them with cells.

**Rollback.** Stop intake on the affected pool, drain it and restore that group to the combined server on the same compatible image. Keep other pools running. To restore fully combined mode, drain all external pools and remove the group allowlist. Preserve queue contents, schedules, job IDs and additive schema changes. Verify that outstanding work settles and no duplicate side effects appear.

## Verification and release criteria

- [ ] Unit tests cover role precedence, invalid env, missing Redis, disabled features, queue contracts and unchanged combined defaults. Add a registration test for every group, including raw Telegram workers. Ensure booting an unrelated worker leaves seeded jobs and schedules untouched.
- [ ] Extend the existing skill compile, revision, reaper, routine, Telegram, turn-event, run-lease and run-event-log suites. Run a separate multi-process integration test with compiled entrypoints, disposable Postgres and Redis, a shared artifact store and deterministic fake external providers. Isolate it from the developer's queues. Require infrastructure in CI so skipped database tests cannot count as a pass.
- [ ] Exercise one API with zero, one and two workers. Prove the API never consumes in API mode, workers never listen publicly, schedules are unique, both workers handle jobs, and restarting either role leaves the other role's live work intact. Disconnect Redis, kill an active worker, restart the API during a skill run, and exercise rollback with queued and delayed work.
- [ ] Run two cells against one disposable Postgres with separate Redis instances. Prove that a user's HTTP, SSE, WebSocket and screen-stream requests on the wrong cell get 421 or 426, that forwarded webhooks reach the owner exactly once, and that each cell's owner-class sweeps and schedules ignore the other cell's users.
- [ ] Verify owner-only WebSocket events, reconnect recovery, SSE replay, remote cancellation, approvals, tool parity, usage metering and the absence of duplicate durable results. Compare the same job mix before and after scaling, recording throughput and API latency with the same API instance count. Treat provider throttling or pool exhaustion as a capacity limit.
- [ ] Run `pnpm db:generate`, apply migrations to the disposable database, run `pnpm --filter @crewaid/orchestrator test` with required integration variables, then `pnpm pre-review`, guard probes and the core-only CI build. Exercise the updated Compose health checks and graceful scale-down.

**Done when** a deployment can add, drain or replace a worker replica without restarting its API, `skills`, `artifacts`, `work` and `memory` have tested consumers outside the API, adding a cell takes configuration and no code change, a user's traffic and background work stay on their cell, and the single-process installation still passes its existing tests.
