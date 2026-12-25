import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { SANDBOX_PORTS } from '@crewaid/sandbox-core';

import { StructuredLogger } from '../logging/structured-logger.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { computerOfBot } from './attached-computer.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from './sandbox.provider.js';
import { SandboxResponseError, sandboxFetch, type SandboxResponse } from './sandbox-fetch.js';
import { SandboxLeaseService, type KeepRunningLease } from './sandbox-lease.service.js';

/**
 * Orchestrator client for `agent-bridge`'s managed background processes (D-241 Step 2).
 *
 * Each running background process holds a `'background-process'` keep-running lease
 * backed by an exit watcher that long-polls the bridge and releases the lease the
 * moment the process exits, is stopped, or the container becomes unreachable.
 *
 * Watchers and lease handles live in orchestrator memory: an orchestrator restart
 * clears them so the lease lapses and idle-stop may eventually pause a surviving
 * process, matching WORKSPACE §17's crash-recovery contract.
 */

export interface ManagedProcessInfo {
  readonly processId: string;
  readonly botId: string;
  readonly runId: string | null;
  readonly command: string;
  readonly cwd: string;
  readonly status: 'running' | 'exited';
  readonly exitCode: number | null;
  readonly stopReason: string | null;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly maxDurationSec: number;
  readonly remainingSec: number;
  readonly elapsedMs: number;
  readonly totalBytes: number;
  readonly droppedBytes: number;
}

export interface ManagedProcessOutput extends ManagedProcessInfo {
  readonly output: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly truncated: boolean;
}

export interface StartManagedProcessInput {
  readonly userId: string;
  readonly botId: string;
  readonly runId?: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly env?: Record<string, string> | undefined;
  readonly maxDurationSec?: number | undefined;
  readonly notifyOnExit?: boolean | undefined;
}

export interface ProcessExitWakeupEvent {
  readonly userId: string;
  readonly botId: string;
  readonly processId: string;
  readonly command: string;
  readonly exitCode: number | null;
  readonly stopReason: string | null;
  readonly tailLines: string;
}

export type ProcessExitWakeupHandler = (event: ProcessExitWakeupEvent) => Promise<void> | void;

