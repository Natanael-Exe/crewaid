import type { Browser, BrowserContext, FrameLocator, Page } from 'playwright-core';

export const PAGE_DEFAULT_TIMEOUT_MS = 10_000;
export const PAGE_MAX_TIMEOUT_MS = 60_000;

/**
 * How long each rung after the first may take in `clickAny`.
 *
 * The first candidate gets the caller's whole wait, because the page may
 * still be rendering the element. By the time the ladder moves on, the page
 * has had that whole wait to settle, so a later candidate that is not there
 * now is not coming — and four rungs at ten seconds each would turn a drifted
 * selector into a forty-second stall per click.
 */
export const LADDER_CANDIDATE_TIMEOUT_MS = 2_000;

/** More rungs than the recorder ranks (four) is a script guessing. */
const MAX_LADDER_CANDIDATES = 8;

export interface PageActionOptions {
  readonly timeout?: number;
}

export interface WaitForSelectorOptions extends PageActionOptions {
  readonly visible?: boolean;
}

export interface ClickAnyOptions extends PageActionOptions {
  /**
   * The recorded desktop position, clicked when no selector resolves. Screen
   * pixels, the same ones `ctx.click(x, y)` takes — the recording measured
   * them on this seat's display.
   */
  readonly fallbackCoords?: readonly [number, number];
}

/** Which rung of the ladder clicked. */
export type ClickAnyResult =
  | { readonly via: 'selector'; readonly index: number; readonly selector: string }
  | { readonly via: 'coordinates'; readonly x: number; readonly y: number };

export interface ScrollOptions extends PageActionOptions {
  /** Scroll this element into view; otherwise wheel the page by the deltas. */
  readonly selector?: string;
  readonly deltaX?: number;
  readonly deltaY?: number;
}

export interface GotoOptions extends PageActionOptions {
  readonly waitUntil?: LoadState;
}

export interface BrowserTab {
  readonly index: number;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export type LoadState = 'load' | 'domcontentloaded';

export interface BrowserScope {
  click(selector: string, options?: PageActionOptions): Promise<void>;
  /**
   * Click the first selector that resolves, in order — the ladder a compiled
   * skill builds from the recording's ranked candidates. Each rung is a strict
   * native locator: an ambiguous selector is a miss, never a first match.
   * `fallbackCoords` is the explicit last rung.
   */
  clickAny(selectors: readonly string[], options?: ClickAnyOptions): Promise<ClickAnyResult>;
  fill(selector: string, text: string, options?: PageActionOptions): Promise<void>;
  press(selector: string, key: string, options?: PageActionOptions): Promise<void>;
  hover(selector: string, options?: PageActionOptions): Promise<void>;
  selectOption(
    selector: string,
    values: string | readonly string[],
    options?: PageActionOptions,
  ): Promise<string[]>;
  textContent(selector: string, options?: PageActionOptions): Promise<string | null>;
  waitForSelector(selector: string, options?: WaitForSelectorOptions): Promise<void>;
  frameLocator(selector: string): BrowserScope;
}

export interface BrowserPage extends BrowserScope {
  waitForLoadState(state?: LoadState, options?: PageActionOptions): Promise<void>;
  /** Navigate the active tab. http(s) only: a skill drives web pages, not files or browser internals. */
  goto(url: string, options?: GotoOptions): Promise<void>;
  /** The active tab's URL. */
  url(): Promise<string>;
  scroll(options: ScrollOptions): Promise<void>;
  /** The seat browser's open tabs, in order. */
  tabs(): Promise<BrowserTab[]>;
  /** Make a tab the one every later call acts on, and bring it to the front of the seat. */
  selectTab(target: number | { readonly urlIncludes: string }): Promise<void>;
  /** Disconnect this runner, preserving the seat's Chrome and profile. */
  close(): Promise<void>;
}

/** What a page needs from outside the browser. */
export interface BrowserPageOptions {
  /** A real desktop click at screen pixels: `clickAny`'s last rung. */
  readonly desktopClick?: (x: number, y: number) => Promise<void>;
  /** The run's log, for the drift a ladder absorbed. */
  readonly log?: (message: string) => void;
}

export type ConnectBrowser = (signal: AbortSignal) => Promise<Browser>;

function selectorOf(selector: string): string {
  if (typeof selector !== 'string' || selector.trim() === '')
    throw new Error('A browser selector must be a non-empty string.');
  return selector;
}

function timeoutOf(options: PageActionOptions): number {
  const timeout = options.timeout ?? PAGE_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > PAGE_MAX_TIMEOUT_MS)
    throw new Error('Browser timeout must be positive and at most 60000 milliseconds.');
  return timeout;
}

