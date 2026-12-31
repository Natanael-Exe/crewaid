import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { newLine } from '../src/renderer/components/composer/editor/blocks';
import {
  toggleBold,
  toggleCode,
  toggleItalic,
} from '../src/renderer/components/composer/editor/format';
import { indentItem, outdentItem } from '../src/renderer/components/composer/editor/listIndent';
import { composerMarkdown } from '../src/renderer/components/composer/editor/markdown';

/**
 * The message box's own editing keys, on text written with its caret as `|`
 * and its selection between `‹` and `›`.
 */

function open(text: string): EditorState {
  const start = text.search(/[|‹]/);
  const bare = text.replace(/[|‹]/, '');
  const end = bare.indexOf('›');
  return EditorState.create({
    doc: bare.replace('›', ''),
    selection: EditorSelection.single(start, end < 0 ? start : end),
    extensions: composerMarkdown(),
  });
}

function show(state: EditorState): string {
  const { from, to } = state.selection.main;
  const text = state.doc.toString();
  return from === to
    ? `${text.slice(0, from)}|${text.slice(from)}`
    : `${text.slice(0, from)}‹${text.slice(from, to)}›${text.slice(to)}`;
}

/** The text after running `commands` in turn, or null when the first declines. */
function after(text: string, ...commands: StateCommand[]): string | null {
  let state = open(text);
  for (const command of commands) {
    const handled = command({
      state,
      dispatch: (transaction) => {
        state = transaction.state;
      },
    });
    if (!handled) return null;
  }
  return show(state);
}

describe('bold, italic and code', () => {
  it('wraps the selection, and unwraps it the second time', () => {
    expect(after('a ‹b› c', toggleBold)).toBe('a **‹b›** c');
    expect(after('a ‹b› c', toggleBold, toggleBold)).toBe('a ‹b› c');
    expect(after('a ‹b› c', toggleItalic)).toBe('a *‹b›* c');
    expect(after('a ‹b› c', toggleItalic, toggleItalic)).toBe('a ‹b› c');
    expect(after('a ‹b› c', toggleCode)).toBe('a `‹b›` c');
    expect(after('a ‹b› c', toggleCode, toggleCode)).toBe('a ‹b› c');
  });

  it('unwraps when the markers are selected too', () => {
    expect(after('a ‹**b**› c', toggleBold)).toBe('a ‹b› c');
    expect(after('a ‹_b_› c', toggleItalic)).toBe('a ‹b› c');
  });

  it('keeps spaces outside the markers, where Markdown needs them', () => {
    expect(after('a ‹b ›c', toggleBold)).toBe('a **‹b** ›c');
  });

  it('bold and italic combine and come apart again', () => {
    expect(after('‹b›', toggleBold, toggleItalic)).toBe('***‹b›***');
    expect(after('‹b›', toggleBold, toggleItalic, toggleItalic)).toBe('**‹b›**');
    expect(after('‹b›', toggleBold, toggleItalic, toggleBold)).toBe('*‹b›*');
  });

  it('toggles multi-line emphasis without duplicating or nesting markers', () => {
    expect(after('**‹hello\nworld›**', toggleBold)).toBe('‹hello\nworld›');
    expect(after('‹a **b\nc** d›', toggleBold)).toBe('**‹a b**\n**c d›**');
  });

  it('merges with formatting already inside the selection', () => {
    expect(after('‹a **b** c›', toggleBold)).toBe('**‹a b c›**');
    expect(after('**a ‹b** c›', toggleBold)).toBe('**a ‹b c›**');
  });

  it('adds nothing at the caret until a word is typed', () => {
    expect(after('a |', toggleBold)).toBe('a |');
    expect(after('a |', toggleBold, toggleItalic)).toBe('a |');
  });

  it('steps out after the last formatted word, and back in', () => {
    expect(after('the **budget|**', toggleBold)).toBe('the **budget**|');
    expect(after('the **budget|**', toggleBold, toggleBold)).toBe('the **budget|**');
    expect(after('run `ls|`', toggleCode)).toBe('run `ls`|');
  });

  it('clears the formatting around a caret inside it', () => {
    expect(after('the **bud|get** now', toggleBold)).toBe('the bud|get now');
  });

  it('formats each line of a selection, not the list markers', () => {
    expect(after('‹- a\n- [ ] b\n\n1. c›', toggleBold)).toBe('‹- **a**\n- [ ] **b**\n\n1. **c›**');
    expect(after('‹- **a**\n- **b**›', toggleBold)).toBe('‹- a\n- b›');
    // One line still plain: the selection becomes all bold.
    expect(after('‹- **a**\n- b›', toggleBold)).toBe('‹- **a**\n- **b›**');
    expect(after('‹> # a›', toggleItalic)).toBe('‹> # *a›*');
  });

  it('fences code that contains backticks with more of them', () => {
    expect(after('‹a`b›', toggleCode)).toBe('``‹a`b›``');
    expect(after('‹`a›', toggleCode)).toBe('`` ‹`a› ``');
  });

  it('puts bold around inline code, not inside it', () => {
    expect(after('`‹a›`', toggleBold)).toBe('**`‹a›`**');
  });

  it('does nothing in a code block', () => {
    expect(after('```\n‹a›\n```', toggleBold)).toBe('```\n‹a›\n```');
    expect(after('```\na|\n```', toggleCode)).toBe('```\na|\n```');
  });
});