export interface ReadManagedProcessInput {
  readonly botId: string;
  readonly processId: string;
  readonly offset?: number | undefined;
  readonly waitMs?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export class MachineProcessError extends Error {
  constructor(
    message: string,
    readonly code: string = 'PROCESS_FAILED',
  ) {
    super(message);
    this.name = 'MachineProcessError';
  }
}

export interface MachineProcessPort {
  start(input: StartManagedProcessInput): Promise<ManagedProcessInfo>;
  list(botId: string): Promise<readonly ManagedProcessInfo[]>;
  readOutput(input: ReadManagedProcessInput): Promise<ManagedProcessOutput | null>;
  stop(botId: string, processId: string, userId?: string): Promise<ManagedProcessOutput | null>;
}

export const MACHINE_PROCESS_MAX_BYTES = 4 * 1024 * 1024;

const DEFAULT_BRIDGE_TIMEOUT_MS = 15_000;
const WATCH_WAIT_MS = 25_000;
const WATCH_MIN_INTERVAL_MS = 2_000;
/**
 * How long a watch keeps asking a bridge that does not answer. Long enough for
 * a bridge restart or a network fault to pass; after it the lease is given back,
 * so a machine nobody can reach is not kept running for a process nobody can see.
 */
const WATCH_UNREACHABLE_MS = 5 * 60_000;
/**
 * The offset the exit watcher reads from: past any output a process can write.
 * The bridge then waits for exit (or `waitMs`) and sends no bytes, so a chatty
 * dev server's logs never cross the bridge only to learn it is still running.
 */
const WATCH_OFFSET = Number.MAX_SAFE_INTEGER;
const OLD_IMAGE_MESSAGE =
  'this computer is running an older image without managed background processes. ' +
  'Upgrade the computer image or use shell for short commands.';

type ActiveWatcher = {
  readonly userId: string;
  readonly botId: string;
  readonly processId: string;
  readonly runId: string | null;
  readonly command: string;
  readonly notifyOnExit: boolean;
  readonly lease: KeepRunningLease;
  readonly controller: AbortController;
  stoppedManually: boolean;
};

const EXIT_TAIL_MAX_LINES = 40;
const EXIT_TAIL_MAX_CHARS = 8_000;

function extractTailLines(output: string): string {
  const trimmed = output.trimEnd();
  if (trimmed === '') return '';
  const lines = trimmed.split(/\r?\n/);
  const tail = lines.slice(-EXIT_TAIL_MAX_LINES).join('\n');
  return tail.length > EXIT_TAIL_MAX_CHARS ? tail.slice(tail.length - EXIT_TAIL_MAX_CHARS) : tail;
}

type BridgeResponse = {
  readonly ok?: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly process?: ManagedProcessInfo | ManagedProcessOutput;
  readonly processes?: ManagedProcessInfo[];
  readonly stopped?: string[];
};

function watcherKey(botId: string, processId: string): string {
  return `${botId}:${processId}`;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

@Injectable()
export class MachineProcessService implements MachineProcessPort, OnModuleDestroy {
  private readonly watchers = new Map<string, ActiveWatcher>();
  private exitWakeupHandler: ProcessExitWakeupHandler | undefined;
  private watchWaitMs = WATCH_WAIT_MS;
  private watchMinIntervalMs = WATCH_MIN_INTERVAL_MS;
  private watchUnreachableMs = WATCH_UNREACHABLE_MS;
  private fetchImpl: typeof fetch = fetch;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(SandboxLeaseService) private readonly leases: SandboxLeaseService,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
  ) {}

  /** Register the turn wakeup callback invoked when a `notifyOnExit` process exits (D-249). */
  setExitWakeupHandler(handler: ProcessExitWakeupHandler | undefined): void {
    this.exitWakeupHandler = handler;
  }

  /** Test seam for deterministic fast polling and fake bridge servers. */
  configureForTests(options: {
    readonly watchWaitMs?: number;
    readonly watchMinIntervalMs?: number;
    readonly watchUnreachableMs?: number;
    readonly fetchImpl?: typeof fetch;
  }): void {
    if (options.watchWaitMs !== undefined) this.watchWaitMs = options.watchWaitMs;
    if (options.watchMinIntervalMs !== undefined)
      this.watchMinIntervalMs = options.watchMinIntervalMs;
    if (options.watchUnreachableMs !== undefined)
      this.watchUnreachableMs = options.watchUnreachableMs;
    if (options.fetchImpl !== undefined) this.fetchImpl = options.fetchImpl;
  }

  async start(input: StartManagedProcessInput): Promise<ManagedProcessInfo> {
    const sessionId = await this.requireSessionId(input.botId);
    const lease = await this.leases.acquire(input.userId, input.botId, 'background-process');
    try {
      const reply = await this.bridge(sessionId, '/processes', {
        body: {
          botId: input.botId,
          command: input.command,
          cwd: input.cwd,
          ...(input.env !== undefined ? { env: input.env } : {}),
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.maxDurationSec !== undefined ? { maxDurationSec: input.maxDurationSec } : {}),
        },
      });
      if (reply?.process === undefined) {
        throw new MachineProcessError('bridge returned no process record');
      }
      const started = reply.process;
      const notifyOnExit = input.notifyOnExit === true;
      await this.persistWatchStart({
        userId: input.userId,
        botId: input.botId,
        sandboxId: sessionId,
        processId: started.processId,
        command: input.command,
        notifyOnExit,
        exited: started.status === 'exited',
        exitCode: started.exitCode,
      });
      if (started.status === 'running') {
        this.registerWatcher(
          sessionId,
          input.userId,
          input.botId,
          input.runId ?? null,
          started.processId,
          input.command,
          notifyOnExit,
          lease,
        );
      } else {
        // No wakeup for a process that was over before this call returned:
        // the tool result already says it exited, and a wakeup would only
        // cost the bot a second turn to read the same news.
        await lease.release();
      }
      return started;
    } catch (error) {
      await lease.release();
      throw error;
    }
  }

