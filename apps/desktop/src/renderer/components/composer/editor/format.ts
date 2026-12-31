import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  type ChangeSpec,
  type EditorState,
  type StateCommand,
  type TransactionSpec,
} from '@codemirror/state';
import { pairsAround, shownText } from './drawing';
import {
  BOLD,
  closedAt,
  CODE,
  formatsOf,
  ITALIC,
  openedAt,
  pendingFormats,
  setPending,
  type Format,
} from './pending';
import { inCodeBlock, nodeAround, type MarkdownNode } from './tree';

/**
 * The message box's formatting keys. They add and remove the Markdown markers
 * a person would have typed, so the draft is still plain text afterwards.
 */

/** What starts a line before its words: quotes, a list marker, a checkbox, a heading. */
const LINE_MARKUP = /^[\s>]*(?:(?:[-+*]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)?(?:#{1,6}\s+)?/;

/** Deletes the markers at both ends of a formatted node. */
function unwrap(node: MarkdownNode): ChangeSpec[] {
  return [node.firstChild, node.lastChild].flatMap((mark) =>
    mark === null ? [] : [{ from: mark.from, to: mark.to }],
  );
}

/**
 * With nothing selected the key switches formatting on or off for the words
 * typed next. Inside formatted words, away from their end, it clears them.
 */
function toggleAtCaret(state: EditorState, caret: number, format: Format): TransactionSpec {
  if (inCodeBlock(state, caret)) return {};
  const on = pendingFormats(state);
  if (on.length > 0)
    return {
      effects: setPending.of(
        on.includes(format) ? on.filter((other) => other !== format) : [...on, format],
      ),
    };
  const around = pairsAround(state, caret);
  const code = around.find(({ name }) => name === CODE.node);
  // Inside code a marker is a character.
  if (code !== undefined && format !== CODE) {
    if (shownText(state, caret, code.end) !== '') return {};
    const change = toggleAtCaret(state, code.to, format);
    return change.changes === undefined
      ? { selection: EditorSelection.cursor(code.to), ...change }
      : change;
  }
  const inside = around.find(({ name }) => name === format.node);
  if (inside !== undefined) {
    if (shownText(state, caret, inside.end) !== '')
      return {
        changes: [
          { from: inside.from, to: inside.start },
          { from: inside.end, to: inside.to },
        ],
      };
    // Stepping out of it also leaves what is inside it, which stays on.
    const left = around.slice(0, around.indexOf(inside));
    return {
      selection: EditorSelection.cursor(inside.to),
      effects: setPending.of(formatsOf(left)),
    };
  }
  const closed = closedAt(state, caret).find(({ name }) => name === format.node);
  if (closed !== undefined) return { selection: EditorSelection.cursor(closed.end) };
  const opened = openedAt(state, caret, format);
  if (opened !== null) return { selection: EditorSelection.cursor(opened.start) };
  return { effects: setPending.of([format]) };
}

type Piece = { from: number; to: number };

/** The words of a selection, one piece per line: markers do not pair up across lines. */
function selectedPieces(state: EditorState, from: number, to: number, format: Format): Piece[] {
  const pieces: Piece[] = [];
  for (let position = from; position <= to;) {
    const line = state.doc.lineAt(position);
    position = line.to + 1;
    const markup = LINE_MARKUP.exec(line.text)?.[0].length ?? 0;
    const start = Math.max(from, line.from + markup);
    const words = state.sliceDoc(start, Math.max(start, Math.min(to, line.to)));
    if (words.trim() === '' || inCodeBlock(state, start)) continue;
    const piece = {
      from: start + words.length - words.trimStart().length,
      to: start + words.trimEnd().length,
    };
    // Inside inline code a marker is a character, so bold goes around the code.
    const code =
      format === CODE
        ? null
        : nodeAround(state, piece.from, piece.to, 1, (node) => node.name === CODE.node);
    pieces.push(code === null ? piece : { from: code.from, to: code.to });
  }
  return pieces;
}

function wrap(
  state: EditorState,
  { from, to }: Piece,
  format: Format,
  unwrapped: Set<number>,
): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  const line = state.doc.lineAt(from);
  // Formatting of the same kind that starts or ends in the piece joins it.
  // A multi-line node is unwrapped once without pulling the piece across lines.
  syntaxTree(state).iterate({
    from,
    to,
    enter: ({ name, node }) => {
      if (name !== format.node || node.to <= from || node.from >= to) return;
      if (node.from >= line.from && node.to <= line.to) {
        from = Math.min(from, node.from);
        to = Math.max(to, node.to);
      }
      if (!unwrapped.has(node.from)) {
        unwrapped.add(node.from);
        changes.push(...unwrap(node));
      }
    },
  });
  let open = format.marker;
  let close = format.marker;
  if (format === CODE) {
    const words = state.sliceDoc(from, to);
    const longest = Math.max(0, ...(words.match(/`+/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(longest + 1);
    const pad = words.startsWith('`') || words.endsWith('`') ? ' ' : '';
    open = fence + pad;
    close = pad + fence;
  }
  return [{ from, insert: open }, ...changes, { from: to, insert: close }];
}

function toggleSelection(state: EditorState, format: Format): TransactionSpec {
  const { from, to, anchor, head } = state.selection.main;
  const pieces = selectedPieces(state, from, to, format);
  const formatted = pieces.map((piece) =>
    nodeAround(state, piece.from, piece.to, 1, (node) => node.name === format.node),
  );
  const unwrapped = new Set<number>();
  const changes = state.changes(
    formatted.every((node) => node !== null)
      ? // Deduplicate nodes that span soft line breaks across multiple pieces.
        formatted.flatMap((node) => {
          if (node === null || unwrapped.has(node.from)) return [];
          unwrapped.add(node.from);
          return unwrap(node);
        })
      : pieces.flatMap((piece, index) =>
          formatted[index] === null ? wrap(state, piece, format, unwrapped) : [],
        ),
  );
  const start = changes.mapPos(from, 1);
  const end = Math.max(start, changes.mapPos(to, -1));
  return {
    changes,
    selection: anchor <= head ? { anchor: start, head: end } : { anchor: end, head: start },
  };
}

function toggle(format: Format): StateCommand {
  return ({ state, dispatch }) => {
    const { main } = state.selection;
    const change = main.empty
      ? toggleAtCaret(state, main.head, format)
      : toggleSelection(state, format);
    const next = state.update(change, { scrollIntoView: true, userEvent: 'input.format' });
    // Markdown cannot make every selection bold: not `!` in the middle of a
    // word. The key then does nothing, instead of leaving stars on screen.
    const same =
      shownText(next.state, 0, next.newDoc.length) === shownText(state, 0, state.doc.length);
    if (same) dispatch(next);
    return true;
  };
}

export const toggleBold = toggle(BOLD);
export const toggleItalic = toggle(ITALIC);
export const toggleCode = toggle(CODE);
