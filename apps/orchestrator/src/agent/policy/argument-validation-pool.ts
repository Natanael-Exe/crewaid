import { Worker } from 'node:worker_threads';

/** One value to check. `key` names the schema, so its compiled form is reused. */
export interface ArgumentCheck {
  readonly key: string;
  readonly schema: unknown;
  readonly input: unknown;
}

export type ArgumentVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** What the pool and its workers say to each other. */
export type ArgumentWorkerJob = ArgumentCheck & { readonly id: number };
export type ArgumentWorkerMessage =
  | { readonly kind: 'ready' }
  | { readonly kind: 'verdict'; readonly id: number; readonly verdict: ArgumentVerdict };

const WORKER_URL = new URL(
  import.meta.url.endsWith('.ts')
    ? './argument-validation-worker.ts'
    : './argument-validation-worker.js',
  import.meta.url,
);
/** Checking a call takes well under a millisecond; this is for schemas built not to. */
const TIMEOUT_MS = 1_000;
const REFUSE_FOR_MS = 10 * 60 * 1_000;
const MAX_REFUSED = 1_000;
const WORKER_HEAP_MB = 128;

const TOO_LONG = 'The plugin argument schema takes too long to check.';
const UNCHECKED = 'The arguments could not be checked against the plugin tool schema.';

interface Pending {
  readonly job: ArgumentWorkerJob;
  readonly resolve: (verdict: ArgumentVerdict) => void;
}

interface Slot {
  readonly worker: Worker;
  ready: boolean;
  running: (Pending & { readonly timer: NodeJS.Timeout }) | null;
}

/**
 * Checks arguments against plugin schemas on worker threads, under a time limit.
 *
 * The schema comes from a server anyone can run, and it can make one check take
 * hours: a pattern that backtracks, references that double at every level. A
 * check cannot be interrupted from inside its own thread, so on the main one it
 * would stop every account's requests. A thread can be thrown away.
 */
export class ArgumentValidationPool {
  readonly #size: number;
  readonly #timeoutMs: number;
  readonly #refuseForMs: number;
  readonly #now: () => number;
  readonly #workerUrl: URL;
  readonly #slots = new Set<Slot>();
  readonly #queue: Pending[] = [];
  /** Schemas that ran out of time, and when they may be tried again. */
  readonly #refused = new Map<string, number>();
  #nextId = 1;

  constructor(
    options: {
      readonly size?: number;
      readonly timeoutMs?: number;
      readonly refuseForMs?: number;
      readonly now?: () => number;
      readonly worker?: URL;
    } = {},
  ) {
    this.#size = options.size ?? 2;
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#refuseForMs = options.refuseForMs ?? REFUSE_FOR_MS;
    this.#now = options.now ?? Date.now;
    this.#workerUrl = options.worker ?? WORKER_URL;
  }

  check(check: ArgumentCheck): Promise<ArgumentVerdict> {
    const until = this.#refused.get(check.key);
    if (until !== undefined) {
      if (this.#now() < until) return Promise.resolve({ ok: false, reason: TOO_LONG });
      this.#refused.delete(check.key);
    }
    return new Promise((resolve) => {
      this.#queue.push({ job: { ...check, id: this.#nextId++ }, resolve });
      this.#dispatch();
    });
  }

  async close(): Promise<void> {
    await Promise.all([...this.#slots].map((slot) => slot.worker.terminate()));
  }

  #dispatch(): void {
    for (const slot of this.#slots) {
      if (this.#queue.length === 0) return;
      if (slot.ready && slot.running === null) this.#start(slot);
    }
    if (this.#queue.length > 0 && this.#slots.size < this.#size) this.#spawn();
  }

  #start(slot: Slot): void {
    const next = this.#queue.shift();
    if (next === undefined) return;
    const timer = setTimeout(() => {
      // When this thread was itself held up, the answer may already be waiting
      // to be read: it is delivered before an immediate runs.
      setImmediate(() => {
        if (slot.running?.job.id === next.job.id) this.#drop(slot, TOO_LONG);
      });
    }, this.#timeoutMs);
    slot.running = { ...next, timer };
    // An idle worker must not keep the process alive; one with work must.
    slot.worker.ref();
    slot.worker.postMessage(next.job);
  }

  #spawn(): void {
    const worker = new Worker(this.#workerUrl, {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    const slot: Slot = { worker, ready: false, running: null };
    this.#slots.add(slot);
    worker.on('message', (message: ArgumentWorkerMessage) => {
      if (message.kind === 'ready') slot.ready = true;
      else if (slot.running?.job.id === message.id) {
        clearTimeout(slot.running.timer);
        slot.running.resolve(message.verdict);
        slot.running = null;
      }
      if (slot.running === null) worker.unref();
      this.#dispatch();
    });
    // Out of memory arrives as an error, and an error left unheard would end
    // the process the thread was there to protect.
    worker.on('error', () => this.#drop(slot, UNCHECKED));
    worker.on('exit', () => this.#drop(slot, UNCHECKED));
  }

  /** Gives up on a worker, on the check it was running, and on that schema for a while. */
  #drop(slot: Slot, reason: string): void {
    if (!this.#slots.delete(slot)) return;
    void slot.worker.terminate();
    if (slot.running !== null) {
      clearTimeout(slot.running.timer);
      this.#refuse(slot.running.job.key);
      slot.running.resolve({ ok: false, reason });
    } else if (!slot.ready) {
      // It never started, so trying again for the next call would not end.
      for (const waiting of this.#queue.splice(0)) waiting.resolve({ ok: false, reason });
    }
    this.#dispatch();
  }

  #refuse(key: string): void {
    if (this.#refused.size >= MAX_REFUSED) {
      const oldest = this.#refused.keys().next().value;
      if (oldest !== undefined) this.#refused.delete(oldest);
    }
    this.#refused.set(key, this.#now() + this.#refuseForMs);
  }
}
