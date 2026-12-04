import { describe, expect, it } from 'vitest';
import {
  FIRST_PAINT_GRACE_MS,
  revealWindow,
  showOnFirstPaint,
  type StartTimer,
} from '../src/windowReveal';

function fakeWindow(state: { destroyed?: boolean; minimized?: boolean; visible?: boolean } = {}) {
  const calls: string[] = [];
  const listeners = new Map<string, () => void>();
  let destroyed = state.destroyed ?? false;
  let minimized = state.minimized ?? false;
  let visible = state.visible ?? false;
  return {
    calls,
    emit: (event: string) => listeners.get(event)?.(),
    destroy: () => {
      destroyed = true;
    },
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isVisible: () => visible,
    restore: () => {
      calls.push('restore');
      minimized = false;
    },
    show: () => {
      calls.push('show');
      visible = true;
    },
    focus: () => {
      calls.push('focus');
    },
    once: (event: 'ready-to-show' | 'closed', listener: () => void) => {
      listeners.set(event, listener);
    },
  };
}

function manualTimer() {
  const timer = { pending: undefined as (() => void) | undefined, ms: 0, cancelled: false };
  const start: StartTimer = (onTimeout, ms) => {
    timer.pending = onTimeout;
    timer.ms = ms;
    return () => {
      timer.cancelled = true;
    };
  };
  return { timer, start, fire: () => timer.pending?.() };
}

describe('revealWindow — a Dock click or second launch always ends with a window in front', () => {
  it('shows a window that was created hidden and never shown', () => {
    const win = fakeWindow({ visible: false });
    expect(revealWindow(win)).toBe(true);
    expect(win.calls).toEqual(['show', 'focus']);
  });

  it('restores a minimized window before focusing it', () => {
    const win = fakeWindow({ minimized: true, visible: true });
    expect(revealWindow(win)).toBe(true);
    expect(win.calls).toEqual(['restore', 'focus']);
  });

  it('only focuses a window that is already on screen', () => {
    const win = fakeWindow({ visible: true });
    expect(revealWindow(win)).toBe(true);
    expect(win.calls).toEqual(['focus']);
  });

  it('reports that there is nothing to reveal, so the caller creates a window', () => {
    expect(revealWindow(undefined)).toBe(false);
    const gone = fakeWindow({ destroyed: true });
    expect(revealWindow(gone)).toBe(false);
    expect(gone.calls).toEqual([]);
  });
});

describe('showOnFirstPaint — a new window is shown even when its first paint never arrives', () => {
  it('shows the window on its first paint and stops the fallback', () => {
    const win = fakeWindow();
    const { timer, start } = manualTimer();
    showOnFirstPaint(win, start);
    expect(win.calls).toEqual([]);
    win.emit('ready-to-show');
    expect(win.calls).toEqual(['show']);
    expect(timer.cancelled).toBe(true);
  });

  it('shows the window after the grace period when no paint comes', () => {
    const win = fakeWindow();
    const { timer, start, fire } = manualTimer();
    showOnFirstPaint(win, start);
    expect(timer.ms).toBe(FIRST_PAINT_GRACE_MS);
    fire();
    expect(win.calls).toEqual(['show']);
  });

  it('does not show it twice when the paint arrives after the fallback', () => {
    const win = fakeWindow();
    const { start, fire } = manualTimer();
    showOnFirstPaint(win, start);
    fire();
    win.emit('ready-to-show');
    expect(win.calls).toEqual(['show']);
  });

  it('leaves a window closed before it painted alone', () => {
    const win = fakeWindow();
    const { timer, start } = manualTimer();
    showOnFirstPaint(win, start);
    win.emit('closed');
    expect(timer.cancelled).toBe(true);
    win.destroy();
    timer.pending?.();
    expect(win.calls).toEqual([]);
  });
});
