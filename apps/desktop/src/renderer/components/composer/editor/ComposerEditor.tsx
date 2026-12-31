import { history, historyKeymap, standardKeymap } from '@codemirror/commands';
import { Compartment, EditorState, Prec, Transaction, type Extension } from '@codemirror/state';
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { flushSync } from 'react-dom';
import { hasDraggedFiles } from '../../attachments/AttachmentDropZone';
import { newLine, toggleBold, toggleCode, toggleItalic } from './format';
import { indentItem, outdentItem } from './listIndent';
import { composerMarkdown } from './markdown';

/**
 * The message box.
 *
 * The editor owns the text. It reports every change, and the composer changes
 * it only through this handle, never by handing a value back down: React can
 * deliver such a value after the next keystroke, and applying it would undo
 * that keystroke.
 */
export interface ComposerEditorHandle {
  readonly text: string;
  readonly selection: { readonly from: number; readonly to: number };
  focus(): void;
  /** One edit the person can undo, such as a picked mention. */
  edit(next: { readonly draft: string; readonly caret: number }): void;
  /** Another text altogether, such as the empty box after sending. Undo does not go back past it. */
  reset(text: string): void;
  /** How tall the text would be in a box `width` wide, and how tall one line is. */
  measureAt(width: number): { readonly height: number; readonly oneLine: number };
}

export interface ComposerEditorProps {
  ref: Ref<ComposerEditorHandle>;
  /** The draft to start from. Later drafts go through the handle. */
  initialText: string;
  label: string;
  placeholder: string;
  hidden?: boolean;
  /** The open palette's list, and its active row. */
  controls?: string | undefined;
  activeDescendant?: string | undefined;
  onChange: (text: string, caret: number) => void;
  /** The caret moved without the text changing. */
  onCaret: (caret: number) => void;
  /** Returns true when the key is dealt with. Never called for a key that is choosing a character. */
  onKeyDown: (event: KeyboardEvent) => boolean;
  /** Returns true when the paste is dealt with. */
  onPaste: (event: ClipboardEvent) => boolean;
}

/**
 * One line is 7 + 22 + 7 = 36px, the height of the controls beside it. Past
 * 160px the box scrolls, so a long draft never swallows the transcript.
 */