  async list(botId: string): Promise<readonly ManagedProcessInfo[]> {
    const sessionId = await this.runningSessionId(botId);
    if (sessionId === null) return [];
    const reply = await this.bridge(
      sessionId,
      `/processes?botId=${encodeURIComponent(botId)}`,
    );
    return reply?.processes ?? [];
  }

  async readOutput(input: ReadManagedProcessInput): Promise<ManagedProcessOutput | null> {
    const sessionId = await this.runningSessionId(input.botId);
    if (sessionId === null) return null;
    const params = new URLSearchParams({ botId: input.botId });
    if (input.offset !== undefined) params.set('offset', String(input.offset));
    if (input.waitMs !== undefined) params.set('waitMs', String(input.waitMs));

    const waitMs = input.waitMs ?? 0;
    const reply = await this.bridge(
      sessionId,
      `/processes/${encodeURIComponent(input.processId)}?${params.toString()}`,
      {
        allowNoSuchProcess: true,
        timeoutMs: Math.max(DEFAULT_BRIDGE_TIMEOUT_MS, waitMs + 5_000),
        ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
      },
    );
    if (reply === null || reply.process === undefined) return null;
    const result = reply.process as ManagedProcessOutput;
    if (result.status === 'exited') {
      const key = watcherKey(input.botId, input.processId);
      // The bot has just read the exit for itself, so the watch ends here with
      // nobody to wake. Settled before the watcher goes, or the row stays
      // ACTIVE and the next start reports an exit the bot already knows about.
      const userId = this.watchers.get(key)?.userId;
      await this.settleWatch(
        input.botId,
        input.processId,
        userId,
        'EXITED',
        result.exitCode,
      );
      await this.releaseWatcher(key);
    }
    return result;
  }

  async stop(
    botId: string,
    processId: string,
    userId?: string,
  ): Promise<ManagedProcessOutput | null> {
    const key = watcherKey(botId, processId);
    const active = this.watchers.get(key);
    if (active !== undefined) active.stoppedManually = true;
    // Settled before the process is killed, not after: whichever watcher sees
    // the kill as an exit (in this process or another) then finds the row no
    // longer ACTIVE and wakes nobody for a stop the bot asked for.
    await this.settleWatch(botId, processId, userId ?? active?.userId, 'STOPPED', null);
    const sessionId = await this.runningSessionId(botId);
    if (sessionId === null) {
      await this.releaseWatcher(key);
      return null;
    }
    try {
      const reply = await this.bridge(
        sessionId,
        `/processes/${encodeURIComponent(processId)}/stop`,
        { body: { botId }, allowNoSuchProcess: true },
      );
      if (reply === null || reply.process === undefined) return null;
      return reply.process as ManagedProcessOutput;
    } finally {
      await this.releaseWatcher(key);
    }
  }

