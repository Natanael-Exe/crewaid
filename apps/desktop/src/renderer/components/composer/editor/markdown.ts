import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown';
import {
  LanguageSupport,
  StreamLanguage,
  syntaxHighlighting,
  syntaxTree,
} from '@codemirror/language';
import { RangeSetBuilder, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { tagHighlighter, tags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';

/**
 * How the message box reads and draws Markdown.
 *
 * The draft stays the plain text that was typed; this only decides which parts
 * of it get which `crewaid-md-*` class (styled in `app.css`). It reads the
 * same dialect as the transcript, so a message does not change its meaning
 * when it is sent.
 */

/**
 * HTML is text here, as it is in the transcript. Handing it to a language of
 * its own that knows nothing also keeps the library's HTML support out, which
 * would type a closing tag after `<b>` by itself.
 */
const htmlAsText = new LanguageSupport(
  StreamLanguage.define({
    token(stream) {
      stream.skipToEnd();
      return null;
    },
  }),
);

export type MarkdownNode = ReturnType<typeof syntaxTree>['topNode'];

/** Fixed class names, so colors stay in the stylesheet with the theme tokens. */
export const markdownClasses = tagHighlighter([
  { tag: tags.strong, class: 'crewaid-md-strong' },
  { tag: tags.emphasis, class: 'crewaid-md-em' },
  { tag: tags.strikethrough, class: 'crewaid-md-strike' },
  { tag: tags.heading, class: 'crewaid-md-heading' },
  { tag: tags.link, class: 'crewaid-md-link' },
  { tag: tags.url, class: 'crewaid-md-url' },
  { tag: tags.quote, class: 'crewaid-md-quote' },
  { tag: tags.monospace, class: 'crewaid-md-code' },
  { tag: [tags.processingInstruction, tags.labelName], class: 'crewaid-md-mark' },
]);

const PROSE = Decoration.line({ attributes: { dir: 'auto' } });
const CODE = Decoration.line({ class: 'crewaid-md-code-line', attributes: { dir: 'ltr' } });
const UNTITLED = Decoration.line({ class: 'crewaid-md-untitled', attributes: { dir: 'auto' } });

/**
 * A line under text that is only `-` or `=` makes that text a title in
 * Markdown. In the box it is a list being started, and the text above would
 * jump to bold and back, so such a title is not drawn as one.
 */
function isTitleByAccident({ name, node }: { name: string; node: MarkdownNode }): boolean {
  if (name !== 'SetextHeading1' && name !== 'SetextHeading2') return false;
  const underline = node.lastChild;
  return underline !== null && underline.to - underline.from === 1;
}

/**
 * Each line reads in its own direction, and code always left to right. An
 * empty line gets no direction of its own, so the caret waits on the side the
 * app's language starts from.
 */
function lineDecorations(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    const special = new Map<number, Decoration>();
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        const code = node.name === 'FencedCode' || node.name === 'CodeBlock';
        if (!code && !isTitleByAccident(node)) return;
        const last = doc.lineAt(node.to).number;
        for (let line = doc.lineAt(node.from).number; line <= last; line += 1)
          special.set(line, code ? CODE : UNTITLED);
      },
    });
    for (let position = from; position <= to;) {
      const line = doc.lineAt(position);
      const decoration = special.get(line.number) ?? (line.length > 0 ? PROSE : undefined);
      if (decoration !== undefined) builder.add(line.from, line.from, decoration);
      position = line.to + 1;
    }
  }
  return builder.finish();
}

const lines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = lineDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = lineDecorations(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export function composerMarkdown(): Extension {
  return [
    markdown({
      base: commonmarkLanguage,
      extensions: GFM,
      addKeymap: false,
      completeHTMLTags: false,
      htmlTagLanguage: htmlAsText,
    }),
    syntaxHighlighting(markdownClasses),
    EditorView.perLineTextDirection.of(true),
    lines,
  ];
}
