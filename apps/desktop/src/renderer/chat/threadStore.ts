import type { Message } from '@ag-ui/core';
import type { RequestReceipt, RunDisplayStatus } from '@crewaid/shared';
import type { ChatEndpoint } from './chatEndpoint';
import type { LiveRun } from './crewaidChat';
import { createTranscriptProjection } from './uiMessage';

const DEFAULT_MAX_THREADS = 20;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const EMPTY_RUN_STATUSES: ReadonlyMap<string, RunDisplayStatus> = new Map();
const EMPTY_RUN_DURATIONS: ReadonlyMap<string, number> = new Map();

export interface ThreadSnapshot {
  readonly messages: readonly Message[];
  /** True only once hydrated messages have been written (never true for a draft-only write). */
  readonly messagesLoaded: boolean;
  readonly receipts: readonly RequestReceipt[];
  readonly cursor: string | undefined;
  readonly runStatuses: ReadonlyMap<string, RunDisplayStatus>;
  readonly liveRunId: string | null;
  /** The live run's steps and progress as shown with `messages`, and how far into it they are. */
  readonly liveRun: LiveRun | null;
  readonly runDurations: ReadonlyMap<string, number>;
  /** Remembered scroll offset; null means pinned at the bottom. */
  readonly scrollTop: number | null;
  readonly draft: string;
  readonly stale: boolean;
}

export interface ThreadStoreLimits {
  readonly maxThreads?: number;
  readonly maxBytes?: number;
}

type StoredEntry = {
  readonly scope: string;
  readonly threadId: string;
  readonly snapshot: ThreadSnapshot;
  readonly bytes: number;
};

/** Scope key isolating cached threads by server URL, bot path and credentials. */
export function threadStoreScope(endpoint: ChatEndpoint): string {
  return JSON.stringify([endpoint.url, endpoint.headers]);
}

function estimateBytes(messages: readonly Message[]): number {
  return JSON.stringify(messages).length * 2;
}

/**
 * Memory-only per-thread store owned above `ChatThread` (D-259).
 *
 * Holds each visited chat's shown wire messages, receipts, older-history
 * cursor, scroll position, unsent composer draft, and its transcript
 * projection cache so switching between bots paints from memory at once and
 * merges with the live hydrate without flicker.
 *
 * Never written to disk (against at-rest sealing) and cleared on sign-out,
 * account/server change or credential change. A disconnect drops the cached
 * history, which can have moved on, and keeps the drafts. Evicts least-recently
 * opened entries by count and estimated bytes, never evicting a thread that is
 * on screen, working, or holding an unsent draft.
 */
export class ThreadStore {
  private readonly maxThreads: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, StoredEntry>();
  private readonly pins = new Map<string, Set<symbol>>();
  private readonly projections = new Map<string, ReturnType<typeof createTranscriptProjection>>();
  private totalBytes = 0;

  constructor(limits: ThreadStoreLimits = {}) {
    this.maxThreads = limits.maxThreads ?? DEFAULT_MAX_THREADS;
    this.maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  private key(scope: string, threadId: string): string {
    return `${scope}\0${threadId}`;
  }

  private isPinned(threadId: string): boolean {
    return (this.pins.get(threadId)?.size ?? 0) > 0;
  }

  private isProtected(entry: StoredEntry): boolean {
    return this.isPinned(entry.threadId) || entry.snapshot.draft !== '';
  }

  read(scope: string, threadId: string): ThreadSnapshot | undefined {
    const key = this.key(scope, threadId);
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    // Refresh recency: the Map's insertion order is our LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.snapshot;
  }

  write(
    scope: string,
    threadId: string,
    patch: Partial<Omit<ThreadSnapshot, 'stale' | 'messagesLoaded'>>,
  ): void {
    const key = this.key(scope, threadId);
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    const base: ThreadSnapshot = existing?.snapshot ?? {
      messages: [],
      messagesLoaded: false,
      receipts: [],
      cursor: undefined,
      runStatuses: EMPTY_RUN_STATUSES,
      liveRunId: null,
      liveRun: null,
      runDurations: EMPTY_RUN_DURATIONS,
      scrollTop: null,
      draft: '',
      stale: false,
    };
    const updatedMessages = patch.messages !== undefined;
    const next: ThreadSnapshot = {
      messages: patch.messages ?? base.messages,
      messagesLoaded: updatedMessages ? true : base.messagesLoaded,
      receipts: patch.receipts ?? base.receipts,
      cursor: 'cursor' in patch ? patch.cursor : base.cursor,
      runStatuses: patch.runStatuses ?? base.runStatuses,
      liveRunId: 'liveRunId' in patch ? (patch.liveRunId ?? null) : base.liveRunId,
      liveRun: 'liveRun' in patch ? (patch.liveRun ?? null) : base.liveRun,
      runDurations: patch.runDurations ?? base.runDurations,
      scrollTop: 'scrollTop' in patch ? (patch.scrollTop ?? null) : base.scrollTop,
      draft: patch.draft ?? base.draft,
      stale: updatedMessages ? false : base.stale,
    };
    const bytes =
      patch.messages === undefined && existing !== undefined
        ? existing.bytes
        : estimateBytes(next.messages);
    this.entries.set(key, { scope, threadId, snapshot: next, bytes });
    this.totalBytes += bytes;
    this.evict();
  }

  markStale(threadId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.threadId !== threadId || entry.snapshot.stale) continue;
      this.entries.set(key, {
        ...entry,
        snapshot: { ...entry.snapshot, stale: true },
      });
    }
  }

  pin(threadId: string, reason: 'onScreen' | 'working'): () => void {
    const token = Symbol(reason);
    let set = this.pins.get(threadId);
    if (set === undefined) {
      set = new Set();
      this.pins.set(threadId, set);
    }
    set.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.pins.get(threadId);
      if (current === undefined) return;
      current.delete(token);
      if (current.size === 0) this.pins.delete(threadId);
      this.evict();
    };
  }

  projection(threadId: string, botId: string): ReturnType<typeof createTranscriptProjection> {
    const key = `${threadId}\0${botId}`;
    let project = this.projections.get(key);
    if (project === undefined) {
      project = createTranscriptProjection(botId);
      this.projections.set(key, project);
    }
    return project;
  }

  /** Forget what the server said, which may be out of date, and keep what the person typed. */
  dropHistory(): void {
    const drafts = [...this.entries.values()].filter(({ snapshot }) => snapshot.draft !== '');
    this.clear();
    for (const { scope, threadId, snapshot } of drafts)
      this.write(scope, threadId, { draft: snapshot.draft });
  }

  clear(): void {
    this.entries.clear();
    this.projections.clear();
    this.totalBytes = 0;
  }

  private evict(): void {
    while (this.entries.size > this.maxThreads || this.totalBytes > this.maxBytes) {
      let victimKey: string | undefined;
      let victimEntry: StoredEntry | undefined;
      for (const [key, entry] of this.entries) {
        if (!this.isProtected(entry)) {
          victimKey = key;
          victimEntry = entry;
          break;
        }
      }
      if (victimKey === undefined || victimEntry === undefined) break;
      this.entries.delete(victimKey);
      this.totalBytes -= victimEntry.bytes;
      // Drop the evicted thread's projection cache when no other scope holds it.
      const stillHeld = [...this.entries.values()].some(
        (entry) => entry.threadId === victimEntry.threadId,
      );
      if (!stillHeld) {
        const prefix = `${victimEntry.threadId}\0`;
        for (const projectionKey of this.projections.keys()) {
          if (projectionKey.startsWith(prefix)) this.projections.delete(projectionKey);
        }
      }
    }
  }
}