  /**
   * Stop every running process started during a cancelled run without waking a
   * stopped computer. Processes from completed turns carry different run IDs and
   * stay untouched.
   */
  async stopRun(botId: string, runId: string): Promise<readonly string[]> {
    const sessionId = await this.runningSessionId(botId);
    const matchingKeys: string[] = [];
    for (const [key, entry] of this.watchers.entries()) {
      if (entry.botId !== botId || entry.runId !== runId) continue;
      matchingKeys.push(key);
      entry.stoppedManually = true;
      // A process the cancel kills is not an exit to report, here or after a
      // restart's recovery finds the row.
      await this.settleWatch(botId, entry.processId, entry.userId, 'STOPPED', null);
    }

    let stopped: readonly string[] = [];
    if (sessionId !== null) {
      try {
        const reply = await this.bridge(sessionId, '/processes/stop-run', {
          body: { botId, runId },
          allowOldImage404: true,
        });
        stopped = reply?.stopped ?? [];
      } catch (error) {
        this.logger.warn('sandbox.process.stop-run.failed', {
          botId,
          runId,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const keysToRelease = new Set([
      ...matchingKeys,
      ...stopped.map((processId) => watcherKey(botId, processId)),
    ]);
    await Promise.all([...keysToRelease].map((key) => this.releaseWatcher(key)));
    return stopped;
  }

  async onModuleDestroy(): Promise<void> {
    const releases: Promise<void>[] = [];
    for (const [key, watcher] of [...this.watchers.entries()]) {
      this.watchers.delete(key);
      watcher.controller.abort();
      releases.push(watcher.lease.release());
    }
    await Promise.allSettled(releases);
  }

  /**
   * Re-attach watchers for durable `ACTIVE` process watches after an orchestrator
   * restart (D-249). Processes on stopped sandboxes are settled as `STOPPED`.
   */
  async recoverActiveWatches(): Promise<number> {
    if (this.prisma.managedProcessWatch === undefined) return 0;
    const active = await this.prisma.managedProcessWatch.findMany({
      where: { status: 'ACTIVE' },
      select: {
        userId: true,
        botId: true,
        processId: true,
        command: true,
        notifyOnExit: true,
      },
    });
    let reattached = 0;
    for (const row of active) {
      const sessionId = await this.runningSessionId(row.botId);
      if (sessionId === null) {
        await this.settleWatch(row.botId, row.processId, row.userId, 'STOPPED', null);
        continue;
      }
      try {
        const lease = await this.leases.acquire(row.userId, row.botId, 'background-process');
        this.registerWatcher(
          sessionId,
          row.userId,
          row.botId,
          null,
          row.processId,
          row.command,
          row.notifyOnExit,
          lease,
        );
        reattached += 1;
      } catch (error) {
        this.logger.warn('sandbox.process.recover.failed', {
          botId: row.botId,
          processId: row.processId,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return reattached;
  }

  private registerWatcher(
    sessionId: string,
    userId: string,
    botId: string,
    runId: string | null,
    processId: string,
    command: string,
    notifyOnExit: boolean,
    lease: KeepRunningLease,
  ): void {
    const key = watcherKey(botId, processId);
    const existing = this.watchers.get(key);
    if (existing !== undefined) {
      existing.controller.abort();
      void existing.lease.release();
    }
    const controller = new AbortController();
    const entry: ActiveWatcher = {
      userId,
      botId,
      processId,
      runId,
      command,
      notifyOnExit,
      lease,
      controller,
      stoppedManually: false,
    };
    this.watchers.set(key, entry);
    void this.watchUntilExit(key, sessionId, entry, processId);
  }

  private async watchUntilExit(
    key: string,
    sessionId: string,
    entry: ActiveWatcher,
    processId: string,
  ): Promise<void> {
    const { botId, userId, command, notifyOnExit } = entry;
    const signal = entry.controller.signal;
    let exitedProc: ManagedProcessOutput | undefined;
    let unreachableSince: number | undefined;
    try {
      while (!signal.aborted) {
        const startedAt = Date.now();
        const params = new URLSearchParams({
          botId,
          offset: String(WATCH_OFFSET),
          waitMs: String(this.watchWaitMs),
        });
        let reply: BridgeResponse | null;
        try {
          reply = await this.bridge(
            sessionId,
            `/processes/${encodeURIComponent(processId)}?${params.toString()}`,
            {
              allowNoSuchProcess: true,
              timeoutMs: this.watchWaitMs + 5_000,
              abortSignal: signal,
            },
          );
        } catch (error) {
          if (signal.aborted) break;
          // One unanswered poll says nothing about the process. Ending the watch
          // on it would drop the wakeup the bot is waiting for and let the
          // computer idle-stop under a process that is still running.
          if (await this.computerStopped(botId)) {
            await this.settleWatch(botId, processId, userId, 'STOPPED', null);
            break;
          }
          unreachableSince ??= startedAt;
          if (Date.now() - unreachableSince >= this.watchUnreachableMs) {
            // The row stays ACTIVE: the process may well be alive, and the next
            // start watches it again.
            this.logger.warn('sandbox.process.watch.unreachable', {
              botId,
              processId,
              detail: error instanceof Error ? error.message : String(error),
            });
            break;
          }
          await abortableDelay(this.watchMinIntervalMs, signal);
          continue;
        }
        unreachableSince = undefined;
        if (reply === null || reply.process === undefined) {
          // The bridge keeps an exited process readable for a while, so one it
          // does not know went with a bridge that restarted, or exited while
          // nobody was reading it. Either way nothing is left to watch.
          await this.settleWatch(botId, processId, userId, 'STOPPED', null);
          break;
        }
        const proc = reply.process as ManagedProcessOutput;
        if (proc.status === 'exited') {
          exitedProc = proc;
          break;
        }
        const elapsed = Date.now() - startedAt;
        if (elapsed < this.watchMinIntervalMs) {
          await abortableDelay(this.watchMinIntervalMs - elapsed, signal);
        }
      }
    } finally {
      // Only the watcher that moves the row out of ACTIVE reports the exit.
      // Every orchestrator process re-watches every ACTIVE row at boot, so
      // during a rolling restart (or with several replicas) one exit is seen
      // more than once; the row is what makes it one wakeup.
      if (
        exitedProc !== undefined &&
        !entry.stoppedManually &&
        (await this.settleWatch(botId, processId, userId, 'EXITED', exitedProc.exitCode))
      ) {
        if (notifyOnExit) {
          await this.notifyProcessExited({
            sessionId,
            userId,
            botId,
            processId,
            command,
            exitCode: exitedProc.exitCode,
            stopReason: exitedProc.stopReason,
          });
        }
      }
      await this.releaseWatcher(key, entry);
    }
  }

  private async persistWatchStart(input: {
    readonly userId: string;
    readonly botId: string;
    readonly sandboxId: string;
    readonly processId: string;
    readonly command: string;
    readonly notifyOnExit: boolean;
    readonly exited: boolean;
    readonly exitCode: number | null;
  }): Promise<void> {
    if (this.prisma.managedProcessWatch === undefined) return;
    try {
      await this.prisma.managedProcessWatch.upsert({
        where: { botId_processId: { botId: input.botId, processId: input.processId } },
        create: {
          userId: input.userId,
          botId: input.botId,
          sandboxId: input.sandboxId,
          processId: input.processId,
          command: input.command,
          notifyOnExit: input.notifyOnExit,
          status: input.exited ? 'EXITED' : 'ACTIVE',
          exitCode: input.exitCode,
          exitedAt: input.exited ? new Date() : null,
        },
        update: {
          sandboxId: input.sandboxId,
          command: input.command,
          notifyOnExit: input.notifyOnExit,
          status: input.exited ? 'EXITED' : 'ACTIVE',
          exitCode: input.exitCode,
          exitedAt: input.exited ? new Date() : null,
        },
      });
    } catch (error) {
      this.logger.warn('sandbox.process.watch.persist_failed', {
        botId: input.botId,
        processId: input.processId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Moves a watch out of ACTIVE, and says whether this call was the one that
   * did. False when another watcher, a stop, or a cancel settled it first, and
   * when the row cannot be written: a wakeup nobody can account for is the
   * duplicate this guards against, so a failed write reports nothing.
   */
  private async settleWatch(
    botId: string,
    processId: string,
    userId: string | undefined,
    status: 'EXITED' | 'STOPPED',
    exitCode: number | null,
  ): Promise<boolean> {
    if (userId === undefined) return false;
    try {
      const settled = await this.prisma.managedProcessWatch.updateMany({
        where: { botId, processId, userId, status: 'ACTIVE' },
        data: {
          status,
          exitCode,
          exitedAt: new Date(),
        },
      });
      return settled.count === 1;
    } catch (error) {
      // Never in the way of the lease release that follows.
      this.logger.warn('sandbox.process.watch.settle_failed', {
        botId,
        processId,
        detail: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async notifyProcessExited(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly botId: string;
    readonly processId: string;
    readonly command: string;
    readonly exitCode: number | null;
    readonly stopReason: string | null;
  }): Promise<void> {
    if (this.exitWakeupHandler === undefined) return;
    let tailLines = '';
    try {
      const params = new URLSearchParams({
        botId: input.botId,
        offset: '0',
        waitMs: '0',
      });
      const reply = await this.bridge(
        input.sessionId,
        `/processes/${encodeURIComponent(input.processId)}?${params.toString()}`,
        { allowNoSuchProcess: true, timeoutMs: 5_000 },
      );
      const output =
        reply?.process !== undefined && 'output' in reply.process ? reply.process.output : '';
      tailLines = extractTailLines(output);
    } catch {
      // Deliver wakeup even if tail output could not be fetched.
    }
    try {
      await this.exitWakeupHandler({
        userId: input.userId,
        botId: input.botId,
        processId: input.processId,
        command: input.command,
        exitCode: input.exitCode,
        stopReason: input.stopReason,
        tailLines,
      });
    } catch (error) {
      this.logger.warn('sandbox.process.wakeup.failed', {
        botId: input.botId,
        processId: input.processId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Ends the watch on `key`. A watcher ending itself passes `only`: by then a
   * newer watch may hold the key, with its own lease, and that one stays.
   */
  private async releaseWatcher(key: string, only?: ActiveWatcher): Promise<void> {
    const watcher = this.watchers.get(key);
    if (watcher === undefined || (only !== undefined && watcher !== only)) return;
    this.watchers.delete(key);
    watcher.controller.abort();
    await watcher.lease.release();
  }

  private async runningSessionId(botId: string): Promise<string | null> {
    const computer = await computerOfBot(this.prisma, botId, {
      id: true,
      sessionId: true,
      state: true,
    });
    if (computer === null || computer.state !== 'RUNNING') return null;
    return computer.sessionId ?? computer.id;
  }

  /** Only a computer known to be down counts: a failed lookup answers nothing. */
  private async computerStopped(botId: string): Promise<boolean> {
    try {
      const computer = await computerOfBot(this.prisma, botId, { state: true });
      return computer === null || computer.state === 'STOPPED';
    } catch {
      return false;
    }
  }

  private async requireSessionId(botId: string): Promise<string> {
    const computer = await computerOfBot(this.prisma, botId, {
      id: true,
      sessionId: true,
    });
    if (computer === null) throw new MachineProcessError(`bot ${botId} has no computer`);
    return computer.sessionId ?? computer.id;
  }

  private async bridge(
    sessionId: string,
    path: string,
    options: {
      readonly body?: unknown;
      readonly allowNoSuchProcess?: boolean;
      readonly allowOldImage404?: boolean;
      readonly timeoutMs?: number;
      readonly abortSignal?: AbortSignal;
    } = {},
  ): Promise<BridgeResponse | null> {
    const session = await this.provider.attachSession({ sessionId });
    if (session === null) {
      throw new MachineProcessError(`no container is attached to session ${sessionId}`);
    }
    const endpoint = await session.getPortEndpoint({ port: SANDBOX_PORTS.bridge });
    const headers: Record<string, string> = { ...endpoint.headers };
    if (options.body !== undefined) headers['content-type'] = 'application/json';

    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS);
    const signal =
      options.abortSignal === undefined ? timeout : AbortSignal.any([options.abortSignal, timeout]);

    let response: SandboxResponse;
    try {
      response = await sandboxFetch(
        new URL(path, endpoint.url),
        {
          headers,
          signal,
          maxBytes: MACHINE_PROCESS_MAX_BYTES,
          ...(options.body === undefined
            ? { method: 'GET' as const }
            : { method: 'POST' as const, body: JSON.stringify(options.body) }),
        },
        this.fetchImpl,
      );
    } catch (error: unknown) {
      if (error instanceof SandboxResponseError) {
        throw new MachineProcessError(
          `the machine refused ${path} (${error.code}): ${error.message}`,
          error.code,
        );
      }
      throw error;
    }

    const rawText = response.text();
    const value = response.json();
    const parsed: BridgeResponse | undefined =
      typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;

    if (response.status === 404) {
      if (parsed?.code === 'NO_SUCH_PROCESS' && options.allowNoSuchProcess === true) {
        return null;
      }
      if (options.allowOldImage404 === true) return null;
      if (parsed?.code !== 'NO_SUCH_PROCESS') {
        throw new MachineProcessError(OLD_IMAGE_MESSAGE, 'IMAGE_UPGRADE_REQUIRED');
      }
      throw new MachineProcessError('no such managed process', 'NO_SUCH_PROCESS');
    }

    if (!response.ok) {
      const detail = parsed?.detail ?? rawText.slice(0, 200);
      throw new MachineProcessError(
        detail || `the machine refused ${path} with ${response.status}`,
        parsed?.code ?? 'PROCESS_FAILED',
      );
    }

    return parsed ?? {};
  }
}
