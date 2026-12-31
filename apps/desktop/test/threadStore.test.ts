import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@ag-ui/core';
import { ThreadStore, threadStoreScope } from '../src/renderer/chat/threadStore';

const SCOPE_A = threadStoreScope({
  url: 'https://orch.example/api/v1/bots/bot-1/chat',
  headers: { Authorization: 'Bearer alice' },
});
const SCOPE_B = threadStoreScope({
  url: 'https://orch.example/api/v1/bots/bot-1/chat',
  headers: { Authorization: 'Bearer bob' },
});

const msg = (id: string, content = 'Hello'): Message => ({
  id,
  role: 'user',
  content,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('D-259 — ThreadStore switching cache', () => {
  it('keeps a working chat and a chat with a draft, evicts the least recently opened', () => {
    const store = new ThreadStore({ maxThreads: 20 });
    // Thread 0 is working (pinned); Thread 1 has an unsent draft; Thread 2 is the oldest unprotected.
    store.write(SCOPE_A, 'thread-0', { messages: [msg('m0')] });
    const unpinWorking = store.pin('thread-0', 'working');
    store.write(SCOPE_A, 'thread-1', { messages: [msg('m1')], draft: 'Half-written note' });
    for (let i = 2; i < 20; i += 1) {
      store.write(SCOPE_A, `thread-${i}`, { messages: [msg(`m${i}`)] });
    }
    // Opening thread-2 refreshes its recency, so thread-3 becomes the oldest evictable entry.
    expect(store.read(SCOPE_A, 'thread-2')?.messages[0]?.id).toBe('m2');

    // 21st write triggers eviction.
    store.write(SCOPE_A, 'thread-20', { messages: [msg('m20')] });

    expect(store.read(SCOPE_A, 'thread-0')?.messages[0]?.id).toBe('m0');
    expect(store.read(SCOPE_A, 'thread-1')?.draft).toBe('Half-written note');
    expect(store.read(SCOPE_A, 'thread-2')?.messages[0]?.id).toBe('m2');
    expect(store.read(SCOPE_A, 'thread-3')).toBeUndefined();
    expect(store.read(SCOPE_A, 'thread-20')?.messages[0]?.id).toBe('m20');

    // Once unpinned, thread-0 can be evicted on future pressure.
    unpinWorking();
    expect(store.read(SCOPE_A, 'thread-0')).toBeDefined();
  });

  it('evicts by estimated bytes while keeping pinned onScreen chats', () => {
    const store = new ThreadStore({ maxThreads: 20, maxBytes: 5500 });
    store.write(SCOPE_A, 'old', { messages: [msg('m1', 'a'.repeat(1200))] });
    store.write(SCOPE_A, 'active', { messages: [msg('m2', 'b'.repeat(1200))] });
    const unpin = store.pin('active', 'onScreen');
    store.write(SCOPE_A, 'newest', { messages: [msg('m3', 'c'.repeat(1200))] });

    expect(store.read(SCOPE_A, 'old')).toBeUndefined();
    expect(store.read(SCOPE_A, 'active')).toBeDefined();
    expect(store.read(SCOPE_A, 'newest')).toBeDefined();
    unpin();
  });

  it('has no time limit', () => {
    vi.useFakeTimers();
    const store = new ThreadStore();
    store.write(SCOPE_A, 't1', { messages: [msg('m1')], scrollTop: 320, draft: 'WIP' });
    vi.advanceTimersByTime(10 * 60 * 1000);
    const snap = store.read(SCOPE_A, 't1');
    expect(snap?.messages[0]?.id).toBe('m1');
    expect(snap?.scrollTop).toBe(320);
    expect(snap?.draft).toBe('WIP');
  });

  it('activity marks stale instead of deleting, and write clears stale', () => {
    const store = new ThreadStore();
    store.write(SCOPE_A, 't1', { messages: [msg('m1')] });
    expect(store.read(SCOPE_A, 't1')?.stale).toBe(false);

    store.markStale('t1');
    const stale = store.read(SCOPE_A, 't1');
    expect(stale?.messages[0]?.id).toBe('m1');
    expect(stale?.stale).toBe(true);

    store.write(SCOPE_A, 't1', { messages: [msg('m1'), msg('m2')] });
    expect(store.read(SCOPE_A, 't1')?.stale).toBe(false);
    expect(store.read(SCOPE_A, 't1')?.messages).toHaveLength(2);
  });

  it('isolates scopes, preserves one projection cache per thread, and clears everything on disconnect', () => {
    const store = new ThreadStore();
    store.write(SCOPE_A, 't1', { messages: [msg('m1')] });
    expect(store.read(SCOPE_B, 't1')).toBeUndefined();

    const p1 = store.projection('t1', 'bot-1');
    expect(store.projection('t1', 'bot-1')).toBe(p1);
    expect(store.projection('t2', 'bot-1')).not.toBe(p1);

    store.clear();
    expect(store.read(SCOPE_A, 't1')).toBeUndefined();
    expect(store.projection('t1', 'bot-1')).not.toBe(p1);
  });

  it('draft-only and scroll-only writes never flip messagesLoaded or clear stale', () => {
    const store = new ThreadStore();
    store.write(SCOPE_A, 't-draft', { draft: 'Typing before hydrate' });
    const draftOnly = store.read(SCOPE_A, 't-draft');
    expect(draftOnly?.messagesLoaded).toBe(false);
    expect(draftOnly?.draft).toBe('Typing before hydrate');

    store.write(SCOPE_A, 't-loaded', {
      messages: [msg('m1')],
      runStatuses: new Map([['run-1', 'aborted']]),
      liveRunId: 'run-live',
      liveRun: {
        runId: 'run-live',
        events: 12,
        turnPlan: [{ title: 'Run tests', status: 'in_progress' }],
        codingProgress: new Map(),
      },
      runDurations: new Map([['run-1', 4200]]),
    });
    store.markStale('t-loaded');
    store.write(SCOPE_A, 't-loaded', { scrollTop: 180 });
    const afterScroll = store.read(SCOPE_A, 't-loaded');
    expect(afterScroll?.messagesLoaded).toBe(true);
    expect(afterScroll?.stale).toBe(true);
    expect(afterScroll?.scrollTop).toBe(180);
    expect(afterScroll?.runStatuses.get('run-1')).toBe('aborted');
    expect(afterScroll?.liveRunId).toBe('run-live');
    expect(afterScroll?.liveRun?.turnPlan).toEqual([{ title: 'Run tests', status: 'in_progress' }]);
    expect(afterScroll?.runDurations.get('run-1')).toBe(4200);
  });

  it('forgets the history after a dropped connection, and keeps every unsent draft', () => {
    const store = new ThreadStore({ maxThreads: 20 });
    store.write(SCOPE_A, 'read', { messages: [msg('m1')] });
    store.write(SCOPE_A, 'typing', { messages: [msg('m2')], draft: 'Half-written note' });

    store.dropHistory();

    expect(store.read(SCOPE_A, 'read')).toBeUndefined();
    const typing = store.read(SCOPE_A, 'typing');
    expect(typing?.draft).toBe('Half-written note');
    expect(typing?.messages).toEqual([]);
    expect(typing?.messagesLoaded).toBe(false);
  });
});
