// @vitest-environment happy-dom
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { composerKeys } from '../src/renderer/components/composer/editor/keys';
import { composerMarkdown } from '../src/renderer/components/composer/editor/markdown';

/**
 * Typing, deleting and moving in a draft whose markers are not shown. Every
 * key must do what it seems to do to a person who cannot see them. Drafts are
 * written with the caret as `|` and a selection between `‹` and `›`.
 */

let view: EditorView;
afterEach(() => view.destroy());

function open(text: string): void {
  const start = text.search(/[|‹]/);
  const bare = text.replace(/[|‹]/, '');
  const end = bare.indexOf('›');
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: bare.replace('›', ''),
      selection: EditorSelection.single(start, end < 0 ? start : end),
      extensions: [composerKeys, composerMarkdown()],
    }),
  });
}

function draft(): string {
  const { from, to } = view.state.selection.main;
  const text = view.state.doc.toString();
  return from === to
    ? `${text.slice(0, from)}|${text.slice(from)}`
    : `${text.slice(0, from)}‹${text.slice(from, to)}›${text.slice(to)}`;
}

/** One character at a time, the way the browser reports them. */
function type(text: string): void {
  for (const character of text) {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update(view.state.replaceSelection(character), { userEvent: 'input.type' });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, character, insert));
    if (!handled) view.dispatch(insert());
  }
}

/** `press('Ctrl-b', 'Backspace')` */
function press(...names: string[]): void {
  for (const name of names) {
    const parts = name.split('-');
    const key = parts.pop() ?? '';
    const event = new KeyboardEvent('keydown', {
      key,
      ctrlKey: parts.includes('Ctrl'),
      shiftKey: parts.includes('Shift'),
    });
    expect(runScopeHandlers(view, event, 'editor')).toBe(true);
  }
}

const pressed = (text: string, ...names: string[]) => {
  open(text);
  press(...names);
  return draft();
};

describe('typing with a shortcut on', () => {
  it('formats the words typed after it, spaces included', () => {
    open('|');
    press('Ctrl-b');
    type('big deal');
    expect(draft()).toBe('**big deal|**');
    press('Ctrl-b');
    type(' then');
    expect(draft()).toBe('**big deal** then|');
  });

  it('keeps every state of the draft valid Markdown', () => {
    open('a |');
    press('Ctrl-b');
    expect(draft()).toBe('a |');
    type('b ');
    expect(draft()).toBe('a **b** |');
    type(' c');
    expect(draft()).toBe('a **b  c|**');
  });

  it('combines and drops formats before and while typing', () => {
    open('|');
    press('Ctrl-b', 'Ctrl-i');
    type('x y');
    expect(draft()).toBe('***x y|***');
    open('|');
    press('Ctrl-b', 'Ctrl-b');
    type('x');
    expect(draft()).toBe('x|');
    open('**a |b**');
    press('Ctrl-i');
    type('c');
    expect(draft()).toBe('**a *c|*b**');
  });

  it('types code with its spaces', () => {
    open('run |');
    press('Ctrl-e');
    type('ls -a');
    expect(draft()).toBe('run `ls -a|`');
  });

  it('waits when Markdown has no way to write it yet', () => {
    open('b|');
    press('Ctrl-b', 'Ctrl-e');
    type('c');
    expect(draft()).toBe('bc|');
    type(' d');
    expect(draft()).toBe('bc **`d|`**');
    open('a|');
    press('Ctrl-b');
    type('(b)');
    expect(draft()).toBe('a(**b)|**');
  });

  it('puts bold after inline code, never inside it', () => {
    open('`a|`');
    press('Ctrl-b');
    type('b');
    expect(draft()).toBe('`a`**b|**');
    expect(pressed('**b`a|`c**', 'Ctrl-b')).toBe('b`a|`c');
    open('`a|b`');
    press('Ctrl-b');
    type('c');
    expect(draft()).toBe('`ac|b`');
  });

  it('leaves the code and what is around it together', () => {
    open('*`a|`*');
    press('Ctrl-i');
    type(' b');
    expect(draft()).toBe('*`a`* b|');
    open('**a|**');
    press('Ctrl-i');
    type(' b');
    expect(draft()).toBe('**a** ***b|***');
  });

  it('forgets the shortcut when the caret goes elsewhere', () => {
    open('a b|');
    press('Ctrl-b', 'ArrowLeft');
    type('c');
    expect(draft()).toBe('a c|b');
  });

  it('types plain words after markers that were typed by hand', () => {
    open('|');
    type('**big** deal');
    expect(draft()).toBe('**big** deal|');
  });

  it('puts a character where the caret is, whichever side of a marker the browser reports', () => {
    open('**big**|');
    const insert = () => view.state.update({ changes: { from: 5, insert: '!' } });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, 5, 5, '!', insert));
    expect(handled).toBe(true);
    expect(draft()).toBe('**big**!|');
  });
});

