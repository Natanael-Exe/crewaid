// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DateField } from '../src/renderer/work/Fields';

/** A browser reports a date input's value after every typed segment, not once at the end. */

let container: HTMLDivElement;
let root: Root;
const onSave = vi.fn();

const show = (value: string | null) =>
  act(async () => root.render(<DateField label="Due" value={value} onSave={onSave} />));
const input = () => container.querySelector('input')!;
const report = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
const key = (name: string) =>
  act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  });
const leave = () =>
  act(async () => {
    input().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onSave.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('DateField', () => {
  it('saves a typed date once, when the field is left', async () => {
    await show('2026-12-24');
    for (const partial of ['2026-03-24', '2026-03-15', '0002-03-15', '2027-03-15']) {
      await key(partial.at(-1)!);
      await report(partial);
      expect(input().value).toBe(partial);
    }
    expect(onSave).not.toHaveBeenCalled();
    await leave();
    expect(onSave).toHaveBeenCalledExactlyOnceWith('2027-03-15');
  });

  it('saves a date picked from the calendar at once', async () => {
    await show(null);
    await report('2027-03-15');
    expect(onSave).toHaveBeenCalledExactlyOnceWith('2027-03-15');
    await leave();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('clears the date when the field is left empty', async () => {
    await show('2026-12-24');
    await key('Backspace');
    await report('');
    await leave();
    expect(onSave).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('puts the saved date back on Escape, or when only part of one was typed', async () => {
    await show('2026-12-24');
    await key('3');
    await report('2026-03-24');
    await key('Escape');
    expect(input().value).toBe('2026-12-24');

    await key('0');
    await report('');
    Object.defineProperty(input(), 'validity', { value: { badInput: true } });
    await leave();
    expect(input().value).toBe('2026-12-24');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('follows a date changed elsewhere', async () => {
    await show('2026-12-24');
    await show('2027-01-02');
    expect(input().value).toBe('2027-01-02');
  });
});
