import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkerDrainService } from './worker-drain.service.js';

// Propagate only the originating consumer's drain through the asynchronous
// chain. In combined mode unrelated HTTP requests don't belong to this job.
export const origin = new AsyncLocalStorage<WorkerDrainService>();

export function currentWorker(): WorkerDrainService | undefined {
  return origin.getStore();
}

export function trackWorkerTask(id: string, work: Promise<unknown> | void): void {
  if (work) void currentWorker()?.track(id, work);
}