describe('Shift+Enter', () => {
  it('continues a list', () => {
    expect(after('- a|', newLine)).toBe('- a\n- |');
    expect(after('1. a|', newLine)).toBe('1. a\n2. |');
    expect(after('- [x] a|', newLine)).toBe('- [x] a\n- [ ] |');
    expect(after('> a|', newLine)).toBe('> a\n> |');
  });

  it('numbers the items after a new one', () => {
    expect(after('1. a|\n2. b', newLine)).toBe('1. a\n2. |\n3. b');
  });

  it('ends the list on an empty item, with the blank line that ends it in Markdown', () => {
    expect(after('- a\n- |', newLine)).toBe('- a\n\n|');
    expect(after('1. a\n2. |', newLine)).toBe('1. a\n\n|');
    expect(after('- a\n- |\n- c', newLine)).toBe('- a\n\n|\n\n- c');
    expect(after('> - a\n> - |', newLine)).toBe('> - a\n>\n> |');
    expect(after('- |', newLine)).toBe('|');
    // Not a list yet, so there is none to end.
    expect(after('title\n- |', newLine)).toBe('title\n|');
    expect(after('title\n* |', newLine)).toBe('title\n|');
  });

  it('moves an empty nested item back a level first', () => {
    expect(after('- a\n  - |', newLine)).toBe('- a\n- |');
    expect(after('1. a\n   1. b\n   2. |', newLine)).toBe('1. a\n   1. b\n2. |');
  });

  it('ends a quote on an empty line', () => {
    expect(after('> a\n> |', newLine)).toBe('> a\n\n|');
    expect(after('> > a\n> > |', newLine)).toBe('> > a\n>\n> |');
  });

  it('ends formatting with the line, and carries on what is after the caret', () => {
    expect(after('**title|**', newLine)).toBe('**title**\n|');
    expect(after('- **a|**', newLine)).toBe('- **a**\n- |');
    expect(after('- **a |b**', newLine)).toBe('- **a**\n- **|b**');
    expect(after('**a *b|* c**', newLine)).toBe('**a *b***\n**|c**');
    expect(after('` |c`', newLine)).toBe('\n|` c`');
    expect(after('see [the |docs](u)', newLine)).toBe('see [the](u)\n[|docs](u)');
    expect(after('a **b‹c** d›e', newLine)).toBe('a **b**\n|e');
  });

  it('is an ordinary line break anywhere else', () => {
    expect(after('plain|', newLine)).toBe('plain\n|');
    expect(after('**b**|', newLine)).toBe('**b**\n|');
    expect(after('a‹b›c', newLine)).toBe('a\n|c');
    expect(after('- |a', newLine)).toBe('- \n- |a');
    expect(after('- [x] **|a**', newLine)).toBe('- [ ] \n- [x] |**a**');
  });

  it('keeps the indentation inside a code block', () => {
    expect(after('```\n  a|\n```', newLine)).toBe('```\n  a\n  |\n```');
    expect(after('```\n- a|\n```', newLine)).toBe('```\n- a\n|\n```');
  });
});

describe('Tab in a list', () => {
  it('nests an item under the one before it', () => {
    expect(after('- a\n- b|', indentItem)).toBe('- a\n  - b|');
    expect(after('- a\n- |', indentItem)).toBe('- a\n  - |');
    expect(after('- a\n- b|', indentItem, outdentItem)).toBe('- a\n- b|');
  });

  it('numbers both lists again', () => {
    expect(after('1. a\n2. b|\n3. c', indentItem)).toBe('1. a\n   1. b|\n2. c');
    expect(after('1. a\n   1. b|\n2. c', outdentItem)).toBe('1. a\n2. b|\n3. c');
    expect(after('1. a\n   1. b\n2. c|', indentItem)).toBe('1. a\n   1. b\n   2. c|');
    expect(after('4. a\n5. b\n6. c|', indentItem)).toBe('4. a\n5. b\n   1. c|');
  });

  it('keeps the items that follow under the one moved back', () => {
    expect(after('1. a\n   1. b|\n   2. c\n2. d', outdentItem)).toBe('1. a\n2. b|\n   1. c\n3. d');
  });

  it('takes what is under an item along', () => {
    expect(after('- a\n- b|\n  - c\n\n  more', indentItem)).toBe(
      '- a\n  - b|\n    - c\n\n    more',
    );
  });

  it('moves every selected item', () => {
    expect(after('- a\n- ‹b\n- c›\n- d', indentItem)).toBe('- a\n  - ‹b\n  - c›\n- d');
  });

  it('works inside a quote', () => {
    expect(after('> - a\n> - b|', indentItem)).toBe('> - a\n>   - b|');
    expect(after('> - a\n>   - b|', outdentItem)).toBe('> - a\n> - b|');
  });

  it('measures from the marker when the list itself is indented', () => {
    expect(after('  - a\n  - b|', indentItem)).toBe('  - a\n    - b|');
    expect(after('- a\n     - b|', outdentItem)).toBe('- a\n- b|');
  });

  it('leaves the numbers of other lists alone', () => {
    expect(after('1. x\n1. y\n\ntext\n\n- a\n- b|', indentItem)).toBe(
      '1. x\n1. y\n\ntext\n\n- a\n  - b|',
    );
  });

  it('declines when there is nothing to move, so Tab can leave the box', () => {
    expect(after('- a|', indentItem)).toBeNull();
    expect(after('plain|', indentItem)).toBeNull();
    expect(after('- a|', outdentItem)).toBeNull();
    expect(after('```\n- a\n- b|\n```', indentItem)).toBeNull();
  });
});
