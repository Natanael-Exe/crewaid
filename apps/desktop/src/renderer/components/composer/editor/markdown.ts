import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown';
import { LanguageSupport, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tagHighlighter, tags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';
import { afterPrefix } from './caret';
import { drawing } from './drawing';
import { pasteAddress } from './links';
import { typing } from './typing';

/**
 * How the message box reads Markdown, and which `crewaid-md-*` class (styled
 * in `app.css`) each part of it gets. It reads the same dialect as the
 * transcript, so a message does not change its meaning when it is sent.
 * `drawing.ts` decides what of it is shown.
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

export function composerMarkdown(): Extension {
  return [
    // Before the library's own, which makes a link of other words.
    pasteAddress,
    markdown({
      base: commonmarkLanguage,
      extensions: GFM,
      addKeymap: false,
      completeHTMLTags: false,
      htmlTagLanguage: htmlAsText,
    }),
    syntaxHighlighting(markdownClasses),
    EditorView.perLineTextDirection.of(true),
    drawing,
    typing,
    afterPrefix,
  ];
}
