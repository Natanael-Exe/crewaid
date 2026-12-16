import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { InstaboxApi } from './instabox-client.js';
import { installHostSetup } from './instabox-container-script.js';

/**
 * Runs the real host setup program against stand-ins for `sudo`, `systemctl`,
 * `install`, `rm` and `docker` that record each call. The stand-in Docker
 * answers only once something has started it, which is how a fresh Instabox
 * VM created without Vault or Secrets boots: `docker.socket` and
 * `docker.service` are enabled but inactive, so the first `docker` call fails
 * with "failed to connect to the docker API".
 */
const STUBS: Record<string, string> = {
  sudo: '#!/usr/bin/env bash\nexec "$@"\n',
  install: '#!/usr/bin/env bash\necho "install $*" >> "$FAKE_STATE/calls"\n',
  rm: '#!/usr/bin/env bash\necho "rm $*" >> "$FAKE_STATE/calls"\n',
  systemctl: String.raw`#!/usr/bin/env bash
echo "systemctl $*" >> "$FAKE_STATE/calls"
if [ "$1" = start ] || [ "$1" = restart ]; then
  for unit in "$@"; do
    case "$unit" in docker.socket|docker.service|docker) touch "$FAKE_STATE/docker_up" ;; esac
  done
fi
if [ "$1" = restart ]; then touch "$FAKE_STATE/docker_restarted"; fi
`,
  docker: String.raw`#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_STATE/calls"
if [ ! -f "$FAKE_STATE/docker_up" ]; then
  echo "failed to connect to the docker API at unix:///var/run/docker.sock" >&2
  exit 1
fi
case "$1 $2" in
  "network inspect") [ -f "$FAKE_STATE/network" ] ;;
  "network create") touch "$FAKE_STATE/network" ;;
esac
`,
};

const dirs: string[] = [];

function sandboxVm(options: { dockerUp: boolean }) {
  const root = mkdtempSync(path.join(tmpdir(), 'crewaid-host-setup-'));
  dirs.push(root);
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  spawnSync('mkdir', ['-p', bin, state]);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  if (options.dockerUp) writeFileSync(path.join(state, 'docker_up'), '');
  const api = {
    writeFile: () => Promise.resolve(),
    exec: (_id: string, command: string) => {
      const run = spawnSync('bash', ['--noprofile', '--norc', '-c', command], {
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_STATE: state, HOME: root },
      });
      return Promise.resolve({ exitCode: run.status, stdout: run.stdout, stderr: run.stderr });
    },
  } as unknown as InstaboxApi;
  const calls = () =>
    existsSync(path.join(state, 'calls'))
      ? readFileSync(path.join(state, 'calls'), 'utf8').trim().split('\n')
      : [];
  return { api, calls, state };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('installHostSetup', () => {
  it('starts Docker on a VM that booted with it stopped, before the first docker call', async () => {
    const vm = sandboxVm({ dockerUp: false });

    await installHostSetup(vm.api, 'm_test');

    const calls = vm.calls();
    const firewall = calls.indexOf('systemctl enable --now crewaid-firewall.service');
    const start = calls.findIndex((call) => /^systemctl start .*docker\.service/.test(call));
    const firstDocker = calls.findIndex((call) => call.startsWith('docker '));
    // After the firewall, because the drop-in makes Docker require it: a
    // Docker started first would bring the container up with no fence.
    expect(firewall).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(firewall);
    expect(firstDocker).toBeGreaterThan(start);
    expect(calls).toContain(
      'docker network create --driver bridge --subnet 172.28.0.0/24 -o com.docker.network.bridge.name=crewaid0 crewaid-net',
    );
  });

  it('never restarts a Docker that is already running, which would kill the live container', async () => {
    const vm = sandboxVm({ dockerUp: true });

    await installHostSetup(vm.api, 'm_test');

    expect(vm.calls().some((call) => /^systemctl (re)?start .*docker/.test(call))).toBe(true);
    expect(existsSync(path.join(vm.state, 'docker_restarted'))).toBe(false);
    expect(vm.calls().filter((call) => /restart|reload-or-restart|try-restart/.test(call))).toEqual(
      [],
    );
  });
});