describe('formatting that Markdown cannot write where it stands', () => {
  it('leaves the last punctuation out when a letter follows it', () => {
    open('**重要：**|');
    type('这');
    expect(draft()).toBe('**重要**：这|');
    open('**Note:**|');
    type(' x');
    expect(draft()).toBe('**Note:** x|');
    expect(pressed('**a:**\n|b', 'Backspace')).toBe('**a**:|b');
    open('|**(a)**');
    type('b');
    expect(draft()).toBe('b|(**a)**');
  });

  it('goes on in bold after punctuation in the middle of a word', () => {
    open('**a|**b');
    type('!c');
    expect(draft()).toBe('**a**!**c|**b');
  });

  it('gives up the formatting rather than show its markers', () => {
    open('**`ls`**|');
    type('s');
    expect(draft()).toBe('`ls`s|');
    open('*-*|');
    type('a');
    expect(draft()).toBe('-a|');
  });

  it('repairs phrases inside each other, and past a space', () => {
    open('|***`-`***');
    type('b');
    expect(draft()).toBe('b|`-`');
    open('|**- c**');
    type('a');
    expect(draft()).toBe('a|- **c**');
  });

  it('makes one piece of two that meet', () => {
    expect(pressed('`a`\n|`b`', 'Backspace')).toBe('`a|b`');
    expect(pressed('`a`c|`b`', 'Backspace')).toBe('`a|b`');
    expect(pressed('**a**\n|**b**', 'Backspace')).toBe('**a|b**');
  });

  it('leaves the draft alone when a shortcut has no way to be written', () => {
    expect(pressed('a‹!›b', 'Ctrl-b')).toBe('a‹!›b');
    expect(pressed('ca**‹c›**', 'Ctrl-e')).toBe('ca**‹c›**');
  });

  it('joins a phrase of the same kind that starts at the caret', () => {
    open('|**b**');
    press('Ctrl-b');
    type('a');
    expect(draft()).toBe('**a|b**');
  });
});

describe('Backspace and Delete around hidden markers', () => {
  it('delete inside code that begins and ends with a space', () => {
    expect(pressed('` c‹a ›`', 'Backspace')).toBe('` c|`');
    expect(pressed('` b |`', 'Backspace')).toBe('` b|`');
    expect(pressed('`` `a|` ``', 'Backspace')).toBe('`` `|` ``');
  });

  it('delete the character beside the caret, not the marker', () => {
    expect(pressed('the **big**|', 'Backspace')).toBe('the **bi|**');
    expect(pressed('a **|big**', 'Backspace')).toBe('a|**big**');
    expect(pressed('a|**big**', 'Delete')).toBe('a|**ig**');
    expect(pressed('**big|** a', 'Delete')).toBe('**big|**a');
    expect(pressed('see [docs](u)|', 'Backspace')).toBe('see [doc|](u)');
  });

  it('take the markers with the last character', () => {
    expect(pressed('a **b**|', 'Backspace')).toBe('a |');
    expect(pressed('***b|***', 'Backspace')).toBe('|');
    expect(pressed('**a** **|b**', 'Delete')).toBe('**a** |');
    expect(pressed('[d](u)|', 'Backspace')).toBe('|');
  });

  it('go back into the words after a typed space', () => {
    open('|');
    press('Ctrl-b');
    type('big ');
    press('Backspace');
    type('ger');
    expect(draft()).toBe('**bigger|**');
  });

  it('delete a word at a time', () => {
    expect(pressed('a **big deal**|', 'Ctrl-Backspace')).toBe('a **big** |');
    expect(pressed('a **big**|', 'Ctrl-Backspace')).toBe('a |');
    expect(pressed('a| **big** b', 'Ctrl-Delete')).toBe('a| b');
    expect(pressed('- one|', 'Ctrl-Backspace')).toBe('- |');
  });

  it('keep the formatting of what is left of a selection', () => {
    expect(pressed('a ‹b **c›d** e', 'Backspace')).toBe('a |**d** e');
    expect(pressed('a **b‹c** d› e', 'Backspace')).toBe('a **b|** e');
    expect(pressed('**a‹b** c **d›e**', 'Backspace')).toBe('**a|e**');
    expect(pressed('**‹big›**', 'Backspace')).toBe('|');
    expect(pressed('‹**big**›', 'Backspace')).toBe('|');
  });

  it('keep the formatting when typing over a selection', () => {
    open('**‹big›**');
    type('small');
    expect(draft()).toBe('**small|**');
    open('a **b‹c** d› e');
    type('x');
    expect(draft()).toBe('a **bx|** e');
    open('‹**big›**');
    type('x');
    expect(draft()).toBe('x|');
  });
});