function ladderOf(selectors: readonly string[]): readonly string[] {
  if (!Array.isArray(selectors) || selectors.length === 0)
    throw new Error('clickAny needs at least one selector.');
  if (selectors.length > MAX_LADDER_CANDIDATES)
    throw new Error(`clickAny takes at most ${MAX_LADDER_CANDIDATES} selectors.`);
  return selectors.map(selectorOf);
}

function coordinatesOf(
  value: readonly [number, number] | undefined,
): readonly [number, number] | undefined {
  if (value === undefined) return undefined;
  const [x, y] = value;
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0
  )
    throw new Error('clickAny fallbackCoords must be two finite, non-negative screen coordinates.');
  return [Math.round(x), Math.round(y)];
}

function keyOf(key: string): string {
  if (typeof key !== 'string' || key.trim() === '' || key.length > 64)
    throw new Error('A key to press must be a non-empty string, e.g. "Enter" or "Control+A".');
  return key;
}

function deltaOf(value: number | undefined): number {
  const delta = value ?? 0;
  if (!Number.isFinite(delta) || Math.abs(delta) > 100_000)
    throw new Error('A scroll delta must be a finite number of pixels.');
  return delta;
}

/**
 * The URL a skill may open, or a refusal.
 *
 * A skill drives web pages. `file:`, `chrome:`, `javascript:` and the like
 * are the seat's filesystem and browser internals, which no recorded task
 * needs and a model-written script must not be able to reach by name.
 */
function webUrlOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('goto needs an absolute http(s) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`goto only opens http(s) URLs, not ${parsed.protocol}`);
  return parsed.href;
}

