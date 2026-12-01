/**
 * In-memory fake of `InstaboxApi` for fast, deterministic unit tests with no
 * network, no Instabox account, and no SSH gateway.
 */

import {
  InstaboxApiError,
  type InstaboxApi,
  type InstaboxCreateFromSnapshotSpec,
  type InstaboxCreateSnapshotSpec,
  type InstaboxCreateSpec,
  type InstaboxExecResult,
  type InstaboxForward,
  type InstaboxMachine,
  type InstaboxMachineState,
  type InstaboxSnapshot,
  type InstaboxSnapshotStatus,
  type InstaboxTunnel,
} from './instabox-client.js';

export interface FakeMachineRecord {
  id: string;
  name: string;
  state: InstaboxMachineState;
  metadata: Record<string, string>;
  vcpus: number;
  memoryMiB: number;
  ready: boolean;
  vault: boolean;
  cooldownUntil: string | null;
  maxRunMinutes: number | null;
  files: Map<string, string>;
}

export interface FakeSnapshotRecord {
  id: string;
  name: string;
  description: string | null;
  sourceMachineId: string;
  status: InstaboxSnapshotStatus;
  sizeBytes: number | null;
  createdAt: number;
  files: Map<string, string>;
  vcpus: number;
  memoryMiB: number;
}

export interface RecordedWrite {
  readonly machineId: string;
  readonly path: string;
  readonly content: string;
}

export interface RecordedExec {
  readonly machineId: string;
  readonly command: string;
  readonly envs: Readonly<Record<string, string>> | undefined;
}

export class FakeTunnel implements InstaboxTunnel {
  readonly forwardedHostPorts: number[] = [];
  readonly #resolveClosed: () => void;
  readonly closed: Promise<void>;
  isClosed = false;
  readonly #basePort: number;

  constructor(basePort = 40_000) {
    this.#basePort = basePort;
    let resolveClosed = (): void => undefined;
    this.closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    this.#resolveClosed = resolveClosed;
  }

