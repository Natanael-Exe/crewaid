import { EventEmitter } from 'node:events';
import type { Browser } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserPage, LADDER_CANDIDATE_TIMEOUT_MS } from './browser.js';

/**
 * PR 3.2 — Skills v2 (D-252): the page a compiled skill drives.
 *
 * `clickAny` is the selector ladder the compiler builds from a recording's
 * ranked candidates: each candidate is still a strict native locator (no
 * first-match), a failed candidate hands over to the next, and the recorded
 * desktop position is the explicit, reviewed last rung. The rest are the
 * primitives a browser skill could not express before.
 */

type Behaviour = 'ok' | 'missing' | 'ambiguous';

function fixture(behaviour: Record<string, Behaviour> = {}) {
  const calls: { page: string; selector: string; action: string; options?: unknown }[] = [];
  const page = (name: string, url: string) => {
    const target = Object.assign(new EventEmitter(), {
      closed: false,
      currentUrl: url,
      isClosed: () => target.closed,
      url: () => target.currentUrl,
      title: vi.fn(() => Promise.resolve(`${name} title`)),
      bringToFront: vi.fn(() => Promise.resolve()),
      goto: vi.fn((next: string) => {
        target.currentUrl = next;
        return Promise.resolve(null);
      }),
      waitForLoadState: vi.fn(() => Promise.resolve()),
      mouse: { wheel: vi.fn(() => Promise.resolve()) },
      frameLocator: () => {
        throw new Error('frames are not used here');
      },
      locator: (selector: string) => {
        const act = (action: string, options?: unknown): Promise<void> => {
          calls.push({ page: name, selector, action, options });
          const state = behaviour[selector] ?? 'ok';
          if (state === 'missing')
            return Promise.reject(new Error(`Timeout exceeded waiting for locator('${selector}')`));
          if (state === 'ambiguous')
            return Promise.reject(
              new Error(`strict mode violation: locator('${selector}') resolved to 2 elements`),
            );
          return Promise.resolve();
        };
        return {
          click: (options: unknown) => act('click', options),
          hover: (options: unknown) => act('hover', options),
          press: (key: string, options: unknown) => act(`press:${key}`, options),
          selectOption: async (values: string[], options: unknown) => {
            await act(`select:${JSON.stringify(values)}`, options);
            return values;
          },
          textContent: async (options: unknown) => {
            await act('textContent', options);
            return `${selector} text`;
          },
          scrollIntoViewIfNeeded: (options: unknown) => act('scrollIntoView', options),
          fill: (_value: string, options: unknown) => act('fill', options),
          waitFor: (options: unknown) => act('wait', options),
        };
      },
    });
    return target;
  };
  const first = page('first', 'https://shop.example/cart');
  const second = page('second', 'https://docs.example/help');
  const pages = [first, second];
  const context = Object.assign(new EventEmitter(), {
    pages: () => pages,
    newCDPSession: vi.fn(() =>
      Promise.resolve({ send: vi.fn(), detach: vi.fn(() => Promise.resolve()) }),
    ),
  });
  const browser = {
    contexts: () => [context],
    isConnected: () => true,
    close: vi.fn(() => Promise.resolve()),
  } as unknown as Browser;
  return { browser, calls, first, second };
}

function open(f: ReturnType<typeof fixture>) {
  const desktopClick = vi.fn(() => Promise.resolve());
  const log = vi.fn();
  const page = createBrowserPage(() => Promise.resolve(f.browser), { desktopClick, log });
  return { page, desktopClick, log };
}

