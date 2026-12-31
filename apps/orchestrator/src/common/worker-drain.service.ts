import { origin } from './worker-context.js';
import { Injectable, Logger } from '@nestjs/common';
import { WaitingError, type Job, type Worker } from 'bullmq';

type LocalWorker = Pick<Worker, 'pause' | 'close'> & Partial<Pick<Worker, 'on' | 'opts'>>;
type Claim = Pick<Job, 'id' | 'queueName' | 'moveToWait'>;
/** How long open requests get once HTTP closes: a replaced server is unreachable from here on. */
const HTTP_CLOSE_GRACE_MS = 15_000;
/** The same at the deadline, inside the watchdog's five seconds. */
const FORCED_HTTP_CLOSE_GRACE_MS = 2_000;

export interface Shutdown {
  timeoutMs: number;
  /** Stops background recovery from starting more work. Requests are still served. */
  stopAdmission?: () => Promise<void> | void;
  /** Stops serving HTTP, and drops responses still open after `graceMs`. */
  closeHttp?: (graceMs: number) => void;
  close: () => Promise<void>;
  force: () => Promise<void>;
}

@Injectable()
export class WorkerDrainService {
  private readonly workers = new Set<LocalWorker>();
  private readonly active = new Map<Promise<unknown>, string>();
  private readonly responses = new Set<Promise<void>>();
  private readonly claims = new WeakMap<Claim, () => void>();
  private readonly controller = new AbortController();
  private readonly logger = new Logger(WorkerDrainService.name);
  private stopping?: Promise<number>;
  private draining = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  register(worker: LocalWorker): void {
    if (this.workers.has(worker)) return;
    this.workers.add(worker);
    // Bull can emit 'active' before entering the processor. Hold the claim
    // across that pre-entry gap; once process() registers its followOn promise,
    // followOn owns tracking and worker.close() awaits Redis completion.
    // Completed/failed listeners remain as fallbacks for jobs rejected before entry.
    worker.on?.('active', (job) => {
      // Bull rejects these jobs internally without calling process(). A lost
      // lock can also suppress 'failed', leaving no way to release a claim.
      const limit = worker.opts?.maxStartedAttempts;
      if (job.deferredFailure || (limit && job.attemptsStarted > limit)) return;
      void this.track(
        `${job.queueName}/${job.id ?? 'unknown'}`,
        new Promise<void>((resolve) => this.claims.set(job, resolve)),
      );
    });
    worker.on?.('completed', (job) => this.releaseClaim(job));
    worker.on?.('failed', (job) => {
      if (job) this.releaseClaim(job);
    });
    if (this.draining)
      void worker.pause(true).catch(() => this.logger.warn('Late worker pause failed'));
  }

  private releaseClaim(job: Claim): void {
    const release = this.claims.get(job);
    if (!release) return;
    this.claims.delete(job);
    release();
  }

  track<T>(id: string, work: Promise<T>): Promise<T> {
    this.active.set(work, id);
    const remove = () => this.active.delete(work);
    void work.then(remove, remove);
    return work;
  }

  /**
   * An open HTTP response. Kept apart from `active`: requests keep arriving
   * while jobs drain, so waiting for both at once would never end.
   */
  trackResponse(response: Promise<void>): void {
    this.responses.add(response);
    const remove = () => this.responses.delete(response);
    void response.then(remove, remove);
  }

  followOn<T>(id: string, run: () => Promise<T>): Promise<T> {
    return this.track(id, origin.run(this, run));
  }

  process<T>(job: Claim, token: string | undefined, run: () => Promise<T>): Promise<T> {
    const work = this.followOn(`${job.queueName}/${job.id ?? 'unknown'}`, async () => {
      // pause(true) stops fetching, but a fetch already in progress can
      // reach the processor later. Return its lock without spending a retry.
      if (this.draining) {
        try {
          await job.moveToWait(token);
        } catch {
          // Do not send a failed return through Bull's normal failure path.
          // Without an acknowledgement the lock must expire for stall recovery.
          this.logger.warn(`Could not return late claim ${job.id ?? 'unknown'}`);
        }
        throw new WaitingError();
      }
      return run();
    });
    // followOn now owns active tracking for this job; release the pre-entry
    // claim so Redis lock or key loss in moveToCompleted/moveToFailed cannot
    // leave an unresolved promise wedging future graceful shutdowns.
    this.releaseClaim(job);
    return work;
  }

  private async idle(): Promise<void> {
    // A completing job can start a publication or run after the snapshot.
    while (this.active.size) await Promise.allSettled(this.active.keys());
  }

  private async answered(): Promise<void> {
    while (this.responses.size) await Promise.allSettled(this.responses);
  }

  /**
   * Jobs and turns first, with HTTP still served, then HTTP itself.
   *
   * The replacement container starts only after this process exits, so every
   * second between closing the listener and exiting is an outage. Closing it
   * first made the outage as long as the slowest turn.
   */
  private async quiesce(options: Shutdown, isForced: () => boolean): Promise<boolean> {
    await Promise.all([
      ...[...this.workers].map((worker) => worker.pause(true)),
      options.stopAdmission?.(),
    ]);
    await this.idle();
    // Forced shutdown may already have taken over after the deadline fired.
    if (isForced()) return false;
    if (!options.closeHttp) return true;
    options.closeHttp(HTTP_CLOSE_GRACE_MS);
    // The last requests can still have started a turn. It gets the same short
    // grace: past that, the next server resuming it beats keeping HTTP closed.
    let late: NodeJS.Timeout | undefined;
    const expired = new Promise<false>((resolve) => {
      late = setTimeout(() => resolve(false), HTTP_CLOSE_GRACE_MS + 1_000);
      late.unref();
    });
    const settled = this.answered()
      .then(() => this.idle())
      .then(() => true);
    return Promise.race([settled, expired]).finally(() => clearTimeout(late));
  }

  shutdown(options: Shutdown): Promise<number> {
    return (this.stopping ??= this.drain(options));
  }

  private async drain(options: Shutdown): Promise<number> {
    this.draining = true;
    let forced = false;
    const watchdog = setTimeout(() => process.exit(1), options.timeoutMs + 5000);
    let deadline: NodeJS.Timeout | undefined;
    const expired = new Promise<false>((resolve) => {
      deadline = setTimeout(() => resolve(false), options.timeoutMs);
    });
    try {
      if (await Promise.race([this.quiesce(options, () => forced), expired])) {
        clearTimeout(deadline);
        // BullMQ caches the first close promise, even if a subsequent call
        // requests force. Never start a graceful close with work outstanding.
        await Promise.all([...this.workers].map((worker) => worker.close()));
        await this.idle(); // failure listeners and late claims during close
        await options.close();
        clearTimeout(watchdog);
        return 0;
      }
    } catch {
      this.logger.error('Graceful consumer shutdown failed');
    }
    forced = true;
    clearTimeout(deadline);
    this.logger.error(
      `Forcing consumer shutdown. Active jobs: ${[...this.active.values()].join(', ')}`,
    );
    // Closed before the abort, so a client whose turn is cut off reconnects to
    // the next server instead of starting another turn on this one.
    options.closeHttp?.(FORCED_HTTP_CLOSE_GRACE_MS);
    this.controller.abort();
    await Promise.allSettled([
      ...[...this.workers].map((worker) => worker.close(true)),
      // Responses still finishing need the connections `force` tears down.
      (options.closeHttp ? this.answered() : Promise.resolve()).then(() => options.force()),
    ]);
    clearTimeout(watchdog);
    return 1;
  }
}
