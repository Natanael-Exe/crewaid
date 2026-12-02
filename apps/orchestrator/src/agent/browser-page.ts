import { randomBytes } from 'node:crypto';
import type { Browser, BrowserContext, Page } from 'playwright-core';

export type ScreenshotOptions = {
  readonly format?: 'png' | 'jpeg';
  /** 1..100, applied only when `format === 'jpeg'`. */
  readonly quality?: number;
};

export type BrowserReadOptions = {
  readonly selector?: string | undefined;
  readonly startLine?: number | undefined;
  readonly interactiveOnly?: boolean | undefined;
};

export type BrowserScrollOptions = {
  readonly direction: 'up' | 'down' | 'left' | 'right';
  readonly amount?: number | undefined;
  readonly reference?: string | undefined;
};

export type BrowserWaitOptions = {
  readonly ms?: number | undefined;
  readonly selector?: string | undefined;
  readonly text?: string | undefined;
};

export type BrowserTabsOptions = {
  readonly action: 'list' | 'switch' | 'close';
  readonly index?: number | undefined;
};

export type BrowserTabInfo = {
  readonly index: number;
  readonly active: boolean;
  readonly url: string;
  readonly title: string;
};

export interface BrowserPage {
  navigate(url: string, signal?: AbortSignal): Promise<{ readonly url: string }>;
  read(signal?: AbortSignal, options?: BrowserReadOptions): Promise<string>;
  click(reference: string, signal?: AbortSignal): Promise<void>;
  type(reference: string, text: string, signal?: AbortSignal): Promise<void>;
  scroll?(options: BrowserScrollOptions, signal?: AbortSignal): Promise<void>;
  pressKey?(key: string, reference?: string, signal?: AbortSignal): Promise<void>;
  wait?(options: BrowserWaitOptions, signal?: AbortSignal): Promise<string>;
  select?(reference: string, value: string, signal?: AbortSignal): Promise<string[]>;
  tabs?(options: BrowserTabsOptions, signal?: AbortSignal): Promise<readonly BrowserTabInfo[]>;
  screenshot(signal?: AbortSignal, options?: ScreenshotOptions): Promise<Buffer>;
  /** Best effort recovery of a navigation that never committed. */
  stopLoading(): Promise<void>;
}

export interface OpenedBrowser {
  readonly page: BrowserPage;
  /** Disconnect the client; leave the existing browser and profile alive. */
  close(): Promise<void>;
}

/** The connection lost its seat/profile authority; the next observation must reconnect. */
export class BrowserInvalidatedError extends Error {}

type Scope = { epoch: number; mode: 'agent' | 'draining' | 'human' };
const WAIT_MS = 10_000;
const NAVIGATION_MS = 15_000;
const MAX_SNAPSHOT_LINES = 500;
const MAX_SNAPSHOT_BYTES = 60_000;
const STALE = 'STALE_REFERENCE: read the page again and use a reference from that snapshot.';

/** 32 symbols, so each random byte maps onto one without bias. */
const NAMESPACE_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/**
 * A snapshot's reference namespace: `r`, how many snapshots this page has
 * taken, then four random symbols (`r1k7f2`, so a reference reads `r1k7f2_e12`).
 *
 * References only resolve against the latest snapshot of the page that took
 * it, so the namespace has two jobs. It must not repeat, which the count
 * guarantees. And a page must not be able to print a reference that resolves:
 * page text is untrusted, and a label that spells a live reference could aim a
 * copied click at another element — which the 20 random bits make a guess,
 * also for a reference left in a transcript from before a restart. The count
 * is per page, not per process, so it tells nobody how busy anyone else is.
 */
function snapshotNamespace(count: number): string {
  const tag = [...randomBytes(4)]
    .map((byte) => NAMESPACE_ALPHABET.charAt(byte % NAMESPACE_ALPHABET.length))
    .join('');
  return `r${count.toString(36)}${tag}`;
}

const REFERENCE_SHAPE = /^r[0-9a-z]+_(?:f\d+)*e\d+$/;

/**
 * The snapshot reference a `browser_read` selector names, if it names one.
 * Accepted bare or as the snapshot prints it (`[ref=r1k7f2_e12]`): the model
 * copies what it sees. Nothing a CSS selector can be has this shape — a custom
 * element name needs a hyphen — so it is never mistaken for one.
 */
