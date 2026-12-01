/**
 * Customer computers on Instabox (instabox.sh) sandboxes.
 *
 * Satisfies the orchestrator's `SandboxProvider` contract with one Firecracker
 * microVM per computer running the unmodified Crewaid desktop container image
 * inside Instabox's preinstalled Docker daemon:
 *
 * - A computer is ONE Instabox VM named `crewaid-<id>` and tagged with
 *   metadata `crewaid=computer`, created from the stock `agent-browser`
 *   template with `vault: false` (so the operator's personal Instabox Vault
 *   never enters customer VMs).
 * - Inside the VM, the desktop runs as the hardened container `crewaid-sandbox`
 *   on an isolated Docker bridge (`crewaid-net` / `crewaid0`, `172.28.0.0/24`),
 *   with `BROWSER_SANDBOX_SECCOMP` (Chrome sandbox enabled), `--cap-drop=ALL`,
 *   `no-new-privileges:true`, cgroup memory/PID limits reserving 1.5 GiB for VM
 *   services, and a persistent systemd firewall (`INPUT` drop from `crewaid0` +
 *   `DOCKER-USER` D-155 TCP 80/443-only egress fence).
 * - Persistent user state lives in `/data/crewaid-home`, bind-mounted over
 *   `/home/bot` on Instabox's persistent `/data` block volume. Because the VM
 *   IS the workspace, `stop`, `remove` and orphan cleanup PAUSE (suspend RAM +
 *   disk), and only retention's `deleted` outcome deletes the VM.
 * - Container ports are published on VM loopback shifted by `+10000` (so they
 *   never collide with Instabox's on-demand `Xvnc :1` on port 5901) and reach
 *   the orchestrator over one multiplexed `ssh2` tunnel per running computer.
 *   No port is published to the internet.
 * - Workspace history (`crewaid-first-start`, `crewaid-orphaned-at`) lives in
 *   Instabox VM metadata, so reconciliation and retention never wake a paused
 *   computer.
 */

import {
  ContainerSandboxSession,
  HARNESS_SANDBOX_SPECIFICATION_VERSION,
  HarnessError,
  HarnessSandboxAuthenticationError,
  SANDBOX_PORTS,
  SEAT_CDP_PORTS,
  SEAT_PORTS,
  bridgeExec,
  type ComputerSnapshotObservation,
  type ComputerSnapshots,
  type ContainerExecSpec,
  type ContainerPortBinding,
  type ContainerProcess,
  type ContainerStatus,
  type HarnessV1CreateSessionOptions,
  type HarnessV1ResumeSessionOptions,
  type HarnessV1SandboxProvider,
  type ManagedSandboxObservation,
  type SandboxContainer,
  type SandboxHealth,
  type WorkspaceObservation,
} from '@crewaid/sandbox-core';

import {
  InstaboxApiError,
  SdkInstaboxApi,
  type InstaboxApi,
  type InstaboxMachine,
  type InstaboxMachineState,
  type InstaboxSnapshot,
  type InstaboxTunnel,
} from './instabox-client.js';
import {
  assertValidBotProfileId,
  assertValidImageRef,
  ensureContainer,
  installHostSetup,
  listContainerBotProfiles,
  retireContainerBotProfile,
} from './instabox-container-script.js';
import {
  COMPUTER_LABEL,
  COMPUTER_NAME_PREFIX,
  CONTAINER_MEMORY_RESERVE_MIB,
  DEFAULT_INSTABOX_TEMPLATE,
  FIRST_START_LABEL,
  IMAGE_ID_LABEL,
  IMAGE_LABEL,
  ORPHANED_AT_LABEL,
  RESTORE_BACKUP_ROLE,
  RESTORE_COMPUTER_LABEL,
  RESTORE_READY_LABEL,
  RESTORE_REPLACEMENT_LABEL,
  RESTORE_SOURCE_LABEL,
  RESTORE_STAGE_ROLE,
  computerIdOfSnapshotName,
  hostPortFor,
  restoreBackupNameFor,
  restoreStageNameFor,
  sandboxNameFor,
  snapshotNameFor,
} from './instabox-labels.js';
export * from './instabox-labels.js';

/** Every container port a computer serves; forwarded over the VM's offset loopback ports. */
const CONTAINER_PORTS: readonly number[] = [
  SANDBOX_PORTS.rfb,
  SANDBOX_PORTS.cdp,
  SANDBOX_PORTS.bridge,
  ...SEAT_PORTS,
  ...SEAT_CDP_PORTS,
];

/** The sandbox image's entrypoint draws this fixed screen (R8). */
const SCREEN = Object.freeze({ widthPx: 1280, heightPx: 800 });

/** How long a VM's state is cached between `inspect()` calls. */
const STATUS_TTL_MS = 1_000;

/**
 * Age after which a running restore stage that is not its computer is
 * reported to orphan cleanup. A restore in flight finishes well within it, and
 * cleanup only pauses the stage, so a wrong guess never costs files.
 */
const STALE_RESTORE_STAGE_MS = 60 * 60_000;

/** Instabox states that settle on their own; waiting on one ends in a stable state. */
const TRANSITIONAL: ReadonlySet<InstaboxMachineState> = new Set([
  'creating',
  'starting',
  'resuming',
  'suspending',
  'stopping',
]);

export interface InstaboxSandboxProviderOptions {
  /** Seam for tests; defaults to the official SDK reading the configured API key. */
  readonly api?: InstaboxApi;
  /** The Crewaid desktop OCI image pulled inside each VM (`SANDBOX_INSTABOX_IMAGE`). */
  readonly image: string;
  /** Stock Instabox base template (`SANDBOX_INSTABOX_TEMPLATE`); defaults to `agent-browser`. */
  readonly template?: string;
  /** Paid-tier vCPU override (`SANDBOX_INSTABOX_VCPU`); omit on Free tier. */
  readonly vcpus?: number;
  /** Paid-tier RAM override in MiB (`SANDBOX_INSTABOX_MEMORY_MIB`); omit on Free tier. */
  readonly memoryMiB?: number;
  /** Optional Instabox API origin override (`INSTABOX_API_URL`). */
  readonly apiUrl?: string;
  /** How long a start has to become usable, including image pull and desktop boot. */
  readonly readyTimeoutMs?: number;
  /** How long to wait for the bridge before re-ensuring the container. */
  readonly relaunchMs?: number;
  /** How often `snapshots.take()` polls a pending snapshot upload. */
  readonly snapshotPollIntervalMs?: number;
  /** Maximum time `snapshots.take()` waits for a pending snapshot upload. */
  readonly snapshotTimeoutMs?: number;
  /** Seam for tests: resolves true when the bridge at `baseUrl` is healthy. */
  readonly bridgeProbe?: (baseUrl: string) => Promise<boolean>;
  /** Where non-fatal lifecycle warnings (e.g. skipped image upgrade on low disk) are written. */
  readonly log?: (message: string) => void;
}

export class InstaboxSandboxProvider implements HarnessV1SandboxProvider {
  readonly workspaceOnFirstStart = true;
  readonly specificationVersion = HARNESS_SANDBOX_SPECIFICATION_VERSION;
  readonly providerId = 'crewaid-instabox';

  readonly #api: InstaboxApi;
  readonly #image: string;
  readonly #template: string;
  readonly #vcpus: number | undefined;
  readonly #memoryMiB: number | undefined;
  readonly #readyTimeoutMs: number;
  readonly #relaunchMs: number;
  readonly #snapshotPollIntervalMs: number;
  readonly #snapshotTimeoutMs: number;
  readonly #bridgeProbe: (baseUrl: string) => Promise<boolean>;
  readonly #log: (message: string) => void;
  /** One container object per Instabox machine, so its SSH tunnel is shared. */
  readonly #containers = new Map<string, InstaboxContainer>();
  /** Computer ID → Instabox machine ID, learned from creates and lists. */
  readonly #machineIds = new Map<string, string>();
  /** Avoid spamming logs when a deployment's key has only `machines:*` scopes. */
  #warnedMissingImageScope = false;
  /**
   * Computer ID → when retention first saw it orphaned with only a snapshot
   * left. A snapshot carries no metadata to stamp, so the clock lives here; a
   * restart only lengthens the grace period.
   */
  readonly #snapshotOrphanedAt = new Map<string, number>();

