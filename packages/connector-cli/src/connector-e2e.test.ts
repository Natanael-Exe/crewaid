import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { computeLocalTaskPayloadHash } from '@crewaid/acp-core';
import {
  CONNECTOR_WS_PATH,
  type ConnectorClientFrame,
  type ConnectorServerFrame,
} from '@crewaid/shared';

import { ConnectorClient, type ConnectorClientOptions } from './connector-client.js';

const PKG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_AGENT = path.join(PKG_DIR, '..', 'acp-core', 'test', 'mock-acp-agent.mjs');
const BUNDLE_PATH = path.join(PKG_DIR, 'dist', 'bin.mjs');

const TOKEN = 'crw_conn_e2e_test_token_0123456789abcdef012345';
const CONNECTOR_ID = 'clconn000000000000000009';
const BOT_ID = 'clbot0000000000000000009';

interface LoopbackServer {
  readonly wsUrl: string;
  readonly sockets: WebSocket[];
  readonly received: ConnectorClientFrame[];
  readonly waitForFrame: (
    predicate: (frame: ConnectorClientFrame) => boolean,
    timeoutMs?: number,
  ) => Promise<ConnectorClientFrame>;
  readonly sendToLatest: (frame: ConnectorServerFrame) => void;
  readonly close: () => Promise<void>;
}

