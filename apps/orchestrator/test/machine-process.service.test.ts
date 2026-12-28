import { describe, expect, it, vi } from 'vitest';
import {
  MachineProcessError,
  MachineProcessService,
  type ManagedProcessInfo,
  type ManagedProcessOutput,
} from '../src/sandbox/machine-process.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { SandboxProvider } from '../src/sandbox/sandbox.provider.js';
import type { ComputerOwner, KeepRunningLease, SandboxLeaseService } from '../src/sandbox/sandbox-lease.service.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';

const BOT = 'bot-1';

function makeInfo(overrides: Partial<ManagedProcessInfo> = {}): ManagedProcessInfo {
  return {
    processId: 'proc-111',
    botId: BOT,
    runId: 'run-a',
    command: 'pnpm dev',
    cwd: `/home/bot/agents/${BOT}`,
    status: 'running',
    exitCode: null,
    stopReason: null,
    startedAtMs: 1_000,
    expiresAtMs: 1_801_000,
    maxDurationSec: 1800,
    remainingSec: 1800,
    elapsedMs: 0,
    totalBytes: 0,
    droppedBytes: 0,
    ...overrides,
  };
}

interface WatchRow {
  userId: string;
  botId: string;
  processId: string;
  command: string;
  notifyOnExit: boolean;
  status: 'ACTIVE' | 'EXITED' | 'STOPPED';
  exitCode: number | null;
}

function setup(options: {
  sandboxState?: 'RUNNING' | 'STOPPED';
  fetchHandler: (url: URL, init?: RequestInit) => Promise<Response> | Response;
  onRelease?: (botId: string) => Promise<void>;
  /** Rows already ACTIVE when the server starts, as a restart leaves them. */
  activeRows?: readonly WatchRow[];
}) {
  const box = { state: options.sandboxState ?? 'RUNNING' };
  const rows = new Map<string, WatchRow>(
    (options.activeRows ?? []).map((row) => [row.processId, { ...row }]),
  );
  const acquired: Array<{ userId: string; botId: string; owner: ComputerOwner }> = [];
  let released = 0;

  const prisma = {
    sandbox: {
      findFirst: async () => ({
        id: 'sandbox-1',
        sessionId: 'session-1',
        state: box.state,
      }),
    },
    managedProcessWatch: {
      upsert: async (args: { create: WatchRow }) => {
        rows.set(args.create.processId, { ...args.create });
      },
      updateMany: async (args: {
        where: { processId: string; status: WatchRow['status'] };
        data: Pick<WatchRow, 'status' | 'exitCode'>;
      }) => {
        const row = rows.get(args.where.processId);
        if (row === undefined || row.status !== args.where.status) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      },
      findMany: async () => [...rows.values()].filter((row) => row.status === 'ACTIVE'),
    },
  } as unknown as PrismaService;

  const provider = {
    attachSession: async () => ({
      getPortEndpoint: async () => ({
        url: 'http://127.0.0.1:7070',
        headers: { 'x-bridge-auth': 'tok' },
      }),
    }),
  } as unknown as SandboxProvider;

  const leases = {
    acquire: async (
      userId: string,
      botId: string,
      owner: ComputerOwner,
    ): Promise<KeepRunningLease> => {
      acquired.push({ userId, botId, owner });
      return {
        botId,
        renew: async () => true,
        release: async () => {
          if (options.onRelease !== undefined) {
            await options.onRelease(botId);
          }
          released += 1;
        },
      };
    },
  } as unknown as SandboxLeaseService;

  const logger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as StructuredLogger;

  const service = new MachineProcessService(prisma, provider, leases, logger);
  service.configureForTests({
    watchWaitMs: 50,
    watchMinIntervalMs: 5,
    fetchImpl: async (input, init) => options.fetchHandler(new URL(String(input)), init),
  });

  return { service, acquired, box, row: (id: string) => rows.get(id), released: () => released };
}