  constructor(options: InstaboxSandboxProviderOptions) {
    this.#image = assertValidImageRef(options.image);
    this.#template =
      (options.template ?? DEFAULT_INSTABOX_TEMPLATE).trim() || DEFAULT_INSTABOX_TEMPLATE;
    this.#vcpus = options.vcpus;
    this.#memoryMiB = options.memoryMiB;
    this.#api =
      options.api ??
      new SdkInstaboxApi(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {});
    this.#readyTimeoutMs = options.readyTimeoutMs ?? 180_000;
    this.#relaunchMs = options.relaunchMs ?? 20_000;
    this.#snapshotPollIntervalMs = options.snapshotPollIntervalMs ?? 2_000;
    this.#snapshotTimeoutMs = options.snapshotTimeoutMs ?? 600_000;
    this.#bridgeProbe = options.bridgeProbe ?? probeBridgeOverHttp;
    this.#log = options.log ?? ((message) => console.warn(message));
  }

  // sessions

  createSession = async (
    options?: HarnessV1CreateSessionOptions & {
      requireExistingWorkspace?: boolean;
      snapshotProfiles?: () => Promise<readonly string[]>;
    },
  ): Promise<ContainerSandboxSession> =>
    this.#mapped(async () => {
      options?.abortSignal?.throwIfAborted();
      const sessionId = options?.sessionId ?? crypto.randomUUID();
      if (options?.identity !== undefined && options.identity !== sessionId) {
        throw new HarnessError({
          message:
            `sandbox ${sessionId}: the Instabox provider keys a computer's runtime and ` +
            `workspace by one name, but was asked for identity ${options.identity}.`,
        });
      }
      const existing = await this.#api.findByName(sandboxNameFor(sessionId));
      if (existing !== null) {
        throw new HarnessError({
          message:
            `sandbox ${sessionId} already exists as Instabox sandbox ${existing.id}. ` +
            'Use resumeSession() to reattach.',
        });
      }
      if (options?.requireExistingWorkspace === true) {
        const snapshot = await this.#readySnapshot(sessionId, { ignoreMissingScope: true });
        if (snapshot !== null) {
          return this.#recreateFromSnapshot(sessionId, snapshot, {
            ...(options.snapshotProfiles === undefined
              ? {}
              : { snapshotProfiles: options.snapshotProfiles }),
            ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
          });
        }
        throw new HarnessError({
          message:
            `sandbox ${sessionId}: its workspace is missing. On Instabox the workspace is ` +
            'the sandbox, and none exists; storage is not recreated automatically (D-031).',
        });
      }

      const initialMetadata: Record<string, string> = {
        [COMPUTER_LABEL.key]: COMPUTER_LABEL.value,
        [ORPHANED_AT_LABEL]: 'none',
        [FIRST_START_LABEL]: String(Date.now()),
        [IMAGE_LABEL]: this.#image,
      };
      const created = await this.#api.create({
        name: sandboxNameFor(sessionId),
        template: this.#template,
        metadata: initialMetadata,
        // Disable Instabox's own idle pause on paid plans so the orchestrator
        // controls idle shutdown; the SDK client falls back to the 30-minute
        // fixed idle window on Free-tier orgs automatically.
        autoSuspendMs: 0,
        ...(this.#vcpus !== undefined ? { vcpus: this.#vcpus } : {}),
        ...(this.#memoryMiB !== undefined ? { memoryMiB: this.#memoryMiB } : {}),
      });
      this.#machineIds.set(sessionId, created.id);
      const container = this.#containerFor(created.id);
      try {
        await installHostSetup(this.#api, created.id, options?.abortSignal);
        const ensured = await ensureContainer(this.#api, created.id, {
          image: this.#image,
          containerMemoryMiB: containerMemoryFor(created, this.#memoryMiB),
          ...(options?.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
        });
        await this.#api.setMetadata(created.id, {
          ...created.metadata,
          ...initialMetadata,
          [IMAGE_ID_LABEL]: ensured.imageId,
        });

        const session = this.#sessionOver(sessionId, container);
        await this.#awaitUsable(session, created, sessionId, options?.abortSignal);
        if (options?.onFirstCreate !== undefined) {
          await options.onFirstCreate(session.restricted(), {
            ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
          });
        }
        return session;
      } catch (error) {
        // Nothing escaped to the caller, and a fresh VM holds no user files yet.
        await container.close();
        this.#forgetMachine(created.id);
        if (!options?.abortSignal?.aborted) {
          await this.#api.delete(created.id).catch(() => undefined);
        }
        throw error;
      }
    });

  resumeSession = async (
    options: HarnessV1ResumeSessionOptions & { ensureWorkspaceRetention?: boolean },
  ): Promise<ContainerSandboxSession> =>
    this.#mapped(async () => {
      const { sessionId } = options;
      let found = await this.#findComputer(sessionId, { includeRestoreStage: true });
      if (found === null) {
        throw new HarnessError({
          message: `sandbox ${sessionId}: no Instabox sandbox is named ${sandboxNameFor(sessionId)}`,
        });
      }
      if (found.metadata[COMPUTER_LABEL.key] === RESTORE_STAGE_ROLE) {
        found = await this.#publishRestoreStage(found, sessionId);
      }

      const metadata: Record<string, string> = {
        ...found.metadata,
        [ORPHANED_AT_LABEL]: 'none',
      };
      if (parseTime(found.metadata[FIRST_START_LABEL]) === null) {
        metadata[FIRST_START_LABEL] = String(Date.now());
      }
      if (!sameMetadata(metadata, found.metadata)) {
        await this.#api.setMetadata(found.id, metadata);
      }

      const wasNotRunning = found.state !== 'running';
      const wasColdStopped = found.state === 'stopped';

      options.abortSignal?.throwIfAborted();
      const container = this.#containerFor(found.id);
      try {
        await container.start();
        const live = (await this.#api.get(found.id)) ?? found;

        // A computer follows the configured image, as on Runtime: on a wake
        // from paused or stopped, the tag is pulled again and the container is
        // replaced only if the tag now names a different image. Never under a
        // computer that was already running: a bot may be mid-task on it.
        if (wasNotRunning) {
          // The fence's rules live in kernel memory: a paused VM keeps them, a
          // cold boot reinstalls them from the unit, and this re-checks the unit.
          if (wasColdStopped) await installHostSetup(this.#api, live.id, options.abortSignal);
          const ensured = await ensureContainer(this.#api, live.id, {
            image: this.#image,
            containerMemoryMiB: containerMemoryFor(live, this.#memoryMiB),
            mode: 'follow',
            ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
          });
          if (ensured.skippedUpgrade !== null) {
            const why =
              ensured.skippedUpgrade === 'disk'
                ? `less than 2 GiB free on / inside Instabox VM ${live.id}`
                : `${this.#image} could not be pulled inside Instabox VM ${live.id}`;
            this.#log(`computer ${sessionId} stays on its current image: ${why}`);
          } else {
            const updated: Record<string, string> = {
              ...metadata,
              [IMAGE_LABEL]: this.#image,
              [IMAGE_ID_LABEL]: ensured.imageId,
            };
            if (!sameMetadata(updated, metadata)) {
              await this.#api.setMetadata(live.id, updated);
            }
          }
        }

        const session = this.#sessionOver(sessionId, container);
        await this.#awaitUsable(session, live, sessionId, options.abortSignal);
        return session;
      } catch (error) {
        if (wasNotRunning && !options.abortSignal?.aborted) {
          try {
            await container.stop();
          } catch (cleanup: unknown) {
            const detail = cleanup instanceof Error ? cleanup.message : String(cleanup);
            this.#log(`sandbox ${sessionId}: could not pause after a failed wake: ${detail}`);
          }
        }
        throw error;
      }
    });

  /** A handle without starting or waiting — for stop, destroy and inspect. */
  attachSession = async (options: { sessionId: string }): Promise<ContainerSandboxSession | null> =>
    this.#mapped(async () => {
      const found = await this.#findComputer(options.sessionId, { includeRestoreStage: true });
      if (found === null) return null;
      return this.#sessionOver(options.sessionId, this.#containerFor(found.id));
    });

  /** Total, like Docker and Runtime: every VM-level fault is an answer; only API failures throw. */
  checkHealth = async (options: { sessionId: string }): Promise<SandboxHealth> =>
    this.#mapped(async () => {
      const found = await this.#findComputer(options.sessionId);
      if (found === null) {
        return unwell(`no Instabox sandbox is named ${sandboxNameFor(options.sessionId)}`);
      }
      if (found.state !== 'running') {
        const cooldown =
          found.cooldownUntil !== null ? ` (cooldown until ${found.cooldownUntil})` : '';
        return unwell(`sandbox ${found.id} is ${found.state}${cooldown}`);
      }
      const bridge = await this.#containerFor(found.id).endpoint(SANDBOX_PORTS.bridge);
      if (!(await this.#bridgeProbe(`http://${bridge.host}:${bridge.port}`))) {
        return unwell(`the agent-bridge in sandbox ${found.id} did not report healthy`);
      }
      return { ok: true };
    });

  // snapshots

  readonly snapshots: ComputerSnapshots = {
    inspect: (options) =>
      this.#mapped(async (): Promise<ComputerSnapshotObservation> => {
        // A key without images:* scopes reads as "nothing saved" rather than
        // failing every status request; `take` still reports the missing scope.
        const { current, pending, latestFailed } = await this.#reconcileSnapshots(
          options.computerId,
          { ignoreMissingScope: true },
        );
        const stages = await this.#api.list({
          [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
          [RESTORE_COMPUTER_LABEL]: options.computerId,
        });
        return {
          snapshot:
            current === null
              ? null
              : {
                  takenAt: current.createdAt,
                  sizeBytes: current.sizeBytes,
                  expiresAt: null,
                },
          saving: pending !== null,
          restoring: stages.some((stage) => stage.metadata[RESTORE_READY_LABEL] !== 'true'),
          lastError: latestFailed === null ? null : 'The snapshot could not be saved.',
        };
      }),

    take: (options) =>
      this.#mapped(async () => {
        const { computerId } = options;
        let machine = await this.#findComputer(computerId, { includeRestoreStage: true });
        if (machine === null) {
          throw new HarnessError({ message: `computer ${computerId} has no machine to save` });
        }
        if (machine.metadata[COMPUTER_LABEL.key] === RESTORE_STAGE_ROLE) {
          machine = await this.#publishRestoreStage(machine, computerId);
        }
        const { pending, latestFailed } = await this.#reconcileSnapshots(computerId);
        options.abortSignal?.throwIfAborted();
        if (pending !== null) {
          throw new HarnessError({ message: `computer ${computerId} is already being saved` });
        }
        if (latestFailed !== null) {
          await this.#api.deleteSnapshot(latestFailed.id);
        }
        options.abortSignal?.throwIfAborted();

        // Instabox refuses snapshots on `suspended` VMs (409), and a clean
        // shutdown flushes `/data/crewaid-home` Chrome SQLite state before
        // object-storage sync. Close any open SSH tunnel first.
        await this.#containerFor(machine.id).close();
        if (machine.state !== 'stopped') {
          await this.#api.stop(machine.id);
        }
        options.abortSignal?.throwIfAborted();

        const created = await this.#api.createSnapshot(machine.id, {
          name: snapshotNameFor(computerId),
          description: 'Crewaid computer snapshot',
        });
        const settled =
          created.status === 'pending'
            ? await this.#awaitSnapshotReady(created.id, computerId, options.abortSignal)
            : created;
        if (settled.status !== 'ready') {
          throw new HarnessError({
            message: `computer ${computerId}: the snapshot was not saved (${settled.status})`,
          });
        }
        options.abortSignal?.throwIfAborted();
        // Delete superseded snapshots only now that the new copy is ready.
        await this.#reconcileSnapshots(computerId);
      }),

    restore: (options) =>
      this.#mapped(async () => {
        const { computerId } = options;
        const snapshot = await this.#readySnapshot(computerId);
        if (snapshot === null) {
          throw new HarnessError({ message: `computer ${computerId} has no snapshot to restore` });
        }
        options.abortSignal?.throwIfAborted();
        await this.#discardUnverifiedStages(computerId);
        options.abortSignal?.throwIfAborted();

        let source = await this.#findComputer(computerId, { includeRestoreStage: true });
        if (source === null) {
          await this.#recreateFromSnapshot(computerId, snapshot, {
            snapshotProfiles: () => Promise.resolve(options.keepProfiles),
            leavePaused: options.leaveRunning !== true,
            ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
          });
          return;
        }
        if (source.metadata[COMPUTER_LABEL.key] === RESTORE_STAGE_ROLE) {
          source = await this.#publishRestoreStage(source, computerId);
        }
        await this.#restoreOverExisting(source, snapshot, {
          computerId,
          keepProfiles: options.keepProfiles,
          leavePaused: options.leaveRunning !== true,
          ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        });
      }),
  };

  // inventory and reconciliation

  listManagedSessions = async (): Promise<readonly ManagedSandboxObservation[]> =>
    this.#mapped(async () => {
      const computers = await this.#computers();
      const observed: ManagedSandboxObservation[] = computers.map(({ computerId, machine }) => ({
        containerId: machine.id,
        sessionId: computerId,
        botId: computerId,
        running: machine.state === 'running',
        workspace: { ok: true, volumeName: machine.id },
      }));
      // A restore stage left running by a crash or a lost lease is no computer,
      // so without this nothing would ever pause it. Reported without identity
      // labels, orphan cleanup pauses it; its files stay for a later restore.
      const adopted = new Set(computers.map(({ machine }) => machine.id));
      const now = Date.now();
      for (const stage of await this.#api.list({ [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE })) {
        if (adopted.has(stage.id) || stage.state !== 'running') continue;
        const createdAt = parseTime(stage.metadata[ORPHANED_AT_LABEL]);
        if (createdAt !== null && now - createdAt < STALE_RESTORE_STAGE_MS) continue;
        observed.push({
          containerId: stage.id,
          sessionId: null,
          botId: null,
          running: true,
          workspace: null,
        });
      }
      return observed;
    });

  /**
   * Orphan cleanup PAUSES. On Instabox the VM's `/data` volume IS the workspace,
   * so deleting the VM here would destroy customer files on a path whose
   * contract is to preserve workspace storage.
   */
  removeManagedSession = async (options: { containerId: string }): Promise<void> =>
    this.#mapped(async () => {
      const machine = await this.#api.get(options.containerId);
      if (machine === null) return;
      if (!isComputer(machine) && machine.metadata[COMPUTER_LABEL.key] !== RESTORE_STAGE_ROLE) {
        throw new HarnessError({
          message: `Instabox sandbox ${options.containerId} is not a Crewaid computer`,
        });
      }
      await this.#containerFor(machine.id).stop();
    });

  // workspaces

  /** Creates the computer's Instabox VM, configures host isolation, and pauses it. */
  provisionWorkspace = async (options: { botId: string }): Promise<void> =>
    this.#mapped(async () => {
      if ((await this.#findComputer(options.botId)) !== null) return;
      const created = await this.#api.create({
        name: sandboxNameFor(options.botId),
        template: this.#template,
        metadata: {
          [COMPUTER_LABEL.key]: COMPUTER_LABEL.value,
          [ORPHANED_AT_LABEL]: 'none',
          [IMAGE_LABEL]: this.#image,
        },
        autoSuspendMs: 0,
        ...(this.#vcpus !== undefined ? { vcpus: this.#vcpus } : {}),
        ...(this.#memoryMiB !== undefined ? { memoryMiB: this.#memoryMiB } : {}),
      });
      try {
        await installHostSetup(this.#api, created.id);
        await this.#api.pause(created.id);
      } catch (error) {
        await this.#api.delete(created.id).catch(() => undefined);
        throw error;
      }
    });

  inspectWorkspace = async (options: { botId: string }): Promise<WorkspaceObservation> =>
    this.#mapped(async () => {
      const found = await this.#findComputer(options.botId, { includeRestoreStage: true });
      if (found !== null) return { exists: true, ok: true, volumeName: found.id };
      // With its VM gone, a ready snapshot is the saved workspace, and the next
      // start recreates the VM from it.
      const snapshot = await this.#readySnapshot(options.botId, { ignoreMissingScope: true });
      return snapshot === null
        ? { exists: false }
        : { exists: true, ok: true, volumeName: snapshot.id };
    });

  /** Read from VM metadata only — never wakes a paused computer. */
  inspectWorkspaceHistory = async (options: {
    botId: string;
  }): Promise<{ referenced: boolean; runtimeCreatedAt: number | null }> =>
    this.#mapped(async () => {
      const found = await this.#findComputer(options.botId, { includeRestoreStage: true });
      if (found === null) throw new Error('Workspace is missing; refusing to recreate storage');
      const runtimeCreatedAt = parseTime(found.metadata[FIRST_START_LABEL]);
      return {
        referenced: found.state === 'running' && runtimeCreatedAt !== null,
        runtimeCreatedAt,
      };
    });

  listWorkspaces = async (): Promise<readonly { botId: string }[]> =>
    this.#mapped(async () => {
      const [machines, snapshots] = await Promise.all([
        this.#computers(),
        this.#listSnapshotsSafe(),
      ]);
      const ids = new Set(machines.map(({ computerId }) => computerId));
      const snapshotComputers = new Set<string>();
      for (const snapshot of snapshots) {
        const computerId = computerIdOfSnapshotName(snapshot.name);
        if (computerId === null) continue;
        ids.add(computerId);
        snapshotComputers.add(computerId);
      }
      // Clean up any superseded snapshots left behind by an interrupted save,
      // from the one listing above: one account-wide list per computer would
      // run into Instabox's rate limits at a hundred computers.
      for (const computerId of snapshotComputers) {
        await this.#reconcileSnapshots(computerId, { listed: snapshots }).catch(
          (error: unknown) => {
            this.#log(`computer ${computerId}: snapshot cleanup will retry: ${String(error)}`);
          },
        );
      }
      return [...ids].map((botId) => ({ botId }));
    });

  /**
   * Retention sweep answered purely from VM metadata: the orphan clock lives in
   * `crewaid-orphaned-at`, so retention never wakes a paused or stopped machine.
   */
  retainWorkspace = async (options: {
    botId: string;
    orphaned: boolean;
    now: number;
    retentionMs: number;
  }): Promise<'absent' | 'in-use' | 'retained' | 'deleted'> =>
    this.#mapped(async () => {
      if (!options.orphaned) this.#snapshotOrphanedAt.delete(options.botId);
      const found = await this.#findComputer(options.botId, { includeRestoreStage: true });
      if (found === null) {
        // A computer deleted after its VM was lost has only its snapshot left,
        // which gets the same grace period a VM would.
        return options.orphaned ? this.#retainSnapshotOnly(options) : 'absent';
      }
      await this.#retainRestoreBackups(options.botId, found);

      const first = parseTime(found.metadata[ORPHANED_AT_LABEL]);
      if (!options.orphaned) {
        if (first !== null) {
          await this.#api.setMetadata(found.id, {
            ...found.metadata,
            [ORPHANED_AT_LABEL]: 'none',
          });
        }
        return 'retained';
      }
      if (found.state === 'running') return 'in-use';
      if (first === null) {
        await this.#api.setMetadata(found.id, {
          ...found.metadata,
          [ORPHANED_AT_LABEL]: String(options.now),
        });
        return options.retentionMs <= 0
          ? this.#deleteOrphan(found.id, options.botId)
          : 'retained';
      }
      if (options.now - first < options.retentionMs) return 'retained';
      return this.#deleteOrphan(found.id, options.botId);
    });

  /**
   * Writes a bot's Chrome profile tombstone under `/data/crewaid-home`. If the
   * VM is paused or stopped, wakes it briefly to run `profiles.py retire`, then
   * restores its prior power state in `finally`.
   */
  retireBotProfile = async (options: { computerId: string; botId: string }): Promise<void> =>
    this.#mapped(async () => {
      const safeBotId = assertValidBotProfileId(options.botId);
      const found = await this.#findComputer(options.computerId, { includeRestoreStage: true });
      if (found === null) throw new Error('Workspace is missing; cannot retire profile');

      const priorState = found.state;
      const container = this.#containerFor(found.id);
      if (priorState !== 'running') {
        await container.start();
      }
      try {
        await retireContainerBotProfile(
          this.#api,
          found.id,
          safeBotId,
          found.metadata[IMAGE_LABEL] ?? this.#image,
        );
      } finally {
        if (priorState === 'suspended') {
          await container.stop().catch(() => undefined);
        } else if (priorState === 'stopped') {
          await container.close().catch(() => undefined);
          await this.#api.stop(found.id).catch(() => undefined);
        }
      }
    });

  // plumbing

  #containerFor(machineId: string): InstaboxContainer {
    let container = this.#containers.get(machineId);
    if (container === undefined) {
      container = new InstaboxContainer(this.#api, machineId);
      this.#containers.set(machineId, container);
    }
    return container;
  }

  #sessionOver(sessionId: string, container: InstaboxContainer): ContainerSandboxSession {
    return new ContainerSandboxSession({
      sessionId,
      container,
      containerId: container.id,
      screen: SCREEN,
    });
  }

  /**
   * The computer's VM, read by ID once its ID is known. Health checks run every
   * few seconds for every running computer, and finding a VM by name means
   * listing the account page by page, which at a hundred computers runs into
   * Instabox's API rate limits. A VM's ID never changes, so only a miss (first
   * sight in this process, or the VM gone) lists, and only Crewaid's computers.
   */
  async #findComputer(
    computerId: string,
    options: { readonly includeRestoreStage?: boolean } = {},
  ): Promise<InstaboxMachine | null> {
    const name = sandboxNameFor(computerId);
    const knownId = this.#machineIds.get(computerId);
    if (knownId !== undefined) {
      const machine = await this.#api.get(knownId);
      if (machine !== null && machine.name === name && isComputer(machine)) return machine;
      this.#machineIds.delete(computerId);
    }
    const listed = await this.#api.list({ [COMPUTER_LABEL.key]: COMPUTER_LABEL.value });
    const found = listed.find((machine) => machine.name === name && isComputer(machine)) ?? null;
    if (found !== null) {
      this.#machineIds.set(computerId, found.id);
      return found;
    }
    if (options.includeRestoreStage !== true) return null;
    return this.#findVerifiedRestoreStage(computerId);
  }

  async #findVerifiedRestoreStage(computerId: string): Promise<InstaboxMachine | null> {
    const stages = await this.#api.list({
      [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
      [RESTORE_COMPUTER_LABEL]: computerId,
    });
    const verified: InstaboxMachine[] = [];
    for (const stage of stages) {
      if (await this.#stageVerifies(stage, computerId)) verified.push(stage);
    }
    if (verified.length === 1) return verified[0] ?? null;
    const backups = await this.#api.list({
      [COMPUTER_LABEL.key]: RESTORE_BACKUP_ROLE,
      [RESTORE_COMPUTER_LABEL]: computerId,
    });
    if (backups.length > 0 || verified.length > 1) {
      throw new HarnessError({
        message: `computer ${computerId}: restore recovery is incomplete; saved workspaces were preserved`,
      });
    }
    return null;
  }

  /**
   * Whether a stage is a restore that got far enough to be finished rather
   * than discarded: ready, and either already holding the computer's name or
   * paired with a source that was moved aside for it.
   */
  async #stageVerifies(stage: InstaboxMachine, computerId: string): Promise<boolean> {
    if (stage.metadata[RESTORE_READY_LABEL] !== 'true') return false;
    const canonicalName = sandboxNameFor(computerId);
    if (stage.name === canonicalName) return true;
    const sourceId = stage.metadata[RESTORE_SOURCE_LABEL];
    const source = sourceId === undefined ? null : await this.#api.get(sourceId);
    return (
      source !== null &&
      (source.name === restoreBackupNameFor(source.id) || source.name === canonicalName) &&
      source.metadata[COMPUTER_LABEL.key] === RESTORE_BACKUP_ROLE &&
      source.metadata[RESTORE_COMPUTER_LABEL] === computerId &&
      source.metadata[RESTORE_REPLACEMENT_LABEL] === stage.id
    );
  }

  async #computers(): Promise<{ computerId: string; machine: InstaboxMachine }[]> {
    const listed = await this.#api.list({ [COMPUTER_LABEL.key]: COMPUTER_LABEL.value });
    const byComputer = new Map<string, InstaboxMachine>();
    for (const machine of listed) {
      if (!isComputer(machine)) continue;
      const computerId = machine.name.slice(COMPUTER_NAME_PREFIX.length);
      byComputer.set(computerId, machine);
      this.#machineIds.set(computerId, machine.id);
    }
    const stages = await this.#api.list({ [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE });
    for (const stage of stages) {
      const computerId = stage.metadata[RESTORE_COMPUTER_LABEL];
      if (
        computerId === undefined ||
        byComputer.has(computerId) ||
        stage.metadata[RESTORE_READY_LABEL] !== 'true'
      ) {
        continue;
      }
      // One computer's unfinished restore must not hide every other computer
      // from reconciliation and retention.
      let recovered: InstaboxMachine | null;
      try {
        recovered = await this.#findVerifiedRestoreStage(computerId);
      } catch (error: unknown) {
        if (!HarnessError.isInstance(error)) throw error;
        this.#log(`computer ${computerId}: skipped in inventory: ${error.message}`);
        continue;
      }
      if (recovered !== null) byComputer.set(computerId, recovered);
    }
    return [...byComputer].map(([computerId, machine]) => ({ computerId, machine }));
  }

  #forgetMachine(machineId: string): void {
    this.#containers.delete(machineId);
    for (const [computerId, knownId] of this.#machineIds) {
      if (knownId === machineId) this.#machineIds.delete(computerId);
    }
  }

  async #deleteOrphan(
    machineId: string,
    computerId: string,
  ): Promise<'absent' | 'in-use' | 'deleted'> {
    // Recheck immediately before delete: a computer started since the sweep's
    // first read is in use, whatever its metadata clock says.
    const current = await this.#api.get(machineId);
    if (current === null) return 'absent';
    if (current.state === 'running') return 'in-use';
    await this.#containerFor(machineId).close();
    this.#forgetMachine(machineId);
    await this.#api.delete(machineId);
    // Nothing of a deleted computer stays billed.
    await this.#deleteSnapshots(computerId, { ignoreMissingScope: true });
    return 'deleted';
  }

  // snapshot helpers

  async #listSnapshotsSafe(): Promise<InstaboxSnapshot[]> {
    try {
      return await this.#api.listSnapshots();
    } catch (error: unknown) {
      if (isMissingImageScopeError(error)) {
        this.#warnMissingImageScope();
        return [];
      }
      throw error;
    }
  }

  async #reconcileSnapshots(
    computerId: string,
    options: {
      readonly ignoreMissingScope?: boolean;
      /** An account-wide listing the caller already holds, to avoid listing again. */
      readonly listed?: readonly InstaboxSnapshot[];
    } = {},
  ): Promise<{
    current: InstaboxSnapshot | null;
    pending: InstaboxSnapshot | null;
    latestFailed: InstaboxSnapshot | null;
  }> {
    let all: readonly InstaboxSnapshot[];
    try {
      all = options.listed ?? (await this.#api.listSnapshots());
    } catch (error: unknown) {
      if (options.ignoreMissingScope === true && isMissingImageScopeError(error)) {
        this.#warnMissingImageScope();
        return { current: null, pending: null, latestFailed: null };
      }
      throw error;
    }

    const mine = all
      .filter((snap) => computerIdOfSnapshotName(snap.name) === computerId)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));

    // A capture still pending past the save timeout is one that `take` gave
    // up on. Counting it as in flight would refuse every later save and
    // restore for good, so it is treated as failed and cleaned up like one.
    const now = Date.now();
    const overdue = (snap: InstaboxSnapshot): boolean =>
      snap.status === 'pending' && now - snap.createdAt > this.#snapshotTimeoutMs;
    const ready = mine.filter((snap) => snap.status === 'ready');
    const pending = mine.filter((snap) => snap.status === 'pending' && !overdue(snap));
    const failed = mine.filter((snap) => snap.status === 'failed' || overdue(snap));

    const current = ready[0] ?? null;
    const latestPending = pending[0] ?? null;
    const latestFailed =
      failed[0] !== undefined && (current === null || failed[0].createdAt >= current.createdAt)
        ? failed[0]
        : null;

    // Delete superseded ready snapshots and obsolete failed captures.
    for (const stale of ready.slice(1)) {
      await this.#api.deleteSnapshot(stale.id);
    }
    for (const staleFail of failed) {
      if (staleFail.id !== latestFailed?.id) {
        await this.#api.deleteSnapshot(staleFail.id);
      }
    }

    return { current, pending: latestPending, latestFailed };
  }

  async #readySnapshot(
    computerId: string,
    options: { readonly ignoreMissingScope?: boolean } = {},
  ): Promise<InstaboxSnapshot | null> {
    return (await this.#reconcileSnapshots(computerId, options)).current;
  }

  async #deleteSnapshots(
    computerId: string,
    options: { readonly ignoreMissingScope?: boolean } = {},
  ): Promise<void> {
    let all: InstaboxSnapshot[];
    try {
      all = await this.#api.listSnapshots();
    } catch (error: unknown) {
      if (options.ignoreMissingScope === true && isMissingImageScopeError(error)) {
        this.#warnMissingImageScope();
        return;
      }
      throw error;
    }
    for (const snap of all) {
      if (computerIdOfSnapshotName(snap.name) !== computerId) continue;
      try {
        await this.#api.deleteSnapshot(snap.id);
      } catch (error: unknown) {
        if (options.ignoreMissingScope === true && isMissingImageScopeError(error)) {
          this.#warnMissingImageScope();
          return;
        }
        throw error;
      }
    }
  }

  async #retainSnapshotOnly(options: {
    botId: string;
    now: number;
    retentionMs: number;
  }): Promise<'absent' | 'retained' | 'deleted'> {
    const saved = (await this.#listSnapshotsSafe()).some(
      (snap) => computerIdOfSnapshotName(snap.name) === options.botId,
    );
    if (!saved) {
      this.#snapshotOrphanedAt.delete(options.botId);
      return 'absent';
    }
    const first = this.#snapshotOrphanedAt.get(options.botId) ?? options.now;
    this.#snapshotOrphanedAt.set(options.botId, first);
    if (options.retentionMs > 0 && options.now - first < options.retentionMs) return 'retained';
    await this.#deleteSnapshots(options.botId, { ignoreMissingScope: true });
    this.#snapshotOrphanedAt.delete(options.botId);
    return 'deleted';
  }

  async #awaitSnapshotReady(
    snapshotId: string,
    computerId: string,
    abortSignal?: AbortSignal,
  ): Promise<InstaboxSnapshot> {
    const deadline = Date.now() + this.#snapshotTimeoutMs;
    for (;;) {
      abortSignal?.throwIfAborted();
      const observed = await this.#api.getSnapshot(snapshotId);
      if (observed === null) {
        throw new HarnessError({
          message: `computer ${computerId}: snapshot ${snapshotId} disappeared while saving`,
        });
      }
      if (observed.status !== 'pending') return observed;
      if (Date.now() > deadline) {
        throw new HarnessError({
          message: `computer ${computerId}: snapshot ${snapshotId} did not finish within ${this.#snapshotTimeoutMs}ms`,
        });
      }
      await delay(this.#snapshotPollIntervalMs);
    }
  }

  async #discardUnverifiedStages(computerId: string): Promise<void> {
    const stages = await this.#api.list({
      [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
      [RESTORE_COMPUTER_LABEL]: computerId,
    });
    for (const stage of stages) {
      // A ready stage that cannot be finished (interrupted before its rename,
      // or its source never moved aside) is discarded too: left in place it
      // would hold the deterministic stage name and refuse every later retry.
      // The snapshot it came from is untouched.
      if (await this.#stageVerifies(stage, computerId)) continue;
      await this.#containerFor(stage.id).close();
      this.#forgetMachine(stage.id);
      await this.#api.delete(stage.id);
    }
  }

  async #retainRestoreBackups(computerId: string, canonical: InstaboxMachine): Promise<void> {
    if (!isComputer(canonical)) return;
    const backups = await this.#api.list({
      [COMPUTER_LABEL.key]: RESTORE_BACKUP_ROLE,
      [RESTORE_COMPUTER_LABEL]: computerId,
    });
    for (const backup of backups) {
      if (backup.state === 'running') continue;
      // Keep a backup only while the stage it was replaced by still awaits
      // publishing. One whose replacement became the computer, or was itself
      // replaced by a later restore, is garbage.
      const replacementId = backup.metadata[RESTORE_REPLACEMENT_LABEL];
      if (replacementId !== undefined && replacementId !== canonical.id) {
        const replacement = await this.#api.get(replacementId);
        if (replacement?.metadata[COMPUTER_LABEL.key] === RESTORE_STAGE_ROLE) continue;
      }
      const latest = await this.#api.get(backup.id);
      if (latest !== null && latest.state !== 'running') {
        await this.#containerFor(backup.id).close();
        this.#forgetMachine(backup.id);
        await this.#api.delete(backup.id);
      }
    }
  }

  async #prepareRestoredMachine(
    machine: InstaboxMachine,
    computerId: string,
    options: {
      readonly keepProfiles?: readonly string[];
      readonly leavePaused?: boolean;
      readonly abortSignal?: AbortSignal;
    },
  ): Promise<{ readonly session: ContainerSandboxSession; readonly imageId: string }> {
    const container = this.#containerFor(machine.id);
    await installHostSetup(this.#api, machine.id, options.abortSignal);
    const ensured = await ensureContainer(this.#api, machine.id, {
      image: this.#image,
      containerMemoryMiB: containerMemoryFor(machine, this.#memoryMiB),
      // Restored computers stay on the snapshot's image until a later pause/wake.
      mode: 'keep',
      ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
    });
    const session = this.#sessionOver(computerId, container);
    await this.#awaitUsable(session, machine, computerId, options.abortSignal);
    if (options.keepProfiles !== undefined) {
      await this.#retireProfilesExcept(
        machine.id,
        options.keepProfiles,
        machine.metadata[IMAGE_LABEL] ?? this.#image,
        options.abortSignal,
      );
    }
    options.abortSignal?.throwIfAborted();
    if (options.leavePaused === true) {
      await container.stop();
    }
    return { session, imageId: ensured.imageId };
  }

  async #retireProfilesExcept(
    machineId: string,
    keep: readonly string[],
    fallbackImage: string,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const existing = await listContainerBotProfiles(this.#api, machineId, abortSignal);
    const kept = new Set(keep);
    for (const profile of existing) {
      if (kept.has(profile)) continue;
      abortSignal?.throwIfAborted();
      await retireContainerBotProfile(this.#api, machineId, profile, fallbackImage, abortSignal);
    }
  }

  async #publishRestoreStage(
    stage: InstaboxMachine,
    computerId: string,
    imageId?: string,
  ): Promise<InstaboxMachine> {
    const canonicalName = sandboxNameFor(computerId);
    const {
      [RESTORE_COMPUTER_LABEL]: _computer,
      [RESTORE_SOURCE_LABEL]: _source,
      [RESTORE_READY_LABEL]: _ready,
      [RESTORE_REPLACEMENT_LABEL]: _replacement,
      ...kept
    } = stage.metadata;
    const canonicalMetadata: Record<string, string> = {
      ...kept,
      [COMPUTER_LABEL.key]: COMPUTER_LABEL.value,
      [ORPHANED_AT_LABEL]: 'none',
      [FIRST_START_LABEL]:
        parseTime(stage.metadata[FIRST_START_LABEL]) !== null
          ? (stage.metadata[FIRST_START_LABEL] ?? String(Date.now()))
          : String(Date.now()),
      [IMAGE_LABEL]: stage.metadata[IMAGE_LABEL] ?? this.#image,
      ...(imageId !== undefined ? { [IMAGE_ID_LABEL]: imageId } : {}),
    };
    if (stage.name !== canonicalName) {
      // If a crash occurred between tagging the old VM as backup and renaming it
      // aside, move the backup off the canonical name before publishing the stage.
      const sourceId = stage.metadata[RESTORE_SOURCE_LABEL];
      if (sourceId !== undefined) {
        const source = await this.#api.get(sourceId);
        if (
          source !== null &&
          source.name === canonicalName &&
          source.metadata[COMPUTER_LABEL.key] === RESTORE_BACKUP_ROLE &&
          source.metadata[RESTORE_REPLACEMENT_LABEL] === stage.id
        ) {
          await this.#api.rename(source.id, restoreBackupNameFor(source.id));
        }
      }
      await this.#api.rename(stage.id, canonicalName);
    }
    await this.#api.setMetadata(stage.id, canonicalMetadata);
    this.#machineIds.set(computerId, stage.id);
    const promoted = await this.#api.get(stage.id);
    if (promoted === null) {
      throw new HarnessError({ message: `computer ${computerId}: restored VM disappeared` });
    }
    return promoted;
  }

  async #recreateFromSnapshot(
    computerId: string,
    snapshot: InstaboxSnapshot,
    options: {
      readonly snapshotProfiles?: () => Promise<readonly string[]>;
      readonly leavePaused?: boolean;
      readonly abortSignal?: AbortSignal;
    },
  ): Promise<ContainerSandboxSession> {
    this.#log(`computer ${computerId}: recreating VM from snapshot ${snapshot.id}`);
    options.abortSignal?.throwIfAborted();
    await this.#discardUnverifiedStages(computerId);
    options.abortSignal?.throwIfAborted();

    const stageName = restoreStageNameFor(`recreate:${computerId}`, snapshot.id);
    const stageMetadata: Record<string, string> = {
      [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
      [RESTORE_COMPUTER_LABEL]: computerId,
      [RESTORE_READY_LABEL]: 'false',
      [ORPHANED_AT_LABEL]: String(Date.now()),
      [FIRST_START_LABEL]: String(Date.now()),
      [IMAGE_LABEL]: this.#image,
    };
    const created = await this.#api.createFromSnapshot(snapshot.id, {
      name: stageName,
      metadata: stageMetadata,
      autoSuspendMs: 0,
    });
    const container = this.#containerFor(created.id);
    try {
      const keepProfiles =
        options.snapshotProfiles === undefined ? undefined : await options.snapshotProfiles();
      const { session, imageId } = await this.#prepareRestoredMachine(created, computerId, {
        ...(keepProfiles === undefined ? {} : { keepProfiles }),
        ...(options.leavePaused === undefined ? {} : { leavePaused: options.leavePaused }),
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
      });
      options.abortSignal?.throwIfAborted();
      // Publish only after readiness, profile retirement, and optional pause succeeded.
      await this.#api.setMetadata(created.id, {
        ...stageMetadata,
        [RESTORE_READY_LABEL]: 'true',
        [IMAGE_ID_LABEL]: imageId,
      });
      await this.#publishRestoreStage(
        { ...created, metadata: { ...stageMetadata, [RESTORE_READY_LABEL]: 'true' } },
        computerId,
        imageId,
      );
      return session;
    } catch (error: unknown) {
      await container.close();
      this.#forgetMachine(created.id);
      const current = options.abortSignal?.aborted
        ? null
        : await this.#api.get(created.id).catch(() => null);
      if (current?.name === stageName) {
        await this.#api.delete(created.id).catch(() => undefined);
      } else {
        await this.#pauseStrandedStage(created.id, computerId);
      }
      throw error;
    }
  }

  async #restoreOverExisting(
    source: InstaboxMachine,
    snapshot: InstaboxSnapshot,
    options: {
      readonly computerId: string;
      readonly keepProfiles: readonly string[];
      readonly leavePaused: boolean;
      readonly abortSignal?: AbortSignal;
    },
  ): Promise<void> {
    const { computerId, abortSignal } = options;
    const stageName = restoreStageNameFor(source.id, snapshot.id);
    const stageMetadata: Record<string, string> = {
      [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
      [RESTORE_COMPUTER_LABEL]: computerId,
      [RESTORE_SOURCE_LABEL]: source.id,
      [RESTORE_READY_LABEL]: 'false',
      [ORPHANED_AT_LABEL]: String(Date.now()),
      [FIRST_START_LABEL]: source.metadata[FIRST_START_LABEL] ?? String(Date.now()),
      [IMAGE_LABEL]: source.metadata[IMAGE_LABEL] ?? this.#image,
    };

    let stage: InstaboxMachine;
    try {
      stage = await this.#api.createFromSnapshot(snapshot.id, {
        name: stageName,
        metadata: stageMetadata,
        autoSuspendMs: 0,
      });
    } catch (error: unknown) {
      // Single-machine plans (e.g. Instabox Free tier, maxMachines=1) cannot hold
      // both VMs at once. The ready snapshot is durable in object storage, so
      // free the slot and recreate cleanly from the snapshot. Every other limit
      // (rate limits, credit, payment, a full paid plan) leaves the source as it
      // was: deleting it first would not make the replacement possible.
      if (await this.#singleSlotFull(error)) {
        this.#log(
          `computer ${computerId}: machine quota prevents staged restore; replacing ${source.id} from ready snapshot ${snapshot.id}`,
        );
        await this.#containerFor(source.id).close();
        this.#forgetMachine(source.id);
        await this.#api.delete(source.id);
        await this.#recreateFromSnapshot(computerId, snapshot, {
          snapshotProfiles: () => Promise.resolve(options.keepProfiles),
          leavePaused: options.leavePaused,
          ...(abortSignal === undefined ? {} : { abortSignal }),
        });
        return;
      }
      throw error;
    }

    const stageContainer = this.#containerFor(stage.id);
    try {
      const { imageId } = await this.#prepareRestoredMachine(stage, computerId, {
        keepProfiles: options.keepProfiles,
        leavePaused: options.leavePaused,
        ...(abortSignal === undefined ? {} : { abortSignal }),
      });
      abortSignal?.throwIfAborted();
      const verifiedMetadata: Record<string, string> = {
        ...stageMetadata,
        [RESTORE_READY_LABEL]: 'true',
        [IMAGE_ID_LABEL]: imageId,
      };
      await this.#api.setMetadata(stage.id, verifiedMetadata);

      // Swap: move the original VM aside as a backup, then publish the stage.
      await this.#containerFor(source.id).close();
      await this.#api.setMetadata(source.id, {
        ...source.metadata,
        [COMPUTER_LABEL.key]: RESTORE_BACKUP_ROLE,
        [RESTORE_COMPUTER_LABEL]: computerId,
        [RESTORE_REPLACEMENT_LABEL]: stage.id,
        [ORPHANED_AT_LABEL]: String(Date.now()),
      });
      await this.#api.rename(source.id, restoreBackupNameFor(source.id));
      abortSignal?.throwIfAborted();
      await this.#publishRestoreStage({ ...stage, metadata: verifiedMetadata }, computerId, imageId);
      this.#forgetMachine(source.id);
      // Restore is committed; a failed backup delete retries during retention.
      await this.#api.delete(source.id).catch((cleanup: unknown) => {
        this.#log(`computer ${computerId}: restore backup cleanup will retry: ${String(cleanup)}`);
      });
    } catch (error: unknown) {
      const canonical = abortSignal?.aborted
        ? null
        : await this.#api.findByName(sandboxNameFor(computerId)).catch(() => null);
      if (canonical?.id === source.id) {
        if (canonical.metadata[COMPUTER_LABEL.key] !== COMPUTER_LABEL.value) {
          await this.#api.setMetadata(source.id, source.metadata).catch(() => undefined);
        }
        await stageContainer.close();
        this.#forgetMachine(stage.id);
        await this.#api.delete(stage.id).catch(() => undefined);
      } else {
        // Aborted, or the swap's state is unknown: keep the stage for recovery
        // but never leave it running with idle suspend off.
        await this.#pauseStrandedStage(stage.id, computerId);
      }
      throw error;
    }
  }

  /**
   * Only a full one-machine plan justifies deleting the source before its
   * replacement exists; `quotaExceeded` alone also covers rate limits, credit
   * and payment errors, none of which a freed slot would fix.
   */
  async #singleSlotFull(error: unknown): Promise<boolean> {
    if (!(error instanceof InstaboxApiError) || error.code !== 'quota_exceeded') return false;
    return (await this.#api.machineLimit().catch(() => null)) === 1;
  }

  /**
   * Pauses a restore stage this process is giving up on. Stages are created
   * with idle suspend off, so one left running would bill until someone found
   * it. A stage that already holds the computer's name is the computer and is
   * left to its lifecycle.
   */
  async #pauseStrandedStage(stageId: string, computerId: string): Promise<void> {
    try {
      const current = await this.#api.get(stageId);
      if (current === null || current.name === sandboxNameFor(computerId)) return;
      await this.#containerFor(stageId).stop();
    } catch (cleanup: unknown) {
      this.#log(`computer ${computerId}: could not pause restore stage ${stageId}: ${String(cleanup)}`);
    } finally {
      this.#forgetMachine(stageId);
    }
  }

  #warnMissingImageScope(): void {
    if (this.#warnedMissingImageScope) return;
    this.#warnedMissingImageScope = true;
    this.#log(
      'Instabox API key lacks images:read/images:write/images:delete scopes; snapshot features are unavailable until those scopes are granted.',
    );
  }

  /**
   * Waits for `agent-bridge` over the SSH tunnel. After a normal suspend→resume
   * the container is already up so the first probe answers immediately. If the
   * container died before pause or failed to auto-restart after a cold stop,
   * re-ensuring the host setup + container every `relaunchMs` recovers it.
   */
  async #awaitUsable(
    session: ContainerSandboxSession,
    machine: InstaboxMachine,
    sessionId: string,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + this.#readyTimeoutMs;
    let lastRelaunch = Date.now();
    for (;;) {
      abortSignal?.throwIfAborted();
      try {
        const { url } = await session.getPortEndpoint({ port: SANDBOX_PORTS.bridge });
        if (await this.#bridgeProbe(url)) return;
      } catch {
        // Tunnel or container not yet ready; retry until deadline.
      }

      if (Date.now() - lastRelaunch >= this.#relaunchMs) {
        lastRelaunch = Date.now();
        await installHostSetup(this.#api, machine.id, abortSignal);
        await ensureContainer(this.#api, machine.id, {
          image: this.#image,
          containerMemoryMiB: containerMemoryFor(machine, this.#memoryMiB),
          // Recovery restarts what is there; it never swaps the image under a
          // computer that may already be running a bot.
          mode: 'keep',
          ...(abortSignal !== undefined ? { abortSignal } : {}),
        });
      }

      if (Date.now() > deadline) {
        throw new HarnessError({
          message:
            `sandbox ${sessionId}: the agent-bridge in Instabox VM ${machine.id} did not report ` +
            `healthy within ${this.#readyTimeoutMs}ms.`,
        });
      }
      await delay(250);
    }
  }

  async #mapped<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error: unknown) {
      if (HarnessError.isInstance(error)) throw error;
      if (error instanceof InstaboxApiError) {
        if (error.unauthorized) {
          throw new HarnessSandboxAuthenticationError({
            message:
              'Instabox refused the API key. Check that it is set and has ' +
              'machines:read, machines:write, machines:delete, images:read, images:write and images:delete scopes.',
            sandboxProviderId: this.providerId,
            cause: error,
          });
        }
        if (error.code === 'machine_cooldown') {
          throw new HarnessError({
            message: `instabox: this sandbox hit its Free-plan continuous run limit and is cooling down (${error.message}).`,
            cause: error,
          });
        }
        if (error.quotaExceeded || error.status === 429 || error.status === 402) {
          throw new HarnessError({
            message: `instabox: plan or rate limit reached (${error.code}): ${error.message}`,
            cause: error,
          });
        }
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new HarnessError({ message: `instabox: ${detail}`, cause: error });
    }
  }
}