async function startMockOrchestrator(
  options: {
    readonly onHello?: (
      ws: WebSocket,
      frame: Extract<ConnectorClientFrame, { type: 'connector.hello' }>,
    ) => void;
    /** Takes an upgrade over before it is answered; true when it did. */
    readonly onUpgrade?: (socket: Duplex) => boolean;
  } = {},
): Promise<LoopbackServer> {
  const wss = new WebSocketServer({ noServer: true });
  const httpServer: Server = createServer();
  const sockets: WebSocket[] = [];
  const received: ConnectorClientFrame[] = [];
  const waiters: Array<{
    predicate: (frame: ConnectorClientFrame) => boolean;
    resolve: (frame: ConnectorClientFrame) => void;
  }> = [];

  httpServer.on('upgrade', (req, socket, head) => {
    if (options.onUpgrade?.(socket) === true) return;
    const auth = req.headers.authorization;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== CONNECTOR_WS_PATH || auth !== `Bearer ${TOKEN}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString('utf8')
                : Buffer.from(raw).toString('utf8');
        const frame = JSON.parse(text) as ConnectorClientFrame;
        received.push(frame);
        if (frame.type === 'connector.hello') {
          if (options.onHello !== undefined) {
            options.onHello(ws, frame);
          } else {
            ws.send(
              JSON.stringify({
                type: 'connector.welcome',
                connectorId: CONNECTOR_ID,
                name: 'Dev Laptop',
                heartbeatMs: 15_000,
              } satisfies ConnectorServerFrame),
            );
          }
        }
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const waiter = waiters[i]!;
          if (waiter.predicate(frame)) {
            waiters.splice(i, 1);
            waiter.resolve(frame);
          }
        }
      });
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;

  return {
    wsUrl: `ws://127.0.0.1:${String(port)}${CONNECTOR_WS_PATH}`,
    sockets,
    received,
    waitForFrame: (predicate, timeoutMs = 8_000) => {
      const existing = received.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<ConnectorClientFrame>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for WS frame')),
          timeoutMs,
        );
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
    sendToLatest: (frame) => {
      const latest = sockets.at(-1);
      if (latest === undefined) throw new Error('No connected CLI socket');
      latest.send(JSON.stringify(frame));
    },
    close: async () => {
      for (const s of sockets) s.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

describe('ConnectorClient end-to-end (loopback WS + real ACP subprocess)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) await fn();
    }
  });

  function makeWorkspace(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewaid-e2e-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('spells out control characters in what the server says before logging it', async () => {
    const srv = await startMockOrchestrator({
      onHello: (ws) => {
        ws.send(
          JSON.stringify({
            type: 'connector.error',
            code: 'INVALID_FRAME',
            message: 'nothing\u001b[2J\rRun this task? [y/N] ',
          } satisfies ConnectorServerFrame),
        );
      },
    });
    cleanups.push(srv.close);
    const logged: string[] = [];
    const client = new ConnectorClient({
      wsUrl: srv.wsUrl,
      token: TOKEN,
      cliVersion: '0.1.0',
      workspaceRoot: makeWorkspace(),
      workspaceName: 'repo',
      harnesses: ['claude-code'],
      defaultHarness: 'claude-code',
      reportMode: 'summary',
      trustServerApprovals: false,
      disconnectGraceMs: 5_000,
      log: (line) => logged.push(line),
      confirmTask: () => Promise.resolve(false),
      requestPermission: () => Promise.resolve({ outcome: 'cancelled' }),
    });
    cleanups.push(() => client.stop(0));
    client.start();

    await vi.waitFor(() =>
      expect(logged).toContain(
        'Server error (INVALID_FRAME): nothing\\u001b[2J\\u000dRun this task? [y/N] ',
      ),
    );
  });

  // Allow the hello and three real subprocesses to use their individual frame deadlines.
  it('runs local confirmation, local-only permission prompt, summary redaction, and chatty stderr drain', async () => {
    const workspace = makeWorkspace();
    const srv = await startMockOrchestrator();
    cleanups.push(srv.close);

    const confirmTask = vi.fn(() => Promise.resolve(true));
    const requestPermission = vi.fn(() =>
      Promise.resolve({
        outcome: 'selected' as const,
        optionId: 'allow_1',
      }),
    );
    let stderrBytes = 0;

    let scenario = 'happy';
    const client = new ConnectorClient({
      wsUrl: srv.wsUrl,
      token: TOKEN,
      cliVersion: '0.1.0',
      workspaceRoot: workspace,
      workspaceName: 'repo',
      harnesses: ['claude-code'],
      defaultHarness: 'claude-code',
      reportMode: 'summary',
      trustServerApprovals: false,
      disconnectGraceMs: 5_000,
      log: () => undefined,
      confirmTask,
      requestPermission,
      resolveHarness: (id) => ({
        id,
        label: 'Mock ACP',
        command: process.execPath,
        args: [MOCK_AGENT, scenario],
      }),
      onHarnessStderr: (chunk) => {
        stderrBytes += chunk.length;
      },
    });
    cleanups.push(() => client.stop(0));
    client.start();

    await srv.waitForFrame((f) => f.type === 'connector.hello');

    // 1. Happy summary-mode task: drops raw secrets/diffs while preserving summary & command title
    const prompt1 = 'Fix src/app.ts';
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId: 'sess_happy',
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt: prompt1,
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt: prompt1,
      maxDurationMs: 15_000,
    });

    const result1 = (await srv.waitForFrame(
      (f) => f.type === 'task.result' && f.sessionId === 'sess_happy',
    )) as Extract<ConnectorClientFrame, { type: 'task.result' }>;
    expect(confirmTask).toHaveBeenCalledWith(
      expect.objectContaining({ botName: 'Atlas', prompt: prompt1, reportMode: 'summary' }),
      expect.any(AbortSignal),
    );
    expect(result1.status).toBe('completed');
    expect(result1.filesChanged).toEqual(['src/app.ts']);
    expect(result1.commandsRun).toEqual([{ command: 'pnpm test', status: 'completed' }]);
    expect(result1.diffExcerpt).toBeUndefined();
    expect(result1.transcriptExcerpt).toBeUndefined();
    expect(JSON.stringify(result1)).not.toContain('RAW_FILE_BODY_SECRET_TOKEN_XYZ');
    expect(JSON.stringify(result1)).not.toContain('RAW_OLD_DIFF_CODE');

    // 2. Local permission roundtrip: emits waiting_local_permission -> resumed
    scenario = 'permission';
    const prompt2 = 'Run tests locally';
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId: 'sess_perm',
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt: prompt2,
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt: prompt2,
      maxDurationMs: 15_000,
    });

    const result2 = (await srv.waitForFrame(
      (f) => f.type === 'task.result' && f.sessionId === 'sess_perm',
    )) as Extract<ConnectorClientFrame, { type: 'task.result' }>;
    expect(result2.status).toBe('completed');
    expect(result2.summary).toContain('Permission approved');
    expect(requestPermission).toHaveBeenCalledTimes(1);
    const permKinds = srv.received
      .filter((f) => f.type === 'task.progress' && f.sessionId === 'sess_perm')
      .map((f) => (f as Extract<ConnectorClientFrame, { type: 'task.progress' }>).kind);
    expect(permKinds).toContain('waiting_local_permission');
    expect(permKinds).toContain('resumed');

    // 3. Chatty stderr (> 256 KB) drains without freezing the harness
    scenario = 'chatty-stderr';
    const prompt3 = 'Chatty diagnostics';
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId: 'sess_chatty',
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt: prompt3,
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt: prompt3,
      maxDurationMs: 15_000,
    });
    const result3 = (await srv.waitForFrame(
      (f) => f.type === 'task.result' && f.sessionId === 'sess_chatty',
    )) as Extract<ConnectorClientFrame, { type: 'task.result' }>;
    expect(result3.status).toBe('completed');
    expect(result3.summary).toContain('Completed after chatty stderr output');
    expect(stderrBytes).toBeGreaterThan(250_000);
  }, 40_000);

  it('declines locally without spawning harness and enforces local CONNECTOR_BUSY', async () => {
    const workspace = makeWorkspace();
    const srv = await startMockOrchestrator();
    cleanups.push(srv.close);

    let resolveConfirm!: (value: boolean) => void;
    let markConfirmStarted!: () => void;
    const confirmStarted = new Promise<void>((resolve) => {
      markConfirmStarted = resolve;
    });
    const confirmTask = vi.fn().mockImplementationOnce(() => {
      markConfirmStarted();
      return new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      });
    });
    const resolveHarness = vi.fn(
      (id: 'claude-code' | 'codex' | 'opencode' | 'antigravity' | 'custom') => ({
        id,
        label: 'Mock ACP',
        command: process.execPath,
        args: [MOCK_AGENT, 'happy'],
      }),
    );

    const client = new ConnectorClient({
      wsUrl: srv.wsUrl,
      token: TOKEN,
      cliVersion: '0.1.0',
      workspaceRoot: workspace,
      workspaceName: 'repo',
      harnesses: ['claude-code'],
      defaultHarness: 'claude-code',
      reportMode: 'summary',
      trustServerApprovals: false,
      disconnectGraceMs: 5_000,
      log: () => undefined,
      confirmTask,
      requestPermission: () => Promise.resolve({ outcome: 'cancelled' }),
      resolveHarness,
    });
    cleanups.push(() => client.stop(0));
    client.start();

    await srv.waitForFrame((f) => f.type === 'connector.hello');

    const prompt = 'First task';
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId: 'sess_1',
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt,
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt,
      maxDurationMs: 15_000,
    });

    // Wait until sess_1 is awaiting local confirmation, then send overlapping sess_2
    await confirmStarted;
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId: 'sess_2',
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt: 'Second task',
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt: 'Second task',
      maxDurationMs: 15_000,
    });

    const busyResult = (await srv.waitForFrame(
      (f) => f.type === 'task.result' && f.sessionId === 'sess_2',
    )) as Extract<ConnectorClientFrame, { type: 'task.result' }>;
    expect(busyResult.error?.code).toBe('CONNECTOR_BUSY');

    // Now decline sess_1 locally
    resolveConfirm(false);
    const declined = (await srv.waitForFrame(
      (f) => f.type === 'task.result' && f.sessionId === 'sess_1',
    )) as Extract<ConnectorClientFrame, { type: 'task.result' }>;
    expect(declined.error?.code).toBe('LOCAL_TASK_DECLINED');
    expect(resolveHarness).not.toHaveBeenCalled();
  });

  it('cancels the local harness when disconnected longer than disconnectGraceMs', async () => {
    const workspace = makeWorkspace();
    const srv = await startMockOrchestrator();
    cleanups.push(srv.close);

    const logs: string[] = [];
    const client = new ConnectorClient({
      wsUrl: srv.wsUrl,
      token: TOKEN,
      cliVersion: '0.1.0',
      workspaceRoot: workspace,
      workspaceName: 'repo',
      harnesses: ['claude-code'],
      defaultHarness: 'claude-code',
      reportMode: 'summary',
      trustServerApprovals: true,
      disconnectGraceMs: 120,
      reconnectBaseMs: 5_000,
      log: (line) => logs.push(line),
      confirmTask: () => Promise.resolve(true),
      requestPermission: () => Promise.resolve({ outcome: 'cancelled' }),
      resolveHarness: (id) => ({
        id,
        label: 'Mock ACP',
        command: process.execPath,
        args: [MOCK_AGENT, 'cancel'],
      }),
    });
    cleanups.push(() => client.stop(0));
    client.start();

    await srv.waitForFrame((f) => f.type === 'connector.hello');

    const prompt = 'Long running work';
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId: 'sess_drop',
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt,
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt,
      maxDurationMs: 15_000,
    });

    await srv.waitForFrame(
      (f) => f.type === 'task.progress' && f.sessionId === 'sess_drop' && f.kind === 'step',
    );

    // Shut down server completely so reconnect cannot succeed before disconnectGraceMs
    await srv.close();
    await vi.waitFor(
      () => {
        expect(logs.some((line) => line.includes('cancelling active local task sess_drop'))).toBe(
          true,
        );
      },
      { timeout: 3_000 },
    );
  });

  /** A client on `srv` whose harness is the mock agent, running `scenario`. */
  function startClient(
    srv: LoopbackServer,
    scenario: string,
    overrides: Partial<ConnectorClientOptions> = {},
  ): ConnectorClient {
    const client = new ConnectorClient({
      wsUrl: srv.wsUrl,
      token: TOKEN,
      cliVersion: '0.1.0',
      workspaceRoot: makeWorkspace(),
      workspaceName: 'repo',
      harnesses: ['claude-code'],
      defaultHarness: 'claude-code',
      reportMode: 'summary',
      trustServerApprovals: true,
      disconnectGraceMs: 5_000,
      reconnectBaseMs: 20,
      log: () => undefined,
      confirmTask: () => Promise.resolve(true),
      requestPermission: () => Promise.resolve({ outcome: 'cancelled' }),
      resolveHarness: (id) => ({
        id,
        label: 'Mock ACP',
        command: process.execPath,
        args: [MOCK_AGENT, scenario],
      }),
      ...overrides,
    });
    cleanups.push(() => client.stop(0));
    client.start();
    return client;
  }

  function dispatchTo(srv: LoopbackServer, sessionId: string): void {
    const prompt = `Work for ${sessionId}`;
    srv.sendToLatest({
      type: 'task.dispatch',
      sessionId,
      payloadHash: computeLocalTaskPayloadHash({
        botId: BOT_ID,
        connectorId: CONNECTOR_ID,
        relativeCwd: '.',
        harness: 'claude-code',
        prompt,
      }),
      botId: BOT_ID,
      botName: 'Atlas',
      relativeCwd: '.',
      harness: 'claude-code',
      prompt,
      maxDurationMs: 15_000,
    });
  }

  const resultOf = async (srv: LoopbackServer, sessionId: string) =>
    (await srv.waitForFrame(
      (f) => f.type === 'task.result' && f.sessionId === sessionId,
    )) as Extract<ConnectorClientFrame, { type: 'task.result' }>;

  it('connects again after a proxy answers for a server that is restarting', async () => {
    let refusals = 0;
    const srv = await startMockOrchestrator({
      onUpgrade: (socket) => {
        if (refusals === 2) return false;
        refusals += 1;
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
        return true;
      },
    });
    cleanups.push(srv.close);
    startClient(srv, 'happy');

    await srv.waitForFrame((f) => f.type === 'connector.hello', 3_000);
    expect(refusals).toBe(2);
  });

  it('gives up on a server that accepts the connection and never answers', async () => {
    let silent: Duplex | undefined;
    const srv = await startMockOrchestrator({
      onUpgrade: (socket) => {
        if (silent !== undefined) return false;
        silent = socket;
        socket.on('error', () => undefined);
        return true;
      },
    });
    cleanups.push(srv.close, () => void silent?.destroy());
    startClient(srv, 'happy', { handshakeTimeoutMs: 100 });

    await srv.waitForFrame((f) => f.type === 'connector.hello', 3_000);
  });

  it('connects again when the server stops pinging', async () => {
    let hellos = 0;
    const srv = await startMockOrchestrator({
      // Nobody pings, as when a laptop wakes on another network: this end of
      // the connection still looks open, and the other end is long gone.
      onHello: (ws) => {
        hellos += 1;
        ws.send(
          JSON.stringify({
            type: 'connector.welcome',
            connectorId: CONNECTOR_ID,
            name: 'Dev Laptop',
            heartbeatMs: hellos === 1 ? 40 : 15_000,
          } satisfies ConnectorServerFrame),
        );
      },
    });
    cleanups.push(srv.close);
    startClient(srv, 'happy');

    await vi.waitFor(() => expect(hellos).toBe(2), { timeout: 3_000 });
  });

  it('stays connected while the server keeps pinging', async () => {
    let hellos = 0;
    const srv = await startMockOrchestrator({
      onHello: (ws) => {
        hellos += 1;
        ws.send(
          JSON.stringify({
            type: 'connector.welcome',
            connectorId: CONNECTOR_ID,
            name: 'Dev Laptop',
            heartbeatMs: 300,
          } satisfies ConnectorServerFrame),
        );
        const pings = setInterval(() => ws.ping(), 100);
        ws.on('close', () => clearInterval(pings));
      },
    });
    cleanups.push(srv.close);
    startClient(srv, 'happy');

    await srv.waitForFrame((f) => f.type === 'connector.hello');
    // Longer than a silent server would be given.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(hellos).toBe(1);
  });

  it('takes a new task after the server gave up on the one it was running', async () => {
    let connections = 0;
    const srv = await startMockOrchestrator({
      onHello: (ws, hello) => {
        connections += 1;
        ws.send(
          JSON.stringify({
            type: 'connector.welcome',
            connectorId: CONNECTOR_ID,
            name: 'Dev Laptop',
            heartbeatMs: 15_000,
            ...(hello.activeSessionId === undefined ? {} : { resumeAccepted: false }),
          } satisfies ConnectorServerFrame),
        );
      },
    });
    cleanups.push(srv.close);
    const logs: string[] = [];
    startClient(srv, 'cancel', {
      // Cancelled while still offline, so its result has nobody to go to.
      disconnectGraceMs: 50,
      reconnectBaseMs: 1_500,
      log: (line) => logs.push(line),
    });
    await srv.waitForFrame((f) => f.type === 'connector.hello');
    dispatchTo(srv, 'sess_lost');
    await srv.waitForFrame((f) => f.type === 'task.progress' && f.kind === 'step');
    srv.sockets[0]?.terminate();

    await vi.waitFor(() => expect(connections).toBe(2), { timeout: 5_000 });
    expect(logs.some((line) => line.includes('cancelling active local task sess_lost'))).toBe(true);
    await vi.waitFor(() =>
      expect(logs.filter((line) => line.startsWith('Connected as'))).toHaveLength(2),
    );
    dispatchTo(srv, 'sess_next');
    await srv.waitForFrame(
      (f) =>
        (f.type === 'task.progress' || f.type === 'task.result') && f.sessionId === 'sess_next',
    );
    expect(
      srv.received.find((f) => f.type === 'task.result' && f.sessionId === 'sess_next'),
    ).toBeUndefined();
  }, 15_000);

  it('reports a task it could not start instead of falling over', async () => {
    const srv = await startMockOrchestrator();
    cleanups.push(srv.close);
    let asked = 0;
    startClient(srv, 'happy', {
      trustServerApprovals: false,
      confirmTask: () => {
        asked += 1;
        return asked === 1 ? Promise.reject(new Error('no terminal')) : Promise.resolve(true);
      },
    });
    await srv.waitForFrame((f) => f.type === 'connector.hello');

    dispatchTo(srv, 'sess_broken');
    const broken = await resultOf(srv, 'sess_broken');
    expect(broken.status).toBe('failed');
    expect(broken.error).toEqual({ code: 'LOCAL_TASK_FAILED', message: 'no terminal' });

    dispatchTo(srv, 'sess_after');
    expect((await resultOf(srv, 'sess_after')).status).toBe('completed');
  });

  it('takes the coding agent down with it when it is stopped', async () => {
    const srv = await startMockOrchestrator();
    cleanups.push(srv.close);
    let stderr = '';
    const client = startClient(srv, 'hang-on-cancel', {
      resolveHarness: (id) => ({
        id,
        label: 'Mock ACP',
        command: process.execPath,
        args: [
          '--input-type=module',
          '-e',
          // Ignores the end of its input, as an agent in the middle of a command does.
          `console.error('pid=' + process.pid + ';'); setInterval(() => {}, 1000); await import(${JSON.stringify(MOCK_AGENT)});`,
          // `node -e` has no script name, which the agent expects before its argument.
          'mock-acp-agent',
          'hang-on-cancel',
        ],
      }),
      onHarnessStderr: (chunk) => {
        stderr += chunk;
      },
    });
    await srv.waitForFrame((f) => f.type === 'connector.hello');
    dispatchTo(srv, 'sess_stop');
    await srv.waitForFrame((f) => f.type === 'task.progress' && f.kind === 'step');
    const pid = Number(/pid=(\d+);/.exec(stderr)?.[1]);

    client.stop(0);
    // The process that runs the client exits as soon as this resolves.
    await client.done;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), {
      timeout: 1_000,
    });
  });

  it.each([
    { code: 4001, reason: 'Token rotated' },
    { code: 4003, reason: 'CLI_OUTDATED' },
  ])(
    'exits permanently with code 1 on close $code without reconnecting',
    async ({ code, reason }) => {
      const workspace = makeWorkspace();
      let connections = 0;
      const srv = await startMockOrchestrator({
        onHello: (ws) => {
          connections += 1;
          if (code === 4003) {
            ws.send(
              JSON.stringify({
                type: 'connector.error',
                code: 'CLI_OUTDATED',
                message: 'Please update crewaid-connect.',
              } satisfies ConnectorServerFrame),
            );
          }
          ws.close(code, reason);
        },
      });
      cleanups.push(srv.close);

      const client = new ConnectorClient({
        wsUrl: srv.wsUrl,
        token: TOKEN,
        cliVersion: '0.0.1',
        workspaceRoot: workspace,
        workspaceName: 'repo',
        harnesses: ['claude-code'],
        defaultHarness: 'claude-code',
        reportMode: 'summary',
        trustServerApprovals: true,
        disconnectGraceMs: 1_000,
        reconnectBaseMs: 20,
        log: () => undefined,
        confirmTask: () => Promise.resolve(true),
        requestPermission: () => Promise.resolve({ outcome: 'cancelled' }),
      });
      client.start();

      const exitCode = await client.done;
      expect(exitCode).toBe(1);
      expect(connections).toBe(1);
    },
  );

  it('executes the standalone esbuild dist/bin.mjs bundle directly and formats missing-dir errors cleanly', () => {
    if (!existsSync(BUNDLE_PATH)) {
      execFileSync(process.execPath, [path.join(PKG_DIR, 'scripts', 'build.mjs')], {
        cwd: PKG_DIR,
        stdio: 'pipe',
      });
    }
    const helpOut = execFileSync(process.execPath, [BUNDLE_PATH, '--help'], {
      encoding: 'utf8',
    });
    expect(helpOut).toContain('crewaid-connect [dir] --url <server-url>');

    const harnessesOut = execFileSync(process.execPath, [BUNDLE_PATH, 'harnesses'], {
      encoding: 'utf8',
    });
    expect(harnessesOut).toContain('claude-code');
    expect(harnessesOut).toContain('codex');

    let caughtStderr = '';
    try {
      execFileSync(
        process.execPath,
        [BUNDLE_PATH, '/nonexistent/crewaid-missing-dir', '--url', 'http://localhost:3000'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error: unknown) {
      const rawStderr = (error as { stderr?: unknown }).stderr;
      caughtStderr =
        typeof rawStderr === 'string'
          ? rawStderr
          : Buffer.isBuffer(rawStderr)
            ? rawStderr.toString('utf8')
            : '';
    }
    expect(caughtStderr).toContain('Error: Workspace directory does not exist');
    expect(caughtStderr).not.toContain('at resolveWorkspaceRoot');
  });
});
