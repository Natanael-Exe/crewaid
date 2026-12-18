# Incident runbook

For the person running Crewaid on their own machine or server. Each entry
starts with **what you see**, because that's what you have when something goes
wrong. The component that failed is what you're trying to find.

PRD §8 names six incidents:

1. [A bot's computer won't start](#1-a-bots-computer-wont-start)
2. [A bot stops answering with a model error](#2-a-bot-stops-answering-with-a-model-error)
3. [Spend is higher than it should be](#3-spend-is-higher-than-it-should-be)
4. [A conversation between bots is stuck, or won't stop](#4-a-conversation-between-bots-is-stuck-or-wont-stop)
5. [A reply stopped halfway after a restart](#5-a-reply-stopped-halfway-after-a-restart)
6. [A bot says a plugin "needs to be reconnected"](#6-a-bot-says-a-plugin-needs-to-be-reconnected)
7. [Local coding connector ("crewaid-connect") won't run tasks](#7-local-coding-connector-crewaid-connect-wont-run-tasks)
8. [Independent `skills` workers: cutover, scaling, rollback, and stuck compiles](#8-independent-skills-workers-cutover-scaling-rollback-and-stuck-compiles)

---

## First look, whatever the symptom

**Is the orchestrator up, and can it reach what it needs?**

```bash
curl -s localhost:3000/health
# {"status":"ok","db":true,"redis":true,"docker":true,"sandboxes":[…]}
```

`/health` needs no sign-in. A `false` in it is usually the whole answer:

| Field | `false` means | Consequence |
|---|---|---|
| `db` | Postgres is unreachable | Nothing works |
| `redis` | Redis is unreachable | Chat still works. Skill compiling, bot-to-bot messages and routines don't |
| `docker` | The Docker daemon is unreachable | No computer can start or be watched |

`sandboxes` lists every computer with its state.

**The log.** The orchestrator writes one JSON line per event to stdout (to your
terminal under `pnpm orch`, otherwise wherever your process manager puts it).
Every line about a bot carries `botId`, and turn and chain lines also carry
`turnId` and `chainId`, so filtering by id finds a whole incident:

```bash
pnpm orch 2>&1 | tee orch.log          # if it isn't already captured somewhere
grep '"botId":"<id>"' orch.log | tail -50
```

**Finding a bot's id.** The app shows names, not ids:

```bash
docker exec -it crewaid-postgres psql -U crewaid crewaid \
  -c "select id, name from \"Bot\" order by name;"
```

---

## 1. A bot's computer won't start

**What you see.** The screen card says _"Something went wrong with this
computer"_ and offers **Try again**. Or it says _"This host is already running
N of M sandboxes"_. Or it stays on _"Waking the computer…"_.

**Look at the reason.** Hover the card: the host-level reason (`Sandbox.lastError`)
is one hover away. The same text is in the log and in:

```bash
docker exec -it crewaid-postgres psql -U crewaid crewaid -c \
  "select b.name, s.state, s.\"sessionId\", s.\"lastError\"
     from \"Bot\" b join \"Sandbox\" s on s.id = b.\"sandboxId\" where b.name = '<name>';"
```

| The reason says | It is | Do this |
|---|---|---|
| `image crewaid/sandbox:dev not found` | The sandbox image was never built on this host, or `SANDBOX_IMAGE` names another tag | Build it from the repo root: `docker build -f infra/sandbox-image/Dockerfile -t crewaid/sandbox:dev .`, then **Try again** |
| _"already running N of M sandboxes"_ | Capacity. `SANDBOX_MAX_RUNNING` (default 6) counts `STARTING`, `RUNNING` **and** `UNHEALTHY` computers | Stop one you don't need: `POST /api/v1/bots/<id>/sandbox/stop`. Or wait: an idle computer stops itself after `SANDBOX_IDLE_STOP_MS` (30 min). Raise the limit only if the host has room (PRD §7.5 sizes six on 8 vCPU / 16 GB) |
| `no room on the daemon`, or a Docker error about CPUs or memory | Docker itself refused | `docker system df`, `docker ps`. Each computer is capped at 8 GB RAM and 4 CPUs (D-063). These are caps, not reservations, but Docker refuses a container that asks for more CPUs than the host has |
| `Runtime … is missing; workspace … was preserved` | The container is gone (host reboot, `docker rm`) but the bot's files survived | **Try again**. It builds a new container on the same workspace |
| `bridge is unhealthy`, or the computer went `UNHEALTHY` after running | Something inside the container died (the entrypoint exits if any part of the desktop does) | **Try again** restarts the same container. `docker logs crewaid-sandbox-<sessionId>` names the process that died |
| Stuck on _"Waking…"_ | The start is still running, or Docker is hung | Check `docker` in `/health`. A start holds a 60-second lease, and one that can't finish gives up when the lease runs out. If the card still hasn't moved after a couple of minutes, restart the orchestrator |

**After a host reboot**, restart the orchestrator. With
`SANDBOX_RECONCILE_ON_BOOT=true` (the default) it matches every row against
the containers that actually exist, re-adopts the ones that are still running,
and marks the rest so that **Try again** rebuilds them. Nobody's workspace is
deleted.

**Fixed when** the card shows the live screen.

---

## 2. A bot stops answering with a model error

**What you see.** The reply ends with one of these, and the bot goes idle. When the provider gave
its own reason, it shows on the next line as _"<connection name> says: …"_ (D-228). That line
usually names the fix:

| Message | Means | Do this |
|---|---|---|
| _"The model provider is busy right now…"_ | Rate limited | Wait a minute, then tell the bot to carry on |
| _"The model provider is having trouble at their end…"_ | Provider outage | Switch to a model from **another provider** in the composer and tell the bot to carry on. Check the provider's status page |
| _"The model took too long to answer…"_ | Timeout | Tell the bot to carry on |
| _"The provider account is out of credit…"_ | Quota | Switch model and carry on, or top up the account |
| _"The provider would not let the bot use this model…"_ | Bad or revoked key, or a key the provider refuses for this use (a free tier, a region, a plan) | Read the provider's own line under the message, if there is one. Then **Settings → Models**: re-enter the key, or switch models in the composer |
| _"This conversation is too long for the model to hold at once…"_ | Context overflow | Start a new conversation, or pick a model with a larger context window |
| _"Something went wrong between the bot and the model…"_ | Unclassified. Usually Crewaid's fault rather than yours | The log has the provider's own words in the turn's error `detail`. Search by `botId` |

**Why switching models is the fix.** A bot's history can span several models,
so moving to another provider mid-conversation loses nothing. V1 doesn't fall
back to another provider on its own. You pick the model.

**Fixed when** the bot answers after _"carry on"_.

---

## 3. Spend is higher than it should be

There is **no automatic spending cap**: CC-26 removed it. Nothing stops a bot
for costing too much. You notice, and then you stop it.

**See what is spending.** Tokens per bot per day, straight from Postgres:

```bash
docker exec -it crewaid-postgres psql -U crewaid crewaid -c \
  "select b.name, date(t.\"startedAt\") as day, count(*) as turns,
          sum(t.\"inputTokens\") as input, sum(t.\"cachedInputTokens\") as cached,
          sum(t.\"outputTokens\") as output
     from \"AgentTurn\" t join \"Bot\" b on b.id = t.\"botId\"
    where t.\"startedAt\" > now() - interval '3 days'
    group by 1, 2 order by 2 desc, 4 desc;"
```

For dollars, `GET /api/v1/usage?from=YYYY-MM-DD&to=YYYY-MM-DD` prices the same
counters with the per-provider price table (CC-12). It needs your session token
as `Authorization: Bearer <token>`.

**Stop it**, in order of how much it stops:

1. **The turn in progress**: press **Stop generating** in that bot's composer.
2. **What keeps starting new turns.**
   - **Routines**: in the bot's Routines panel, switch the routine off. This includes follow-ups the bot scheduled for itself, which are marked as the bot's.
   - **Bot-to-bot messages**: see entry 4.
3. **Everything, for a while**: stop the orchestrator. Nothing runs while it is
   down, and on restart any turn it cut off is marked interrupted (entry 5)
   rather than resumed.

**Bound it from now on.** These per-turn ceilings ship off. Setting one in
`.env` and restarting makes it a refusal:

| Variable | Bounds | §6/M5's value |
|---|---|---|
| `AGENT_MAX_TURN_TOKENS` | Input tokens accumulated over one turn | `150000` |
| `AGENT_MAX_TURN_MS` | Working time of one turn (approval waits excluded) | `600000` |
| `AGENT_MAX_CONTINUATIONS` | How often a turn stopped by a ceiling carries on by itself | `unlimited` by default. Set a positive integer to cap automatic continuations per message or `0` to stop after the first segment. |
| `AGENT_MAX_RUN_RETRIES` | Failed runs in a row, after transient provider errors, before the work stops | `5` (shipped, about four minutes of outage); raise it to ride out longer outages, `0` turns automatic retries off |

---

## 4. A conversation between bots is stuck, or won't stop

**What you see.** A bot says it has asked another bot and then nothing comes
back. Or two bots keep messaging each other and the spend keeps climbing.

### Nothing comes back

Check these in order:

1. **An approval is waiting.** A new bot's `send_message` asks for your
   approval on every hop unless its rules allow it. Look for an approval card in
   the **sending** bot's conversation and approve or deny it.
2. **Redis or the delivery worker is off.** `redis` in `/health` must be `true`,
   and `BOT_MESSAGE_WORKER=true` on exactly one orchestrator. Without Redis,
   `send_message` refuses, and the bot is told why.
3. **The chain reached a limit.** The token threshold pauses new delegation
   and collects completed work. The coordinator's transcript reports progress
   and can receive late results. Hop and optional per-pair limits refuse the
   affected message and report which setting applied.
4. **The log**: `grep '"chainId":"<id>"'`. Every delivery, refusal and failed
   job is logged under its chain.

### It won't stop

- Press **Stop generating** on whichever bot is working. That ends the current
  turn. A message already queued for the other bot is still delivered.
- To end it for good, **deny** the next send approval. If that bot's rules
  allow `send_message`, change them back to ask.
- Workflow hop, token, and per-pair limits all ship off (`0`) so long-running
  teams are not cut short mid-task. Identical sends to a teammate are still
  deduplicated across the chain. Set any of these in `.env` and restart to
  enforce a cap:

  ```bash
  CHAIN_MAX_HOPS=12
  CHAIN_MAX_TOKENS=500000
  CHAIN_MAX_REPEAT_SENDS=0
  ```

  Set a limit to `0` (or leave it unset) to disable it. The token threshold
  starts wrap-up rather than dropping running work, so work already underway
  can take final usage above the threshold.

- To stop all bot-to-bot delivery right now, set `BOT_MESSAGE_WORKER=false`
  and restart the orchestrator. Queued deliveries wait in Redis until a worker
  runs again.

---

## 5. A reply stopped halfway after a restart

**What you see.** A reply ends mid-sentence, followed by the system message:
_"The orchestrator restarted while this bot was working, so the turn was stopped
partway. It is not resumed automatically — send another message to carry on."_

**What happened.** The orchestrator stopped (crash, deploy, reboot) during a
turn. On boot, every turn still marked running was closed as `INTERRUPTED`.
Every step it had finished was already saved, so what the bot did before the
stop (files written, tools called) is kept. Only the step in flight was lost.

**Do this.** Send the bot a message such as _"carry on"_. Its partial reply is
part of the conversation it reads (the system message isn't), and whatever it
did on its computer is still there.

**Pending plugin approvals during an upgrade.** Approvals for a namespaced
plugin tool can resume if the bot still has access. An older approval for
`use_plugin_tool` cannot authorize a direct call. If one is still pending,
check the external service for completed actions before asking the bot to
retry and reviewing the new proposal.

**If a bot looks busy but nothing is happening** and there was no restart:

- **Stop generating** ends the turn.
- If the bot still won't take a message, restarting the orchestrator runs the
  same recovery.

**Fixed when** the bot answers the next message.

---

## 6. A bot says a plugin "needs to be reconnected"

**What you see.** The bot says a plugin (Gmail, GitHub, …) _"needs to be
reconnected"_ or _"stopped responding"_, and works on without it. In
**Settings → Plugins**, that plugin shows **Reconnect**.

**Why.** A plugin that isn't connected is left out of the bot's tools until it
is reconnected. The bot is told which one and why, so it can tell you instead
of failing at the call.

| Status | Usually | Do this |
|---|---|---|
| Needs reconnecting | The OAuth grant expired or was revoked, or the server issued no refresh token | **Settings → Plugins → Reconnect**, and sign in to the service again |
| Stopped responding | The plugin's server is down or unreachable | Wait, then **Try again**. For a custom server, check it is up |
| A custom server's token is rejected | The bearer token was rotated | **Add token** on that plugin and paste the new one |
| _"has a stored credential that cannot be read"_ | `CREDENTIAL_KEY` changed since it was stored | Reconnect. Tokens stored under the old key cannot be recovered |

⚠️ **Gmail, Google Calendar and Google Drive every seven days.** With an
_external_ OAuth consent screen still in "Testing", Google's refresh tokens
expire after seven days. Those plugins will need reconnecting weekly until the
app is published in Google Cloud Console.

**Fixed when** the plugin shows connected and the bot uses it again.

---

## 7. Local coding connector (`crewaid-connect`) won't run tasks

**What you see.** `local_code_task` refuses with `CONNECTOR_ON_OTHER_INSTANCE`,
`CONNECTOR_OFFLINE`, or `CONNECTOR_BUSY`, or `crewaid-connect` closes with
`CLI_OUTDATED` (WebSocket close `4003`).

**Single-orchestrator requirement.** Each local connector holds an in-memory
outbound WebSocket on `/ws/connectors` to one orchestrator process, and live
task dispatch is routed in-process (the `LocalConnector.connectedInstanceId`
column records which orchestrator owns the socket). Local connectors require a
**single orchestrator process** — if you run multiple orchestrator replicas
behind a load balancer, dispatches that land on a different replica refuse
explicitly with `CONNECTOR_ON_OTHER_INSTANCE` rather than timing out.

| Code / symptom | Means | Do this |
|---|---|---|
| `CONNECTOR_ON_OTHER_INSTANCE` | The laptop socket is attached to a different orchestrator replica than the one handling the bot's turn | Run a single orchestrator replica when using local connectors, or wait until Redis cross-replica routing is enabled |
| `CONNECTOR_OFFLINE` | `crewaid-connect` is not running or lost connectivity for more than the 60s mid-task grace window | Start `crewaid-connect` in the target repo again; check network reachability to `/ws/connectors` |
| `CONNECTOR_BUSY` | Another `local_code_task` is already running on that connector (strictly one task per connector at a time) | Wait for the active task to finish or cancel it before starting another |
| `CLI_OUTDATED` (close `4003`) | The laptop CLI's `protocolVersion` is older than the orchestrator's `MIN_CONNECTOR_PROTOCOL_VERSION` | Update `@crewaid/connector-cli` on the laptop and reconnect |
| Close `4001` | Token was rotated or the connector was revoked in **Settings → Local harnesses** | Re-authenticate the CLI with the new token, or remove the stale local config |
| Close `4002` | A second `crewaid-connect` instance connected with the same connector token and superseded this socket | Keep only one CLI process running per paired connector |

**Fixed when** the connector shows **Online** in **Settings → Local harnesses**
and `list_local_connectors` lists it as `ONLINE`.

---

## 8. Independent workers

When `skills` (`skill.compile` and `skill.revise`) runs in a dedicated
`worker-skills` pool, `orchestrator` stays in `CREWAID_PROCESS_ROLE=combined`
with `CREWAID_DISABLED_WORKER_GROUPS=skills` and continues to own HTTP,
WebSocket fan-out, migrations, schedules, turn consumers, and `SkillJobReconciler`.

### Cutover from single-process `combined` to split `worker-skills`

1. **Before the first lease migration**, suspend new skill requests, drain the
   legacy `skill.compile` and `skill.revise` queues and stop all old producers
   and consumers. Check waiting and active counts and inspect any remaining
   `COMPILING` recordings and `RUNNING` revisions. The migration marks these
   rows failed because earlier versions could not tell whether a model call
   had been billed. Review them before explicitly retrying. Pending revisions
   are preserved.
2. Start the new image in single-process `combined` mode. Let the server apply
   migrations and confirm it serves traffic before reopening intake. Keep the
   existing prefixes (defaults `CREWAID_BULL_PREFIX=bull` and
   `CREWAID_REDIS_BUS_PREFIX=crewaid`) throughout the cutover and rollback.
3. Enable the Wave 1A overlay (`infra/dokploy/compose.workers.yml`,
   `infra/dokploy/compose.instabox.workers.yml`, or
   `infra/compose/docker-compose.workers.yml`), moving only `skills`.
   Dokploy can use the [matching single Compose path](../infra/dokploy/README.md#optional-independent-workers)
   in the existing project. Confirm
   both services share `DATABASE_URL`, `REDIS_URL`, `CREWAID_EDITION`, prefixes,
   `CREWAID_CREDENTIAL_KEYRING` (+ `CREWAID_CREDENTIAL_KEY_ACTIVE`), and either
   the same four `ARTIFACT_R2_*` credentials or a shared volume at
   `ARTIFACT_DIR` with `ARTIFACT_SHARED_FS=true` (non-production / self-hosted).
   Keep `MIGRATION_DATABASE_URL`, `BETTER_AUTH_*`, `STRIPE_*`, and sandbox
   credentials on `orchestrator` only; supply cloud included-model settings
   (`CREWAID_OPENROUTER_API_KEY`, optional `CREWAID_INCLUDED_MODEL` /
   `CREWAID_UTILITY_MODEL`) to `worker-skills`.
4. Changing `CREWAID_DISABLED_WORKER_GROUPS` on `orchestrator` requires
   restarting `orchestrator`. Once up, verify:
   - `orchestrator` `/health` returns `db: true` and `redis: true`.
   - `worker-skills` passes `node apps/orchestrator/dist/worker-health.js`.
   - A test recording with a screenshot compiles on `worker-skills` using an
     encrypted owner credential (confirming shared artifact reads, keyring
     decryption, and live `recording.state` / `skill.compiled` WebSocket
     bridging).

### Scaling `worker-skills`

Scale replicas without restarting `orchestrator` (its PID must stay unchanged):

```bash
# Dokploy / Compose overlay
SKILLS_WORKER_REPLICAS=2 docker compose -f <base> -f <overlay> up -d --no-deps worker-skills
# Or with --scale
docker compose -f <base> -f <overlay> up -d --no-deps --scale worker-skills=2 worker-skills
```

Budget Postgres connections before scaling: `orchestrator` uses
`DATABASE_POOL_MAX=10` and each `worker-skills` replica uses
`DATABASE_POOL_MAX=5`. Keep `stop_grace_period` longer than the drain timeout
(`630s` vs `WORKER_SHUTDOWN_TIMEOUT_MS=600000` on `worker-skills`, `690s` on
`orchestrator`) so in-flight compiles can finish committing on `SIGTERM`.

### Rollback to single-process `combined`

1. If the ops pool is enabled, [return both groups to the server](#rolling-back-ops)
   first. Suspend new skill requests and stop automatic scaling of the skills pool.
2. Drain and stop the `worker-skills` pool (`docker compose ... stop worker-skills`
   or scale to `0`, waiting for clean exit `0` so active jobs finish).
3. On the same compatible image, use the original base file alone, remove
   `CREWAID_DISABLED_WORKER_GROUPS` from the environment, and keep
   `SKILL_COMPILE_WORKER=true` while
   preserving `CREWAID_BULL_PREFIX` and `CREWAID_REDIS_BUS_PREFIX`, and restart
   `orchestrator` so it resumes local `skills` consumption.
4. Verify queued `skill.compile` and `skill.revise` jobs drain with zero
   duplicate drafts and check queue age and `Recording` / `SkillRevision`
   outcomes in Postgres.

### Troubleshooting split `skills` workers

| Symptom | Means | Do this |
|---|---|---|
| Compiles stay `COMPILING` and revisions stay `PENDING` with jobs waiting in Redis | `orchestrator` has `CREWAID_DISABLED_WORKER_GROUPS=skills` with zero healthy `worker-skills` replicas, or `CREWAID_BULL_PREFIX` differs between server and worker | Check `docker compose ps` and `worker-skills` logs; verify matching `CREWAID_BULL_PREFIX` and start at least one healthy `worker-skills` replica |
| `worker-skills` exits at startup before consuming | Pending migrations (`worker-schema-ready.js` timed out), edition mismatch (`cloud` on an AGPL image), or invalid split env (missing keyring, active key version, or R2 / shared disk config) | Check `orchestrator` migration logs first, confirm image edition matches `CREWAID_EDITION`, and verify env validation errors in `worker-skills` stderr |
| `worker-skills` healthcheck fails (`worker-health.js` exits `1`) | Worker heartbeat file `/tmp/crewaid-worker-ready.json` is stale (>25s), Redis disconnected, or the container is draining after `SIGTERM` | Inspect Redis connectivity and worker logs; during a deploy drain, wait up to `stop_grace_period` (`630s`) for in-flight jobs to commit |
| Recording or revision fails with _"The skill worker stopped after starting a model call. It may have been billed. Please retry explicitly."_ | A worker crashed (`SIGKILL`) or hit forced shutdown timeout after committing `compileModelStartedAt` / `modelStartedAt`; `SkillJobReconciler` on `orchestrator` settled it once as `FAILED` to avoid silent repeat charges | Confirm a healthy `worker-skills` replica is running, then ask the operator to retry the compile or revision explicitly |
| Skill finishes in Postgres but the desktop UI does not update live | `CREWAID_REDIS_BUS_PREFIX` differs between `orchestrator` and `worker-skills`, or Redis pub/sub dropped | Verify `CREWAID_REDIS_BUS_PREFIX` matches on both services and check `redis: true` on `/health` |

**Fixed when** `worker-skills` reports healthy, queue depth drains, and a fresh
compile delivers `recording.state` and `skill.compiled` frames to the owning
client.

### Enable the optional `worker-ops` pool

Start with a healthy skills-only deployment. The server must have applied
the Work migration and own the schedules. Keep `ROUTINE_WORKER=true` and
`ARTIFACT_REAP_INTERVAL_MS` positive. Setting the latter to zero removes
the scheduler and drains queued cleanup jobs.

1. Keep one server and the existing skills pool. Confirm the image tag,
   Postgres database, Redis instance, prefixes, keyring and artifact store
   match across services. Allow up to five more Postgres connections per
   ops replica plus headroom for migrations, deployments and other clients.
2. In the same Compose project, set these values together and redeploy the
   server and ops pool. A change of queue ownership restarts the server.
   Pause writes during the transition if a short queue delay is unacceptable.

   ```dotenv
   CREWAID_DISABLED_WORKER_GROUPS=skills,artifacts,work
   OPS_WORKER_GROUPS=artifacts,work
   OPS_WORKER_REPLICAS=1
   ```

   Keep `CREWAID_WORKER_GROUPS` out of the shared environment. The overlay
   sets it individually on each worker. Changing the replica count alone
   only needs a worker update, for example
   `docker compose -f <split-path> up -d --no-deps --scale worker-ops=2 worker-ops`.
   Persist the desired replica count for subsequent deployments.
3. Verify the API and both pools are healthy. Check that a recurring task
   creates one occurrence, the board updates for its owner and an assigned
   auto-start produces one brief. Confirm expired uploads are cleaned up
   and a new upload succeeds within quota. Only one queued `artifact.reap`
   pass runs at a time across replicas. The API can still reap stale uploads
   before checking quota.
4. Check for overdue `Task.autoStartPending` and undelivered
   `PendingWorkTrigger` records. These should clear after a successful
   dispatch or an ineligible outcome. If Redis notifications are missed,
   the server scans Postgres on startup and every minute. Check server logs
   and bot availability before retrying a task manually.

### Rolling back ops

Drain and stop `worker-ops` before changing which groups it consumes.
Wait for clean exit with the configured 135-second grace period for a
120-second drain. Keep `worker-skills` running, retain both migrations
and preserve Redis data and queue prefixes. Apply one row of the table
and restart the server and any remaining ops workers together.

| Return to server | `CREWAID_DISABLED_WORKER_GROUPS` | `OPS_WORKER_GROUPS` | `OPS_WORKER_REPLICAS` |
| --- | --- | --- | --- |
| Artifact cleanup | `skills,work` | `work` | 1 |
| Task series | `skills,artifacts` | `artifacts` | 1 |
| Both | `skills` | unset | 0 |

Check that `task.series` and `artifact.reap` jobs drain in their expected
processes. Queued jobs can wait in Redis during a handoff. Do not delete
schedulers, flush Redis, or reverse the database migration.

### Production checkpoint before moving agent turns

Compare equivalent traffic windows before the split, after skills, and after
ops. Record deployment tag, replica counts and request volume for each window.

- Compare API p95 latency, queue depth and oldest waiting job age per queue.
- Record container CPU and memory, Postgres pool saturation, and Redis
  `connected_clients` against its limit. Include rolling-deploy overlap.
- Separate interactive chat from background turns in profiles. Attribute
  background load to interbot, routines, proactive jobs and Telegram.

Keep agent turns on the server until those measurements show a meaningful
bottleneck there and justify distributing approvals, cancellation, recovery
and sandbox access.