/**
 * One Instabox VM as the narrow `SandboxContainer` port.
 *
 * `stop()` and `remove()` both suspend the VM (preserving RAM and `/data`) and
 * close the SSH tunnel BEFORE suspending so no open SSH session keeps the VM
 * awake. All handles from `createSession`, `resumeSession`, and `attachSession`
 * share this single object and its multiplexed SSH connection; if the SSH
 * connection drops unexpectedly or nears token expiry, the next `endpoint()`
 * transparently opens a fresh tunnel.
 */
class InstaboxContainer implements SandboxContainer {
  readonly id: string;
  readonly #api: InstaboxApi;
  #tunnel: Promise<InstaboxTunnel> | null = null;
  #forwards = new Map<number, Promise<ContainerPortBinding>>();
  #status: { value: InstaboxMachine | null; at: number } | null = null;
  #lifecycle: Promise<void> = Promise.resolve();

  constructor(api: InstaboxApi, machineId: string) {
    this.#api = api;
    this.id = machineId;
  }

  start(): Promise<void> {
    return this.#withLifecycle(async () => {
      const deadline = Date.now() + 120_000;
      for (;;) {
        const machine = await this.#machine(true);
        if (machine === null) throw new Error(`sandbox ${this.id} no longer exists`);
        if (machine.state === 'running') return;
        if (Date.now() > deadline) {
          throw new Error(`sandbox ${this.id} did not start; it is still ${machine.state}`);
        }
        if (machine.state === 'suspended' || machine.state === 'stopped') {
          await this.#api.resume(this.id);
        } else if (TRANSITIONAL.has(machine.state)) {
          await delay(250);
        } else {
          throw new Error(`sandbox ${this.id} is ${machine.state}`);
        }
      }
    });
  }

  stop(): Promise<void> {
    return this.#withLifecycle(async () => {
      // Close SSH before pausing so the open tunnel does not count as activity
      // or linger across suspension.
      await this.close();
      const machine = await this.#machine(true);
      if (
        machine?.state === 'running' ||
        machine?.state === 'creating' ||
        machine?.state === 'starting' ||
        machine?.state === 'resuming'
      ) {
        await this.#api.pause(this.id);
      }
      const deadline = Date.now() + 120_000;
      for (;;) {
        const current = await this.#machine(true);
        if (
          current === null ||
          current.state === 'suspended' ||
          current.state === 'stopped' ||
          current.state === 'deleted'
        ) {
          break;
        }
        if (Date.now() >= deadline || !TRANSITIONAL.has(current.state)) {
          throw new Error(`sandbox ${this.id} did not pause; it is ${current.state}`);
        }
        await delay(250);
      }
      this.#status = null;
    });
  }

  /** Pauses, never deletes: this VM's `/data` volume is the computer's workspace. */
  async remove(): Promise<void> {
    await this.stop();
  }

  async inspect(): Promise<ContainerStatus> {
    const machine = await this.#machine(false);
    const running = machine?.state === 'running';
    return {
      running,
      exitCode: null,
      portBindings: running ? await this.#allBindings() : {},
      mounts: [],
      labels: machine === null ? {} : { name: machine.name },
    };
  }

  async spawn(spec: ContainerExecSpec): Promise<ContainerProcess> {
    return bridgeExec(await this.endpoint(SANDBOX_PORTS.bridge), spec);
  }

  /** A loopback listener reaching `containerPort` inside `crewaid-sandbox` via the VM's offset port. */
  endpoint(containerPort: number): Promise<ContainerPortBinding> {
    let forward = this.#forwards.get(containerPort);
    if (forward === undefined) {
      const targetHostPort = hostPortFor(containerPort);
      const opened = this.#openTunnel().then((tunnel) => tunnel.forward(targetHostPort));
      forward = opened;
      this.#forwards.set(containerPort, opened);
      // A failed forward must not stay cached forever.
      opened.catch(() => {
        if (this.#forwards.get(containerPort) === opened) {
          this.#forwards.delete(containerPort);
        }
      });
    }
    return forward;
  }

  async close(): Promise<void> {
    const tunnel = this.#tunnel;
    this.#tunnel = null;
    this.#forwards = new Map();
    if (tunnel !== null) {
      await (await tunnel.catch(() => null))?.close();
    }
  }

  #openTunnel(): Promise<InstaboxTunnel> {
    if (this.#tunnel === null) {
      const opened = this.#api.openTunnel(this.id);
      this.#tunnel = opened;
      opened.then(
        (tunnel) => {
          // If the SSH connection drops or closes pre-expiry, clear cached
          // listeners so the next request transparently reconnects.
          void tunnel.closed.then(() => {
            if (this.#tunnel === opened) {
              this.#tunnel = null;
              this.#forwards = new Map();
            }
          });
        },
        () => {
          if (this.#tunnel === opened) {
            this.#tunnel = null;
            this.#forwards = new Map();
          }
        },
      );
    }
    return this.#tunnel;
  }

  #withLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#lifecycle.then(operation);
    this.#lifecycle = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #allBindings(): Promise<Readonly<Record<number, ContainerPortBinding>>> {
    const entries = await Promise.all(
      CONTAINER_PORTS.map(async (port) => [port, await this.endpoint(port)] as const),
    );
    return Object.fromEntries(entries);
  }

  async #machine(fresh: boolean): Promise<InstaboxMachine | null> {
    if (!fresh && this.#status !== null && Date.now() - this.#status.at < STATUS_TTL_MS) {
      return this.#status.value;
    }
    const value = await this.#api.get(this.id);
    this.#status = { value, at: Date.now() };
    return value;
  }
}

function containerMemoryFor(machine: InstaboxMachine, configuredMemoryMiB?: number): number {
  const vmMemoryMiB = machine.memoryMiB > 0 ? machine.memoryMiB : (configuredMemoryMiB ?? 8192);
  return Math.max(512, vmMemoryMiB - CONTAINER_MEMORY_RESERVE_MIB);
}

function isMissingImageScopeError(error: unknown): boolean {
  return error instanceof InstaboxApiError && error.status === 403 && error.unauthorized;
}

function isComputer(machine: InstaboxMachine): boolean {
  return (
    machine.name.startsWith(COMPUTER_NAME_PREFIX) &&
    machine.metadata[COMPUTER_LABEL.key] === COMPUTER_LABEL.value
  );
}

function parseTime(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,16}$/.test(value)) return null;
  return Number(value);
}

function sameMetadata(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function unwell(reason: string): SandboxHealth {
  return { ok: false, reason };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeBridgeOverHttp(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5_000) });
    return response.ok;
  } catch {
    return false;
  }
}
