import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BridgeExecError, bridgeExec } from './bridge-exec.js';
import { ContainerSandboxSession } from './sandbox-session.js';
import type { ContainerStatus, SandboxContainer } from './container.js';

/**
 * The client against the REAL bridge (`agent-bridge/exec_stream.py`), started
 * as a Python process on a free loopback port.
 *
 * Each side has its own unit tests, and a framing mistake made the same way on
 * both would pass them all; this is the test that makes the two ends agree.
 * It needs `python3`, which every CI runner and the sandbox image have.
 */
const BRIDGE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../infra/sandbox-image/agent-bridge',
);
// skip-reason: needs python3 to run the bridge; owner: sandbox-core. Present on
// every CI runner and dev machine this repo supports, so a skip here means the
// host is missing it, not that the guard is dormant.
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe.skipIf(!HAS_PYTHON)('bridgeExec against the real agent-bridge', () => {
  let bridge: ChildProcess;
  let port: number;

  beforeAll(async () => {
    bridge = spawn(
      'python3',
      [
        '-c',
        [
          'import sys, threading',
          `sys.path.insert(0, ${JSON.stringify(BRIDGE_DIR)})`,
          'import bridge',
          'from http.server import ThreadingHTTPServer',
          "server = ThreadingHTTPServer(('127.0.0.1', 0), bridge.BridgeHandler)",
          'print(server.server_address[1], flush=True)',
          'server.serve_forever()',
        ].join('\n'),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    port = await new Promise<number>((resolvePort, reject) => {
      bridge.stdout?.once('data', (chunk: Buffer) => resolvePort(Number(chunk.toString().trim())));
      bridge.once('exit', (code) => reject(new Error(`bridge exited early (${code})`)));
    });
  });

  afterAll(() => {
    bridge?.kill('SIGKILL');
  });

  const target = () => ({ host: '127.0.0.1', port });

  it('returns stdout, stderr and the exit code as separate streams', async () => {
    const process = await bridgeExec(target(), {
      command: ['sh', '-c', 'printf out; printf err >&2; exit 4'],
    });
    const [out, err, { exitCode }] = await Promise.all([
      collect(process.stdout),
      collect(process.stderr),
      process.wait(),
    ]);
    expect([out.toString(), err.toString(), exitCode]).toEqual(['out', 'err', 4]);
    expect(process.stdin).toBeNull();
  });

  it('round-trips binary stdin larger than one frame, byte for byte', async () => {
    const data = new Uint8Array(3 * 1024 * 1024 + 17);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + 7) % 256;
    const process = await bridgeExec(target(), { command: ['cat'], stdin: true });
    const writer = process.stdin!.getWriter();
    const reading = collect(process.stdout);
    await writer.write(data);
    await writer.close();
    const [out, { exitCode }] = await Promise.all([reading, process.wait()]);
    expect(exitCode).toBe(0);
    expect(out.equals(Buffer.from(data))).toBe(true);
  });

  it('carries the environment and working directory without a shell', async () => {
    const process = await bridgeExec(target(), {
      command: ['sh', '-c', 'printf "%s|%s" "$CREWAID_PATH" "$(pwd -P)"'],
      workingDirectory: '/',
      env: { CREWAID_PATH: "/tmp/it's $(not) run" },
    });
    const [out] = await Promise.all([collect(process.stdout), process.wait()]);
    expect(out.toString()).toBe("/tmp/it's $(not) run|/");
  });

  it('kill ends the process with the signal exit code', async () => {
    const process = await bridgeExec(target(), { command: ['sleep', '30'] });
    await new Promise((r) => setTimeout(r, 100));
    await process.kill();
    const [, , { exitCode }] = await Promise.all([
      collect(process.stdout),
      collect(process.stderr),
      process.wait(),
    ]);
    expect(exitCode).toBe(137);
  });

  it('rejects wait and the streams when the bridge refuses the spec', async () => {
    const process = await bridgeExec(target(), { command: [] });
    await expect(process.wait()).rejects.toThrow(/INVALID_EXEC_REQUEST/);
    await expect(collect(process.stdout)).rejects.toBeInstanceOf(BridgeExecError);
  });

  it('gives ContainerSandboxSession working file I/O through the bridge', async () => {
    // The point of the endpoint: a provider whose container spawns through
    // the bridge gets the session's reads and writes unchanged.
    const container: SandboxContainer = {
      id: 'bridge-test',
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      inspect: (): Promise<ContainerStatus> =>
        Promise.resolve({
          running: true,
          exitCode: null,
          portBindings: {},
          mounts: [],
          labels: {},
        }),
      spawn: (spec) => bridgeExec(target(), spec),
    };
    const session = new ContainerSandboxSession({
      sessionId: 'bridge-test',
      container,
      containerId: 'bridge-test',
      screen: { widthPx: 1280, heightPx: 800 },
    });
    const dir = spawnSync('mktemp', ['-d']).stdout.toString().trim();
    const path = `${dir}/nested/it's here.bin`;
    const bytes = new Uint8Array([0, 255, 10, 13, 128, 1]);
    await session.writeBinaryFile({ path, content: bytes });
    const back = await session.readBinaryFile({ path });
    expect(back === null ? null : Array.from(back)).toEqual(Array.from(bytes));
    expect(await session.readTextFile({ path: `${dir}/absent.txt` })).toBeNull();
    // The session defaults to the image's /home/bot, which this host lacks.
    const run = await session.run({ command: 'printf ok', workingDirectory: '/' });
    expect(run).toEqual({ exitCode: 0, stdout: 'ok', stderr: '' });
    spawnSync('rm', ['-rf', dir]);
  });

  /** A session whose every exec runs through the real bridge on this host. */
  function bridgedSession(): ContainerSandboxSession {
    const container: SandboxContainer = {
      id: 'bridge-test',
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      inspect: (): Promise<ContainerStatus> =>
        Promise.resolve({
          running: true,
          exitCode: null,
          portBindings: {},
          mounts: [],
          labels: {},
        }),
      spawn: (spec) => bridgeExec(target(), spec),
    };
    return new ContainerSandboxSession({
      sessionId: 'bridge-test',
      container,
      containerId: 'bridge-test',
      screen: { widthPx: 1280, heightPx: 800 },
    });
  }

  it('refuses to read a device or a pipe behind an ordinary-looking path', async () => {
    // Both report zero bytes to `stat`, so a size check alone lets them through:
    // the device never ends and the pipe never starts.
    const dir = spawnSync('mktemp', ['-d']).stdout.toString().trim();
    try {
      spawnSync('ln', ['-s', '/dev/zero', `${dir}/notes.md`]);
      spawnSync('mkfifo', [`${dir}/pipe.md`]);
      const session = bridgedSession();
      for (const name of ['notes.md', 'pipe.md']) {
        const path = `${dir}/${name}`;
        await expect(session.readBinaryFile({ path })).rejects.toThrow(/not a regular file/);
        await expect(session.readBinaryFile({ path, maxBytes: 1024 })).rejects.toThrow(
          /not a regular file/,
        );
        await expect(session.readTextFileRange({ path })).rejects.toThrow(/not a regular file/);
      }
    } finally {
      spawnSync('rm', ['-rf', dir]);
    }
  });

  it('still reads through a symlink to a regular file, and still names a directory', async () => {
    const dir = spawnSync('mktemp', ['-d']).stdout.toString().trim();
    try {
      spawnSync('sh', [
        '-c',
        `printf 'one\\ntwo\\n' > ${dir}/real.md && ln -s real.md ${dir}/link.md`,
      ]);
      const session = bridgedSession();
      expect(await session.readTextFile({ path: `${dir}/link.md` })).toBe('one\ntwo\n');
      expect(
        await session.readTextFileRange({ path: `${dir}/link.md`, startLine: 2 }),
      ).toMatchObject({
        text: 'two',
        totalLines: 2,
      });
      await expect(session.readBinaryFile({ path: dir })).rejects.toThrow(/Is a directory/i);
      await expect(session.readTextFileRange({ path: dir })).rejects.toThrow(/Is a directory/i);
    } finally {
      spawnSync('rm', ['-rf', dir]);
    }
  });

  it('stops a command that never stops printing', async () => {
    const marker = `crewaid-flood-${process.pid}-${Date.now()}`;
    await expect(
      bridgedSession().run({
        // Finite, so a missing ceiling fails this test rather than the machine.
        command: `export MARK=${marker}; head -c 48000000 /dev/zero; exec sleep 20`,
        workingDirectory: '/',
      }),
    ).rejects.toThrow(/printed more than .* MiB/);
    // Refusing the output is half of it: the command itself has to end too.
    await expect
      .poll(
        () =>
          spawnSync('sh', [
            '-c',
            `grep -lsz 'MARK=${marker}' /proc/[0-9]*/environ`,
          ]).stdout.toString(),
        { timeout: 5000 },
      )
      .toBe('');
  });
});

describe('bridgeExec refusals', () => {
  let server: Server;
  let port: number;
  let answer = '';

  beforeAll(async () => {
    server = createServer((socket) => {
      socket.once('data', () => socket.end(answer));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('names the status when something other than the bridge answers', async () => {
    // An image built before /exec answers 404; a proxy in the way answers
    // anything. Either must fail at spawn, not read as an empty result.
    answer = 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n';
    await expect(bridgeExec({ host: '127.0.0.1', port }, { command: ['true'] })).rejects.toThrow(
      /expected 101 Switching Protocols, got "HTTP\/1.1 404 Not Found"/,
    );
  });

  it('rejects when the connection closes before an answer', async () => {
    answer = '';
    await expect(bridgeExec({ host: '127.0.0.1', port }, { command: ['true'] })).rejects.toThrow(
      /closed before the upgrade was answered/,
    );
  });

  it('gives up on a machine that accepts the connection and never answers', async () => {
    // A frozen machine does this, and a tool call waits on it without a limit.
    const silent = createServer((socket) => void socket.on('error', () => undefined).resume());
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const { port: silentPort } = silent.address() as { port: number };
    try {
      await expect(
        bridgeExec(
          { host: '127.0.0.1', port: silentPort, answerTimeoutMs: 50 },
          { command: ['true'] },
        ),
      ).rejects.toThrow(/did not answer/);
    } finally {
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });
});

/**
 * The far end is a machine a bot controls, so it may answer with anything:
 * these drive the client from a server that speaks the framing and lies.
 */
describe('bridgeExec against a hostile bridge', () => {
  const EXIT = 0x13;
  const STDOUT = 0x11;
  const UPGRADED = 'HTTP/1.1 101 Switching Protocols\r\n\r\n';

  const wire = (kind: number, payload: Uint8Array): Buffer => {
    const header = Buffer.alloc(5);
    header.writeUInt8(kind, 0);
    header.writeUInt32BE(payload.byteLength, 1);
    return Buffer.concat([header, payload]);
  };

  async function against<T>(
    behave: (socket: Socket) => void,
    use: (port: number, sockets: Socket[]) => Promise<T>,
  ): Promise<T> {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      socket.once('data', () => {
        socket.write(UPGRADED);
        behave(socket);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      return await use((server.address() as { port: number }).port, sockets);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it.each([0, 1, 3, 5])('rejects an exit frame carrying %i bytes', async (length) => {
    // Thrown from a socket listener this would take the whole server down, so
    // it has to come back as this one exec's failure.
    await against(
      (socket) => socket.write(wire(EXIT, new Uint8Array(length))),
      async (port) => {
        const running = await bridgeExec({ host: '127.0.0.1', port }, { command: ['true'] });
        await expect(running.wait()).rejects.toThrow(/exit frame/);
        await expect(collect(running.stdout)).rejects.toBeInstanceOf(BridgeExecError);
      },
    );
  });

  it('hangs up once the exec has ended, whatever the machine keeps sending', async () => {
    await against(
      (socket) => {
        socket.write(wire(EXIT, Buffer.from([0, 0, 0, 0])));
        const flood = setInterval(() => socket.write(wire(STDOUT, new Uint8Array(64 * 1024))), 1);
        socket.once('close', () => clearInterval(flood));
      },
      async (port, sockets) => {
        const running = await bridgeExec({ host: '127.0.0.1', port }, { command: ['true'] });
        await expect(running.wait()).resolves.toEqual({ exitCode: 0 });
        await expect.poll(() => sockets[0]?.destroyed, { timeout: 2000 }).toBe(true);
      },
    );
  });

  it('gives up on a killed exec the machine never confirms', async () => {
    await against(
      () => undefined,
      async (port, sockets) => {
        const running = await bridgeExec(
          { host: '127.0.0.1', port, killGraceMs: 50 },
          { command: ['sleep', '30'] },
        );
        await running.kill();
        await expect(running.wait()).rejects.toThrow(/did not confirm/);
        await expect.poll(() => sockets[0]?.destroyed, { timeout: 2000 }).toBe(true);
      },
    );
  });
});