describe('Backspace at the start of a line', () => {
  it('takes the bullet off, and keeps the text out of the item above', () => {
    expect(pressed('- |a', 'Backspace')).toBe('|a');
    expect(pressed('- a\n- |b\n- c', 'Backspace')).toBe('- a\n\n|b\n\n- c');
    expect(pressed('- [ ] |a', 'Backspace')).toBe('|a');
    expect(pressed('title\n- |', 'Backspace')).toBe('title\n|');
  });

  it('moves a nested item back a level first', () => {
    expect(pressed('- a\n  - |b', 'Backspace')).toBe('- a\n- |b');
  });

  it('undoes the empty item that Shift+Enter made', () => {
    expect(pressed('- a|', 'Shift-Enter', 'Backspace')).toBe('- a|');
    expect(pressed('- a\n  - b|', 'Shift-Enter', 'Backspace')).toBe('- a\n  - b|');
    expect(pressed('> a|', 'Shift-Enter', 'Backspace')).toBe('> a|');
  });

  it('takes a heading or quote off, and joins the later lines of a quote', () => {
    expect(pressed('## |a', 'Backspace')).toBe('|a');
    expect(pressed('> |a', 'Backspace')).toBe('|a');
    expect(pressed('> a\n> |b', 'Backspace')).toBe('> a|b');
    expect(pressed('- a\n  |b', 'Backspace')).toBe('- a|b');
    expect(pressed('- **|a**', 'Backspace')).toBe('|**a**');
  });

  it('opens up a code block from its first line', () => {
    expect(pressed('x\n```ts\n|a\nb\n```\ny', 'Backspace')).toBe('x\n|a\nb\ny');
    expect(pressed('```\n|', 'Backspace')).toBe('|');
  });

  it('joins lines in an indented code block instead of deleting the first line', () => {
    expect(pressed('    first\n|    second', 'Backspace')).toBe('    first|    second');
  });

  it('deletes across a multi-line link without crashing', () => {
    expect(pressed('> [hello](\n> https://a.example)|', 'Backspace')).toBe(
      '> [hell|](\n> https://a.example)',
    );
    expect(pressed('> [hello|](\n> https://a.example)x', 'Delete')).toBe(
      '> [hello|](\n> https://a.example)',
    );
  });

  it('goes back into a code block without breaking its last fence', () => {
    expect(pressed('```\na\n```\n|b', 'Backspace')).toBe('```\na|\n```\nb');
    expect(pressed('```\na\n```\n|', 'Backspace')).toBe('```\na\n```|');
    expect(pressed('```\na\n|b\n```', 'Backspace')).toBe('```\na|b\n```');
  });

  it('joins the next line without its marker on Delete', () => {
    expect(pressed('- a|\n- b', 'Delete')).toBe('- a|b');
    expect(pressed('a|\nb', 'Delete')).toBe('a|b');
  });
});

describe('moving over hidden markers', () => {
  it('takes one press for each character on screen', () => {
    expect(pressed('a **b**|', 'ArrowLeft')).toBe('a **|b**');
    expect(pressed('a **|b**', 'ArrowLeft')).toBe('a| **b**');
    expect(pressed('a |**b** c', 'ArrowRight')).toBe('a **b|** c');
    expect(pressed('a **b|** c', 'ArrowRight')).toBe('a **b** |c');
    expect(pressed('a **b**|', 'Shift-ArrowLeft')).toBe('a **‹b**›');
  });

  it('goes from the first word of an item to the line above, and back', () => {
    expect(pressed('- a\n- |b', 'ArrowLeft')).toBe('- a|\n- b');
    expect(pressed('- a|\n- b', 'ArrowRight')).toBe('- a\n- |b');
    expect(pressed('- |b', 'ArrowLeft')).toBe('- |b');
  });

  it('goes over whole words', () => {
    expect(pressed('one **two** three|', 'Ctrl-ArrowLeft', 'Ctrl-ArrowLeft')).toBe(
      'one **|two** three',
    );
    expect(pressed('|one **two** three', 'Ctrl-ArrowRight', 'Ctrl-ArrowRight')).toBe(
      'one **two|** three',
    );
  });

  it('collapses a selection when reversed back across hidden markers', () => {
    expect(pressed('a **b**|', 'Shift-ArrowLeft', 'Shift-ArrowRight')).toBe('a **b**|');
    expect(pressed('a **b**|', 'Shift-ArrowLeft', 'Shift-ArrowRight', 'Backspace')).toBe('a |');
    expect(pressed('a |**b**', 'Shift-ArrowRight', 'Shift-ArrowLeft')).toBe('a |**b**');
  });

  it('never rests before a bullet, but selects it with the whole draft', () => {
    open('- a|');
    view.dispatch({ selection: { anchor: 0 } });
    expect(draft()).toBe('- |a');
    view.dispatch({ selection: { anchor: 3, head: 0 } });
    expect(draft()).toBe('- ‹a›');
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(draft()).toBe('‹- a›');
  });
});

describe('input method composition with a shortcut on', () => {
  async function compose(text: string): Promise<void> {
    view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type.compose' });
    view.contentDOM.dispatchEvent(new Event('compositionend', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  it('continues a bold phrase across a space and ignores whitespace-only commits', async () => {
    open('|');
    press('Ctrl-b');
    type('big ');
    await compose('日本');
    expect(draft()).toBe('**big 日本|**');

    open('|');
    press('Ctrl-b');
    await compose('   ');
    expect(draft()).toBe('   |');
  });

  it('never leaks raw markers when composed punctuation cannot be formatted', async () => {
    open('a|');
    press('Ctrl-b');
    await compose('（日本）');
    expect(draft()).toBe('a（日本）|');
  });
});
