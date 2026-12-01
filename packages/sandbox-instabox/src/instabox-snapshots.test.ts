import { HarnessError, HarnessSandboxAuthenticationError } from '@crewaid/sandbox-core';
import { beforeEach, describe, expect, it } from 'vitest';

import { FakeInstaboxApi, type FakeMachineRecord } from './fake-instabox-api.js';
import { InstaboxApiError } from './instabox-client.js';
import {
  COMPUTER_LABEL,
  FIRST_START_LABEL,
  IMAGE_LABEL,
  ORPHANED_AT_LABEL,
  RESTORE_BACKUP_ROLE,
  RESTORE_COMPUTER_LABEL,
  RESTORE_READY_LABEL,
  RESTORE_REPLACEMENT_LABEL,
  RESTORE_SOURCE_LABEL,
  RESTORE_STAGE_ROLE,
  computerIdOfSnapshotName,
  restoreBackupNameFor,
  restoreStageNameFor,
  sandboxNameFor,
  snapshotNameFor,
} from './instabox-labels.js';
import { InstaboxSandboxProvider } from './instabox-sandbox-provider.js';

const IMAGE = 'ghcr.io/natanael-exe/crewaid-sandbox:0.1.4';
const DAY = 24 * 60 * 60_000;

let api: FakeInstaboxApi;
let profilesOnMachine: string[];
let logs: string[];

function makeProvider(
  overrides: {
    snapshotPollIntervalMs?: number;
    snapshotTimeoutMs?: number;
  } = {},
): InstaboxSandboxProvider {
  return new InstaboxSandboxProvider({
    api,
    image: IMAGE,
    readyTimeoutMs: 2_000,
    relaunchMs: 300,
    snapshotPollIntervalMs: overrides.snapshotPollIntervalMs ?? 5,
    snapshotTimeoutMs: overrides.snapshotTimeoutMs ?? 2_000,
    bridgeProbe: () => Promise.resolve(true),
    log: (message) => logs.push(message),
  });
}

function seedComputer(
  id: string,
  state: 'stopped' | 'suspended' | 'running' = 'suspended',
): FakeMachineRecord {
  return api.seed({
    id: `m_${id}`,
    name: sandboxNameFor(id),
    state,
    ready: state === 'running',
    metadata: {
      [COMPUTER_LABEL.key]: COMPUTER_LABEL.value,
      [ORPHANED_AT_LABEL]: 'none',
      [FIRST_START_LABEL]: String(Date.now() - 60_000),
      [IMAGE_LABEL]: IMAGE,
    },
  });
}

function retiredProfiles(): string[] {
  return api.execs
    .filter((call) => call.command.includes('/opt/agent-bridge/profiles.py retire'))
    .map((call) => call.envs?.['CREWAID_BOT_ID'] ?? '');
}