export function selectorReference(selector: string): string | undefined {
  const trimmed = selector.trim();
  const inner = /^\[ref=([^\]\s]+)\]$/.exec(trimmed)?.[1] ?? trimmed;
  return REFERENCE_SHAPE.test(inner) ? inner : undefined;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'heading',
]);

function filterInteractiveLines(rawLines: readonly string[]): string[] {
  const indentOf = (line: string): number => {
    const match = /^(\s*)/.exec(line);
    return match?.[1]?.length ?? 0;
  };
  const roleOf = (line: string): string | undefined => {
    const match = /^\s*-\s+([a-z][a-z0-9-]*)(?:\s|$|:)/.exec(line);
    return match?.[1];
  };
  const kept = new Set<number>();
  const stack: Array<{ readonly index: number; readonly indent: number }> = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? '';
    const indent = indentOf(line);
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    const role = roleOf(line);
    if (role !== undefined && INTERACTIVE_ROLES.has(role)) {
      for (const ancestor of stack) kept.add(ancestor.index);
      kept.add(i);
    }
    stack.push({ index: i, indent });
  }
  return rawLines.filter((_, index) => kept.has(index));
}

function summarizePlaywrightError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine =
    raw
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '' && !line.startsWith('Call log:')) ?? '';
  if (firstLine === '') return '';
  return firstLine.length > 180 ? `${firstLine.slice(0, 179)}…` : firstLine;
}

/**
 * Rewrite only native reference annotations, never text that a page put inside
 * a quoted label or after a text/value delimiter. Page labels are untrusted.
 * Playwright continues to own the snapshot and reference selector grammar.
 */
export function namespaceSnapshot(
  snapshot: string,
  namespace: string,
  options?: { readonly startLine?: number; readonly interactiveOnly?: boolean },
): { text: string; references: Map<string, string> } {
  const references = new Map<string, string>();
  const rawLines = snapshot.split('\n');
  const allLines = options?.interactiveOnly === true ? filterInteractiveLines(rawLines) : rawLines;
  const startIdx = Math.max(0, (options?.startLine ?? 1) - 1);
  if (startIdx >= allLines.length) {
    return {
      text:
        allLines.length === 0
          ? ''
          : `… startLine ${String(startIdx + 1)} is past the end of the snapshot (${String(allLines.length)} lines).`,
      references,
    };
  }
  let bytes = 0;
  const lines: string[] = [];
  for (const line of allLines.slice(startIdx, startIdx + MAX_SNAPSHOT_LINES)) {
    if (bytes + Buffer.byteLength(line) > MAX_SNAPSHOT_BYTES) break;
    bytes += Buffer.byteLength(line);
    if (!/^\s*-\s+[a-z][a-z0-9-]*(?:\s|$)/.test(line)) {
      lines.push(line);
      continue;
    }
    let quoted = false;
    let escaped = false;
    let result = '';
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i] ?? '';
      if (escaped) escaped = false;
      else if (char === '\\' && quoted) escaped = true;
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === ':') {
        result += line.slice(i);
        break;
      } else if (!quoted && char === '[') {
        const match = /^\[ref=((?:f\d+)*e\d+)\]/.exec(line.slice(i));
        const native = match?.[1];
        if (match !== null && native !== undefined) {
          const reference = `${namespace}_${native}`;
          references.set(reference, native);
          result += `[ref=${reference}]`;
          i += match[0].length - 1;
          continue;
        }
      }
      result += char;
    }
    lines.push(result);
  }
  const shownEnd = startIdx + lines.length;
  if (shownEnd < allLines.length) {
    lines.push(
      `… snapshot truncated (showing lines ${String(startIdx + 1)}–${String(shownEnd)} of ${String(allLines.length)}; pass startLine: ${String(shownEnd + 1)} to read more)`,
    );
  }
  return { text: lines.join('\n'), references };
}

