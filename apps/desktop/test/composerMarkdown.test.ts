// @vitest-environment happy-dom
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { highlightTree } from '@lezer/highlight';
import { describe, expect, it } from 'vitest';
import {
  composerMarkdown,
  markdownClasses,
} from '../src/renderer/components/composer/editor/markdown';

/**
 * What the message box draws as formatted, and what it leaves alone. The
 * transcript renders the same text after it is sent, so the two must agree.
 */

/** Every styled piece of `text`, as `piece → classes`, short names, in order. */
function formatted(text: string): string[] {
  const state = EditorState.create({ doc: text, extensions: composerMarkdown() });
  const tree = ensureSyntaxTree(state, text.length, 5_000);
  if (tree === null) throw new Error('the draft was not parsed');
  const pieces: string[] = [];
  highlightTree(tree, markdownClasses, (from, to, classes) => {
    pieces.push(`${text.slice(from, to)} → ${classes.replaceAll('crewaid-md-', '')}`);
  });
  return pieces;
}

const has = (text: string, name: string) =>
  formatted(text).some((piece) => piece.split(' → ')[1]?.split(' ').includes(name) ?? false);

describe('formatting in the message box', () => {
  it('styles the words and dims the markers', () => {
    expect(formatted('the **budget** first')).toEqual([
      '** → strong mark',
      'budget → strong',
      '** → strong mark',
    ]);
    expect(formatted('*soon*')).toEqual(['* → em mark', 'soon → em', '* → em mark']);
    expect(formatted('~~old~~')).toEqual(['~~ → strike mark', 'old → strike', '~~ → strike mark']);
    expect(formatted('run `ls -a`')).toEqual(['` → mark', 'ls -a → code', '` → mark']);
  });

  it('styles headings, quotes, lists and links', () => {
    expect(formatted('## Plan')).toEqual(['## → heading mark', ' Plan → heading']);
    expect(formatted('> as you said')).toEqual(['> → quote mark', ' as you said → quote']);
    expect(formatted('- milk')).toEqual(['- → mark']);
    expect(formatted('[docs](https://a.b)')).toEqual([
      '[ → link mark',
      'docs → link',
      '] → link mark',
      '( → link mark',
      'https://a.b → link url',
      ') → link mark',
    ]);
  });

  it('leaves names and patterns alone', () => {
    expect(formatted('copy *.ts and *.js')).toEqual([]);
    expect(formatted('call snake_case_name(2 * 3 * 4)')).toEqual([]);
  });

  it('formats nothing inside a code block', () => {
    const block = '```ts\nconst a = "**x**";\n```';
    expect(has(block, 'strong')).toBe(false);
    expect(has(block, 'code')).toBe(true);
    expect(formatted(block).slice(0, 2)).toEqual(['``` → mark', 'ts → mark']);
  });

  it('shows HTML as the text it is, like the transcript', () => {
    expect(formatted('<div>**x**</div>')).toEqual([]);
    expect(formatted('a <b>word</b>')).toEqual([]);
  });

  it('reads an underlined title as a heading', () => {
    expect(has('Title\n---', 'heading')).toBe(true);
    expect(has('Title\n===', 'heading')).toBe(true);
  });
});

/** Each line's own classes and direction, as the box draws them. */
function drawnLines(text: string): string[] {
  const view = new EditorView({
    state: EditorState.create({ doc: text, extensions: composerMarkdown() }),
  });
  try {
    return [...view.contentDOM.querySelectorAll('.cm-line')].map((line) =>
      [
        ...[...line.classList].filter((name) => name !== 'cm-line'),
        line.getAttribute('dir') ?? 'inherited',
      ].join(' '),
    );
  } finally {
    view.destroy();
  }
}

describe('lines in the message box', () => {
  it('gives each written line its own direction, and leaves an empty one to the app', () => {
    expect(drawnLines('hello\n\nمرحبا')).toEqual(['auto', 'inherited', 'auto']);
    expect(drawnLines('')).toEqual(['inherited']);
  });

  it('marks code block lines and reads them left to right, empty ones too', () => {
    expect(drawnLines('so:\n```\na\n\nb\n```\nok')).toEqual([
      'auto',
      'crewaid-md-code-line crewaid-md-fence ltr',
      ...Array.from({ length: 3 }, () => 'crewaid-md-code-line ltr'),
      'crewaid-md-code-line crewaid-md-fence ltr',
      'auto',
    ]);
  });

  it('does not draw a title while a list is being started under a line', () => {
    expect(drawnLines('Groceries\n-')[0]).toBe('crewaid-md-untitled auto');
    expect(drawnLines('Groceries\n- ')[0]).toBe('crewaid-md-untitled auto');
    expect(drawnLines('Total\n=')[0]).toBe('crewaid-md-untitled auto');
    expect(drawnLines('Title\n---')[0]).toBe('auto');
  });
});