function output(overrides: Partial<ManagedProcessInfo> = {}): ManagedProcessOutput {
  return { ...makeInfo(overrides), output: '', offset: 0, nextOffset: 0, truncated: false };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('MachineProcessService', () => {
  it('acquires a background-process lease and releases it via the exit watcher when the process finishes', async () => {
    let pollCount = 0;
    const watchOffsets: Array<string | null> = [];
    const { service, acquired, released } = setup({
      fetchHandler: (url, init) => {
        if (init?.method === 'POST' && url.pathname === '/processes') {
          return jsonResponse({ ok: true, process: makeInfo() });
        }
        if (init?.method === 'GET' && url.pathname === '/processes/proc-111') {
          pollCount += 1;
          watchOffsets.push(url.searchParams.get('offset'));
          const proc: ManagedProcessOutput = {
            ...makeInfo({
              status: pollCount >= 2 ? 'exited' : 'running',
              exitCode: pollCount >= 2 ? 0 : null,
            }),
            output: '',
            offset: 0,
            nextOffset: pollCount * 10,
            truncated: false,
          };
          return jsonResponse({ ok: true, process: proc });
        }
        return jsonResponse({ ok: false }, 404);
      },
    });

    await service.start({
      userId: 'user-1',
      botId: BOT,
      runId: 'run-a',
      command: 'pnpm test',
      cwd: `/home/bot/agents/${BOT}`,
    });

    expect(acquired).toEqual([{ userId: 'user-1', botId: BOT, owner: 'background-process' }]);

    // Wait briefly for the exit watcher to observe status === 'exited' and release the lease.
    for (let i = 0; i < 40 && released() === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(released()).toBe(1);
    // The watcher reads past all output, so the bridge sends status and no log bytes.
    expect(new Set(watchOffsets)).toEqual(new Set([String(Number.MAX_SAFE_INTEGER)]));
    service.onModuleDestroy();
  });

  it('stopRun terminates only the cancelled run and never wakes a stopped computer', async () => {
    const stopRunCalls: unknown[] = [];
    const { service, released } = setup({
      fetchHandler: (url, init) => {
        if (init?.method === 'POST' && url.pathname === '/processes') {
          const body = JSON.parse(String(init.body)) as { runId?: string };
          return jsonResponse({
            ok: true,
            process: makeInfo({ processId: `proc-${body.runId}`, runId: body.runId ?? null }),
          });
        }
        if (init?.method === 'POST' && url.pathname === '/processes/stop-run') {
          const body = JSON.parse(String(init.body)) as { runId: string };
          stopRunCalls.push(body);
          return jsonResponse({ ok: true, stopped: [`proc-${body.runId}`] });
        }
        return jsonResponse({
          ok: true,
          process: { ...makeInfo(), output: '', offset: 0, nextOffset: 0, truncated: false },
        });
      },
    });

    await service.start({
      userId: 'user-1',
      botId: BOT,
      runId: 'run-keep',
      command: 'pnpm dev',
      cwd: `/home/bot/agents/${BOT}`,
    });
    await service.start({
      userId: 'user-1',
      botId: BOT,
      runId: 'run-cancel',
      command: 'pnpm load-test',
      cwd: `/home/bot/agents/${BOT}`,
    });

    const stopped = await service.stopRun(BOT, 'run-cancel');
    expect(stopped).toEqual(['proc-run-cancel']);
    expect(stopRunCalls).toEqual([{ botId: BOT, runId: 'run-cancel' }]);
    // Only the cancelled run's lease was released; run-keep's stays held until destroy.
    expect(released()).toBe(1);
    service.onModuleDestroy();
    expect(released()).toBe(2);

    let fetchedStopped = false;
    const stoppedBox = setup({
      sandboxState: 'STOPPED',
      fetchHandler: () => {
        fetchedStopped = true;
        return jsonResponse({ ok: true });
      },
    });
    expect(await stoppedBox.service.stopRun(BOT, 'run-x')).toEqual([]);
    expect(fetchedStopped).toBe(false);
  });

  it('distinguishes older image 404 from NO_SUCH_PROCESS 404 and releases lease on failed start', async () => {
    const oldImage = setup({
      fetchHandler: () => jsonResponse({ ok: false, detail: 'no route /processes' }, 404),
    });
    await expect(
      oldImage.service.start({
        userId: 'user-1',
        botId: BOT,
        command: 'pnpm dev',
        cwd: `/home/bot/agents/${BOT}`,
      }),
    ).rejects.toMatchObject({ code: 'IMAGE_UPGRADE_REQUIRED' });
    expect(oldImage.released()).toBe(1);

    const missing = setup({
      fetchHandler: () => jsonResponse({ ok: false, code: 'NO_SUCH_PROCESS' }, 404),
    });
    await expect(missing.service.readOutput({ botId: BOT, processId: 'proc-gone' })).resolves.toBeNull();
    expect(MachineProcessError).toBeDefined();
  });

  it('awaits pending lease releases during onModuleDestroy and survives a rejected release', async () => {
    const resolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    let callIndex = 0;
    const { service, released } = setup({
      fetchHandler: (url, init) => {
        if (init?.method === 'POST' && url.pathname === '/processes') {
          const body = JSON.parse(String(init.body)) as { runId?: string };
          return jsonResponse({
            ok: true,
            process: makeInfo({ processId: `proc-${body.runId}`, runId: body.runId ?? null }),
          });
        }
        return jsonResponse({
          ok: true,
          process: { ...makeInfo(), output: '', offset: 0, nextOffset: 0, truncated: false },
        });
      },
      onRelease: () =>
        new Promise<void>((resolve, reject) => {
          callIndex += 1;
          resolvers.push({ resolve, reject });
        }),
    });

    await service.start({
      userId: 'user-1',
      botId: BOT,
      runId: 'run-slow',
      command: 'pnpm dev',
      cwd: `/home/bot/agents/${BOT}`,
    });
    await service.start({
      userId: 'user-1',
      botId: BOT,
      runId: 'run-failing-release',
      command: 'pnpm dev',
      cwd: `/home/bot/agents/${BOT}`,
    });

    let destroySettled = false;
    const destroying = Promise.resolve(service.onModuleDestroy()).then(() => {
      destroySettled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(callIndex).toBe(2);
    expect(destroySettled).toBe(false);

    resolvers[0]!.resolve();
    resolvers[1]!.reject(new Error('db already closed'));
    await destroying;

    expect(destroySettled).toBe(true);
    expect(released()).toBe(1);
  });

  it('refuses a redirect and an oversized response', async () => {
    const seen: string[] = [];
    const redirectHandler = async (url: URL, init?: RequestInit): Promise<Response> => {
      seen.push(url.toString());
      const location = 'http://169.254.169.254/latest/meta-data/';
      if (url.toString() === location) {
        return jsonResponse({ ok: true, processes: [] });
      }
      if (init?.redirect === 'manual') {
        return new Response(null, { status: 302, headers: { location } });
      }
      return redirectHandler(new URL(location), init);
    };
    const redirected = setup({ fetchHandler: redirectHandler });
    const redirectErr = await redirected.service.list(BOT).catch((e: unknown) => e);
    expect(redirectErr).toBeInstanceOf(MachineProcessError);
    expect((redirectErr as MachineProcessError).message).toContain('REDIRECT_REFUSED');
    expect(seen).toEqual(['http://127.0.0.1:7070/processes?botId=bot-1']);

    const oversized = setup({
      fetchHandler: () =>
        new Response('x'.repeat(5 * 1024 * 1024), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const sizeErr = await oversized.service.list(BOT).catch((e: unknown) => e);
    expect(sizeErr).toBeInstanceOf(MachineProcessError);
    expect((sizeErr as MachineProcessError).message).toContain('BODY_TOO_LARGE');
  });

  describe('the exit watch', () => {
    const begin = (service: MachineProcessService) =>
      service.start({
        userId: 'user-1',
        botId: BOT,
        runId: 'run-a',
        command: 'pnpm build',
        cwd: `/home/bot/agents/${BOT}`,
        notifyOnExit: true,
      });

    it('reports the exit after a poll the bridge failed to answer', async () => {
      let polls = 0;
      const { service, row, released } = setup({
        fetchHandler: (_url, init) => {
          if (init?.method === 'POST') return jsonResponse({ ok: true, process: makeInfo() });
          polls += 1;
          if (polls === 1) throw new TypeError('fetch failed');
          return jsonResponse({ ok: true, process: output({ status: 'exited', exitCode: 3 }) });
        },
      });
      const woken = vi.fn();
      service.setExitWakeupHandler(woken);

      await begin(service);

      await vi.waitFor(() => expect(woken).toHaveBeenCalledTimes(1));
      expect(woken).toHaveBeenCalledWith(
        expect.objectContaining({ processId: 'proc-111', exitCode: 3 }),
      );
      expect(row('proc-111')).toMatchObject({ status: 'EXITED', exitCode: 3 });
      await vi.waitFor(() => expect(released()).toBe(1));
    });

    it('ends as stopped once the computer is no longer running', async () => {
      const { service, box, row, released } = setup({
        fetchHandler: (_url, init) => {
          if (init?.method === 'POST') return jsonResponse({ ok: true, process: makeInfo() });
          box.state = 'STOPPED';
          throw new TypeError('fetch failed');
        },
      });
      const woken = vi.fn();
      service.setExitWakeupHandler(woken);

      await begin(service);

      await vi.waitFor(() => expect(released()).toBe(1));
      expect(row('proc-111')).toMatchObject({ status: 'STOPPED' });
      expect(woken).not.toHaveBeenCalled();
    });

    it('stops asking a bridge that never answers, and leaves the row for the next start', async () => {
      let polls = 0;
      const { service, row, released } = setup({
        fetchHandler: (_url, init) => {
          if (init?.method === 'POST') return jsonResponse({ ok: true, process: makeInfo() });
          polls += 1;
          throw new TypeError('fetch failed');
        },
      });
      service.configureForTests({ watchUnreachableMs: 40 });

      await begin(service);

      await vi.waitFor(() => expect(released()).toBe(1));
      expect(polls).toBeGreaterThan(1);
      expect(row('proc-111')).toMatchObject({ status: 'ACTIVE' });
    });

    it('settles a process the bridge no longer knows, so a restart does not watch it again', async () => {
      const { service, row, released } = setup({
        fetchHandler: (_url, init) =>
          init?.method === 'POST'
            ? jsonResponse({ ok: true, process: makeInfo() })
            : jsonResponse({ ok: false, code: 'NO_SUCH_PROCESS' }, 404),
      });

      await begin(service);

      await vi.waitFor(() => expect(released()).toBe(1));
      expect(row('proc-111')).toMatchObject({ status: 'STOPPED' });
    });

    it('settles an exit the bot reads for itself, and wakes nobody for it', async () => {
      const { service, row, released } = setup({
        fetchHandler: (url, init) => {
          if (init?.method === 'POST') return jsonResponse({ ok: true, process: makeInfo() });
          // The watcher's long poll is still open when the bot's own read lands.
          if (url.searchParams.get('offset') === String(Number.MAX_SAFE_INTEGER)) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });
          }
          return jsonResponse({ ok: true, process: output({ status: 'exited', exitCode: 0 }) });
        },
      });
      const woken = vi.fn();
      service.setExitWakeupHandler(woken);
      await begin(service);

      await service.readOutput({ botId: BOT, processId: 'proc-111' });

      expect(released()).toBe(1);
      expect(row('proc-111')).toMatchObject({ status: 'EXITED', exitCode: 0 });
      expect(woken).not.toHaveBeenCalled();
    });

    it('keeps the replacement watch when the one it replaced ends', async () => {
      let exited = false;
      const { service, acquired, released } = setup({
        activeRows: [
          {
            userId: 'user-1',
            botId: BOT,
            processId: 'proc-111',
            command: 'pnpm build',
            notifyOnExit: true,
            status: 'ACTIVE',
            exitCode: null,
          },
        ],
        fetchHandler: () =>
          jsonResponse({
            ok: true,
            process: output(exited ? { status: 'exited', exitCode: 0 } : {}),
          }),
      });
      const woken = vi.fn();
      service.setExitWakeupHandler(woken);

      await service.recoverActiveWatches();
      await service.recoverActiveWatches();
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Two leases taken, and only the replaced watch gave its lease back.
      expect(acquired).toHaveLength(2);
      expect(released()).toBe(1);
      exited = true;
      await vi.waitFor(() => expect(woken).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(released()).toBe(2));
    });
  });
});
