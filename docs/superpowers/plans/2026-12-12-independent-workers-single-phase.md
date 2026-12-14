# Independent NestJS Queue Workers (2-Wave) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** — Scale seven BullMQ queue groups independently of the HTTP/WebSocket server. Ship `skills` first, then `artifacts` and `work`. Measure production load before distributing `interbot`, `routines`, `proactive` and `telegram`. Each group can roll back independently.

**Architecture** — Build `@crewaid/orchestrator` once. Run the same image with `dist/main.js` or `dist/ee/main.js` for the server and `dist/worker.js` or `dist/ee/worker.js` for headless workers. Keep one BullMQ configuration root per consuming Nest context, register the selected queues and use separate producer connections. PostgreSQL owns job attempts and recovery. Redis carries jobs and wake-ups.

**Tech Stack:** NestJS 12 (`ApplicationContext` + `DynamicModule`), BullMQ 6 / `@nestjs/bullmq` 12 (`BullRegistrar` manual registration), ioredis 6, Prisma 7 (`@prisma/adapter-pg`), Zod 4, Vitest 4, Docker Compose / Dokploy.

**Release rule** — Treat each test below as a gate for the corresponding cutover. Run failure tests against the installed package versions and disposable infrastructure.

---

**Deployment status** — Local implementation and test checkboxes track this worktree. Production cutovers, measurements and the Wave 2 decision remain pending. See the [rollout and rollback procedures](../../RUNBOOK.md#8-independent-workers) and [Dokploy paths](../../../infra/dokploy/README.md#optional-independent-workers).

## Rollout Sequence & Target Architecture

| Release | Scope | Production Outcome |
| --- | --- | --- |
| **Wave 1A** | Worker runtime, single-root BullMQ + dedicated fail-fast producer queues, Stripe-free cloud billing (`EntitlementLedgerService`), `RedisBusModule` WS bridge, `skills` durability & `skills` worker pool | Independently scalable skill compilation & revision (`600s` drain, zero API restarts) |
| **Wave 1B** | `artifacts` (preserving pre-upload `reapIfStale()`) + `work` (durable `Task.autoStartPending` & `PendingWorkTrigger`) | Independently deployable `artifacts` & `work` workers |
| **Checkpoint** | Measure API p95 latency, queue wait age, DB pool usage, Redis `connected_clients`, memory, and direct-chat vs. background-turn load | Confirm whether background turns or direct chat is the next real bottleneck |
| **Wave 2A** | Single-owner sandbox tunnel gateway (`Instabox`/`Runtime`), durable standalone-skill approvals & recovery (isolated from chat `RunRecoveryService`), `MaintenanceModule`, `ChatTurnRuntimeModule`, `SeatControl`/`Connectors` Redis RPC | Safe cross-process turn execution |
| **Wave 2B** | Cut over `interbot` → `routines` → `proactive` → `telegram` individually, then flip `orchestrator` to `CREWAID_PROCESS_ROLE=api` | API with **zero BullMQ consumers** |

```text
Desktop, Webhooks, Local Connectors (`crewaid-connect`)
                       │
                       ▼
  API / Combined × 1 (dist/main.js | dist/ee/main.js)
  ├─ HTTP / Better Auth / WS Gateway / Screen + SeatControl / ConnectorWsHost
  ├─ Direct interactive chat (`ChatSendService`) + `RunRecoveryService`
  ├─ BullMQ producers with bounded readiness checks + Schedules + Maintenance
  └─ Wave 1A/1B: `combined` minus `CREWAID_DISABLED_WORKER_GROUPS` → Wave 2B final: `api` (0 consumers)
         │                                     ▲
         │ enqueue jobs & schedules            │ Redis Bus (`crewaid:*`)
         │ (BullMQ prefix stays `bull`)        │ ├─ Wave 1A/1B: `ws.frame`, `work.nudge`
         ▼                                     │ └─ Wave 2A/2B: `bot.internal`, `rpc.seat` +
                  Redis / BullMQ               │                `seat.state`, `rpc.connector`
         │                                     │
         │ claim `CREWAID_WORKER_GROUPS`       │
         ▼                                     │
  Workers × N (`CREWAID_PROCESS_ROLE=worker`, dist/worker.js | dist/ee/worker.js)
  ├─ Wave 1A: `worker-skills` (`skills`, drain 600s / grace 630s) — shared keyring + artifacts, no Sandbox/Chat/Stripe
  ├─ Wave 1B: `worker-ops` (`artifacts,work`, drain 120s / grace 135s) — ZERO Sandbox/Chat deps
  ├─ Wave 2B: `worker-runtime` (`interbot`, `routines`, `proactive`, `telegram`, drain 660s / grace 690s)
  └─ Headless `ApplicationContext` (0 controllers, 0 maintenance timers, 0 migrations)
                       │
                       ▼
           PostgreSQL (`DATABASE_POOL_MAX`) + Shared Artifact Store (R2 / shared volume)
           + Single-Owner Sandbox Gateway (Wave 2A: Docker supervisor + Instabox/Runtime gateway)
```

### Process Role Matrix

| `CREWAID_PROCESS_ROLE` | Entrypoint | HTTP/WS & Maintenance | BullMQ Producers & Schedules | BullMQ Consumers | Group Controls |
| --- | --- | --- | --- | --- | --- |
| `combined` (default) | `dist/[ee/]main.js` | Yes | Yes (keeps Redis-free fallbacks when `CREWAID_DISABLED_WORKER_GROUPS` unset) | Legacy flags minus `CREWAID_DISABLED_WORKER_GROUPS` | Optional `CREWAID_DISABLED_WORKER_GROUPS` (requires `REDIS_URL`) for per-group cutover & rollback |
| `api` | `dist/[ee/]main.js` | Yes | Yes (requires `REDIS_URL`) | **None** | Rejects group flags; unlocked in Wave 2B once all configured groups run externally |
| `worker` | `dist/[ee/]worker.js` | **None** | Follow-on enqueues only (never schedules) | Explicit `CREWAID_WORKER_GROUPS` only (requires `REDIS_URL`) | Wave 1A admits `skills`; Wave 1B adds `artifacts,work`; Wave 2B adds `interbot,routines,proactive,telegram` |

> **Scope boundary:** Direct desktop chat remains on the API (`ChatSendService.start()`), alongside `RunRecoveryService` (so a crashed Wave 2 worker's background turn resumes on the API under its existing `RunLease`). Measure direct chat separately at the Wave 1 checkpoint before deciding whether interactive chat needs offloading.

## Global Constraints

- Strict TypeScript (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code).
- Exact dependency pins (`node scripts/check-pins.mjs` passes; zero new runtime dependencies — reuse `ioredis`, `bullmq`, `@nestjs/bullmq`, `zod`).
- No `eval`, `vm.*`, `new Function`, or dynamic `import()` in `apps/orchestrator`.
- Open-core boundary (D-238): core never imports `ee/`; core must lint, build, and pass all tests with `apps/orchestrator/src/ee` and `apps/orchestrator/test/ee` deleted (`CREWAID_BUILD_EE=0`).
- **Keep BullMQ's default prefix `'bull'` in production** so existing queued jobs, delayed follow-ups, and job schedulers are never stranded on upgrade. Separate `CREWAID_BULL_PREFIX` (default `'bull'`, overridden only in isolated multi-process tests) from `CREWAID_REDIS_BUS_PREFIX` (default `'crewaid'`).
- **One `BullModule.forRoot()` per Nest context:** Register `QueueCoreModule.forPolicy()` strictly ONCE at the composition root (`AppModule`, `WorkerModule`, or isolated test module), NEVER inside feature modules.
- At-rest sealing: `Message.content`, `Message.parts`, and `RunEvent.chunk` stay encrypted via `PrismaService`; never publish raw message text, tool arguments, reply text, or credentials onto Redis Pub/Sub.
- Every new env var read in `apps/orchestrator/src` must be listed in `ENVIRONMENT_VARIABLES` (`config/environment.ts`), documented in `infra/compose/.env.example`, and added to `turbo.json` `globalEnv` (`test/environment-schema.test.ts`).
- Every new Prisma call site must be listed in `test/prisma-allowlist.test.ts`, and every schema addition must pass `test/schema-contract.test.ts` and `prisma migrate diff --exit-code`.
- Never use `ARTIFACT_REAP_INTERVAL_MS=0` or `PROACTIVE_SWEEP_INTERVAL_MS=0` to move consumption off the API — `ArtifactReapScheduler.apply()` and `ProactiveSweepScheduler.apply()` call `removeJobScheduler()` + `drain(true)` on `0`.
- Never mount `/var/run/docker.sock` into any worker container; keep `packages/shared` Zod-only.
- Comments explain *why*, never who asked or internal ticket IDs.

## Review Focus

1. **Queue startup and publication.** Configure BullMQ once and register each consumed queue. Bound the wait for producer readiness before invoking a write. Reconcile uncertain results by durable operation ID (Task 2).
2. **Shutdown.** Pause each local worker with `pause(true)`, drain tracked work, then choose graceful or forced close. The skills pool gets 600 seconds to drain and 630 seconds of container grace (Task 6).
3. **Recovery.** Fence writes by owner, attempt and unexpired lease. The API periodically reconciles missing jobs and expired attempts even when BullMQ has removed the job. Record paid dispatch before the provider call and require explicit retry for uncertain outcomes (Task 4).
4. **Deployment and storage.** Verify image migrations, shared credential access and cross-process artifact reads before the first skills cutover. Keep pre-upload quota cleanup on the API after moving periodic reaping (Tasks 1, 7 and 8).
5. **Remote turns.** Keep cloud sandbox tunnels under one owner. Isolate standalone skill recovery from chat recovery and exercise durable approval decisions before moving routines (Tasks 10–12).

---

## File Structure Map

| Release / Area | Create | Modify |
| --- | --- | --- |
| **1A** Policy, env & DB pool | `src/common/process-policy.ts`, `test/process-policy.test.ts` | `src/common/queue-config.ts`, `src/config/environment.ts`, `src/prisma/prisma-client.factory.ts`, `infra/compose/.env.example`, `turbo.json`, `test/environment-schema.test.ts` |
| **1A** Single-root BullMQ + Fail-fast Producers | `src/common/queue-core.module.ts`, `src/common/producer-queues.service.ts`, `src/common/queue-consumers.module.ts`, `test/queue-core.module.test.ts` | `src/app.module.ts`, `src/skills/skills.module.ts`, `src/skills/skill-compile.queue.ts`, `src/skills/skill-revise.queue.ts`, `src/attachments/attachments.module.ts`, `src/attachments/artifact-reap.queue.ts`, `src/work/work.module.ts`, `src/work/task-series.queue.ts`, `src/interbot/interbot.module.ts`, `src/interbot/bot-message.queue.ts`, `src/routines/routines.module.ts`, `src/routines/routine.queue.ts`, `src/proactive/proactive.module.ts`, `src/proactive/proactive.queue.ts` |
| **1A** Redis WS Bus | `src/common/redis-bus.protocol.ts`, `src/common/redis-bus.service.ts`, `src/common/redis-bus.module.ts`, `src/agent/turn-event-bridge.service.ts` | `src/agent/turn-event.bus.ts`, `src/agent/turn-events.module.ts` |
| **1A** `skills` Extraction & Lease Durability | `prisma/migrations/<ts>_wave1a_skills_worker_leases/migration.sql`, `src/telemetry/ai-telemetry.module.ts`, `src/attachments/artifact-store.module.ts`, `src/models/model-resolution.module.ts`, `src/skills/skills-core.module.ts`, `src/skills/skill-job-reconciler.service.ts` | `prisma/schema.prisma`, `src/bootstrap.ts`, `src/models/models.module.ts`, `src/bots/bots.module.ts`, `src/skills/skill-compile.service.ts`, `src/skills/skill-compile.processor.ts`, `src/skills/skill-revise.service.ts`, `src/skills/skill-revise.processor.ts`, `src/recordings/recordings.service.ts`, `test/prisma-allowlist.test.ts`, `test/schema-contract.test.ts` |
| **1A** Stripe-free Cloud Billing (`ee/`) | `src/ee/billing/entitlement-ledger.service.ts`, `src/ee/billing/worker-billing.module.ts`, `src/ee/cloud-worker.module.ts`, `src/ee/worker.ts` | `src/ee/billing/billing.config.ts`, `src/ee/billing/billing.service.ts`, `src/ee/billing/billing.module.ts`, `src/ee/billing/included-models.service.ts`, `src/ee/billing/billing-compute.policy.ts`, `src/ee/billing/hosted-voice.service.ts` |
| **1A** Headless Worker, Shutdown, Migration Readiness & Infra | `src/worker/worker.module.ts`, `src/worker/worker-health.service.ts`, `src/worker/bootstrap.ts`, `src/common/worker-drain.service.ts`, `src/worker.ts`, `src/worker-health.ts`, `src/worker-schema-ready.ts`, `test/worker-boundary.test.ts`, `test/worker-shutdown.test.ts`, `test/worker-schema-ready.test.ts`, `test/wave1a-skills-workers.integration.test.ts`, `test/ee/wave1a-cloud-workers.integration.test.ts`, `infra/dokploy/compose.workers.yml`, `infra/dokploy/compose.instabox.workers.yml`, `infra/compose/docker-compose.workers.yml` | `apps/orchestrator/package.json`, `apps/orchestrator/src/bootstrap.ts`, `eslint.config.mjs`, `tools/guard-probes/probes.json`, `infra/dokploy/orchestrator-entrypoint.sh`, `docs/DEVELOPMENT.md`, `docs/RUNBOOK.md` |
| **1B** `artifacts` & `work` Durability + Cutover | `prisma/migrations/<ts>_wave1b_work_intents/migration.sql`, `src/work/work-core.module.ts`, `test/wave1b-ops-workers.integration.test.ts` | `prisma/schema.prisma`, `src/common/process-policy.ts`, `src/worker/worker.module.ts`, `src/attachments/reaper.service.ts`, `src/work/task-series.service.ts`, `src/work/tasks.service.ts`, `src/work/task-start.service.ts`, `src/work/task-series.reconciler.ts`, `src/routines/routine-schedule.reconciler.ts`, `infra/dokploy/compose*.workers.yml`, `test/prisma-allowlist.test.ts`, `test/schema-contract.test.ts` |
| **2A** Sandbox Gateway, Maintenance, Turn Runtime, Seat/Connector RPC & Durable Skill Approvals | `packages/sandbox-gateway/` (or supervisor extension), `src/maintenance/maintenance.module.ts`, `src/chat/chat-turn-runtime.module.ts`, `src/screen/seat-control-bridge.ts`, `src/connectors/connector-rpc-bridge.ts`, `prisma/migrations/<ts>_wave2a_skill_run_leases_and_approvals/migration.sql` | `prisma/schema.prisma`, `src/app.module.ts`, `src/chat/chat-delivery.module.ts`, `src/chat/chat-send.service.ts`, `src/sandbox/*`, `src/interbot/delegate-task.service.ts`, `src/interbot/workflow-control.service.ts`, `src/integrations/composio/composio.service.ts`, `src/memory/memory-distill.service.ts`, `src/screen/seat-control*`, `src/connectors/*`, `src/skills/skill-run.service.ts`, `src/agent/policy/skill-policy.ts`, `src/agent/persistence/run-lease.ts` |
| **2B** `interbot`, `routines`, `proactive`, `telegram` & `api` Mode | `prisma/migrations/<ts>_wave2b_interbot_pending_requests/migration.sql`, `src/telegram/telegram-producer.service.ts`, `src/telegram/telegram-scheduler.service.ts`, `src/telegram/telegram-workers.service.ts`, `test/wave2-workers.integration.test.ts` | `prisma/schema.prisma`, `src/common/process-policy.ts`, `src/worker/worker.module.ts`, `src/worker/bootstrap.ts`, `src/interbot/bot-message.delivery.service.ts`, `src/interbot/bot-result-relay.service.ts`, `src/interbot/send-message.tool.ts`, `src/routines/routine-runner.service.ts`, `src/telegram/telegram.module.ts`, `src/telegram/telegram-queue.service.ts`, `infra/dokploy/compose*.workers.yml`, `docs/RUNBOOK.md`, `docs/TELEGRAM.md` |

*(All `src/`, `prisma/`, `test/` paths above are under `apps/orchestrator/`.)*

---

# WAVE 1A — Worker Foundation + `skills` Pool

Ship Wave 1A first to prove independent horizontal scaling of skill compilation and revision with no sandbox, chat or Stripe dependencies and per-group rollback to `combined`.

---

### Task 1: Process Policy, Role-Aware Environment Validation & DB Pool Cap

**Files:**
- Create: `apps/orchestrator/src/common/process-policy.ts`
- Modify: `apps/orchestrator/src/common/queue-config.ts`
- Modify: `apps/orchestrator/src/config/environment.ts`
- Modify: `apps/orchestrator/src/prisma/prisma-client.factory.ts`
- Modify: `infra/compose/.env.example`, `turbo.json`
- Test: `apps/orchestrator/test/process-policy.test.ts`, `apps/orchestrator/test/environment-schema.test.ts`

**Interfaces:**
- Produces in `src/common/process-policy.ts`:
  - `export const PROCESS_ROLES = ['combined', 'api', 'worker'] as const; export type ProcessRole = (typeof PROCESS_ROLES)[number];`
  - `export const WORKER_GROUPS = ['skills', 'artifacts', 'work', 'interbot', 'routines', 'proactive', 'telegram'] as const; export type WorkerGroup = (typeof WORKER_GROUPS)[number];`
  - `export const ENABLED_EXTERNAL_GROUPS: readonly WorkerGroup[] = ['skills'];` (expanded to `['skills', 'artifacts', 'work']` in Task 8 and all 7 in Task 12)
  - `export interface ProcessPolicy { readonly role: ProcessRole; readonly redisUrl: string | null; readonly bullPrefix: string; readonly redisBusPrefix: string; readonly httpEnabled: boolean; readonly ownsSchedules: boolean; readonly ownsMaintenance: boolean; readonly consumerGroups: ReadonlySet<WorkerGroup>; readonly disabledGroups: ReadonlySet<WorkerGroup>; readonly maxActiveDetachedRuns: number; readonly shutdownTimeoutMs: number; }`
  - `export function resolveProcessPolicy(env?: Readonly<Record<string, string | undefined>>): ProcessPolicy`
  - `export function defaultShutdownTimeoutMs(groups: ReadonlySet<WorkerGroup>): number` (`660_000` if any Wave 2 turn group selected; `600_000` if `skills` selected — covers `3 × 180s` model deadlines + persist; `120_000` for `artifacts`/`work` alone)
  - `export function readDbPoolMax(raw: string | undefined): number`
- Produces in `src/common/queue-config.ts`:
  - `export function producerRedisConnection(redisUrl: string): { url: string; maxRetriesPerRequest: 1; enableOfflineQueue: false }`
  - `export function workerRedisConnection(redisUrl: string): { url: string; maxRetriesPerRequest: null }` (preserving `redisConnection` export)

- [x] **Step 1: Write failing unit tests for `resolveProcessPolicy` and role-aware `environmentProblems`**

```ts
// apps/orchestrator/test/process-policy.test.ts
it('defaults to combined with BullMQ prefix "bull" and Redis-free fallbacks', () => {
  const policy = resolveProcessPolicy({});
  expect(policy.role).toBe('combined');
  expect(policy.bullPrefix).toBe('bull');
  expect(policy.redisBusPrefix).toBe('crewaid');
  expect(policy.httpEnabled).toBe(true);
  expect(policy.ownsSchedules).toBe(true);
  expect(policy.ownsMaintenance).toBe(true);
  expect(policy.consumerGroups.size).toBe(0);
});

it('disables specific groups on combined only with REDIS_URL, keeping schedules intact', () => {
  expect(() => resolveProcessPolicy({ CREWAID_DISABLED_WORKER_GROUPS: 'skills' })).toThrow(/REDIS_URL/);
  const policy = resolveProcessPolicy({
    REDIS_URL: 'redis://127.0.0.1:6379',
    CREWAID_DISABLED_WORKER_GROUPS: 'skills',
  });
  expect(policy.consumerGroups.has('skills')).toBe(false);
  expect(policy.consumerGroups.has('interbot')).toBe(true);
  expect(policy.ownsSchedules).toBe(true);
});

it('rejects unmigrated groups in worker role and defaults skills drain timeout to 600s', () => {
  expect(() =>
    resolveProcessPolicy({ CREWAID_PROCESS_ROLE: 'worker', REDIS_URL: 'redis://127.0.0.1:6379' }),
  ).toThrow(/CREWAID_WORKER_GROUPS/);
  expect(() =>
    resolveProcessPolicy({
      CREWAID_PROCESS_ROLE: 'worker',
      REDIS_URL: 'redis://127.0.0.1:6379',
      CREWAID_WORKER_GROUPS: 'interbot',
    }),
  ).toThrow(/not yet enabled/i);

  const skills = resolveProcessPolicy({
    CREWAID_PROCESS_ROLE: 'worker',
    REDIS_URL: 'redis://127.0.0.1:6379',
    CREWAID_WORKER_GROUPS: 'skills',
  });
  expect([...skills.consumerGroups]).toEqual(['skills']);
  expect(skills.shutdownTimeoutMs).toBe(600_000);
  expect(skills.ownsSchedules).toBe(false);
  expect(skills.ownsMaintenance).toBe(false);
});
```

Extend `test/environment-schema.test.ts` with split-role fixtures. A self-hosted `skills` worker must pass with edition, role, group, DB, Redis, a test keyring and a shared artifact store, with Better Auth and sandbox variables absent. Test missing or invalid keyring, incomplete R2, unshared disk and production cloud without R2. Keep the current `combined` checks, including Better Auth, and exercise the Redis-free development defaults.

- [x] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/process-policy.test.ts test/environment-schema.test.ts`
Expected: FAIL.

- [x] **Step 3: Implement `process-policy.ts`, connection helpers, role-aware `environment.ts`, and `DATABASE_POOL_MAX`**

- Add `CREWAID_PROCESS_ROLE`, `CREWAID_WORKER_GROUPS`, `CREWAID_DISABLED_WORKER_GROUPS`, `CREWAID_BULL_PREFIX`, `CREWAID_REDIS_BUS_PREFIX`, `DATABASE_POOL_MAX`, `CREWAID_WORKER_MAX_ACTIVE_RUNS`, `WORKER_SHUTDOWN_TIMEOUT_MS` and `ARTIFACT_SHARED_FS` to `ENVIRONMENT_VARIABLES`. Gate HTTP/Better Auth validation on `policy.httpEnabled` and sandbox validation on HTTP or the selected turn runtime.
- From Wave 1A, validate the following on both sides of a skills split, including `combined` with `skills` disabled. Use `parseKeyring` with the same `CREWAID_CREDENTIAL_KEYRING` and `CREWAID_CREDENTIAL_KEY_ACTIVE` on both sides. Keep old versions readable during rotation. Use `readArtifactStorage` with all four `ARTIFACT_R2_*` variables for the same bucket, or require an explicitly shared `ARTIFACT_DIR` mount with `ARTIFACT_SHARED_FS=true`. Production cloud requires R2. Apply the same storage checks to `artifacts` in Wave 1B. A flag alone cannot prove shared access, so verify a real read in Task 7.
- Reject explicit worker selections or combined-mode exclusions outside `ENABLED_EXTERNAL_GROUPS`. Reject `api` until Task 12. Preserve the existing single-process defaults when no split is configured.
- In `src/prisma/prisma-client.factory.ts`: pass `max: readDbPoolMax(process.env['DATABASE_POOL_MAX'])` to `new PrismaPg(...)`.
- Document all new vars in `infra/compose/.env.example` and add them (plus existing `PROACTIVE_SWEEP_INTERVAL_MS`) to `turbo.json` `globalEnv`.

- [x] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/process-policy.test.ts test/environment-schema.test.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps/orchestrator/src/common/process-policy.ts apps/orchestrator/test/process-policy.test.ts apps/orchestrator/src/common/queue-config.ts apps/orchestrator/src/config/environment.ts apps/orchestrator/src/prisma/prisma-client.factory.ts apps/orchestrator/test/environment-schema.test.ts infra/compose/.env.example turbo.json
git commit -m "feat(orchestrator): add process policy, role-aware env validation, and DB pool cap"
```

---

### Task 2: Single-Root `QueueCoreModule` & Dedicated Fail-Fast `ProducerQueuesService`

**Files:**
- Create: `apps/orchestrator/src/common/queue-core.module.ts`
- Create: `apps/orchestrator/src/common/producer-queues.service.ts`
- Modify: `apps/orchestrator/src/app.module.ts`, `src/skills/skills.module.ts`, `src/skills/skill-compile.queue.ts`, `src/skills/skill-revise.queue.ts`, `src/attachments/attachments.module.ts`, `src/attachments/artifact-reap.queue.ts`, `src/work/work.module.ts`, `src/work/task-series.queue.ts`, `src/interbot/interbot.module.ts`, `src/interbot/bot-message.queue.ts`, `src/routines/routines.module.ts`, `src/routines/routine.queue.ts`, `src/proactive/proactive.module.ts`, `src/proactive/proactive.queue.ts`
- Test: `apps/orchestrator/test/queue-core.module.test.ts`

**Interfaces:**
- Consumes: `ProcessPolicy`, `resolveProcessPolicy`, `producerRedisConnection`, `workerRedisConnection` from Task 1.
- Produces in `src/common/queue-core.module.ts`:
  - `export const PROCESS_POLICY = Symbol('PROCESS_POLICY');`
  - `QueueCoreModule.forPolicy(policy)` is global and exports `PROCESS_POLICY` and `ProducerQueuesService`. Import it once from the application root or the isolated test root. For Nest-managed consumers include one `BullModule.forRoot({ connection: workerRedisConnection(policy.redisUrl), prefix: policy.bullPrefix, extraOptions: { manualRegistration: true } })`. Both server and worker explicitly register after application initialization so draining covers all consumers. Each selected feature imports `BullModule.registerQueue({ name })` for each queue it consumes. `forRoot()` alone supplies configuration and leaves `BullRegistrar` unavailable. Skip Nest queue registration in producer-only contexts and when Redis is absent.
- Produces in `src/common/producer-queues.service.ts`:
  - `ProducerQueuesService` caches a separate `new Queue(name, { connection: producerRedisConnection(policy.redisUrl), prefix: policy.bullPrefix })` per producer queue, handles errors and closes its queues on shutdown. Expose `withReadyQueue<T>(name, operation: (queue: Queue) => Promise<T>): Promise<T>` so callers pass a deferred operation. Keep worker connections on `maxRetriesPerRequest: null`.
  - Use `enableOfflineQueue: false` and `maxRetriesPerRequest: 1`. A lazy first connection can still wait for Redis. Bound `queue.waitUntilReady()` before calling `operation` (start with a 1 s readiness budget). On timeout return a pre-send failure and never invoke the callback, even if readiness later resolves. Clear the timer. Only the successful branch may call `add()` or a scheduler mutation.
  - Bound the response wait separately after dispatch. A lost reply or elapsed deadline after invocation means **outcome unknown**. Keep the operation ID, reconcile the database row and Redis job or scheduler state, and retry only an idempotent operation. A timeout cannot revoke a sent command. Preserve each adapter's identity rules, including distinct intentional interbot sends.

- [x] **Step 1 — Test consumer registration, first connection, reconnect and uncertain publication**

```ts
// apps/orchestrator/test/queue-core.module.test.ts
it('registers exactly ONE BullModule root across all six feature modules', async () => {
  // Boot TestingModule with QueueCoreModule.forPolicy(policy) + all 6 feature modules
  // Count only the shared root config provider. Resolve BullRegistrar
  // and both skills queue tokens. Check the prefix, selected processors and worker connection options.
  // A producer-only root must publish without creating a Worker or resolving BullRegistrar.
});

it('bounds cold-start readiness before enqueue and leaves no late write after reconnect', async () => {
  // Start with proxy down BEFORE creating the lazy queue. Reject within 2 s. Assert add was never called.
  // Restore Redis and wait for readiness. Assert zero jobs, then one fresh request succeeds.
  // Repeat with a previously connected producer. Separately drop the reply after Redis accepts a write.
});

it('handles uncertain post-send writes idempotently without falsely marking queued recordings/revisions FAILED', async () => {
  // Delay or lose the reply after add. Keep the durable intent and retry by recordingId / revisionId.
  // Test both a retained job and a completed, removed job. Recheck state before any retry.
  // Assert there is no automatic replay of non-idempotent sends. Task 4 covers the database settlement.
});

it('forbids ArtifactReapScheduler and ProactiveSweepScheduler from draining when ownsSchedules is false', async () => {
  // Assert apply() is never registered when policy.ownsSchedules === false
});
```

- [x] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/queue-core.module.test.ts`
Expected: FAIL.

- [x] **Step 3: Implement single-root `QueueCoreModule`, `ProducerQueuesService`, and update the 6 feature modules**

- Remove top-level `const { ... } = describe*Config()` and all 6 duplicated `BullModule.forRoot(...)` calls from `SkillsModule`, `AttachmentsModule`, `WorkModule`, `InterbotModule`, `RoutinesModule`, and `ProactiveModule`.
- Register `QueueCoreModule.forPolicy(policy)` ONCE in `AppModule` (and `WorkerModule` in Task 6). Update isolated unit/integration tests that boot a single feature module without `AppModule` to import `QueueCoreModule.forPolicy(...)`.
- Keep `BullModule.registerQueue` and the matching `@Processor` providers together under the consumer policy. Register `SKILL_COMPILE_JOB` and `SKILL_REVISE_JOB` in the skills pool. Keep the `getActive()` call in `RoutineProcessor` on its registered worker queue. Supply the same resolved policy to the root and features.
- Route `BullSkillCompileQueue`, `BullSkillReviseQueue`, `BullBotMessageQueue`, `BullRoutineScheduler`, `BullTaskSeriesScheduler`, `ArtifactReapScheduler` and `ProactiveSweepScheduler` through `withReadyQueue`. Return distinguishable pre-send and unknown outcomes to the adapters. Preserve existing job IDs, queue names, prefix, scheduling and retention. Keep the Redis-free fallbacks.
- Ensure `ArtifactReapScheduler.apply()` and `ProactiveSweepScheduler.apply()` call `queue.setGlobalConcurrency(1)` before `upsertJobScheduler(...)` when enabled, and are registered only when `policy.ownsSchedules` and Redis is configured.

- [x] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/queue-core.module.test.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps/orchestrator/src/common/queue-core.module.ts apps/orchestrator/src/common/queue-consumers.module.ts apps/orchestrator/src/common/producer-queues.service.ts apps/orchestrator/src/common/queue-config.ts apps/orchestrator/src/app.module.ts apps/orchestrator/src/bootstrap.ts apps/orchestrator/src/skills apps/orchestrator/src/recordings/recordings.service.ts apps/orchestrator/src/attachments apps/orchestrator/src/work apps/orchestrator/src/interbot apps/orchestrator/src/routines apps/orchestrator/src/proactive apps/orchestrator/test
git commit -m "feat(orchestrator): register single BullMQ root and dedicated fail-fast producer connections"
```

---

### Task 3: Unified Redis Cross-Process Bus (`RedisBusModule` + `TurnEventBus` Bridge)

**Files:**
- Create: `apps/orchestrator/src/common/redis-bus.protocol.ts`
- Create: `apps/orchestrator/src/common/redis-bus.service.ts`
- Create: `apps/orchestrator/src/common/redis-bus.module.ts`
- Create: `apps/orchestrator/src/agent/turn-event-bridge.service.ts`
- Modify: `apps/orchestrator/src/agent/turn-event.bus.ts`, `src/agent/turn-events.module.ts`
- Test: `apps/orchestrator/test/redis-bus.service.test.ts`, `apps/orchestrator/test/turn-event-bridge.test.ts`

**Interfaces:**
- Consumes: `ProcessPolicy`, `PROCESS_POLICY` from Tasks 1–2.
- Produces in `src/common/redis-bus.protocol.ts`:
  - `WsFrameBridgeEventSchema` (under `${redisBusPrefix}:ws-frame`):
    - Rehydrated sensitive variants (zero plaintext customer content/args in Redis): `{ v: 1, eventId, kind: 'rehydrate-message', botId, messageId }`, `{ v: 1, eventId, kind: 'rehydrate-approval', botId, runId, toolCallId }`, `{ v: 1, eventId, kind: 'rehydrate-settled', botId, threadId, runId, outcome, messageIds }`
    - For Wave 1A, allow only the required fields of `recording.state`, `skill.compiled` and user-scoped `usage.notice`. Validate a discriminated schema per event and bind its audience to the associated bot or account. Add Work invalidations in 1B and other variants alongside their consumer groups. Avoid accepting an arbitrary `ServerFrame` as metadata. Free-form error details and approval reasons require redaction, protected transport or rehydration.
  - `WorkNudgeEventSchema` (`${redisBusPrefix}:work-nudge`): `{ v: 1, kind: 'autostart' | 'trigger', userId, taskId }` (best-effort wake-up over durable DB rows).
- Produces in `src/common/redis-bus.service.ts`:
  - `export class RedisBusService`: `readonly instanceId: string`, `isConnected(): boolean`, `publish(channel: string, payload: unknown): Promise<void>`, `subscribe(channel: string, handler: (raw: string) => void): () => void`, `request<T>(...)` (no-op when `policy.redisUrl === null`).
- Produces in `src/agent/turn-event.bus.ts`:
  - `setRemotePublisher(publisher)` (worker-originated frames only, invoked in `dispatch()` **before** `if (this.clients.size === 0) return;`)
  - `deliverExternalFrame(frame, audience)` (validates `ServerFrameSchema`, preserves per-bot ordering & owner/session checks, deduplicates `eventId`, never re-publishes and never fires `botListeners`).

- [x] **Step 1: Write failing tests for `RedisBusService` and `TurnEventBridgeService`**

```ts
// apps/orchestrator/test/turn-event-bridge.test.ts
it('delivers recording.state, skill.compiled, and user-scoped usage.notice from a 0-socket worker to owner WS only', async () => {
  // Worker emits recording.state, skill.compiled, usage.notice -> owner receives all 3, foreign user receives 0,
  // API never republishes and never invokes local botListeners. Reject mismatched audience IDs and unapproved fields.
});

it('rehydrates sensitive frames by ID via sealed PrismaService without placing plaintext content on Redis', async () => {
  // Assert Redis payload omits content/parts and API delivers decrypted frame after owner check.
});

it('deduplicates replayed eventIds and preserves per-bot order', async () => {
  // Duplicate eventId delivered once; per-bot frames arrive in order.
});
```

- [x] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/redis-bus.service.test.ts test/turn-event-bridge.test.ts`
Expected: FAIL.

- [x] **Step 3: Implement `RedisBusModule`, `TurnEventBus` bridge hooks, and `TurnEventBridgeService`**

- [x] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/redis-bus.service.test.ts test/turn-event-bridge.test.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps/orchestrator/src/common/redis-bus.* apps/orchestrator/src/agent/turn-event* apps/orchestrator/test/redis-bus.service.test.ts apps/orchestrator/test/turn-event-bridge.test.ts
git commit -m "feat(orchestrator): add Redis cross-process event bus and TurnEventBus WS fan-out bridge"
```

---

### Task 4: Wave 1A `skills` Extraction & Lease-Fenced Durability (`SkillCompile` + `SkillRevise`)

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`
- Create: `apps/orchestrator/prisma/migrations/<timestamp>_wave1a_skills_worker_leases/migration.sql`
- Create: `apps/orchestrator/src/telemetry/ai-telemetry.module.ts`
- Create: `apps/orchestrator/src/attachments/artifact-store.module.ts`
- Create: `apps/orchestrator/src/models/model-resolution.module.ts`, `src/skills/skill-job-reconciler.service.ts`
- Modify: `apps/orchestrator/src/models/models.module.ts`, `src/bootstrap.ts`
- Create: `apps/orchestrator/src/skills/skills-core.module.ts`
- Modify: `apps/orchestrator/src/bots/bots.module.ts`, `src/skills/skills.module.ts`, `src/skills/skill-compile.service.ts`, `src/skills/skill-compile.processor.ts`, `src/skills/skill-revise.service.ts`, `src/skills/skill-revise.processor.ts`, `src/recordings/recordings.service.ts`
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`, `apps/orchestrator/test/schema-contract.test.ts`
- Test: `apps/orchestrator/test/wave1a-skills-durability.integration.test.ts`

**Interfaces:**
- Schema additions (additive migration #1A — zero breaking changes to existing rows):
  - `Recording`: `compileWorkerId String?`, `compileAttemptId String?`, `compileLeaseExpiresAt DateTime?`, `compileModelStartedAt DateTime?`, `@@index([state, compileLeaseExpiresAt])`
  - `SkillRevision`: `workerId String?`, `attemptId String?`, `leaseExpiresAt DateTime?`, `modelStartedAt DateTime?`, `@@index([status, leaseExpiresAt])`
- Controller-free Wave 1A modules (zero `BotsModule`, zero `SandboxModule`, zero `ChatDeliveryModule`):
  - `AiTelemetryModule` exporting `AI_TELEMETRY` / `AiTelemetryService`
  - `ModelResolutionModule` imports `PrismaModule` and `CredentialsModule` and provides and exports `ModelResolutionService`. Keep optional `INCLUDED_MODELS` injection. The HTTP `ModelsModule` imports and re-exports this module and retains `ModelsController`. The worker imports only `ModelResolutionModule`.
  - `ArtifactStoreModule` exporting `ARTIFACT_STORE` (controller-free store subset of `AttachmentsModule`)
  - `SkillsCoreModule.forPolicy(policy)` imports the three leaf modules above, `PrismaModule` and `TurnEventsModule`. Export `SkillCompileService`, `SkillReviseService`, `SKILL_COMPILE_QUEUE` and `SKILL_REVISE_QUEUE`. When `policy.consumerGroups.has('skills')`, register both queues through `BullModule.registerQueue` and both processors. The API keeps the producer adapters when local consumption is disabled.
  - `SkillJobReconciler` belongs to the maintenance owner in `combined` or `api`. Start it in Wave 1A, independently of the local skills consumer flag. No worker starts a recovery interval.

- [x] **Step 1: Write failing durability & lease-fencing tests for `SkillCompileService` and `SkillReviseService`**

```ts
// apps/orchestrator/test/wave1a-skills-durability.integration.test.ts
// 1. Live worker protection: Worker 1 holds a valid non-expired `SkillRevision` lease (workerId + attemptId + leaseExpiresAt > now).
//    BullMQ redelivers with `attemptsStarted > 1` due to transient stall -> Worker 2 MUST NOT fail or reclaim the row while the DB lease is unexpired!
// 2. Expired lease recovery & attemptId fencing: Worker 1 crashes and `leaseExpiresAt` expires in Postgres.
//    For both revision and compile, an expired paid attempt becomes FAILED. Only unstarted work may be requeued.
//    Stale heartbeats, status reads, failed callbacks, draft writes and late completions cannot change the new attempt.
// 3. Paid-call marker on Recording compile: `SkillCompileService.run()` claims `(compileWorkerId, compileAttemptId, compileLeaseExpiresAt)` (renewed every 10s), persists `compileModelStartedAt` BEFORE invoking the external model, and fences `persist()`/`fail()` on `(compileWorkerId, compileAttemptId)`.
//    The same checks guard revision calls. Cover SIGKILL before and after paid dispatch.
// 4. Deliver to B while A has a valid database lease. B exits and BullMQ removes the job. Kill A.
//    Leave the API running with no client polling. Advance past expiry and one sweep.
//    Assert visible failure for a paid attempt or a single recoverable enqueue for unstarted work.
// 5. Lose the enqueue reply or crash between DB commit and enqueue. Verify recovery with Redis down
//    for one sweep, then restored. No false failure of live jobs or duplicate provider dispatch.
```

- [x] **Step 2: Create migration and run tests to verify failure**

Run: `pnpm --filter @crewaid/orchestrator exec prisma migrate dev --name wave1a_skills_worker_leases --create-only && pnpm db:generate && pnpm db:deploy && pnpm --filter @crewaid/orchestrator exec vitest run test/wave1a-skills-durability.integration.test.ts` against a disposable development database.
Expected: FAIL.

- [x] **Step 3 — Extract the controller-free modules and implement attempt ownership and periodic recovery**

- Claim an unowned `COMPILING` recording or `PENDING` revision atomically. Set an attempt UUID and worker ID, move revisions to `RUNNING` and set a 30 s lease using PostgreSQL `clock_timestamp()`. Renew every 10 s. Every renewal, paid dispatch and terminal write must require the expected state, owner, attempt and a still-valid lease. Check ownership inside the draft-creation transaction. On lost ownership stop dispatching, abort ongoing work where possible and clear the timer in `finally`.
- Before the first external model call, including a truncation check, commit the attempt's paid-start marker. Recheck the lease before each further model call. Never clear that marker to retry an uncertain call. A failed callback without proof of ownership must leave the row for recovery. Replace the age-only failure path in `SkillReviseService.status` so polling cannot fail a live attempt or an ordinary queued revision.
- In `RecordingsService` and `SkillReviseService.request`, distinguish a definitive pre-send failure from an unknown result. Only settle a definite refusal against a still-unclaimed row. Leave ambiguous or interrupted publications recoverable under their original row IDs. Check the database even when `removeOnComplete` or `removeOnFail` has removed a job.
- Replace the boot-only call to `recoverStrandedCompilations()` in `src/bootstrap.ts` with a coordinated startup pass and a non-overlapping sweep every 15 s for both tables. Use bounded indexed batches, progress across pages, retry transient failures on the next pass and stop the timer on shutdown. Enable the queue sweep when `policy.ownsMaintenance` is true and Redis is configured, including when the skills pool is scaled to zero. Preserve the existing Redis-free behavior.
- For each expired attempt, conditionally match its state, attempt, owner and expiry against the database clock. If paid work may have started, settle `FAILED` with a readable explicit-retry message and notify the owner. Otherwise release the claim transactionally, return revisions to `PENDING` and enqueue by the original ID after commit. Also repair unclaimed rows missing a job after a full sweep interval. Recheck state and existence, leave live or queued work alone and retry missing jobs on later sweeps if Redis is unavailable. Keep Redis calls outside DB transactions. On recovery enqueues, record transient refusals for retry instead of applying the initial request failure path. Under healthy dependencies, test recovery within one lease plus one sweep for a single batch.
- Drain legacy consumers before enabling the new claims. Resolve pre-migration in-flight rows with unknown paid history explicitly. A null marker on a legacy running row cannot establish that the provider was never called.
- Update `test/prisma-allowlist.test.ts` and `test/schema-contract.test.ts`.

- [x] **Step 4: Run durability, allowlist, schema, and route-coverage tests**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave1a-skills-durability.integration.test.ts test/prisma-allowlist.test.ts test/schema-contract.test.ts test/ownership-route-coverage.test.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps/orchestrator/prisma apps/orchestrator/src/bootstrap.ts apps/orchestrator/src/models/model-resolution.module.ts apps/orchestrator/src/models/models.module.ts apps/orchestrator/src/telemetry apps/orchestrator/src/attachments/artifact-store.module.ts apps/orchestrator/src/skills apps/orchestrator/src/bots/bots.module.ts apps/orchestrator/src/recordings/recordings.service.ts apps/orchestrator/test
git commit -m "feat(orchestrator): extract SkillsCoreModule with lease-fenced compile/revise durability"
```

---

### Task 5: Stripe-Free Cloud Worker Billing Core (`ee/`)

**Files:**
- Create: `apps/orchestrator/src/ee/billing/entitlement-ledger.service.ts`
- Create: `apps/orchestrator/src/ee/billing/worker-billing.module.ts`
- Modify: `apps/orchestrator/src/ee/billing/billing.config.ts`, `src/ee/billing/billing.service.ts`, `src/ee/billing/billing.module.ts`, `src/ee/billing/included-models.service.ts`, `src/ee/billing/billing-compute.policy.ts`, `src/ee/billing/hosted-voice.service.ts`
- Test: `apps/orchestrator/test/ee/worker-billing.module.test.ts`

**Interfaces:**
- Produces in `src/ee/billing/billing.config.ts`:
  - `export type WorkerBillingConfig = Pick<BillingConfig, 'openrouterKey' | 'includedModel' | 'utilityModel' | 'elevenlabsKey' | 'fishKey'>`
  - `export function readWorkerBillingConfig(edition: Edition, env: Readonly<Record<string, string | undefined>>): WorkerBillingConfig | null` (returns `null` outside `cloud`, reads only model/voice keys — **never requires** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, or `STRIPE_PRICE_*`).
- Produces in `src/ee/billing/entitlement-ledger.service.ts` (injects ONLY `PrismaService`, zero `STRIPE_CLIENT`, zero `SandboxModule`):
  - `entitlementFor(userId: string, now?: Date): Promise<Entitlement>`
  - `computeSecondsUsed(userId: string, periodStart: Date): Promise<number>`
  - `addComputeSeconds(userId: string, period: BillingPeriod, seconds: number): Promise<number>`
  - `modelMicroUsdUsed(userId: string, periodStart: Date): Promise<number>`
  - `reserveModelCharge(userId: string, period: BillingPeriod, allowance: number | null, modelId: string, reservedMicroUsd: number): Promise<string | null>`
  - `settleModelCharge(userId: string, chargeId: string, actualMicroUsd: number): Promise<{ before: number; after: number } | null>`
- Produces in `src/ee/billing/worker-billing.module.ts`:
  - `export class WorkerBillingModule { static register(config: WorkerBillingConfig, voice?: VoiceConfig): DynamicModule }` — global module providing `EntitlementLedgerService`, `COMPUTE_POLICY`, `INCLUDED_MODELS` (when `openrouterKey !== null`), and `HOSTED_VOICE` (when speech key set). Zero controllers, zero Stripe client, zero `SandboxModule`, zero timers.

- [x] **Step 1: Write failing tests for `WorkerBillingModule` and `EntitlementLedgerService`**

```ts
// apps/orchestrator/test/ee/worker-billing.module.test.ts
// 1. `readWorkerBillingConfig('cloud', { NODE_ENV: 'production', CREWAID_OPENROUTER_API_KEY: 'sk-test' })` succeeds without Stripe secrets.
// 2. `WorkerBillingModule.register(config)` resolves `INCLUDED_MODELS`, `COMPUTE_POLICY`, `HOSTED_VOICE` with zero controllers, zero `SandboxModule`, zero `STRIPE_CLIENT`, zero timers.
// 3. `IncludedModelsService` reserves via `reserveModelCharge()`, settles via `settleModelCharge()`, and emits `usage.notice` on 80%/100% threshold crossing.
```

- [x] **Step 2: Run test to verify failure**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/ee/worker-billing.module.test.ts`
Expected: FAIL.

- [x] **Step 3: Implement `EntitlementLedgerService` (all 6 ledger methods), `readWorkerBillingConfig`, and `WorkerBillingModule`**

- Refactor `IncludedModelsService`, `BillingComputePolicy`, and `HostedVoiceService` to inject `EntitlementLedgerService` and `WORKER_BILLING_CONFIG` (with `BillingModule` aliasing `BILLING_CONFIG` → `WORKER_BILLING_CONFIG`).
- Keep `BillingService` delegating all 6 entitlement/ledger operations to `EntitlementLedgerService`.

- [x] **Step 4: Run EE tests & open-core guard probes**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/ee/ && node tools/guard-probes/run-probes.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps/orchestrator/src/ee/billing apps/orchestrator/test/ee/worker-billing.module.test.ts
git commit -m "feat(ee): extract Stripe-free EntitlementLedgerService and WorkerBillingModule"
```

---

### Task 6: Headless Worker Entrypoints, Forced-Termination Shutdown Fallback, Health Probe & Boundary Guards

**Files:**
- Create: `apps/orchestrator/src/worker/worker.module.ts`
- Create: `apps/orchestrator/src/worker/worker-health.service.ts`
- Create: `apps/orchestrator/src/worker/bootstrap.ts`
- Create: `apps/orchestrator/src/common/worker-drain.service.ts`
- Modify: `apps/orchestrator/src/bootstrap.ts` for the same pre-close drain in combined deployments
- Create: `apps/orchestrator/src/worker.ts`
- Create: `apps/orchestrator/src/worker-health.ts`
- Create: `apps/orchestrator/src/worker-schema-ready.ts`
- Create: `apps/orchestrator/src/ee/cloud-worker.module.ts`
- Create: `apps/orchestrator/src/ee/worker.ts`
- Modify: `apps/orchestrator/package.json`, `eslint.config.mjs`, `tools/guard-probes/probes.json`
- Test: `apps/orchestrator/test/worker-boundary.test.ts`, `apps/orchestrator/test/worker-shutdown.test.ts`, `apps/orchestrator/test/worker-schema-ready.test.ts`

**Interfaces:**
- Consumes: `ProcessPolicy`, `QueueCoreModule`, `RedisBusModule`, `SkillsCoreModule`, `WorkerBillingModule` from Tasks 1–5.
- Produces:
  - `WorkerModule.forPolicy(policy)` imports one `QueueCoreModule.forPolicy(policy)`, `RedisBusModule` and the selected features. Verify that a skills-only context provides `BullRegistrar` and both registered skills queues. Its model resolution path bypasses `ModelsModule`. No HTTP controller, `SandboxModule`, `BotsModule` or `ChatDeliveryModule` belongs in this context.
  - `CloudWorkerModule.forPolicy(policy?: ProcessPolicy): DynamicModule`: imports `WorkerModule.forPolicy(policy)` and includes `WorkerBillingModule.register(...)` only when the selected queues need model access (NO `register-cloud-auth.js`, NO `AppModule`).
  - `bootstrapWorker(rootModule, policy): Promise<WorkerHandle>`
  - `WorkerDrainService` registers each local worker and tracks jobs from processor entry through completion, including follow-on writes, notifications and detached runs. Close admission to new business work during shutdown, including jobs already fetched but still entering a processor. Treat these as tracked work to finish or recover safely. Use the same coordinator for local consumers in `combined`.
  - `WorkerHealthService`: writes `<redisBusPrefix>:worker:heartbeat:<instanceId>` (`SET EX 30` every 10s) and local probe file `/tmp/crewaid-worker-ready.json`; `dist/worker-health.js` exits `0` iff fresh < 25s, `redisConnected: true`, and `draining: false`.
  - `verifySchemaReady(databaseUrl, migrationsDir, options?)` (`src/worker-schema-ready.ts`): reads every migration directory name in `apps/orchestrator/prisma/migrations/` and verifies each exists in `_prisma_migrations` with `finished_at IS NOT NULL AND rolled_back_at IS NULL` (bounded wait up to 30s; exits non-zero if any required migration is missing or failed!).
  - Scripts in `apps/orchestrator/package.json`: `start:worker`, `dev:worker`, `start:worker:cloud`, `dev:worker:cloud`.

- [x] **Step 1: Write failing boundary, forced-shutdown, and migration-readiness tests**

```ts
// test/worker-boundary.test.ts:
// 1. Boot skills alone. Assert no controllers, one BullRegistrar, both queue tokens and two processors.
// 2. Inspect runtime imports from both entrypoints. Reject auth/better-auth, app.module, cloud-app.module,
//    ws/ws.gateway, controllers (including ModelsController) and Stripe. Keep EE-only checks in test/ee/.
// 3. Assert no application maintenance timers or SkillJobReconciler in the worker.
//    Allow worker health, BullMQ internals and per-job lease renewal while work is active.

// test/worker-shutdown.test.ts:
// 1. Graceful drain: active job writes to Prisma + emits on TurnEventBus 200ms AFTER SIGTERM -> succeeds cleanly while Prisma/Redis stay open, then `app.close()` exits 0.
// 2. Run a hung processor against disposable Redis with a short lock duration. Pause locally.
//    After 300 ms, the first close call must be close(true). Check that the Redis lock expires,
//    the child exits non-zero within the configured total budget and another replica can progress.
// 3. Send SIGTERM twice. Assert one drain, no new work admitted, no global pause and no premature
//    Prisma teardown. Hang health reporting or a disconnect separately and prove the hard deadline.
// 4. Repeat on combined cutover. Test a late claim and a detached promise that outlives its BullMQ job.

// test/worker-schema-ready.test.ts:
// 1. Refuses to pass when `_prisma_migrations` has older migrations but is missing the newest migration folder (or has `finished_at IS NULL` / `rolled_back_at IS NOT NULL`).
// 2. Passes immediately once all baked-in migration directories have completed rows.
```

- [x] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/worker-boundary.test.ts test/worker-shutdown.test.ts test/worker-schema-ready.test.ts`
Expected: FAIL.

- [x] **Step 3 — Implement worker modules, schema checks, bounded shutdown and import guards**

- Start the headless context with `NestFactory.createApplicationContext`. Attach `StructuredLogger` and the shutdown coordinator before consumption, initialize dependencies, set global concurrency for serialized queues, call `app.get(BullRegistrar).register()` once and then mark ready. Skip the registrar for contexts without Nest-managed consumers, such as a Telegram-only pool. Register raw workers with the same drain coordinator in Wave 2B.
- Install one idempotent `SIGTERM`/`SIGINT` path. Keep automatic Nest signal teardown off in headless workers. In `combined`, coordinate HTTP shutdown and local consumer drain before Nest destroys providers. Replace competing signal hooks while preserving delivery of Nest lifecycle callbacks.
  1. Start an independent hard-exit timer at signal receipt for `policy.shutdownTimeoutMs + 5_000` ms, below the container grace period. Mark health draining locally immediately, close admission and pause **all local workers concurrently** with `worker.pause(true)`. Bound any remote health update. Never pause the shared queue.
  2. Await the tracked jobs, writes, notifications and detached work within the original drain deadline. Keep Prisma, Redis and attempt renewal alive during this wait. BullMQ 6.3.4 reuses a pending close promise, so calling `close()` here would prevent a later forced close from taking effect.
  3. **Drained** — Once no tracked work can be added and the active set is empty, call `worker.close()` on each worker, then `app.close()` once. Clear the hard-exit timer only after successful teardown. Exit with status 0.
  4. **Timed out** — Log stuck job IDs, abort remaining work where supported and stop application lease renewal. Make `worker.close(true)` the **first** close call on each worker. Allow Redis locks and database leases to expire independently. Bound forced close and direct dependency cleanup together within the remaining 5 s budget. Skip Nest's unbounded close path and exit 1 even if cleanup stalls. The supervisor's stop grace remains the final limit.
- Add negative ESLint probe in `tools/guard-probes/` banning `src/worker/**` imports of `app.module` or `auth/better-auth`.

- [x] **Step 4: Run tests and guard probes**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/worker-boundary.test.ts test/worker-shutdown.test.ts test/worker-schema-ready.test.ts && node tools/guard-probes/run-probes.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps/orchestrator/src/worker* apps/orchestrator/src/common/worker-drain.service.ts apps/orchestrator/src/bootstrap.ts apps/orchestrator/src/ee/cloud-worker.module.ts apps/orchestrator/src/ee/worker.ts apps/orchestrator/package.json apps/orchestrator/test/worker-* eslint.config.mjs tools/guard-probes
git commit -m "feat(orchestrator): add headless worker entrypoints, forced-shutdown fallback, and migration readiness check"
```

---

### Task 7: Wave 1A Deployment Overlays, Entrypoint & Multi-Process `skills` Scaling Suite

**Files:**
- Modify: `infra/dokploy/orchestrator-entrypoint.sh`, `docs/DEVELOPMENT.md`, `docs/RUNBOOK.md`
- Create: `infra/dokploy/compose.workers.yml`, `infra/dokploy/compose.instabox.workers.yml`, `infra/compose/docker-compose.workers.yml`
- Create: `apps/orchestrator/test/wave1a-skills-workers.integration.test.ts`
- Create: `apps/orchestrator/test/ee/wave1a-cloud-workers.integration.test.ts`

- [x] **Step 1: Update `infra/dokploy/orchestrator-entrypoint.sh` and create Wave 1A Compose overlays**

- In `orchestrator-entrypoint.sh`: when `CREWAID_PROCESS_ROLE=worker`, skip `MIGRATION_DATABASE_URL` check and `prisma migrate deploy`; preserve `.crewaid-version` and edition guard (`dist/ee/worker.js` vs `dist/worker.js`); run `node apps/orchestrator/dist/worker-schema-ready.js` (verifying every baked-in migration completed!) before `exec node "$ENTRYPOINT_JS"`.
- Wave 1A split overlays leave default single-process Compose files untouched and add:
  - `orchestrator`: `CREWAID_PROCESS_ROLE=combined`, `CREWAID_DISABLED_WORKER_GROUPS=skills`, `DATABASE_POOL_MAX=10`, `stop_grace_period: 690s` while turn consumers remain local, public port `3000` + `/health`.
  - `worker-skills`: `CREWAID_PROCESS_ROLE=worker`, `CREWAID_WORKER_GROUPS=skills`, `DATABASE_POOL_MAX=5`, `WORKER_SHUTDOWN_TIMEOUT_MS=600000`, `stop_grace_period: 630s`, zero exposed ports, no Docker socket, no sandbox credentials, no Stripe secrets, `healthcheck` running `node apps/orchestrator/dist/worker-health.js`.
- Pass `DATABASE_URL`, `REDIS_URL`, edition, matching BullMQ and bus prefixes, `CREWAID_CREDENTIAL_KEYRING` and the corresponding `CREWAID_CREDENTIAL_KEY_ACTIVE` to both services. Supply the same R2 bucket and complete credentials, or mount the same volume under `ARTIFACT_DIR` on both with `ARTIFACT_SHARED_FS=true` where disk is allowed. Supply worker model settings for cloud. Keep migration, HTTP authentication and Stripe credentials on the server side. Verify that the worker can read an API-written screenshot and resolve a model with an encrypted owner credential.
- Before enabling the split, run the compatible image in combined mode, drain previous consumers and preserve the shared prefix and pending jobs. Move only `skills`. To roll back, stop external intake, drain the pool, restore local consumption on the same compatible image and verify queue age and business outcomes. Changing the server's role configuration can require a restart. Subsequent worker scaling must leave the API PID unchanged.

- [x] **Step 2 — Run separate compiled self-hosted and cloud integration suites**

The self-hosted suite starts `dist/main.js` in `combined` with `CREWAID_DISABLED_WORKER_GROUPS=skills`, then scales `dist/worker.js` from zero to one to two replicas. Use disposable Postgres and Redis, isolated prefixes, a test keyring, a shared temp `ARTIFACT_DIR` with `ARTIFACT_SHARED_FS=true` and a deterministic model stub. Verify the stub receives an API-written screenshot from a vision-capable recording.

1. **Zero-worker gate:** Submit `skill.compile` & `skill.revise` with workers stopped → jobs wait in Redis, API stays responsive and consumes 0 skills jobs.
2. **Horizontal scaling** — With one skills replica, block four distinct `skill.compile` calls at the model stub to fill `SKILL_COMPILE_CONCURRENCY = 4`. Queue a fifth compile, then start replica two. Require it to claim the fifth job while the first four are held. Check both PIDs and distinct recording IDs before releasing the barrier. Use a bounded wait and release it in test cleanup. Assert an unchanged API PID, one persisted draft per successful job and owner-only `recording.state` and `skill.compiled` frames. Test `skill.revise` separately with its two slots.
3. **Graceful `SIGTERM`, forced-timeout fallback & `SIGKILL` lease recovery:**
   - `SIGTERM` worker 1 mid-compile → finishes DB commit cleanly while Prisma stays open, exits `0`, worker 2 drains rest.
   - Interrupt a hung processor. Verify `pause(true)`, forced close as the first close, bounded non-zero exit and eventual lock expiry. Prove a healthy peer continues consuming.
   - Kill a worker before paid dispatch, then after `modelStartedAt` or `compileModelStartedAt`. Exercise the missing-job case from Task 4 with the same API PID and no client polling. Assert safe recovery before dispatch and one visible failure with no repeat charge after dispatch.
   - Stop `worker-skills` and remove `skills` from `CREWAID_DISABLED_WORKER_GROUPS` on `combined` → queued jobs drain with zero duplicates.

In `test/ee/wave1a-cloud-workers.integration.test.ts` boot the compiled `dist/ee/main.js` and `dist/ee/worker.js` pair with cloud edition. Keep cloud entrypoint references in the EE suite. Give the API its test configuration and omit Stripe and Better Auth secrets from the worker. Stub the upstream model transport, keep the real meter, ledger and event bridge, and avoid live charges. Use two accounts. Cross 80% and 100% in separate calls, assert reservation and settlement, then verify `usage.notice` arrives once per threshold on the owning account without a bot ID. Assert zero notices on the other account. Exercise the production R2 configuration guard separately from any non-production shared-disk fixture.

- [x] **Step 3: Run full Wave 1A verification gate (including Core-only `ee/` stripped check)**

Run:
```bash
sh -n infra/dokploy/orchestrator-entrypoint.sh
pnpm db:generate && pnpm db:deploy
pnpm --filter @crewaid/orchestrator build
pnpm --filter @crewaid/orchestrator exec vitest run test/wave1a-skills-workers.integration.test.ts
pnpm --filter @crewaid/orchestrator exec vitest run test/ee/wave1a-cloud-workers.integration.test.ts
pnpm pre-review
node tools/guard-probes/run-probes.mjs
node scripts/check-pins.mjs
pnpm --filter @crewaid/orchestrator exec prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code
```
Plus verify Core-only build/lint/test on a temporary copy with `apps/orchestrator/src/ee` and `apps/orchestrator/test/ee` deleted (`CREWAID_BUILD_EE=0`).
Expected: ALL PASS.

- [x] **Step 4: Commit & prepare Release 1A locally (`skills` independent scaling)**

```bash
git add infra/dokploy infra/compose docs/DEVELOPMENT.md docs/RUNBOOK.md apps/orchestrator/test/wave1a-skills-workers.integration.test.ts apps/orchestrator/test/ee/wave1a-cloud-workers.integration.test.ts
git commit -m "feat(infra): ship Wave 1A split skills worker overlays and multi-process scaling suite"
```

---

# WAVE 1B — `artifacts` & `work` Workers + Production Measurement Checkpoint

Ship Wave 1B on top of Wave 1A with a separate production cutover (`CREWAID_DISABLED_WORKER_GROUPS=skills,artifacts,work` on `combined` + `worker-ops` pool).

---

### Task 8: `artifacts` & `work` Durability, Pre-Upload Quota Preservation & Cutover 1B

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`
- Create: `apps/orchestrator/prisma/migrations/<timestamp>_wave1b_work_intents/migration.sql`
- Create: `apps/orchestrator/src/work/work-core.module.ts`
- Modify: `apps/orchestrator/src/common/process-policy.ts`, `src/worker/worker.module.ts`, `src/attachments/reaper.service.ts`, `src/work/task-series.service.ts`, `src/work/tasks.service.ts`, `src/work/task-start.service.ts`, `src/work/task-series.reconciler.ts`, `src/routines/routine-schedule.reconciler.ts`
- Modify: `infra/dokploy/compose.workers.yml`, `infra/dokploy/compose.instabox.workers.yml`, `infra/compose/docker-compose.workers.yml`, `apps/orchestrator/test/prisma-allowlist.test.ts`, `apps/orchestrator/test/schema-contract.test.ts`
- Test: `apps/orchestrator/test/wave1b-ops-workers.integration.test.ts`

**Interfaces:**
- Schema additions (additive migration #1B):
  - `Task`: `autoStartPending Boolean @default(false)`, `@@index([autoStartPending, createdAt])`
  - `model PendingWorkTrigger { id String @id @default(cuid()); userId String; taskId String; assigneeBotId String; actorBotId String?; trigger String; title String; note String?; createdAt DateTime @default(now()); messageId String? @unique; dispatchedAt DateTime?; @@index([dispatchedAt, createdAt]); @@index([userId, taskId]) }`
- Explicit design invariants:
  - **Preserve `AttachmentReaperService.reapIfStale()` before uploads on API/combined** (`attachments.service.ts:128`) so expired unclaimed uploads never cause false 507 quota rejections! `reapOne()` already uses `SELECT ... FOR UPDATE` row locks, making concurrent API pre-upload reap + worker periodic reap safe over R2 or an explicitly shared volume (`ARTIFACT_SHARED_FS=true`, as validated in Task 1).
  - In `TaskSeriesService.fire()` persist `autoStartPending = series.autoStart && series.assigneeBotId !== null` in the occurrence transaction. Use the existing `series:<seriesId>:<iso>` key. Clear the pending flag with the durable start claim or a recorded ineligible outcome. Preserve the existing Redis-free `WorkEvents` path.
  - For assignment and unblock, commit `PendingWorkTrigger` with the corresponding task change. Preserve self-trigger suppression and the assignee's `workTriggers` settings. Use each intent ID to deduplicate its wake-up. Atomically link the resulting message to the intent so a crash before dispatch can resume the same message. Mark delivery only after durable admission.
  - Publish `work.nudge` after commit. On API boot and every 60 s, drain pending series and trigger rows in addition to the existing `TaskStartService.recoverPendingStarts()` scan. Its current `STARTED` event filter alone misses assignment and unblock. A missed nudge must only delay delivery.
  - Gate `TaskSeriesReconciler` and `RoutineScheduleReconciler` on schedule ownership with Redis available. Preserve explicit combined-mode opt-outs. Externalizing a consumer must keep its schedule active.
  - Unlock `artifacts` and `work` in `ENABLED_EXTERNAL_GROUPS` and add `worker-ops` (`CREWAID_WORKER_GROUPS=artifacts,work`, `WORKER_SHUTDOWN_TIMEOUT_MS=120000`, `stop_grace_period: 135s`) to Compose overlays.

- [x] **Step 1: Write failing Wave 1B durability & multi-process tests (`test/wave1b-ops-workers.integration.test.ts`)**

Pin:
1. Pre-upload `reapIfStale()` still frees expired unclaimed uploads on API even when `artifacts` periodic reaping runs on `worker-ops`, with zero row-lock conflicts against concurrent worker sweeps and global concurrency `1` on `artifact.reap`.
2. Simulate a crash in `TaskSeriesService.fire()` after commit and before the nudge for an assigned series with auto-start enabled → API recovers `Task.autoStartPending` and starts task exactly once with `series:<seriesId>:<iso>`.
   - With `autoStart=false` or a null assignee, create the occurrence with `autoStartPending=false` and no start message. Assert the same behavior in combined mode and after restart.
3. `TasksService` `onAssigned` / `onUnblocked` with Redis Pub/Sub disconnected → API sweep drains `PendingWorkTrigger` once and marks `dispatchedAt`.
   - Crash after message commit and before dispatch, then replay a nudge during recovery. Assert one message and one admission. Check self-assignment and disabled trigger preferences.
4. Single-group rollback of `artifacts` or `work` back to `combined` while `worker-skills` stays up.

- [x] **Step 2: Apply migration #1B, implement Wave 1B changes, update allowlist/schema tests & Compose overlays**
- [x] **Step 3: Run Wave 1B suite + `pnpm pre-review` + guard probes + migration diff**
- [x] **Step 4: Commit & prepare Release 1B locally**

---

### Task 9: Production Measurement Checkpoint (Gate Before Wave 2)

After Wave 1A and Wave 1B run in production:
- Measure API p95 latency, DB pool saturation, Redis `connected_clients`, memory/CPU per container, queue wait age, and share of CPU/RAM spent in direct desktop chat vs. background turns (`interbot`, `routines`, `proactive`, `telegram`).
- Confirm whether background turns justify Wave 2's distributed turn-execution complexity before proceeding to Wave 2A.

---

# WAVE 2A — Safe Distributed Turn Execution Foundations

Execute Wave 2A once the Wave 1 checkpoint confirms background turns should leave the API.

---

### Task 10: Single-Owner Sandbox Tunnel Gateway (`Instabox`/`Runtime`) & `MaintenanceModule`

**Files:**
- Create: `packages/sandbox-gateway/` (or extend `packages/sandbox-supervisor/` to front `Instabox` & `Runtime` behind the same authenticated HTTP/bridge proxy contract — one authoritative process holds all VM SSH/WebSocket tunnels!)
- Create: `apps/orchestrator/src/maintenance/maintenance.module.ts`
- Create: `apps/orchestrator/src/chat/chat-turn-runtime.module.ts`
- Modify: `apps/orchestrator/src/app.module.ts`, `src/bootstrap.ts`, `src/chat/chat-delivery.module.ts`, `src/chat/chat-send.service.ts`
- Modify: `apps/orchestrator/src/sandbox/*`, `src/interbot/delegate-task.service.ts`, `src/interbot/workflow-control.service.ts`, `src/integrations/composio/composio.service.ts`, `src/memory/memory-distill.service.ts`
- Test: `apps/orchestrator/test/wave2a-isolation.test.ts`

**Interfaces:**
- **Single-owner sandbox gateway (replaces distributed tunnel coordination):** Instead of letting N workers open direct SSH/WS tunnels to `Instabox`/`Runtime` VMs and relying on Redis heartbeats to guess whether tunnels closed, all cloud sandbox bridge traffic routes through a single gateway (or the existing API-hosted gateway endpoint) that owns VM tunnels and closes them atomically before `pause()` / snapshot. Workers never hold direct SSH/WS VM connections.
- **`MaintenanceModule.forPolicy(policy)`:** Sole owner of ALL host-wide timers & sweeps — including the two easy-to-miss ones inside leaf modules: `SandboxWorkspaceService`'s 60s sweep (`SandboxProviderModule`) and `ComposioService`'s `OutboxSweeper` (`McpModule`), alongside `SandboxHealthService`, `SandboxIdleService`, `SandboxRetentionService`, `SandboxReconciliationService`, `SandboxService` 30s pause recovery, `MemoryDistillService`, `RunEventRetentionService`, `DelegateTaskService` 60s sweep, `RunRecoveryService`, `MachineProcessService` 30s periodic watch recovery, `WorkflowControlService.armPendingDeadlines()`, the existing Wave 1A `SkillJobReconciler` (move its registration without starting a second timer), `TaskStartService` recovery sweep, `ArtifactReapScheduler`, `ProactiveSweepScheduler`, `RoutineScheduleReconciler`, `TaskSeriesReconciler`, and `TelegramSchedulerService`. Registers nothing when `policy.ownsMaintenance === false`.
- **`ChatTurnRuntimeModule.forPolicy(policy)`:** Controller-free turn execution runtime with `ChatSendService.activeRunCount()`, `waitForActiveRuns(timeoutMs)`, and `onCapacityChange()` detached-run backpressure (`CREWAID_WORKER_MAX_ACTIVE_RUNS`).

- [ ] **Step 1: Write failing tests proving zero maintenance timers in workers, exact tool parity (`selfhosted` + `cloud`), detached-run backpressure, and single-owner VM pause/snapshot without open worker tunnels**
- [ ] **Step 2: Implement sandbox gateway proxy, `MaintenanceModule`, `ChatTurnRuntimeModule`, and periodic `MachineProcessService` watch recovery**
- [ ] **Step 3: Run tests and commit**

---

### Task 11: `SeatControl` / `Connectors` Redis RPC & Durable Standalone-Skill Recovery + Approvals

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`
- Create: `apps/orchestrator/prisma/migrations/<timestamp>_wave2a_skill_run_leases_and_approvals/migration.sql`
- Create: `apps/orchestrator/src/screen/seat-control-bridge.ts`
- Create: `apps/orchestrator/src/connectors/connector-rpc-bridge.ts`
- Modify: `apps/orchestrator/src/screen/seat-control.service.ts`, `src/screen/seat-control.ts`
- Modify: `apps/orchestrator/src/connectors/connectors.module.ts`, `src/connectors/local-connector-runner.service.ts`
- Modify: `apps/orchestrator/src/skills/skill-run.service.ts`, `src/agent/policy/skill-policy.ts`, `src/agent/persistence/run-lease.ts`, `src/agent/turn-control.service.ts`
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`, `apps/orchestrator/test/schema-contract.test.ts`
- Test: `apps/orchestrator/test/seat-control-bridge.test.ts`, `apps/orchestrator/test/connector-rpc-bridge.test.ts`, `apps/orchestrator/test/standalone-skill-recovery.integration.test.ts`

**Interfaces:**
- **Distinct standalone-skill leases & durable approvals (zero collision with chat `RunRecoveryService`):**
  - Add `SkillRun.workerId String?`, `SkillRun.attemptId String?`, `SkillRun.leaseExpiresAt DateTime?`, `SkillRun.agentTurnId String? @unique`, `@@index([status, leaseExpiresAt])`.
  - **Crucial separation:** Keep `workerId = NULL` / `leaseExpiresAt = NULL` on `SkillExecutionPolicy`'s `AgentTurn` (or add a `kind` discriminator `CHAT | STANDALONE_SKILL` filtered OUT of chat `RunLeaseService.findExpired()`!) so chat `RunRecoveryService` NEVER picks up a standalone skill's synthetic-`triggerMessageId` `AgentTurn` and crashes on `prisma.message.findFirstOrThrow`!
  - `SkillRunService.recoverInterruptedRuns()` (run on boot AND periodically in `MaintenanceModule`) settles ONLY `SkillRun` rows whose `leaseExpiresAt <= clock_timestamp()` (or legacy `leaseExpiresAt IS NULL`) AND atomically releases their linked `AgentTurn.activeKey` (`status = 'failed', activeKey = null`) so API restarts leave live worker skill runs untouched and dead workers never leave bots `BOT_BUSY`.
  - Move scheduled skill approval decisions off the in-memory `ToolApprovalHub.wait()` coroutine onto durable DB-backed `RunInterrupt` resolution (either polling/waking on DB decision commit or parking/resuming via `SkillRun` continuation) and subscribe standalone skill cancellation to `crewaid:run-cancel`, so desktop/Telegram Approve, Deny, and Stop all work durably across processes and restarts before `routines` migrates.
- **`SeatControl` & `Connectors` Redis RPC:**
  - API pushes `{ botId, mode, epoch }` transitions on `${redisBusPrefix}:seat-state` so worker `agentStateFor(botId)` stays **synchronous** (fail-closed if disconnected/stale); `admit`/`beginObservation`/`release` proxy over RPC with TTL-expiring remote `inFlight` leases (crashed worker never wedges human takeover).
  - `RemoteConnectorCodingRunner` proxies `local_code_task` onto API's `ConnectorWsHost` with progress streaming, `AbortSignal` forwarding, and fail-closed `CONNECTOR_UNAVAILABLE`.

- [ ] **Step 1: Write failing tests covering SeatControl takeover/TTL expiry, Connector streaming/abort, standalone-skill recovery NOT picked up by chat `RunRecoveryService`, API restart preserving live worker `SkillRun`, and durable scheduled-skill Approve/Deny/Stop**
- [ ] **Step 2: Apply migration #2A, implement bridges and standalone-skill durability/approvals, update allowlist & schema tests**
- [ ] **Step 3: Run tests and commit**

---

# WAVE 2B — Group-by-Group Cutover (`interbot` → `routines` → `proactive` → `telegram`) & API-Only Mode

---

### Task 12: `Interbot`, `Routines`, `Proactive`, `Telegram` Durability & Individual Group Cutovers

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma`
- Create: `apps/orchestrator/prisma/migrations/<timestamp>_wave2b_interbot_pending_requests/migration.sql`
- Create: `apps/orchestrator/src/telegram/telegram-producer.service.ts`, `src/telegram/telegram-scheduler.service.ts`, `src/telegram/telegram-workers.service.ts`
- Modify: `apps/orchestrator/src/common/process-policy.ts`, `src/worker/worker.module.ts`, `src/worker/bootstrap.ts`, `src/common/redis-bus.protocol.ts`, `src/agent/turn-event-bridge.service.ts`
- Modify: `apps/orchestrator/src/interbot/bot-message.delivery.service.ts`, `src/interbot/bot-result-relay.service.ts`, `src/interbot/send-message.tool.ts`
- Modify: `apps/orchestrator/src/routines/routine-runner.service.ts`
- Modify: `apps/orchestrator/src/telegram/telegram.module.ts`, `src/telegram/telegram-queue.service.ts`
- Modify: `infra/dokploy/compose*.workers.yml`, `docs/RUNBOOK.md`, `docs/TELEGRAM.md`, `apps/orchestrator/test/prisma-allowlist.test.ts`, `apps/orchestrator/test/schema-contract.test.ts`
- Test: `apps/orchestrator/test/wave2-workers.integration.test.ts`

**Interfaces:**
- Schema addition (additive migration #2B):
  - `model InterbotPendingRequest { id String @id @default(cuid()); userId String; chainId String; fromBotId String; deliveryKey String; createdAt DateTime @default(now()); @@unique([userId, deliveryKey]); @@index([userId, chainId, fromBotId]) }`
- Per-group durability fixes & rollout order (cut over one group at a time using `CREWAID_DISABLED_WORKER_GROUPS`, verify, then move the next):
  1. **`interbot`:** On `BotMessageDeliveryService` `deduplicated: true`, if `expectReply !== false` and no `AgentTurn` exists for `row.id`, invoke idempotent `dispatchStored()`. Persist `BotResultRelayService` outbound `deliveryKey`s to `InterbotPendingRequest` before `queue.enqueue`, remove on delivery/relay.
  2. **`routines`:** Replace blind `routineRun.upsert` with idempotent `(routineId, jobId)` claim checking `messageId` so redelivery after prompt write never inserts a duplicate prompt. Relies on Task 11's standalone-skill lease & durable approval path.
  3. **`proactive`:** Enforce `queue.setGlobalConcurrency(1)` before worker registration; preserve per-user advisory locks, quiet hours, and prep limits.
  4. **`telegram`:** Split `TelegramQueueService` into `TelegramProducerService` (webhook enqueue + `${redisBusPrefix}:bot-internal` Redis listener on API for immediate push/typing from ALL turn-executing workers without giving non-Telegram workers Telegram tokens), `TelegramSchedulerService` (API-only `setGlobalConcurrency(1)` + schedules + `telegram-reconcile`), and `TelegramWorkersService` (9 raw BullMQ workers started explicitly in `worker/bootstrap.ts` and paused on detached-run backpressure).
  5. **Final switch:** Unlock `CREWAID_PROCESS_ROLE=api` (zero BullMQ consumers on API) once all enabled groups run in external worker pools (`worker-runtime`: `WORKER_SHUTDOWN_TIMEOUT_MS=660000`, `stop_grace_period: 690s`).

- [ ] **Step 1: Write Wave 2 multi-process integration suite (`test/wave2-workers.integration.test.ts`)**

Exercises compiled `dist/main.js` (`CREWAID_PROCESS_ROLE=api`) + 2 compiled `dist/worker.js` pools covering all 4 Wave 2 groups, single-owner sandbox gateway pause/snapshot, human seat takeover, local connector streaming, standalone skill approval/Stop/recovery, zero-desktop Telegram push via `bot.internal`, forced-shutdown fallback, and single-group rollback to `combined`.

- [ ] **Step 2: Apply migration #2B, implement Wave 2B fixes, update allowlist/schema tests, Compose overlays & docs**
- [ ] **Step 3: Run full verification gate (both `wave1a` suites, `wave1b`, `wave2` suites + `pnpm pre-review` + guard probes + Core-only `ee/` stripped build/test + `prisma migrate diff --exit-code`)**
- [ ] **Step 4: Commit**