beforeEach(() => {
  api = new FakeInstaboxApi();
  profilesOnMachine = [];
  logs = [];
  api.execHandler = (_machineId, command) => {
    if (command.includes('CREWAID_ENSURE_JSON=')) {
      return {
        exitCode: 0,
        stdout: `CREWAID_ENSURE_JSON=${JSON.stringify({
          ...api.ensureResult,
          skippedUpgrade: api.ensureResult.skippedUpgrade ?? '',
        })}\n`,
        stderr: '',
        timedOut: false,
      };
    }
    if (command.includes("home = Path('/home/bot')")) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(profilesOnMachine)}\n`,
        stderr: '',
        timedOut: false,
      };
    }
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
  };
});

describe('InstaboxSandboxProvider — snapshots', () => {
  it('saves a stopped computer without waking it', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    const provider = makeProvider();

    await provider.snapshots.take({ computerId: 'cmp1' });

    expect(api.events.filter((e) => e.startsWith('resume:'))).toEqual([]);
    expect(api.events.filter((e) => e.startsWith('stop:'))).toEqual([]);
    expect(api.machines.get(machine.id)?.state).toBe('stopped');
    expect(api.snapshots.size).toBe(1);
    const [saved] = [...api.snapshots.values()];
    expect(saved?.status).toBe('ready');
    expect(computerIdOfSnapshotName(saved?.name ?? '')).toBe('cmp1');

    const observed = await provider.snapshots.inspect({ computerId: 'cmp1' });
    expect(observed.snapshot).toEqual({
      takenAt: saved?.createdAt,
      sizeBytes: 4_096,
      expiresAt: null,
    });
    expect(observed.saving).toBe(false);
    expect(observed.restoring).toBe(false);
    expect(observed.lastError).toBeNull();
  });

  it('cleanly stops a suspended computer before snapshotting (Instabox refuses suspended snapshots)', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    const provider = makeProvider();

    await provider.snapshots.take({ computerId: 'cmp1' });

    expect(api.events).toContain(`stop:${machine.id}`);
    expect(api.machines.get(machine.id)?.state).toBe('stopped');
    expect(api.snapshots.size).toBe(1);
  });

  it('closes any open SSH tunnel and stops a running computer before snapshotting', async () => {
    const machine = seedComputer('cmp1', 'running');
    const provider = makeProvider();
    await provider.resumeSession({ sessionId: 'cmp1' });
    expect(api.tunnels).toHaveLength(1);
    expect(api.tunnels[0]?.tunnel.isClosed).toBe(false);

    await provider.snapshots.take({ computerId: 'cmp1' });

    expect(api.tunnels[0]?.tunnel.isClosed).toBe(true);
    expect(api.machines.get(machine.id)?.state).toBe('stopped');
    expect(api.snapshots.size).toBe(1);
  });

  it('polls a pending snapshot until ready and then deletes the superseded snapshot', async () => {
    seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    const firstId = [...api.snapshots.keys()][0];

    api.snapshotStatus = 'pending';
    api.snapshotPollStatuses = ['pending', 'ready'];
    await provider.snapshots.take({ computerId: 'cmp1' });

    expect(api.snapshots.size).toBe(1);
    const remainingId = [...api.snapshots.keys()][0];
    expect(remainingId).not.toBe(firstId);
  });

  it('replaces the previous snapshot rather than accumulating copies', async () => {
    seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    const firstId = [...api.snapshots.keys()][0];

    await provider.snapshots.take({ computerId: 'cmp1' });

    expect(api.snapshots.size).toBe(1);
    expect([...api.snapshots.keys()][0]).not.toBe(firstId);
  });

  it('cleans up an older snapshot left behind after an interrupted replacement', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    const older = api.seedSnapshot({
      name: snapshotNameFor('cmp1', '00000001'),
      sourceMachineId: machine.id,
      status: 'ready',
      createdAt: 1_000,
    });
    const newer = api.seedSnapshot({
      name: snapshotNameFor('cmp1', '00000002'),
      sourceMachineId: machine.id,
      status: 'ready',
      createdAt: 2_000,
    });

    const observed = await makeProvider().snapshots.inspect({ computerId: 'cmp1' });

    expect(observed.snapshot?.takenAt).toBe(2_000);
    expect(api.snapshots.has(older.id)).toBe(false);
    expect(api.snapshots.has(newer.id)).toBe(true);
  });

  it('keeps the previous snapshot and reports lastError when a new capture fails', async () => {
    seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    const [previous] = [...api.snapshots.values()];

    api.snapshotStatus = 'failed';
    await expect(provider.snapshots.take({ computerId: 'cmp1' })).rejects.toThrow(/not saved/);

    const failedView = await provider.snapshots.inspect({ computerId: 'cmp1' });
    expect(failedView.snapshot?.takenAt).toBe(previous?.createdAt);
    expect(failedView.lastError).not.toBeNull();
    expect(failedView.saving).toBe(false);

    api.snapshotStatus = 'ready';
    await provider.snapshots.take({ computerId: 'cmp1' });
    const recoveredView = await provider.snapshots.inspect({ computerId: 'cmp1' });
    expect(recoveredView.lastError).toBeNull();
    expect(api.snapshots.size).toBe(1);
  });

  it('refuses a second save while a pending snapshot is already uploading', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    api.seedSnapshot({
      name: snapshotNameFor('cmp1', '00000001'),
      sourceMachineId: machine.id,
      status: 'pending',
    });

    const provider = makeProvider();
    expect((await provider.snapshots.inspect({ computerId: 'cmp1' })).saving).toBe(true);
    await expect(provider.snapshots.take({ computerId: 'cmp1' })).rejects.toThrow(
      /already being saved/,
    );
  });

  it('refuses to save when the computer has no VM', async () => {
    await expect(makeProvider().snapshots.take({ computerId: 'cmp1' })).rejects.toThrow(
      HarnessError,
    );
  });

  it('stages restore on a new VM, retires deleted profiles, deletes old VM, and leaves restored VM paused', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    machine.files.set('/data/crewaid-home/notes.txt', 'saved');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    machine.files.set('/data/crewaid-home/notes.txt', 'changed since');
    profilesOnMachine = ['bot-a', 'bot-gone', 'company-google'];

    await provider.snapshots.restore({
      computerId: 'cmp1',
      keepProfiles: ['bot-a', 'company-google'],
    });

    expect(api.machines.has(machine.id)).toBe(false);
    const remaining = [...api.machines.values()];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      name: sandboxNameFor('cmp1'),
      state: 'suspended',
    });
    expect(remaining[0]?.metadata[COMPUTER_LABEL.key]).toBe(COMPUTER_LABEL.value);
    expect(remaining[0]?.files.get('/data/crewaid-home/notes.txt')).toBe('saved');
    expect(retiredProfiles()).toEqual(['bot-gone']);
    // Snapshot outlives restore so it can be restored again.
    expect(api.snapshots.size).toBe(1);
  });

  it('preserves the original VM when staged restore fails before swap', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });

    const originalPause = api.pause.bind(api);
    api.pause = (id) =>
      id === machine.id ? originalPause(id) : Promise.reject(new Error('stage pause refused'));

    await expect(
      provider.snapshots.restore({ computerId: 'cmp1', keepProfiles: [] }),
    ).rejects.toThrow(/stage pause refused/);

    expect(await api.findByName(sandboxNameFor('cmp1'))).toMatchObject({ id: machine.id });
    expect(api.machines.size).toBe(1);
  });

  it('restores original VM metadata and deletes stage if renaming the original VM fails', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });

    const originalRename = api.rename.bind(api);
    api.rename = (id, name) =>
      id === machine.id ? Promise.reject(new Error('rename refused')) : originalRename(id, name);

    await expect(
      provider.snapshots.restore({ computerId: 'cmp1', keepProfiles: [] }),
    ).rejects.toThrow(/rename refused/);

    const surviving = await api.findByName(sandboxNameFor('cmp1'));
    expect(surviving).toMatchObject({ id: machine.id });
    expect(surviving?.metadata[COMPUTER_LABEL.key]).toBe(COMPUTER_LABEL.value);
    expect(api.machines.size).toBe(1);
  });

  it('restores on Free plan (maxMachines=1) by freeing the single slot after verifying the snapshot is ready', async () => {
    api.maxMachines = 1;
    const machine = seedComputer('cmp1', 'suspended');
    machine.files.set('/data/crewaid-home/notes.txt', 'free-tier-saved');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    machine.files.set('/data/crewaid-home/notes.txt', 'after-save');
    profilesOnMachine = ['bot-keep', 'bot-deleted'];

    await provider.snapshots.restore({
      computerId: 'cmp1',
      keepProfiles: ['bot-keep'],
    });

    expect(api.machines.has(machine.id)).toBe(false);
    const remaining = [...api.machines.values()];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      name: sandboxNameFor('cmp1'),
      state: 'suspended',
    });
    expect(remaining[0]?.files.get('/data/crewaid-home/notes.txt')).toBe('free-tier-saved');
    expect(retiredProfiles()).toEqual(['bot-deleted']);
    expect(api.snapshots.size).toBe(1);
  });

  it('keeps a running computer on its restored image when leaveRunning is true', async () => {
    seedComputer('cmp1', 'suspended');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    api.execs.length = 0;

    await provider.snapshots.restore({
      computerId: 'cmp1',
      keepProfiles: [],
      leaveRunning: true,
    });
    const ensureBeforeResume = api.execs.filter((e) => e.command.includes('CREWAID_ENSURE_JSON='));
    expect(ensureBeforeResume[0]?.envs?.['CREWAID_ENSURE_MODE']).toBe('keep');

    await provider.resumeSession({ sessionId: 'cmp1' });
    // Already running: resumeSession must not run `follow` and upgrade the image.
    const followCalls = api.execs.filter((e) => e.envs?.['CREWAID_ENSURE_MODE'] === 'follow');
    expect(followCalls).toEqual([]);
    expect([...api.machines.values()][0]?.state).toBe('running');
  });

  it('restores a missing machine from its snapshot and leaves it paused', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    await api.delete(machine.id);
    profilesOnMachine = ['bot-gone'];

    await provider.snapshots.restore({ computerId: 'cmp1', keepProfiles: [] });

    expect([...api.machines.values()]).toMatchObject([
      { name: sandboxNameFor('cmp1'), state: 'suspended' },
    ]);
    expect(retiredProfiles()).toEqual(['bot-gone']);
  });

  it('refuses restore when no snapshot exists, leaving the VM untouched', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    await expect(
      makeProvider().snapshots.restore({ computerId: 'cmp1', keepProfiles: [] }),
    ).rejects.toThrow(HarnessError);
    expect(api.machines.get(machine.id)?.name).toBe(sandboxNameFor('cmp1'));
  });

  it('recreates a missing VM from its ready snapshot on createSession(requireExistingWorkspace)', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    await api.delete(machine.id);
    profilesOnMachine = ['bot-a', 'bot-gone'];

    expect(await provider.inspectWorkspace({ botId: 'cmp1' })).toMatchObject({
      exists: true,
      ok: true,
    });

    const session = await provider.createSession({
      sessionId: 'cmp1',
      identity: 'cmp1',
      requireExistingWorkspace: true,
      snapshotProfiles: () => Promise.resolve(['bot-a']),
    });

    expect(session.containerId).not.toBe(machine.id);
    expect([...api.machines.values()]).toMatchObject([
      { name: sandboxNameFor('cmp1'), state: 'running' },
    ]);
    expect(retiredProfiles()).toEqual(['bot-gone']);
  });

  it('publishes a recreated VM only after profile retirement succeeds', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });
    await api.delete(machine.id);
    profilesOnMachine = ['bot-gone'];

    const baseExec = api.execHandler;
    api.execHandler = (id, cmd, envs) => {
      if (cmd.includes('/opt/agent-bridge/profiles.py retire')) {
        // Must still be staged, not yet renamed to canonical crewaid-cmp1.
        expect([...api.machines.values()].map((m) => m.name)).not.toContain(sandboxNameFor('cmp1'));
        return { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false };
      }
      return baseExec!(id, cmd, envs);
    };

    await expect(
      provider.createSession({
        sessionId: 'cmp1',
        requireExistingWorkspace: true,
        snapshotProfiles: () => Promise.resolve([]),
      }),
    ).rejects.toThrow(/profile retirement/i);

    expect(await provider.attachSession({ sessionId: 'cmp1' })).toBeNull();
    expect(api.machines.size).toBe(0);
    expect((await provider.snapshots.inspect({ computerId: 'cmp1' })).snapshot).not.toBeNull();
  });

  it('still refuses a missing VM when there is no snapshot', async () => {
    const provider = makeProvider();
    expect(await provider.inspectWorkspace({ botId: 'cmp1' })).toEqual({ exists: false });
    await expect(
      provider.createSession({
        sessionId: 'cmp1',
        identity: 'cmp1',
        requireExistingWorkspace: true,
      }),
    ).rejects.toThrow(/workspace is missing/);
    expect(api.machines.size).toBe(0);
  });

  it('deletes snapshots when retention deletes an orphaned computer or a snapshot-only computer', async () => {
    seedComputer('cmp1', 'stopped');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });

    expect(
      await provider.retainWorkspace({
        botId: 'cmp1',
        orphaned: true,
        now: Date.now(),
        retentionMs: 0,
      }),
    ).toBe('deleted');
    expect(api.snapshots.size).toBe(0);

    // Snapshot-only computer whose VM was already gone.
    const machine2 = seedComputer('cmp2', 'stopped');
    await provider.snapshots.take({ computerId: 'cmp2' });
    await api.delete(machine2.id);

    expect(await provider.listWorkspaces()).toEqual([{ botId: 'cmp2' }]);
    const orphanedAt = Date.now();
    expect(
      await provider.retainWorkspace({
        botId: 'cmp2',
        orphaned: true,
        now: orphanedAt,
        retentionMs: DAY,
      }),
    ).toBe('retained');
    expect(api.snapshots.size).toBe(1);
    expect(
      await provider.retainWorkspace({
        botId: 'cmp2',
        orphaned: true,
        now: orphanedAt + DAY - 1,
        retentionMs: DAY,
      }),
    ).toBe('retained');
    expect(api.snapshots.size).toBe(1);
    expect(
      await provider.retainWorkspace({
        botId: 'cmp2',
        orphaned: true,
        now: orphanedAt + DAY,
        retentionMs: DAY,
      }),
    ).toBe('deleted');
    expect(api.snapshots.size).toBe(0);
  });

  it('recovers a verified stage after an interrupted rename and cleans up restore backups in retention', async () => {
    const backup = api.seed({
      id: 'm_old',
      name: restoreBackupNameFor('m_old'),
      state: 'suspended',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_BACKUP_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp1',
        [RESTORE_REPLACEMENT_LABEL]: 'm_stage',
        [ORPHANED_AT_LABEL]: String(Date.now()),
      },
    });
    const stage = api.seed({
      id: 'm_stage',
      name: 'crewaid-restore-0123456789abcdef0123',
      state: 'suspended',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp1',
        [RESTORE_SOURCE_LABEL]: backup.id,
        [RESTORE_READY_LABEL]: 'true',
        [IMAGE_LABEL]: IMAGE,
      },
    });

    const provider = makeProvider();
    const session = await provider.resumeSession({ sessionId: 'cmp1' });
    expect(session.containerId).toBe(stage.id);
    expect(api.machines.get(stage.id)?.name).toBe(sandboxNameFor('cmp1'));
    expect(api.machines.get(stage.id)?.metadata[COMPUTER_LABEL.key]).toBe(COMPUTER_LABEL.value);

    await provider.retainWorkspace({
      botId: 'cmp1',
      orphaned: false,
      now: Date.now(),
      retentionMs: 30 * DAY,
    });
    expect(api.machines.has(backup.id)).toBe(false);
    expect(api.machines.has(stage.id)).toBe(true);
  });

  it('surfaces missing images:* scope on save while status and workspace ops keep working', async () => {
    api.snapshotScopeError = new InstaboxApiError(
      403,
      'missing_scope',
      'API key requires images:read scope',
      { unauthorized: true },
    );
    const provider = makeProvider();

    // Status reads as "nothing saved" rather than failing every request.
    expect(await provider.snapshots.inspect({ computerId: 'cmp1' })).toEqual({
      snapshot: null,
      saving: false,
      restoring: false,
      lastError: null,
    });

    // Non-snapshot workspace calls degrade gracefully instead of breaking machines:* keys.
    expect(await provider.inspectWorkspace({ botId: 'cmp1' })).toEqual({ exists: false });
    expect(await provider.listWorkspaces()).toEqual([]);
    expect(
      await provider.retainWorkspace({
        botId: 'cmp1',
        orphaned: true,
        now: Date.now(),
        retentionMs: DAY,
      }),
    ).toBe('absent');
    expect(logs.some((line) => line.includes('images:'))).toBe(true);

    // Saving still says which scopes are missing, before touching the VM.
    const machine = seedComputer('cmp2', 'suspended');
    await expect(provider.snapshots.take({ computerId: 'cmp2' })).rejects.toThrow(
      HarnessSandboxAuthenticationError,
    );
    await expect(provider.snapshots.take({ computerId: 'cmp2' })).rejects.toThrow(
      /images:read, images:write and images:delete/,
    );
    expect(api.machines.get(machine.id)?.state).toBe('suspended');
  });

  it('keeps the source VM when staged restore hits a limit other than a full one-machine plan', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });

    for (const refusal of [
      new InstaboxApiError(429, 'rate_limited', 'slow down'),
      new InstaboxApiError(402, 'credit_exhausted', 'out of credit'),
      // A machine-count limit on a plan that is not known to hold one machine.
      new InstaboxApiError(429, 'quota_exceeded', 'machine quota exceeded'),
    ]) {
      api.createFromSnapshot = () => Promise.reject(refusal);
      await expect(
        provider.snapshots.restore({ computerId: 'cmp1', keepProfiles: [] }),
      ).rejects.toThrow(refusal.message);
      expect(await api.findByName(sandboxNameFor('cmp1'))).toMatchObject({ id: machine.id });
      expect(api.machines.size).toBe(1);
    }
  });

  it('discards a ready recreate stage stranded before its rename and recreates the computer', async () => {
    const snapshot = api.seedSnapshot({
      name: snapshotNameFor('cmp1', '00000001'),
      sourceMachineId: 'm_gone',
    });
    const stranded = api.seed({
      id: 'm_stranded',
      name: restoreStageNameFor('recreate:cmp1', snapshot.id),
      state: 'running',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp1',
        [RESTORE_READY_LABEL]: 'true',
        [ORPHANED_AT_LABEL]: String(Date.now()),
        [IMAGE_LABEL]: IMAGE,
      },
    });
    const provider = makeProvider();
    expect(await provider.attachSession({ sessionId: 'cmp1' })).toBeNull();

    const session = await provider.createSession({
      sessionId: 'cmp1',
      requireExistingWorkspace: true,
      snapshotProfiles: () => Promise.resolve([]),
    });

    expect(api.machines.has(stranded.id)).toBe(false);
    expect([...api.machines.values()]).toMatchObject([
      { id: session.containerId, name: sandboxNameFor('cmp1') },
    ]);
  });

  it('treats a capture still pending past the save timeout as failed so saving can resume', async () => {
    const machine = seedComputer('cmp1', 'stopped');
    const overdue = api.seedSnapshot({
      name: snapshotNameFor('cmp1', '00000001'),
      sourceMachineId: machine.id,
      status: 'pending',
      createdAt: Date.now() - 10_000,
    });
    const provider = makeProvider({ snapshotTimeoutMs: 2_000 });

    const observed = await provider.snapshots.inspect({ computerId: 'cmp1' });
    expect(observed.saving).toBe(false);
    expect(observed.lastError).not.toBeNull();

    await provider.snapshots.take({ computerId: 'cmp1' });
    expect(api.snapshots.has(overdue.id)).toBe(false);
    expect([...api.snapshots.values()]).toMatchObject([{ status: 'ready' }]);
  });

  it('pauses the stage instead of leaving it running when a restore is aborted', async () => {
    const machine = seedComputer('cmp1', 'suspended');
    const provider = makeProvider();
    await provider.snapshots.take({ computerId: 'cmp1' });

    const controller = new AbortController();
    const baseExec = api.execHandler;
    api.execHandler = (id, cmd, envs) => {
      if (cmd.includes("home = Path('/home/bot')")) controller.abort();
      return baseExec!(id, cmd, envs);
    };

    await expect(
      provider.snapshots.restore({
        computerId: 'cmp1',
        keepProfiles: [],
        leaveRunning: true,
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow();

    expect(await api.findByName(sandboxNameFor('cmp1'))).toMatchObject({ id: machine.id });
    const stages = [...api.machines.values()].filter(
      (m) => m.metadata[COMPUTER_LABEL.key] === RESTORE_STAGE_ROLE,
    );
    expect(stages).toHaveLength(1);
    expect(stages[0]?.state).toBe('suspended');
  });

  it('reports a long-running stranded stage to orphan cleanup, which pauses it', async () => {
    seedComputer('cmp1', 'suspended');
    const stranded = api.seed({
      id: 'm_stranded',
      name: 'crewaid-restore-0123456789abcdef0123',
      state: 'running',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp1',
        [RESTORE_READY_LABEL]: 'false',
        [ORPHANED_AT_LABEL]: String(Date.now() - 2 * 60 * 60_000),
      },
    });
    api.seed({
      id: 'm_fresh_stage',
      name: 'crewaid-restore-fedcba9876543210fedc',
      state: 'running',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp1',
        [RESTORE_READY_LABEL]: 'false',
        [ORPHANED_AT_LABEL]: String(Date.now()),
      },
    });
    const provider = makeProvider();

    const sessions = await provider.listManagedSessions();
    expect(sessions).toContainEqual({
      containerId: stranded.id,
      sessionId: null,
      botId: null,
      running: true,
      workspace: null,
    });
    expect(sessions.map((s) => s.containerId)).not.toContain('m_fresh_stage');

    await provider.removeManagedSession({ containerId: stranded.id });
    expect(api.machines.get(stranded.id)?.state).toBe('suspended');
  });

  it('cleans up a backup whose replacement was itself replaced by a later restore', async () => {
    const canonical = seedComputer('cmp1', 'suspended');
    const superseded = api.seed({
      id: 'm_first_source',
      name: restoreBackupNameFor('m_first_source'),
      state: 'suspended',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_BACKUP_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp1',
        [RESTORE_REPLACEMENT_LABEL]: 'm_first_stage_gone',
      },
    });

    await makeProvider().retainWorkspace({
      botId: 'cmp1',
      orphaned: false,
      now: Date.now(),
      retentionMs: 30 * DAY,
    });

    expect(api.machines.has(superseded.id)).toBe(false);
    expect(api.machines.has(canonical.id)).toBe(true);
  });

  it("lists other computers when one computer's restore recovery is incomplete", async () => {
    seedComputer('cmp-ok', 'suspended');
    const backup = api.seed({
      id: 'm_bk',
      name: restoreBackupNameFor('m_bk'),
      state: 'suspended',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_BACKUP_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp-bad',
        [RESTORE_REPLACEMENT_LABEL]: 'm_other',
      },
    });
    api.seed({
      id: 'm_st',
      name: 'crewaid-restore-0123456789abcdef0123',
      state: 'suspended',
      metadata: {
        [COMPUTER_LABEL.key]: RESTORE_STAGE_ROLE,
        [RESTORE_COMPUTER_LABEL]: 'cmp-bad',
        [RESTORE_SOURCE_LABEL]: backup.id,
        [RESTORE_READY_LABEL]: 'true',
      },
    });
    const provider = makeProvider();

    expect((await provider.listManagedSessions()).map((s) => s.sessionId)).toEqual(['cmp-ok']);
    expect(await provider.listWorkspaces()).toEqual([{ botId: 'cmp-ok' }]);
    expect(logs.some((line) => line.includes('cmp-bad'))).toBe(true);
  });

  it('matches UUID computer IDs cleanly in snapshot names under Instabox 63-char limit', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const name = snapshotNameFor(uuid, 'deadbeef');
    expect(name.length).toBeLessThanOrEqual(63);
    expect(computerIdOfSnapshotName(name)).toBe(uuid);
    expect(computerIdOfSnapshotName('unrelated-snapshot')).toBeNull();
  });
});