describe('clickAny — the selector ladder', () => {
  it('clicks the first candidate when it resolves', async () => {
    const f = fixture();
    const { page, desktopClick } = open(f);

    await expect(page.clickAny(['[data-testid="buy"]', '#buy'])).resolves.toEqual({
      via: 'selector',
      index: 0,
      selector: '[data-testid="buy"]',
    });
    expect(f.calls.map((call) => call.selector)).toEqual(['[data-testid="buy"]']);
    expect(desktopClick).not.toHaveBeenCalled();
  });

  it('falls through selector 1 → selector 2, and logs the drift', async () => {
    const f = fixture({ '[data-testid="buy"]': 'missing' });
    const { page, log } = open(f);

    await expect(page.clickAny(['[data-testid="buy"]', '#buy', 'button.buy'])).resolves.toEqual({
      via: 'selector',
      index: 1,
      selector: '#buy',
    });
    expect(f.calls.map((call) => call.selector)).toEqual(['[data-testid="buy"]', '#buy']);
    // The first rung keeps the full wait (the page may still be rendering);
    // the next ones get the short ladder wait.
    expect(f.calls[0]?.options).toMatchObject({ timeout: 10_000 });
    expect(f.calls[1]?.options).toMatchObject({ timeout: LADDER_CANDIDATE_TIMEOUT_MS });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/candidate 2.*#buy/));
  });

  it('treats an ambiguous candidate as a miss, never as a first match', async () => {
    const f = fixture({ button: 'ambiguous' });
    const { page } = open(f);

    await expect(page.clickAny(['button', '#only'])).resolves.toMatchObject({ index: 1 });
  });

  it('falls through selector 1 → selector 2 → the recorded coordinates', async () => {
    const f = fixture({ '#a': 'missing', '#b': 'missing' });
    const { page, desktopClick, log } = open(f);

    await expect(page.clickAny(['#a', '#b'], { fallbackCoords: [640, 320] })).resolves.toEqual({
      via: 'coordinates',
      x: 640,
      y: 320,
    });
    expect(f.calls.map((call) => call.selector)).toEqual(['#a', '#b']);
    expect(desktopClick).toHaveBeenCalledWith(640, 320);
    expect(f.first.bringToFront).toHaveBeenCalledBefore(desktopClick);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/recorded position 640,320/));
  });

  it('fails with every candidate’s reason when nothing matches and no fallback is given', async () => {
    const f = fixture({ '#a': 'missing', '#b': 'ambiguous' });
    const { page } = open(f);

    await expect(page.clickAny(['#a', '#b'])).rejects.toThrow(
      /none of 2 selectors.*#a.*Timeout.*#b.*strict mode/s,
    );
  });

  it('never ladders past a closed session', async () => {
    const f = fixture({ '#a': 'missing' });
    const { page, desktopClick } = open(f);
    const attempt = page.clickAny(['#a', '#b'], { fallbackCoords: [1, 2] });
    await page.close();

    await expect(attempt).rejects.toThrow();
    expect(desktopClick).not.toHaveBeenCalled();
  });

  it('finishes all candidates on the original tab before switching tabs', async () => {
    const f = fixture({ '#missing': 'missing' });
    const { page } = open(f);
    await Promise.all([page.clickAny(['#missing', '#backup']), page.selectTab(1)]);

    expect(f.calls.map(({ page, selector }) => [page, selector])).toEqual([
      ['first', '#missing'],
      ['first', '#backup'],
    ]);
    await expect(page.url()).resolves.toBe('https://docs.example/help');
  });

  it('refuses an empty ladder and non-finite coordinates', async () => {
    const { page } = open(fixture());
    await expect(page.clickAny([])).rejects.toThrow(/at least one selector/);
    await expect(page.clickAny(['#a'], { fallbackCoords: [Number.NaN, 1] })).rejects.toThrow(
      /fallbackCoords/,
    );
  });
});

describe('the primitives a browser skill needed', () => {
  it('navigates http(s) only, and reports where it is', async () => {
    const f = fixture();
    const { page } = open(f);

    await page.goto('https://shop.example/checkout', { waitUntil: 'domcontentloaded' });
    expect(f.first.goto).toHaveBeenCalledWith(
      'https://shop.example/checkout',
      expect.objectContaining({ waitUntil: 'domcontentloaded', timeout: 10_000 }),
    );
    await expect(page.url()).resolves.toBe('https://shop.example/checkout');
    await expect(page.goto('file:///etc/passwd')).rejects.toThrow(/http/);
    await expect(page.goto('javascript:alert(1)')).rejects.toThrow(/http/);
  });

  it('presses, hovers, selects, reads text and scrolls through strict locators', async () => {
    const f = fixture();
    const { page } = open(f);

    await page.press('#q', 'Enter');
    await page.hover('#menu');
    await expect(page.selectOption('#size', ['M'])).resolves.toEqual(['M']);
    await expect(page.textContent('h1')).resolves.toBe('h1 text');
    await page.scroll({ selector: '#footer' });
    await page.scroll({ deltaY: 600 });

    expect(f.calls.map((call) => [call.action, call.selector])).toEqual([
      ['press:Enter', '#q'],
      ['hover', '#menu'],
      ['select:["M"]', '#size'],
      ['textContent', 'h1'],
      ['scrollIntoView', '#footer'],
    ]);
    expect(f.first.mouse.wheel).toHaveBeenCalledWith(0, 600);
  });

  it('lists the open tabs and makes one active, bringing it to the front', async () => {
    const f = fixture();
    const { page } = open(f);

    await expect(page.tabs()).resolves.toEqual([
      { index: 0, url: 'https://shop.example/cart', title: 'first title', active: true },
      { index: 1, url: 'https://docs.example/help', title: 'second title', active: false },
    ]);
    await page.selectTab({ urlIncludes: 'docs.example' });
    expect(f.second.bringToFront).toHaveBeenCalled();
    await page.click('#search');
    expect(f.calls.at(-1)).toMatchObject({ page: 'second', selector: '#search' });

    await page.selectTab(0);
    await expect(page.url()).resolves.toBe('https://shop.example/cart');
    await expect(page.selectTab(7)).rejects.toThrow(/no tab 7/);
  });
});
