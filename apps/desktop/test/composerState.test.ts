import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { shouldSubmitOnEnter } from '../src/renderer/components/composer/autoGrow';
import { Composer } from '../src/renderer/components/composer/Composer';
import {
  applyComposerSeed,
  botSwitched,
  canSend,
  completed,
  consumeComposerSeed,
  draftChanged,
  seedToApply,
  send,
  stop,
  type ComposerSeed,
  type ComposerState,
} from '../src/renderer/components/composer/composerState';

/**
 * M1-FE-07 unit tests — the composer state machine and the IME-safe Enter
 * predicate. Pure functions, no React rendering required.
 */

describe('shouldSubmitOnEnter', () => {
  it('submits on plain Enter', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false })).toBe(true);
  });

  it('does NOT submit on Shift+Enter (newline)', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true })).toBe(false);
  });

  it('does NOT submit on other keys', () => {
    expect(shouldSubmitOnEnter({ key: 'a', shiftKey: false })).toBe(false);
  });

  it('does NOT submit while an IME composition is in flight (isComposing)', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
  });

  it('does NOT submit on Chromium keyCode 229 (IME confirm)', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, keyCode: 229 })).toBe(false);
  });

  it('submits a normal Enter that carries keyCode 229 leftovers? No — never', () => {
    // 229 means the event belongs to the IME; it must never submit.
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, keyCode: 229, isComposing: false }),
    ).toBe(false);
  });
});

describe('composer state machine', () => {
  const idleEmpty: ComposerState = { mode: 'idle', draft: '' };
  const idleText: ComposerState = { mode: 'idle', draft: 'hello' };
  const active: ComposerState = { mode: 'active', draft: '' };

  it('canSend only when idle with non-whitespace draft', () => {
    expect(canSend(idleText)).toBe(true);
    expect(canSend(idleEmpty)).toBe(false);
    expect(canSend({ mode: 'idle', draft: '   ' })).toBe(false);
    expect(canSend(active)).toBe(false);
  });

  it('send transitions idle→active, clears the draft, and consumes the text', () => {
    const next = send(idleText);
    expect(next).toEqual({ mode: 'active', draft: '' });
  });

  it('send is null when the draft is empty or mode is active', () => {
    expect(send(idleEmpty)).toBeNull();
    expect(send(active)).toBeNull();
  });

  it('stop returns to idle from active', () => {
    expect(stop(active)).toEqual({ mode: 'idle', draft: '' });
  });

  it('stop is a no-op when already idle', () => {
    expect(stop(idleText)).toBe(idleText);
  });

  it('completed mirrors stop for self-finished turns', () => {
    expect(completed(active)).toEqual({ mode: 'idle', draft: '' });
    expect(completed(idleText)).toBe(idleText);
  });

  it('draftChanged preserves mode', () => {
    expect(draftChanged(idleEmpty, 'abc')).toEqual({ mode: 'idle', draft: 'abc' });
    expect(draftChanged(active, 'x')).toEqual({ mode: 'active', draft: 'x' });
  });

  it('botSwitched syncs mode with the incoming bot generation state', () => {
    expect(botSwitched(idleEmpty, true)).toEqual({ mode: 'active', draft: '' });
    expect(botSwitched(active, false)).toEqual({ mode: 'idle', draft: '' });
    expect(botSwitched(idleText, false)).toBe(idleText);
    expect(botSwitched(active, true)).toBe(active);
  });

  it('full round trip: type → send → stop lands back in idle with empty draft', () => {
    let s = idleEmpty;
    s = draftChanged(s, 'draft the follow-up');
    expect(canSend(s)).toBe(true);
    s = send(s)!;
    expect(s.mode).toBe('active');
    s = stop(s);
    expect(s).toEqual({ mode: 'idle', draft: '' });
  });

  it('the composer restores its draft from the store on mount (D-259)', () => {
    const html = renderToStaticMarkup(
      createElement(Composer, {
        botId: 'clx1a2b3c4d5e6f7g8h9i0j1',
        botModelId: 'default',
        botName: 'Atlas',
        streaming: false,
        pending: [],
        initialDraft: 'Keep working on the summary',
        onSend: () => {},
        onStop: () => {},
        onFiles: () => {},
        onRemovePending: () => {},
        onRetryPending: () => {},
      }),
    );
    expect(html).toContain('Keep working on the summary');
  });
});

describe('composer seeds apply once, to their own bot', () => {
  const seed: ComposerSeed = {
    botId: 'bot-vera',
    text: 'I need to check the account first',
    nonce: 1,
    mode: 'append',
  };

  it('lands in the composer of the bot it was made for', () => {
    expect(seedToApply(seed, 'bot-vera', null)).toBe(seed);
  });

  it("never lands in another bot's composer", () => {
    expect(seedToApply(seed, 'bot-atlas', null)).toBeNull();
  });

  it('is not applied twice by the same composer', () => {
    expect(seedToApply(seed, 'bot-vera', seed.nonce)).toBeNull();
    expect(seedToApply({ ...seed, nonce: 2 }, 'bot-vera', seed.nonce)).not.toBeNull();
  });

  it('is dropped by the shell once applied, so a remounted composer cannot re-apply it', () => {
    expect(consumeComposerSeed(seed, seed.nonce)).toBeNull();
    // A newer request that arrived meanwhile survives an older report.
    const newer = { ...seed, nonce: 2 };
    expect(consumeComposerSeed(newer, seed.nonce)).toBe(newer);
  });

  it('switching away and back after clearing the box leaves it clear', () => {
    // Regression: the shell kept the seed, every remount re-applied it, and an
    // append seed stacked one more copy on each bot switch.
    let shell: ComposerSeed | null = seed;
    let applied: number | null = null;
    let draft: ComposerState = { mode: 'idle', draft: '' };
    const mount = (botId: string, restored: string) => {
      applied = null;
      draft = { mode: 'idle', draft: restored };
      const next = seedToApply(shell, botId, applied);
      if (next !== null) {
        draft = applyComposerSeed(draft, next);
        applied = next.nonce;
        shell = consumeComposerSeed(shell, next.nonce);
      }
      return draft.draft;
    };
    expect(mount('bot-vera', '')).toBe('I need to check the account first');
    draft = draftChanged(draft, '');
    expect(mount('bot-atlas', '')).toBe('');
    expect(mount('bot-vera', '')).toBe('');
  });
});
