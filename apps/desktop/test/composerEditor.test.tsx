// @vitest-environment happy-dom
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, createRef, StrictMode, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ComposerEditor,
  type ComposerEditorHandle,
} from '../src/renderer/components/composer/editor/ComposerEditor';

/** The box itself: who owns the text, and which keys, pastes and drops reach whom. */

const swallow = (event: Event) => event.stopImmediatePropagation();

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Browsers report a moved selection later; this DOM does it in the middle of
  // the edit that moved it, which no editor expects.
  document.addEventListener('selectionchange', swallow, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.removeEventListener('selectionchange', swallow, true);
});

type Props = ComponentProps<typeof ComposerEditor>;

async function mount(props: Partial<Props> = {}, strict = false) {
  const ref = createRef<ComposerEditorHandle>();
  const onChange = vi.fn();
  const element = (
    <ComposerEditor
      ref={ref}
      initialText=""
      label="Message Quill"
      placeholder="Message Quill"
      onChange={onChange}
      onCaret={() => {}}
      onKeyDown={() => false}
      onPaste={() => false}
      {...props}
    />
  );
  await act(async () => root.render(strict ? <StrictMode>{element}</StrictMode> : element));
  const box = container.querySelector<HTMLElement>('[role="textbox"]');
  const view = box === null ? null : EditorView.findFromDOM(box);
  if (ref.current === null || box === null || view === null) throw new Error('no editor');
  return { handle: ref.current, box, view, onChange };
}

const type = (view: EditorView, text: string) =>
  view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' });

function key(box: HTMLElement, name: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: name,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  box.dispatchEvent(event);
  return event;
}

function transfer(type: 'paste' | 'drop', data: Record<string, string>, files: File[] = []) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const dataTransfer = {
    types: files.length > 0 ? ['Files'] : Object.keys(data),
    files,
    items: [],
    getData: (format: string) => data[format === 'Text' ? 'text/plain' : format] ?? '',
  };
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', {
    value: dataTransfer,
  });
  return event;
}

describe('the message box', () => {
  it('is a labelled, spellchecked text box holding the restored draft', async () => {
    const { handle, box } = await mount({ initialText: '**hi**' });
    expect(handle.text).toBe('**hi**');
    expect(handle.selection).toEqual({ from: 6, to: 6 });
    expect(box.getAttribute('aria-label')).toBe('Message Quill');
    expect(box.getAttribute('aria-multiline')).toBe('true');
    expect(box.getAttribute('spellcheck')).toBe('true');
  });

  it('shows the placeholder only while it is empty', async () => {
    const { handle, view } = await mount();
    const shown = () => container.querySelector('[data-composer-placeholder]')?.textContent;
    expect(shown()).toBe('Message Quill');
    await act(async () => type(view, 'a'));
    expect(shown()).toBeUndefined();
    await act(async () => handle.reset(''));
    expect(shown()).toBe('Message Quill');
  });

  it('tells assistive technology which palette row is active', async () => {
    const { box } = await mount({ controls: 'list', activeDescendant: 'row-2' });
    expect(box.getAttribute('aria-controls')).toBe('list');
    expect(box.getAttribute('aria-activedescendant')).toBe('row-2');
  });

  it('keeps every keystroke when React has not caught up', async () => {
    const { handle, view, onChange } = await mount();
    await act(async () => {
      type(view, 'a');
      type(view, 'b');
    });
    expect(handle.text).toBe('ab');
    expect(onChange.mock.calls).toEqual([
      ['a', 1],
      ['ab', 2],
    ]);
  });

  it('keeps the draft when React mounts it twice in development', async () => {
    const { handle, view } = await mount({ initialText: 'draft' }, true);
    await act(async () => type(view, '!'));
    expect(handle.text).toBe('draft!');
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(1);
  });

  it('undoes an inserted mention, but never brings back a sent message', async () => {
    const { handle, view, onChange } = await mount();
    await act(async () => type(view, 'ask @qu'));
    await act(async () => handle.edit({ draft: 'ask @Quill ', caret: 11 }));
    expect([handle.text, handle.selection.from]).toEqual(['ask @Quill ', 11]);
    await act(async () => void undo(view));
    expect(handle.text).toBe('ask @qu');

    await act(async () => handle.reset(''));
    expect(onChange).toHaveBeenLastCalledWith('', 0);
    await act(async () => void undo(view));
    expect(handle.text).toBe('');
  });

  it('types what was typed: nothing is closed or completed', async () => {
    const { handle, view } = await mount();
    await act(async () => {
      for (const character of 'a <b> (x) "y" `z') {
        const { from, to } = view.state.selection.main;
        const insert = () => view.state.replaceSelection(character);
        const taken = view.state
          .facet(EditorView.inputHandler)
          .some((handler) => handler(view, from, to, character, insert as never));
        if (!taken) view.dispatch(insert());
      }
    });
    expect(handle.text).toBe('a <b> (x) "y" `z');
  });
});

