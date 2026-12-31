// @vitest-environment happy-dom
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { hiddenIn } from '../src/renderer/components/composer/editor/drawing';
import { composerMarkdown } from '../src/renderer/components/composer/editor/markdown';

/**
 * What the person sees in the message box. Markers stay in the text and are
 * not shown, so these read the page and not the draft.
 */

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

/** Opens a draft with the caret at `|`, or at the end. */
function open(text: string): EditorView {
  const caret = text.indexOf('|');
  const doc = text.replace('|', '');
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: caret < 0 ? doc.length : caret },
      extensions: composerMarkdown(),
    }),
  });
  return view;
}

const linesOf = (text: string) => [
  ...open(text).contentDOM.querySelectorAll<HTMLElement>('.cm-line'),
];

/** Each line as it reads on screen; a drawn marker is set apart by `·`. */
function seen(text: string): string[] {
  return linesOf(text).map((line) => {
    const marker = line.querySelector('.crewaid-md-marker');
    const drawn =
      marker === null
        ? ''
        : `${marker.querySelector('input') === null ? marker.textContent : marker.querySelector('input')?.checked ? '☑' : '☐'}·`;
    return drawn + (line.textContent ?? '').slice(marker?.textContent?.length ?? 0);
  });
}

describe('markers in the message box', () => {
  it('shows formatted words without their markers', () => {
    expect(seen('the **budget** first')).toEqual(['the budget first']);
    expect(seen('*soon* or _later_, ~~never~~')).toEqual(['soon or later, never']);
    expect(seen('run `ls -a` now')).toEqual(['run ls -a now']);
    expect(seen('***both***')).toEqual(['both']);
    expect(seen('`` `a` ``')).toEqual(['`a`']);
  });

  it('shows a marker until the formatting is complete', () => {
    expect(seen('the **budget')).toEqual(['the **budget']);
    expect(seen('2 * 3 * 4 and *.ts')).toEqual(['2 * 3 * 4 and *.ts']);
    // One star short of bold is not italic with a star before it.
    expect(seen('**bold*')).toEqual(['**bold*']);
    expect(seen('**bold**')).toEqual(['bold']);
  });

  it('shows the words of a link, and its address on hover', () => {
    expect(seen('read [the docs](https://a.example) now')).toEqual(['read the docs now']);
    expect(view?.contentDOM.querySelector('[title]')?.getAttribute('title')).toBe(
      'https://a.example',
    );
    expect(seen('<https://a.example>')).toEqual(['https://a.example']);
    expect(seen('[todo] and [ ]')).toEqual(['[todo] and [ ]']);
    expect(seen('[](https://a.example)')).toEqual(['[](https://a.example)']);
  });

  it('formats nothing inside code', () => {
    expect(seen('`**x**`')).toEqual(['**x**']);
    expect(seen('```\n**x**\n- y\n```\n')).toEqual(['', '**x**', '- y', '', '']);
  });
});

describe('lists in the message box', () => {
  it('draws bullets, numbers and checkboxes', () => {
    expect(seen('- a\n* b')).toEqual(['•·a', '•·b']);
    expect(seen('- [ ] a\n- [x] b')).toEqual(['☐·a', '☑·b']);
    // Counted from the first, as the sent message counts them.
    expect(seen('3. a\n3. b\n9) c')).toEqual(['3.·a', '4.·b', '9.·c']);
  });

  it('draws the empty item that has just been started', () => {
    expect(seen('- a\n- ')).toEqual(['•·a', '•·']);
    expect(seen('- a\n  - ')).toEqual(['•·a', '•·']);
    // Markdown reads each of these as something else until a word follows.
    expect(seen('bold\n- ')).toEqual(['bold', '•·']);
    expect(seen('bold\n* ')).toEqual(['bold', '•·']);
    expect(seen('bold\n1. ')).toEqual(['bold', '1.·']);
    expect(seen('- ')).toEqual(['•·']);
    // Also when the caret has gone elsewhere.
    expect(seen('bo|ld\n- ')).toEqual(['bold', '•·']);
    expect(seen('-\n- a')).toEqual(['•·', '•·a']);
  });

  it('waits for the space, so a dash is still a dash', () => {
    expect(seen('-')).toEqual(['-']);
    expect(seen('- a\n-')).toEqual(['•·a', '-']);
    expect(seen('-5 degrees')).toEqual(['-5 degrees']);
    expect(seen('#')).toEqual(['#']);
    expect(seen('#general')).toEqual(['#general']);
    expect(seen('>')).toEqual(['>']);
  });

  it('indents each level, and the lines that belong to an item', () => {
    const indents = linesOf('- a\n  - b\n    more\n\nout').map(
      (line) => line.style.paddingInlineStart,
    );
    expect(indents).toEqual(['24px', '44px', '44px', '', '']);
    expect(seen('- a\n  - b\n    more')).toEqual(['•·a', '•·b', 'more']);
  });

  it('checks a box when it is clicked', () => {
    const editor = open('- [ ] a\n- [x] b');
    const boxes = () => [...editor.contentDOM.querySelectorAll('input')];
    boxes()[0]?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(editor.state.doc.toString()).toBe('- [x] a\n- [x] b');
    boxes()[1]?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(editor.state.doc.toString()).toBe('- [x] a\n- [ ] b');
  });
});

describe('blocks in the message box', () => {
  const classes = (text: string) =>
    linesOf(text).map((line) =>
      [...line.classList].filter((name) => name !== 'cm-line').map((name) => name.slice(11)),
    );

  it('draws headings by size and quotes with a bar', () => {
    expect(seen('# Launch\n### Next')).toEqual(['Launch', 'Next']);
    expect(classes('# Launch\n### Next')).toEqual([['h1'], ['h3']]);
    expect(seen('> a\n> b\n>\n> - c')).toEqual(['a', 'b', '', '•·c']);
    expect(classes('> a\nb')).toEqual([['quote-line'], ['quote-line']]);
  });

  it('hides the fences of a code block, except where the caret is', () => {
    expect(seen('```ts\n  a|\n```')).toEqual(['ts', '  a', '']);
    expect(seen('```ts\n  a\n```|')).toEqual(['ts', '  a', '```']);
    expect(seen('```t|s\n  a\n```')).toEqual(['```ts', '  a', '']);
    expect(seen('```')).toEqual(['```']);
    expect(classes('```\na\n```\nb')).toEqual([
      ['code-line', 'fence'],
      ['code-line'],
      ['code-line', 'fence'],
      [],
    ]);
  });

  it('keeps hidden ranges disjoint for a multi-line link inside a quote', () => {
    const editor = open('> [hello](\n> https://a.example)');
    const ranges = hiddenIn(editor.state, 0, editor.state.doc.length);
    for (let i = 1; i < ranges.length; i += 1) {
      expect(ranges[i]!.from).toBeGreaterThanOrEqual(ranges[i - 1]!.to);
    }
  });

  it('keeps the indentation of code in a list, without the list’s own', () => {
    expect(seen('- a\n  ```\n    x|\n  ```')).toEqual(['•·a', '', '  x', '']);
  });
});