  forward(hostPort: number): Promise<InstaboxForward> {
    if (this.isClosed) {
      return Promise.reject(new Error('tunnel closed'));
    }
    this.forwardedHostPorts.push(hostPort);
    return Promise.resolve({ host: '127.0.0.1', port: this.#basePort + (hostPort % 10_000) });
  }

  close(): Promise<void> {
    if (!this.isClosed) {
      this.isClosed = true;
      this.#resolveClosed();
    }
    return Promise.resolve();
  }

  /** Simulates an unexpected SSH connection drop from the gateway or VM. */
  drop(): void {
    if (!this.isClosed) {
      this.isClosed = true;
      this.#resolveClosed();
    }
  }
}

export class FakeInstaboxApi implements InstaboxApi {
  readonly machines = new Map<string, FakeMachineRecord>();
  readonly snapshots = new Map<string, FakeSnapshotRecord>();
  readonly creates: InstaboxCreateSpec[] = [];
  readonly snapshotCreates: {
    readonly snapshotId: string;
    readonly spec: InstaboxCreateFromSnapshotSpec;
  }[] = [];
  readonly writes: RecordedWrite[] = [];
  readonly execs: RecordedExec[] = [];
  readonly tunnels: { readonly machineId: string; readonly tunnel: FakeTunnel }[] = [];
  readonly events: string[] = [];
  /** How often each lookup ran, to prove hot paths read by ID rather than listing. */
  readonly lookups = { findByName: 0, get: 0, list: 0 };

  nextError: Error | null = null;
  /** Optional machine-count ceiling (e.g. `1` for Instabox Free plan). */
  maxMachines = Number.POSITIVE_INFINITY;
  /** Status assigned to newly created snapshots (`'pending'` transitions via tests or polls). */
  snapshotStatus: InstaboxSnapshotStatus = 'ready';
  /** Optional sequence of statuses returned by `getSnapshot` on subsequent polls. */
  snapshotPollStatuses: InstaboxSnapshotStatus[] = [];
  /** Optional error thrown by snapshot-scope routes (`listSnapshots`, `getSnapshot`, etc.). */
  snapshotScopeError: Error | null = null;
  execHandler:
    | ((
        machineId: string,
        command: string,
        envs?: Readonly<Record<string, string>>,
      ) => InstaboxExecResult)
    | null = null;
  ensureResult = {
    imageId: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    recreated: true,
    skippedUpgrade: null as 'disk' | 'pull' | null,
  };

  #seq = 0;
  #snapSeq = 0;
  #lastSnapshotAt = 0;

  seed(
    record: Partial<FakeMachineRecord> & Pick<FakeMachineRecord, 'id' | 'name'>,
  ): FakeMachineRecord {
    const full: FakeMachineRecord = {
      state: 'running',
      metadata: {},
      vcpus: 4,
      memoryMiB: 8192,
      ready: true,
      vault: false,
      cooldownUntil: null,
      maxRunMinutes: null,
      files: new Map(),
      ...record,
    };
    this.machines.set(full.id, full);
    return full;
  }

  seedSnapshot(
    record: Partial<FakeSnapshotRecord> & Pick<FakeSnapshotRecord, 'name' | 'sourceMachineId'>,
  ): FakeSnapshotRecord {
    this.#snapSeq += 1;
    const createdAt = record.createdAt ?? this.#nextSnapshotTime();
    const full: FakeSnapshotRecord = {
      id: `sn_${String(this.#snapSeq).padStart(26, 'a')}`,
      description: 'Crewaid computer snapshot',
      status: 'ready',
      sizeBytes: 2_048,
      files: new Map(),
      vcpus: 4,
      memoryMiB: 8192,
      ...record,
      createdAt,
    };
    this.snapshots.set(full.id, full);
    return full;
  }

  #nextSnapshotTime(): number {
    this.#lastSnapshotAt = Math.max(Date.now(), this.#lastSnapshotAt + 1);
    return this.#lastSnapshotAt;
  }

  #checkError(): void {
    if (this.nextError !== null) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }
  }

  #checkMachineQuota(): void {
    if (this.machines.size >= this.maxMachines) {
      throw new InstaboxApiError(429, 'quota_exceeded', 'machine quota exceeded', {
        quotaExceeded: true,
      });
    }
  }

  #assertValidMachineName(name: string, ignoreId?: string): void {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
      throw new InstaboxApiError(400, 'bad_request', `invalid machine name: ${name}`);
    }
    for (const existing of this.machines.values()) {
      if (existing.id !== ignoreId && existing.name === name) {
        throw new InstaboxApiError(409, 'name_taken', `machine name ${name} already exists`);
      }
    }
  }

  findByName(name: string): Promise<InstaboxMachine | null> {
    this.#checkError();
    this.lookups.findByName += 1;
    for (const record of this.machines.values()) {
      if (record.name === name) return Promise.resolve(machineOf(record));
    }
    return Promise.resolve(null);
  }

  get(id: string): Promise<InstaboxMachine | null> {
    this.#checkError();
    this.lookups.get += 1;
    const found = this.machines.get(id);
    return Promise.resolve(found === undefined ? null : machineOf(found));
  }

  list(metadata: Readonly<Record<string, string>>): Promise<InstaboxMachine[]> {
    this.#checkError();
    this.lookups.list += 1;
    const pairs = Object.entries(metadata);
    const matched = [...this.machines.values()]
      .filter((record) => pairs.every(([k, v]) => record.metadata[k] === v))
      .map(machineOf);
    return Promise.resolve(matched);
  }

  create(spec: InstaboxCreateSpec): Promise<InstaboxMachine> {
    this.#checkError();
    this.#checkMachineQuota();
    this.#assertValidMachineName(spec.name);
    this.creates.push(spec);
    this.#seq += 1;
    const id = `m_fake_${this.#seq}`;
    this.events.push(`create:${id}`);
    const record: FakeMachineRecord = {
      id,
      name: spec.name,
      state: 'running',
      metadata: { ...spec.metadata },
      vcpus: spec.vcpus ?? 4,
      memoryMiB: spec.memoryMiB ?? 8192,
      ready: true,
      vault: false,
      cooldownUntil: null,
      maxRunMinutes: null,
      files: new Map(),
    };
    this.machines.set(id, record);
    return Promise.resolve(machineOf(record));
  }

  createFromSnapshot(
    snapshotId: string,
    spec: InstaboxCreateFromSnapshotSpec,
  ): Promise<InstaboxMachine> {
    this.#checkError();
    this.#checkMachineQuota();
    this.#assertValidMachineName(spec.name);
    const snap = this.snapshots.get(snapshotId);
    if (snap === undefined) {
      return Promise.reject(
        new InstaboxApiError(404, 'not_found', `snapshot ${snapshotId} not found`),
      );
    }
    if (snap.status !== 'ready') {
      return Promise.reject(
        new InstaboxApiError(409, 'operation_conflict', `snapshot ${snapshotId} is ${snap.status}`),
      );
    }
    this.snapshotCreates.push({ snapshotId, spec });
    this.#seq += 1;
    const id = `m_fake_${this.#seq}`;
    this.events.push(`createFromSnapshot:${snapshotId}:${id}`);
    const record: FakeMachineRecord = {
      id,
      name: spec.name,
      state: 'running',
      metadata: { ...spec.metadata },
      vcpus: snap.vcpus,
      memoryMiB: snap.memoryMiB,
      ready: true,
      vault: false,
      cooldownUntil: null,
      maxRunMinutes: null,
      files: new Map(snap.files),
    };
    this.machines.set(id, record);
    return Promise.resolve(machineOf(record));
  }

  rename(id: string, name: string): Promise<void> {
    this.#checkError();
    const record = this.machines.get(id);
    if (record === undefined) return Promise.reject(new Error(`machine ${id} not found`));
    this.#assertValidMachineName(name, id);
    this.events.push(`rename:${id}:${name}`);
    record.name = name;
    return Promise.resolve();
  }

  setMetadata(id: string, metadata: Readonly<Record<string, string>>): Promise<void> {
    this.#checkError();
    const record = this.machines.get(id);
    if (record === undefined) return Promise.reject(new Error(`machine ${id} not found`));
    this.events.push(`setMetadata:${id}`);
    record.metadata = { ...metadata };
    return Promise.resolve();
  }

  listSnapshots(): Promise<InstaboxSnapshot[]> {
    this.#checkError();
    if (this.snapshotScopeError !== null) return Promise.reject(this.snapshotScopeError);
    return Promise.resolve([...this.snapshots.values()].map(snapshotViewOf));
  }

  getSnapshot(id: string): Promise<InstaboxSnapshot | null> {
    this.#checkError();
    if (this.snapshotScopeError !== null) return Promise.reject(this.snapshotScopeError);
    const found = this.snapshots.get(id);
    if (found === undefined) return Promise.resolve(null);
    const nextStatus = this.snapshotPollStatuses.shift();
    if (nextStatus !== undefined) found.status = nextStatus;
    return Promise.resolve(snapshotViewOf(found));
  }

  createSnapshot(id: string, spec: InstaboxCreateSnapshotSpec): Promise<InstaboxSnapshot> {
    this.#checkError();
    if (this.snapshotScopeError !== null) return Promise.reject(this.snapshotScopeError);
    const record = this.machines.get(id);
    if (record === undefined) {
      return Promise.reject(new InstaboxApiError(404, 'not_found', `machine ${id} not found`));
    }
    // Real Instabox refuses snapshots of suspended/paused VMs with 409.
    if (record.state === 'suspended') {
      return Promise.reject(
        new InstaboxApiError(
          409,
          'operation_conflict',
          'cannot snapshot a suspended machine; resume or stop it first',
        ),
      );
    }
    for (const existing of this.snapshots.values()) {
      if (existing.name === spec.name) {
        return Promise.reject(
          new InstaboxApiError(409, 'name_taken', `snapshot ${spec.name} already exists`),
        );
      }
    }
    this.#snapSeq += 1;
    const snap: FakeSnapshotRecord = {
      id: `sn_${String(this.#snapSeq).padStart(26, 'a')}`,
      name: spec.name,
      description: spec.description ?? null,
      sourceMachineId: id,
      status: this.snapshotStatus,
      sizeBytes: 4_096,
      createdAt: this.#nextSnapshotTime(),
      files: new Map(record.files),
      vcpus: record.vcpus,
      memoryMiB: record.memoryMiB,
    };
    this.snapshots.set(snap.id, snap);
    this.events.push(`createSnapshot:${id}:${snap.id}`);
    return Promise.resolve(snapshotViewOf(snap));
  }

  deleteSnapshot(id: string): Promise<void> {
    this.#checkError();
    if (this.snapshotScopeError !== null) return Promise.reject(this.snapshotScopeError);
    this.events.push(`deleteSnapshot:${id}`);
    this.snapshots.delete(id);
    return Promise.resolve();
  }

  machineLimit(): Promise<number | null> {
    this.#checkError();
    return Promise.resolve(Number.isFinite(this.maxMachines) ? this.maxMachines : null);
  }

  pause(id: string): Promise<void> {
    this.#checkError();
    const record = this.machines.get(id);
    if (record === undefined) return Promise.reject(new Error(`machine ${id} not found`));
    this.events.push(`pause:${id}`);
    record.state = 'suspended';
    record.ready = false;
    return Promise.resolve();
  }

  resume(id: string): Promise<void> {
    this.#checkError();
    const record = this.machines.get(id);
    if (record === undefined) return Promise.reject(new Error(`machine ${id} not found`));
    this.events.push(`resume:${id}`);
    record.state = 'running';
    record.ready = true;
    return Promise.resolve();
  }

  stop(id: string): Promise<void> {
    this.#checkError();
    const record = this.machines.get(id);
    if (record === undefined) return Promise.reject(new Error(`machine ${id} not found`));
    this.events.push(`stop:${id}`);
    record.state = 'stopped';
    record.ready = false;
    return Promise.resolve();
  }

  delete(id: string): Promise<void> {
    this.#checkError();
    this.events.push(`delete:${id}`);
    this.machines.delete(id);
    return Promise.resolve();
  }

  writeFile(id: string, path: string, content: string): Promise<void> {
    this.#checkError();
    this.events.push(`writeFile:${id}:${path}`);
    this.writes.push({ machineId: id, path, content });
    return Promise.resolve();
  }

  exec(
    id: string,
    command: string,
    options?: { envs?: Readonly<Record<string, string>>; timeoutMs?: number },
  ): Promise<InstaboxExecResult> {
    this.#checkError();
    this.events.push(`exec:${id}`);
    this.execs.push({ machineId: id, command, envs: options?.envs });
    if (this.execHandler !== null) {
      return Promise.resolve(this.execHandler(id, command, options?.envs));
    }
    if (command.includes('CREWAID_ENSURE_JSON=')) {
      return Promise.resolve({
        exitCode: 0,
        stdout: `CREWAID_ENSURE_JSON=${JSON.stringify({
          ...this.ensureResult,
          skippedUpgrade: this.ensureResult.skippedUpgrade ?? '',
        })}\n`,
        stderr: '',
        timedOut: false,
      });
    }
    if (command.includes('LIST_PROFILES') || command.includes("home = Path('/home/bot')")) {
      return Promise.resolve({ exitCode: 0, stdout: '[]\n', stderr: '', timedOut: false });
    }
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
  }

  openTunnel(id: string): Promise<InstaboxTunnel> {
    this.#checkError();
    this.events.push(`openTunnel:${id}`);
    const tunnel = new FakeTunnel(40_000 + this.tunnels.length * 100);
    this.tunnels.push({ machineId: id, tunnel });
    return Promise.resolve(tunnel);
  }
}

function machineOf(record: FakeMachineRecord): InstaboxMachine {
  return {
    id: record.id,
    name: record.name,
    state: record.state,
    metadata: { ...record.metadata },
    vcpus: record.vcpus,
    memoryMiB: record.memoryMiB,
    ready: record.ready,
    vault: record.vault,
    cooldownUntil: record.cooldownUntil,
    maxRunMinutes: record.maxRunMinutes,
  };
}

function snapshotViewOf(record: FakeSnapshotRecord): InstaboxSnapshot {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    sourceMachineId: record.sourceMachineId,
    status: record.status,
    sizeBytes: record.sizeBytes,
    createdAt: record.createdAt,
  };
}