describe('keys in the message box', () => {
  it('lets the composer take a key before the editor does', async () => {
    const onKeyDown = vi.fn((event: KeyboardEvent) => event.key === 'Enter' && !event.shiftKey);
    const { handle, box } = await mount({ initialText: 'a', onKeyDown });
    let event: KeyboardEvent | undefined;
    await act(async () => void (event = key(box, 'Enter')));
    expect(handle.text).toBe('a');
    expect(event?.defaultPrevented).toBe(true);
    await act(async () => void key(box, 'Enter', { shiftKey: true }));
    expect(handle.text).toBe('a\n');
  });

  it('does not offer a key that is choosing a character', async () => {
    const onKeyDown = vi.fn(() => true);
    const { box } = await mount({ onKeyDown });
    await act(async () => {
      box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      key(box, 'Enter', { isComposing: true });
      expect(onKeyDown).not.toHaveBeenCalled();
      box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
  });

  it('formats with the shortcuts and nests with Tab', async () => {
    const { handle, box, view } = await mount({ initialText: 'a' });
    view.dispatch({ selection: { anchor: 0, head: 1 } });
    await act(async () => void key(box, 'b', { ctrlKey: true }));
    expect(handle.text).toBe('**a**');
    await act(async () => void key(box, 'i', { ctrlKey: true }));
    expect(handle.text).toBe('***a***');
    await act(async () => handle.reset('- a\n- b'));
    await act(async () => void key(box, 'Tab'));
    expect(handle.text).toBe('- a\n  - b');
    await act(async () => void key(box, 'Tab', { shiftKey: true }));
    expect(handle.text).toBe('- a\n- b');
  });

  it('leaves Tab alone when there is nothing to nest, so focus can move on', async () => {
    const { box } = await mount({ initialText: 'plain' });
    expect(key(box, 'Tab').defaultPrevented).toBe(false);
  });
});

describe('pasting and dropping into the message box', () => {
  it('links the selected words to a pasted address', async () => {
    const { handle, box, view } = await mount({ initialText: 'see docs' });
    view.dispatch({ selection: { anchor: 4, head: 8 } });
    await act(async () => {
      box.dispatchEvent(transfer('paste', { 'text/plain': 'https://x.y' }));
    });
    expect(handle.text).toBe('see [docs](https://x.y)');
  });

  it('gives a link the pasted address, instead of hiding the old one behind it', async () => {
    const { view, box } = await mount({ initialText: 'see [docs](https://old.example) now' });
    view.dispatch({ selection: { anchor: 5, head: 9 } });
    await act(async () => {
      box.dispatchEvent(transfer('paste', { 'text/plain': 'https://new.example' }));
    });
    expect(view.state.doc.toString()).toBe('see [docs](https://new.example) now');
  });

  it('updates a link address when its words were selected with Shift+Arrow keys', async () => {
    const { view, box } = await mount({ initialText: 'see [docs](https://old.example)' });
    // Selection from the end of the link includes the hidden `](url)`.
    await act(async () => {
      for (let i = 0; i < 4; i += 1) key(box, 'ArrowLeft', { shiftKey: true });
      box.dispatchEvent(transfer('paste', { 'text/plain': 'https://new.example' }));
    });
    expect(view.state.doc.toString()).toBe('see [docs](https://new.example)');

    // Selection from before the link includes the hidden `[`.
    await act(async () => {
      view.dispatch({ selection: { anchor: 4 } });
      for (let i = 0; i < 4; i += 1) key(box, 'ArrowRight', { shiftKey: true });
      box.dispatchEvent(transfer('paste', { 'text/plain': 'https://third.example' }));
    });
    expect(view.state.doc.toString()).toBe('see [docs](https://third.example)');
  });

  it('gives the composer the paste first', async () => {
    const { handle, box } = await mount({ onPaste: () => true });
    await act(async () => {
      box.dispatchEvent(transfer('paste', { 'text/plain': 'long' }));
    });
    expect(handle.text).toBe('');
  });

  it('leaves a dropped file to the conversation around it', async () => {
    const { handle, box } = await mount({ initialText: 'a' });
    // The editor's own way of taking a file is to read it as text.
    const read = vi.spyOn(FileReader.prototype, 'readAsText');
    const onDrop = vi.fn();
    container.addEventListener('drop', onDrop);
    await act(async () => {
      box.dispatchEvent(transfer('drop', {}, [new File(['secret'], 'a.txt')]));
    });
    expect(read).not.toHaveBeenCalled();
    expect(handle.text).toBe('a');
    expect(onDrop).toHaveBeenCalledTimes(1);
    read.mockRestore();
  });
});