/** A locator failure, as one bounded line for the ladder's report. */
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split('\n', 1)[0] ?? message;
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** A thin lifecycle adapter; Playwright owns resolution, strictness and waits. */
export function createBrowserPage(
  connect: ConnectBrowser,
  hooks: BrowserPageOptions = {},
): BrowserPage {
  const lifetime = new AbortController();
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let selected: Page | undefined;
  let connecting: Promise<Browser> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let closing: Promise<void> | undefined;

  const watch = (page: Page) => {
    page.on('popup', (popup) => {
      if (selected === page) selected = popup;
    });
  };
  const connected = async (): Promise<void> => {
    lifetime.signal.throwIfAborted();
    if (browser !== undefined) return;
    connecting ??= connect(lifetime.signal);
    const pending = connecting;
    try {
      const opened = await pending;
      if (lifetime.signal.aborted) {
        await opened.close().catch(() => undefined);
        lifetime.signal.throwIfAborted();
      }
      const existing = opened.contexts()[0];
      const page = existing?.pages().find((candidate) => !candidate.isClosed());
      if (existing === undefined || page === undefined) {
        await opened.close().catch(() => undefined);
        throw new Error('The authorized seat browser has no existing page.');
      }
      browser = opened;
      context = existing;
      selected = page;
      existing.pages().forEach(watch);
      existing.on('page', watch);
    } finally {
      if (connecting === pending) connecting = undefined;
    }
  };
  const current = (): Page => {
    lifetime.signal.throwIfAborted();
    if (!browser?.isConnected()) throw new Error('The seat browser disconnected.');
    if (selected?.isClosed() !== false)
      selected = context?.pages().find((candidate) => !candidate.isClosed());
    if (selected === undefined) throw new Error('The seat browser has no live page.');
    return selected;
  };
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const attempt = tail.then(async () => {
      await connected();
      lifetime.signal.throwIfAborted();
      return operation();
    });
    tail = attempt.catch(() => undefined);
    return attempt;
  };
  const actionOptions = (options: PageActionOptions) => ({
    timeout: timeoutOf(options),
    signal: lifetime.signal,
  });
  const scope = (frames: readonly string[]): BrowserScope => {
    const root = (page = current()): Page | FrameLocator => {
      let target: Page | FrameLocator = page;
      for (const selector of frames) target = target.frameLocator(selector);
      return target;
    };
    return {
      async click(selector, options = {}) {
        const target = selectorOf(selector);
        const nativeOptions = actionOptions(options);
        await serial(() => root().locator(target).click(nativeOptions));
      },
      async clickAny(selectors, options = {}) {
        const ladder = ladderOf(selectors);
        const fallback = coordinatesOf(options.fallbackCoords);
        const first = timeoutOf(options);
        // Keep every rung on the same tab, including the desktop fallback.
        return serial<ClickAnyResult>(async () => {
          const page = current();
          const location = root(page);
          const misses: string[] = [];
          for (const [index, target] of ladder.entries()) {
            const timeout = index === 0 ? first : Math.min(first, LADDER_CANDIDATE_TIMEOUT_MS);
            try {
              // A navigation timeout after dispatch must never cause a second click.
              await location
                .locator(target)
                .click({ timeout, signal: lifetime.signal, noWaitAfter: true });
            } catch (error) {
              if (lifetime.signal.aborted || page.isClosed() || !browser?.isConnected())
                throw error;
              misses.push(`${index + 1}) ${target} — ${reasonOf(error)}`);
              continue;
            }
            if (index > 0)
              hooks.log?.(
                `clickAny: ${misses.join('; ')}; clicked candidate ${index + 1} ${JSON.stringify(target)}`,
              );
            return { via: 'selector', index, selector: target };
          }
          if (fallback !== undefined) {
            lifetime.signal.throwIfAborted();
            if (hooks.desktopClick === undefined)
              throw new Error('clickAny has fallbackCoords but no desktop to click them on.');
            await page.bringToFront();
            lifetime.signal.throwIfAborted();
            const [x, y] = fallback;
            await hooks.desktopClick(x, y);
            hooks.log?.(
              `clickAny: no selector resolved (${misses.join('; ')}); clicked the recorded position ${x},${y}`,
            );
            return { via: 'coordinates', x, y };
          }
          throw new Error(
            `clickAny: none of ${ladder.length} selectors could be clicked: ${misses.join('; ')}`,
          );
        });
      },
      async press(selector, key, options = {}) {
        const target = selectorOf(selector);
        const pressed = keyOf(key);
        const nativeOptions = actionOptions(options);
        await serial(() => root().locator(target).press(pressed, nativeOptions));
      },
      async hover(selector, options = {}) {
        const target = selectorOf(selector);
        const nativeOptions = actionOptions(options);
        await serial(() => root().locator(target).hover(nativeOptions));
      },
      async selectOption(selector, values, options = {}) {
        const target = selectorOf(selector);
        const wanted = typeof values === 'string' ? [values] : [...values];
        if (wanted.length === 0 || wanted.some((value) => typeof value !== 'string'))
          throw new Error('selectOption needs one or more option values as strings.');
        const nativeOptions = actionOptions(options);
        return serial(() => root().locator(target).selectOption(wanted, nativeOptions));
      },
      async textContent(selector, options = {}) {
        const target = selectorOf(selector);
        const nativeOptions = actionOptions(options);
        return serial(() => root().locator(target).textContent(nativeOptions));
      },
      async fill(selector, text, options = {}) {
        const target = selectorOf(selector);
        if (typeof text !== 'string') throw new Error('Browser fill needs string text.');
        const nativeOptions = actionOptions(options);
        try {
          await serial(() => root().locator(target).fill(text, nativeOptions));
        } catch {
          // Native diagnostics can include the supplied credential value.
          throw new Error('Browser fill failed: target unavailable, not editable, or cancelled.');
        }
      },
      async waitForSelector(selector, options = {}) {
        const target = selectorOf(selector);
        const nativeOptions = actionOptions(options);
        await serial(() =>
          root()
            .locator(target)
            .waitFor({
              ...nativeOptions,
              state: options.visible === true ? 'visible' : 'attached',
            }),
        );
      },
      frameLocator(selector) {
        return scope([...frames, selectorOf(selector)]);
      },
    };
  };
  const stopLoading = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          if (!context || !selected || selected.isClosed()) return;
          const session = await context.newCDPSession(selected);
          try {
            await session.send('Page.stopLoading');
          } finally {
            await session.detach().catch(() => undefined);
          }
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Stop loading timed out.')), 2_000);
          timer.unref();
        }),
      ]);
    } catch {
      // Cleanup still disconnects when Chrome or its relay disappeared.
    } finally {
      clearTimeout(timer);
    }
  };
  const livePages = (): Page[] => (context?.pages() ?? []).filter((page) => !page.isClosed());
  return {
    ...scope([]),
    async waitForLoadState(state = 'load', options = {}) {
      if (state !== 'load' && state !== 'domcontentloaded')
        throw new Error('Unsupported browser load state.');
      const nativeOptions = actionOptions(options);
      await serial(() => current().waitForLoadState(state, nativeOptions));
    },
    async goto(url, options = {}) {
      const target = webUrlOf(url);
      const waitUntil = options.waitUntil ?? 'load';
      if (waitUntil !== 'load' && waitUntil !== 'domcontentloaded')
        throw new Error('Unsupported browser load state.');
      const timeout = timeoutOf(options);
      await serial(() => current().goto(target, { waitUntil, timeout }));
    },
    url() {
      return serial(() => Promise.resolve(current().url()));
    },
    async scroll(options) {
      const nativeOptions = actionOptions(options);
      if (options.selector !== undefined) {
        const target = selectorOf(options.selector);
        await serial(() => current().locator(target).scrollIntoViewIfNeeded(nativeOptions));
        return;
      }
      const deltaX = deltaOf(options.deltaX);
      const deltaY = deltaOf(options.deltaY);
      await serial(() => current().mouse.wheel(deltaX, deltaY));
    },
    tabs() {
      return serial(async () => {
        const active = current();
        return Promise.all(
          livePages().map(async (page, index) => ({
            index,
            url: page.url(),
            title: await page.title(),
            active: page === active,
          })),
        );
      });
    },
    async selectTab(target) {
      await serial(async () => {
        const pages = livePages();
        const chosen =
          typeof target === 'number'
            ? pages[target]
            : pages.find((page) => page.url().includes(target.urlIncludes));
        if (chosen === undefined)
          throw new Error(
            typeof target === 'number'
              ? `There is no tab ${target}; tabs() lists the open ones.`
              : `There is no tab whose URL includes ${JSON.stringify(target.urlIncludes)}.`,
          );
        // To the front, so the seat's display shows the tab the skill acts
        // on — a coordinate fallback clicks what is on screen.
        await chosen.bringToFront();
        selected = chosen;
      });
    },
    close() {
      lifetime.abort(new Error('The skill browser session was closed.'));
      closing ??= (async () => {
        if (browser === undefined) return;
        await stopLoading();
        await browser.close();
      })();
      return closing;
    },
  };
}

export function createUnavailablePage(): BrowserPage {
  const unavailable = (): Promise<never> =>
    Promise.reject(new Error('No authorized browser is available for this skill.'));
  return {
    click: unavailable,
    clickAny: unavailable,
    fill: unavailable,
    press: unavailable,
    hover: unavailable,
    selectOption: unavailable,
    textContent: unavailable,
    waitForSelector: unavailable,
    frameLocator: createUnavailablePage,
    waitForLoadState: unavailable,
    goto: unavailable,
    url: unavailable,
    scroll: unavailable,
    tabs: unavailable,
    selectTab: unavailable,
    close: () => Promise.resolve(),
  };
}