const geometry = EditorView.theme({
  '&': { maxHeight: '160px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'inherit', overflowX: 'hidden' },
  '.cm-content': { padding: '7px 0', caretColor: 'var(--field-foreground)' },
  '.cm-line': { padding: '0 4px' },
});

/**
 * Not the library's default keymap: its Cmd+I and Cmd+Enter select and insert
 * lines. Tab is bound only for lists and declines everywhere else, so the
 * keyboard can still leave the box.
 */
const keys: Extension = keymap.of([
  { key: 'Mod-b', run: toggleBold },
  { key: 'Mod-i', run: toggleItalic },
  { key: 'Mod-e', run: toggleCode },
  { key: 'Shift-Enter', run: newLine },
  { key: 'Tab', run: indentItem, shift: outdentItem },
  ...historyKeymap,
  ...standardKeymap,
]);

const COMPLETE = 'input.complete';

/** Whether the person made this change, rather than the composer through its handle. */
function madeByHand(update: ViewUpdate): boolean {
  return update.transactions.some((transaction) => {
    const event = transaction.annotation(Transaction.userEvent);
    return event !== undefined && event !== COMPLETE;
  });
}

function px(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function ComposerEditor(props: ComposerEditorProps) {
  const { ref, initialText, label, placeholder, hidden, controls, activeDescendant } = props;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Outlives the view, which React's development double mount creates twice.
  const text = useRef(initialText);
  const [empty, setEmpty] = useState(initialText === '');
  const [parts] = useState(() => ({ undo: new Compartment(), attributes: new Compartment() }));

  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  useLayoutEffect(() => {
    if (host.current === null) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: text.current,
        selection: { anchor: text.current.length },
        extensions: [
          Prec.highest(
            EditorView.domEventHandlers({
              keydown: (event) =>
                !event.isComposing && event.keyCode !== 229 && latest.current.onKeyDown(event),
              paste: (event) => latest.current.onPaste(event),
              // The conversation pane attaches dropped files. Left to itself
              // the editor would also type their contents into the draft.
              drop: (event) => hasDraggedFiles(event.dataTransfer),
            }),
          ),
          keys,
          parts.undo.of(history()),
          parts.attributes.of([]),
          composerMarkdown(),
          EditorView.lineWrapping,
          geometry,
          EditorView.updateListener.of((update) => {
            const caret = update.state.selection.main.from;
            const report = () => {
              if (update.docChanged) {
                text.current = update.state.doc.toString();
                setEmpty(text.current === '');
                latest.current.onChange(text.current, caret);
              } else if (update.selectionSet) latest.current.onCaret(caret);
            };
            // React does not know these come from typing, and would render them
            // after an Enter that follows at once: the message would lose its
            // last letters, or the palette would not have opened yet.
            if (madeByHand(update)) flushSync(report);
            else report();
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [parts]);

  useEffect(() => {
    view.current?.dispatch({
      effects: parts.attributes.reconfigure(
        EditorView.contentAttributes.of({
          'aria-label': label,
          'aria-placeholder': placeholder,
          // The library turns these off, which suits code and not a message.
          spellcheck: 'true',
          autocorrect: 'on',
          autocapitalize: 'sentences',
          ...(controls === undefined ? {} : { 'aria-controls': controls }),
          ...(activeDescendant === undefined ? {} : { 'aria-activedescendant': activeDescendant }),
        }),
      ),
    });
  }, [parts, label, placeholder, controls, activeDescendant]);

  useImperativeHandle(
    ref,
    (): ComposerEditorHandle => ({
      get text() {
        return text.current;
      },
      get selection() {
        const { from, to } = view.current?.state.selection.main ?? { from: 0, to: 0 };
        return { from, to };
      },
      focus: () => view.current?.focus(),
      edit: ({ draft, caret }) =>
        view.current?.dispatch({
          changes: { from: 0, to: view.current.state.doc.length, insert: draft },
          selection: { anchor: caret },
          scrollIntoView: true,
          userEvent: COMPLETE,
        }),
      reset: (next) => {
        const editor = view.current;
        if (editor === null) return;
        const insert = editor.state.toText(next);
        editor.dispatch({
          changes: { from: 0, to: editor.state.doc.length, insert },
          selection: { anchor: insert.length },
          // Taking the undo history out and putting it back starts a new one.
          effects: parts.undo.reconfigure([]),
        });
        editor.dispatch({ effects: parts.undo.reconfigure(history()) });
      },
      measureAt: (width) => {
        const box = host.current;
        const content = view.current?.contentDOM;
        if (box === null || content === undefined) return { height: 0, oneLine: 0 };
        // Measured on the box itself, so fonts and wrapping are exactly its
        // own, and put back in the same pass, so nothing is painted between.
        const previous = box.style.width;
        box.style.width = `${Math.max(width, 0)}px`;
        const { height } = content.getBoundingClientRect();
        box.style.width = previous;
        const style = getComputedStyle(content);
        return {
          height,
          oneLine: px(style.lineHeight) + px(style.paddingTop) + px(style.paddingBottom),
        };
      },
    }),
    [parts],
  );

  return (
    <div
      ref={host}
      hidden={hidden}
      data-composer-slot={hidden === true ? undefined : 'text'}
      className="crewaid-composer-editor relative min-w-0 text-callout leading-[22px] text-field-foreground"
    >
      {empty ? (
        <span
          aria-hidden
          dir="auto"
          data-composer-placeholder
          className="pointer-events-none absolute inset-x-0 top-0 truncate px-1 py-[7px] text-field-placeholder"
        >
          {placeholder}
        </span>
      ) : null}
    </div>
  );
}
