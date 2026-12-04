/** The parts of a BrowserWindow that putting it in front of the person needs. */
export type RevealableWindow = {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};

/**
 * Put a window in front of the person, whatever state it was left in.
 *
 * Hidden counts as well as minimized: a window created with `show: false`
 * stays hidden until something shows it, and an app whose only window is
 * hidden answers a Dock click with nothing at all. Returns false when there is
 * no live window, so the caller can create one instead.
 */
export function revealWindow(win: RevealableWindow | undefined): boolean {
  if (win === undefined || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return true;
}

/** The parts of a new BrowserWindow that showing it on its first paint needs. */
export type FirstPaintWindow = {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  once(event: 'ready-to-show' | 'closed', listener: () => void): unknown;
};

/** Starts a timer and returns what cancels it. */
export type StartTimer = (onTimeout: () => void, ms: number) => () => void;

/** How long a new window waits for its first paint before it is shown anyway. */
export const FIRST_PAINT_GRACE_MS = 3000;

const realTimer: StartTimer = (onTimeout, ms) => {
  const handle = setTimeout(onTimeout, ms);
  return () => clearTimeout(handle);
};

/**
 * Show a window created with `show: false` once it has painted, or after a
 * grace period if that paint never comes.
 *
 * `ready-to-show` keeps a cold start from flashing an empty frame, but it is
 * Chromium's first paint, and macOS does not always let a hidden window paint:
 * a first launch that sat behind the "downloaded from the Internet" prompt was
 * seen to keep its only window hidden for good, with nothing on screen and no
 * error. Showing it late, over the window's own background colour, is better
 * than never showing it.
 */
export function showOnFirstPaint(win: FirstPaintWindow, startTimer: StartTimer = realTimer): void {
  let cancel: () => void = () => undefined;
  const show = (): void => {
    cancel();
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  };
  cancel = startTimer(show, FIRST_PAINT_GRACE_MS);
  win.once('ready-to-show', show);
  win.once('closed', () => cancel());
}
