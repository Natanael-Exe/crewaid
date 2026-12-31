import { insertNewlineKeepIndent } from '@codemirror/commands';
import { insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  type ChangeSpec,
  type EditorState,
  type StateCommand,
  type TransactionSpec,
} from '@codemirror/state';
import type { MarkdownNode } from './markdown';

/**
 * The message box's formatting keys. They add and remove the Markdown markers
 * a person would have typed, so the draft is still plain text afterwards.
 */

type Format = { readonly node: string; readonly marker: string };
const BOLD: Format = { node: 'StrongEmphasis', marker: '**' };
const ITALIC: Format = { node: 'Emphasis', marker: '*' };
const CODE: Format = { node: 'InlineCode', marker: '`' };

/** What starts a line before its words: quotes, a list marker, a checkbox, a heading. */
const LINE_MARKUP = /^[\s>]*(?:(?:[-+*]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)?(?:#{1,6}\s+)?/;

function isCodeBlock(node: MarkdownNode): boolean {
  return node.name === 'FencedCode' || node.name === 'CodeBlock';
}

/** The innermost node around `from`–`to` that `matches`, or null. */
export function nodeAround(
  state: EditorState,
  from: number,
  to: number,
  side: -1 | 1,
  matches: (node: MarkdownNode) => boolean,
): MarkdownNode | null {
  for (
    let node: MarkdownNode | null = syntaxTree(state).resolveInner(from, side);
    node !== null;
    node = node.parent
  )
    if (node.from <= from && node.to >= to && matches(node)) return node;
  return null;
}

export function inCodeBlock(state: EditorState, position: number): boolean {
  return nodeAround(state, position, position, -1, isCodeBlock) !== null;
}

/** Deletes the markers at both ends of a formatted node. */
function unwrap(node: MarkdownNode): ChangeSpec[] {
  return [node.firstChild, node.lastChild].flatMap((mark) =>
    mark === null ? [] : [{ from: mark.from, to: mark.to }],
  );
}

function repeated(text: string, character: string): number {
  let count = 0;
  while (text[count] === character) count += 1;
  return count;
}

function toggleAtCaret(
  state: EditorState,
  caret: number,
  { node: name, marker }: Format,
): TransactionSpec {
  if (inCodeBlock(state, caret)) return {};
  const line = state.doc.lineAt(caret);
  const before = line.text.slice(0, caret - line.from);
  const after = line.text.slice(caret - line.from);
  const size = marker.length;
  const character = marker.charAt(0);

  // Between a pair with nothing in it yet: `**|**`. Bold and italic share a
  // character, so an odd run holds an italic pair and two or more a bold one.
  const run = Math.min(
    repeated([...before].reverse().join(''), character),
    repeated(after, character),
  );
  if (marker === ITALIC.marker ? run % 2 === 1 : run >= size)
    return { changes: { from: caret - size, to: caret + size } };

  const node = nodeAround(state, caret, caret, -1, (candidate) => candidate.name === name);
  const closing = node?.lastChild ?? null;
  if (node !== null && closing !== null && node.from < caret && caret < node.to)
    // Pressed again at the end of the formatted words, it means "enough".
    return caret === closing.from
      ? { selection: EditorSelection.cursor(closing.to) }
      : { changes: unwrap(node) };

  // The same press after a trailing space. Markdown does not close a pair on a
  // space, so the marker is still loose text; the space moves out past it.
  const space = /\s+$/.exec(before)?.[0] ?? '';
  const loose = !syntaxTree(state).resolveInner(caret, 1).name.endsWith('Mark');
  if (space !== '' && loose && after.startsWith(marker) && before.includes(marker))
    return {
      changes: { from: caret - space.length, to: caret + size, insert: marker + space },
      selection: EditorSelection.cursor(caret + size),
    };

  return {
    changes: { from: caret, insert: marker + marker },
    selection: EditorSelection.cursor(caret + size),
  };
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

function wrap(state: EditorState, { from, to }: Piece, format: Format): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  // Formatting of the same kind that starts or ends in the piece joins it.
  syntaxTree(state).iterate({
    from,
    to,
    enter: ({ name, node }) => {
      if (name !== format.node || node.to <= from || node.from >= to) return;
      from = Math.min(from, node.from);
      to = Math.max(to, node.to);
      changes.push(...unwrap(node));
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
  const changes = state.changes(
    formatted.every((node) => node !== null)
      ? // Two lines cannot share a node, but one node can hold the whole selection.
        formatted.flatMap((node) => (node === null ? [] : unwrap(node)))
      : pieces.flatMap((piece, index) =>
          formatted[index] === null ? wrap(state, piece, format) : [],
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
    dispatch(state.update(change, { scrollIntoView: true, userEvent: 'input.format' }));
    return true;
  };
}

export const toggleBold = toggle(BOLD);
export const toggleItalic = toggle(ITALIC);
export const toggleCode = toggle(CODE);

// An empty second item ends the list at once; the default first spreads it out.
const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

/** A new line: the next item in a list or quote, an ordinary line elsewhere. */
export const newLine: StateCommand = (target) =>
  continueMarkup(target) || insertNewlineKeepIndent(target);