/** Native Playwright actions on one existing seat, scoped to one turn connection. */
export function playwrightBrowserPage(
  browser: Browser,
  context: BrowserContext,
  scope: () => Scope,
  _binding: { seatId: string; browserGeneration: number },
): BrowserPage {
  let selected = context.pages()[0];
  if (selected === undefined) throw new Error('The existing browser has no page.');
  let revision = 0;
  let snapshots = 0;
  let observedEpoch: number | undefined;
  let references = new Map<string, string>();
  let tail: Promise<unknown> = Promise.resolve();
  const invalidate = () => {
    revision += 1;
    references.clear();
    observedEpoch = undefined;
  };
  const watch = (page: Page) => {
    // Only top-level navigation invalidates the page's snapshot references;
    // background ad/analytics/OAuth iframes navigating must not wipe main-frame refs.
    page.on('framenavigated', (frame) => {
      if (
        frame === undefined ||
        typeof page.mainFrame !== 'function' ||
        frame === page.mainFrame()
      ) {
        invalidate();
      }
    });
    page.on('close', invalidate);
    page.on('popup', (popup) => {
      if (selected === page) {
        selected = popup;
        invalidate();
      }
    });
  };
  context.pages().forEach(watch);
  context.on('page', watch);
  browser.on('disconnected', invalidate);

  const current = (): Page => {
    if (!browser.isConnected())
      throw new Error('The seat browser disconnected; retry in a new turn.');
    if (selected?.isClosed() !== false) {
      selected = context.pages().find((page) => !page.isClosed());
      invalidate();
    }
    if (selected === undefined) throw new Error('The seat browser has no live page.');
    return selected;
  };
  const serial = <T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> => {
    const attempt = tail.then(() => {
      signal?.throwIfAborted();
      return operation();
    });
    tail = attempt.catch(() => undefined);
    return attempt;
  };
  const locator = (reference: string) => {
    const page = current();
    const state = scope();
    const native = references.get(reference);
    if (state.mode !== 'agent' || state.epoch !== observedEpoch || native === undefined) {
      invalidate();
      throw new Error(STALE);
    }
    return page.locator(`aria-ref=${native}`);
  };
  const options = (signal?: AbortSignal) => ({
    timeout: WAIT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  const stopLoading = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = async () => {
      const session = await context.newCDPSession(current());
      try {
        await session.send('Page.stopLoading');
      } finally {
        await session.detach().catch(() => undefined);
      }
    };
    try {
      // Bound attachment and detach too: the bridge is an untrusted peer.
      await Promise.race([
        stop(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Stop loading timed out')), 2_000);
          timer.unref();
        }),
      ]);
    } catch {
      // Disposal must still disconnect a browser which already disappeared.
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    navigate: (url, signal) =>
      serial(signal, async () => {
        const page = current();
        invalidate();
        try {
          await page.goto(url, {
            ...options(signal),
            timeout: NAVIGATION_MS,
            waitUntil: 'domcontentloaded',
          });
          return { url: page.url() };
        } catch (error) {
          await stopLoading();
          throw error;
        }
      }),
    read: (signal, readOptions) =>
      serial(signal, async () => {
        const page = current();
        const reference =
          readOptions?.selector === undefined ? undefined : selectorReference(readOptions.selector);
        const priorRef = reference === undefined ? undefined : references.get(reference);
        // A reference that is no longer live says so now, rather than being
        // tried as CSS and waiting out the timeout for a match that cannot come.
        if (reference !== undefined && priorRef === undefined) throw new Error(STALE);
        invalidate();
        const started = scope();
        const version = revision;
        const snapshotTarget =
          readOptions?.selector === undefined
            ? page
            : priorRef !== undefined
              ? page.locator(`aria-ref=${priorRef}`)
              : page.locator(readOptions.selector).first();
        const snapshot = await snapshotTarget.ariaSnapshot({ ...options(signal), mode: 'ai' });
        snapshots += 1;
        const namespace = snapshotNamespace(snapshots);
        const result = namespaceSnapshot(snapshot, namespace, {
          ...(readOptions?.startLine === undefined ? {} : { startLine: readOptions.startLine }),
          ...(readOptions?.interactiveOnly === undefined
            ? {}
            : { interactiveOnly: readOptions.interactiveOnly }),
        });
        const ended = scope();
        if (
          version === revision &&
          selected === page &&
          browser.isConnected() &&
          started.mode === 'agent' &&
          ended.mode === 'agent' &&
          started.epoch === ended.epoch
        ) {
          references = result.references;
          observedEpoch = started.epoch;
        }
        return `Page: ${page.url()}\n${result.text}`;
      }),
    click: (reference, signal) =>
      serial(signal, async () => {
        const actingPage = current();
        const target = locator(reference);
        try {
          await target.click(options(signal));
        } catch (error) {
          if (actingPage.isClosed()) {
            throw new Error(
              'ACTION_UNCERTAIN: the page closed during the click. Read the remaining page before acting again.',
              { cause: error },
            );
          }
          const detail = summarizePlaywrightError(error);
          throw new Error(
            detail === ''
              ? 'STALE_REFERENCE: element is missing, disabled or blocked; read again.'
              : `STALE_REFERENCE: ${detail}`,
            { cause: error },
          );
        }
      }),
    type: (reference, text, signal) =>
      serial(signal, async () => {
        const target = locator(reference);
        try {
          await target.fill(text, options(signal));
        } catch {
          // Native fill errors can quote the value. Never persist a credential
          // through a diagnostic, including the failure path.
          throw new Error(
            'Fill failed: reference is stale or the field is not editable/available; read again.',
          );
        }
      }),
    scroll: (scrollOptions, signal) =>
      serial(signal, async () => {
        const page = current();
        const stepPx = (scrollOptions.amount ?? 5) * 100;
        const deltaX =
          scrollOptions.direction === 'left'
            ? -stepPx
            : scrollOptions.direction === 'right'
              ? stepPx
              : 0;
        const deltaY =
          scrollOptions.direction === 'up'
            ? -stepPx
            : scrollOptions.direction === 'down'
              ? stepPx
              : 0;
        if (scrollOptions.reference !== undefined) {
          const target = locator(scrollOptions.reference);
          await target.hover(options(signal));
        }
        await page.mouse.wheel(deltaX, deltaY);
      }),
    pressKey: (key, reference, signal) =>
      serial(signal, async () => {
        if (reference !== undefined) {
          const target = locator(reference);
          await target.press(key, options(signal));
          return;
        }
        await current().keyboard.press(key);
      }),
    wait: (waitOptions, signal) =>
      serial(signal, async () => {
        const page = current();
        if (waitOptions.text !== undefined) {
          await page
            .getByText(waitOptions.text)
            .first()
            .waitFor({
              state: 'visible',
              timeout: Math.min(waitOptions.ms ?? WAIT_MS, 15_000),
            });
          return `text ${JSON.stringify(waitOptions.text)} appeared`;
        }
        if (waitOptions.selector !== undefined) {
          await page
            .locator(waitOptions.selector)
            .first()
            .waitFor({
              state: 'visible',
              timeout: Math.min(waitOptions.ms ?? WAIT_MS, 15_000),
            });
          return `selector ${JSON.stringify(waitOptions.selector)} appeared`;
        }
        const duration = Math.min(Math.max(waitOptions.ms ?? 1_000, 50), 15_000);
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, duration);
          timer.unref();
          signal?.addEventListener('abort', onAbort, { once: true });
        });
        return `waited ${String(duration)}ms`;
      }),
    select: (reference, value, signal) =>
      serial(signal, async () => {
        const target = locator(reference);
        try {
          const selectedValues = await target.selectOption(value, options(signal));
          if (selectedValues.length > 0) return selectedValues;
          return await target.selectOption({ label: value }, options(signal));
        } catch (error) {
          const detail = summarizePlaywrightError(error);
          throw new Error(
            detail === ''
              ? 'STALE_REFERENCE: option or select control unavailable; read again.'
              : `STALE_REFERENCE: ${detail}`,
            { cause: error },
          );
        }
      }),
    tabs: (tabOptions, signal) =>
      serial(signal, async () => {
        const livePages = () => context.pages().filter((page) => !page.isClosed());
        const snapshotTabs = async (): Promise<BrowserTabInfo[]> => {
          const pages = livePages();
          return Promise.all(
            pages.map(async (page, index) => ({
              index,
              active: page === selected,
              url: page.url(),
              title: await page.title().catch(() => ''),
            })),
          );
        };
        if (tabOptions.action === 'list') {
          return snapshotTabs();
        }
        const pages = livePages();
        const idx = tabOptions.index;
        if (idx === undefined || idx < 0 || idx >= pages.length) {
          throw new Error(
            `Tab index ${String(idx ?? -1)} out of range (${String(pages.length)} open tabs).`,
          );
        }
        const target = pages[idx]!;
        if (tabOptions.action === 'switch') {
          selected = target;
          invalidate();
          await target.bringToFront().catch(() => undefined);
          return snapshotTabs();
        }
        if (pages.length <= 1) {
          throw new Error('Cannot close the last open browser tab.');
        }
        await target.close();
        if (selected === target) {
          selected = livePages()[0];
          invalidate();
        }
        return snapshotTabs();
      }),
    screenshot: (signal, shotOptions) =>
      serial(signal, () => {
        const format = shotOptions?.format ?? 'png';
        return current().screenshot({
          ...options(signal),
          type: format,
          ...(format === 'jpeg' ? { quality: shotOptions?.quality ?? 80 } : {}),
        });
      }),
    stopLoading,
  };
}
