import { origin } from './worker-context.js';
import { Injectable, Logger } from '@nestjs/common';
import { WaitingError, type Job, type Worker } from 'bullmq';

type LocalWorker = Pick<Worker, 'pause' | 'close'> & Partial<Pick<Worker, 'on' | 'opts'>>;
type Claim = Pick<Job, 'id' | 'queueName' | 'moveToWait'>;
export interface Shutdown {
  timeoutMs: number;
  stopAdmission?: () => Promise<void> | void;
  close: () => Promise<void>;
  force: () => Promise<void>;
}

@Injectable()
export class WorkerDrainService {
  private readonly workers = new Set<LocalWorker>();
  private readonly active = new Map<Promise<unknown>, string>();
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

  shutdown(options: Shutdown): Promise<number> {
    return (this.stopping ??= this.drain(options));
  }

  private async drain(options: Shutdown): Promise<number> {
    this.draining = true;
    const watchdog = setTimeout(() => process.exit(1), options.timeoutMs + 5000);
    let deadline: NodeJS.Timeout | undefined;
    const expired = new Promise<false>((resolve) => {
      deadline = setTimeout(() => resolve(false), options.timeoutMs);
    });
    try {
      const stopped = Promise.all([
        ...[...this.workers].map((worker) => worker.pause(true)),
        options.stopAdmission?.(),
      ])
        .then(() => this.idle())
        .then(() => true);
      if (await Promise.race([stopped, expired])) {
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
    clearTimeout(deadline);
    this.logger.error(
      `Forcing consumer shutdown. Active jobs: ${[...this.active.values()].join(', ')}`,
    );
    this.controller.abort();
    await Promise.allSettled([
      ...[...this.workers].map((worker) => worker.close(true)),
      options.force(),
    ]);
    clearTimeout(watchdog);
    return 1;
  }
}
