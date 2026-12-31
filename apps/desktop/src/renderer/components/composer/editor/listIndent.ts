import { syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, Line, StateCommand } from '@codemirror/state';
import { inCodeBlock, nodeAround } from './format';
import type { MarkdownNode } from './markdown';

/**
 * Tab and Shift+Tab in a list.
 *
 * An item nests only when it is indented to where the words of the item before
 * it start, which is two columns after `-` and three after `1.`, so the step is
 * measured, not fixed. The numbers move with it: Markdown starts a list inside
 * an item only at 1, and `2.` there would be read as words.
 */

const isItem = (node: MarkdownNode) => node.name === 'ListItem';

/** The list item a line belongs to, or null. */
function itemOnLine(state: EditorState, position: number): MarkdownNode | null {
  const line = state.doc.lineAt(position);
  const start = line.from + (/^[\s>]*/.exec(line.text)?.[0].length ?? 0);
  return inCodeBlock(state, start) ? null : nodeAround(state, start, start, 1, isItem);
}

/** An item and the items around it, innermost first. */
function itemsAround(item: MarkdownNode | null): MarkdownNode[] {
  const items: MarkdownNode[] = [];
  for (let node = item; node !== null; node = node.parent) if (isItem(node)) items.push(node);
  return items;
}

/** The first and last of the sibling items that hold the whole selection. */
function selectedItems(state: EditorState): { first: MarkdownNode; last: MarkdownNode } | null {
  const { from, to } = state.selection.main;
  const ends = itemsAround(itemOnLine(state, to));
  for (const first of itemsAround(itemOnLine(state, from))) {
    const last = ends.find(
      ({ parent }) => parent?.from === first.parent?.from && parent?.to === first.parent?.to,
    );
    if (last !== undefined) return { first, last };
  }
  return null;
}

function siblingBefore(item: MarkdownNode): MarkdownNode | null {
  let node = item.prevSibling;
  while (node !== null && !isItem(node)) node = node.prevSibling;
  return node;
}

/** Where an item's marker is. The item itself starts before its indentation. */
function markerOf(state: EditorState, item: MarkdownNode): { line: Line; column: number } {
  const position = item.getChild('ListMark')?.from ?? item.from;
  const line = state.doc.lineAt(position);
  return { line, column: position - line.from };
}

/** The column where an item's words start, given the text from its marker on. */
function wordsColumn(column: number, fromMarker: string): number {
  const [, marker = '', space = ''] = /^(\S+)( *)/.exec(fromMarker) ?? [];
  const written = fromMarker.length > marker.length + space.length;
  return column + marker.length + (written && space.length <= 4 ? space.length : 1);
}

/** Every line of the outermost list that starts an item. */
function itemLines(state: EditorState, item: MarkdownNode): Line[] {
  const outermost = itemsAround(item).at(-1)?.parent ?? item;
  const lines = new Map<number, Line>();
  syntaxTree(state).iterate({
    from: outermost.from,
    to: outermost.to,
    enter: (node) => {
      if (node.name !== 'ListMark') return;
      const line = state.doc.lineAt(node.from);
      lines.set(line.number, line);
    },
  });
  return [...lines.values()];
}

const ITEM = /^([\s>]*)(?:(\d{1,9})([.)])|[-+*])(?=\s|$)/;

/**
 * Number changes for a list whose lines are about to shift by `shiftOf`.
 * The outermost list keeps the number it starts from.
 */
function renumber(lines: readonly Line[], shiftOf: (line: Line) => number): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  const open: { column: number; words: number; punctuation: string | undefined; next: number }[] =
    [];
  for (const line of lines) {
    const match = ITEM.exec(line.text);
    if (match === null) continue;
    const [, indent = '', digits, punctuation] = match;
    const column = indent.length + shiftOf(line);
    const words = wordsColumn(column, line.text.slice(indent.length));
    while (open.length > 0 && column < (open.at(-1)?.column ?? 0)) open.pop();
    const above = open.at(-1);
    const sibling = above !== undefined && column < above.words ? above : undefined;
    const nested = open.length > (sibling === undefined ? 0 : 1);
    const number =
      sibling !== undefined && sibling.punctuation === punctuation
        ? sibling.next
        : nested
          ? 1
          : Number(digits ?? 1);
    if (sibling !== undefined) open.pop();
    open.push({ column, words, punctuation, next: number + 1 });
    if (digits === undefined || Number(digits) === number) continue;
    const from = line.from + indent.length;
    changes.push({ from, to: from + digits.length, insert: String(number) });
  }
  return changes;
}

function move(
  state: EditorState,
  { first, last }: { first: MarkdownNode; last: MarkdownNode },
  toColumn: number,
) {
  const { line: firstLine, column } = markerOf(state, first);
  const step = toColumn - column;
  const endLine = state.doc.lineAt(last.to).number;
  const shifts = new Map<number, number>();
  const changes: ChangeSpec[] = [];
  for (let number = firstLine.number; number <= endLine; number += 1) {
    const line = state.doc.line(number);
    const indent = /^[\s>]*/.exec(line.text)?.[0].length ?? 0;
    if (indent === line.length) continue;
    if (step > 0) {
      changes.push({ from: line.from + Math.min(column, indent), insert: ' '.repeat(step) });
      shifts.set(number, step);
    } else {
      const spaces = /^ */.exec(line.text.slice(toColumn, column))?.[0].length ?? 0;
      changes.push({ from: line.from + toColumn, to: line.from + toColumn + spaces });
      shifts.set(number, -spaces);
    }
  }
  const all = state.changes([
    ...changes,
    ...renumber(itemLines(state, first), (line) => shifts.get(line.number) ?? 0),
  ]);
  return state.update({
    changes: all,
    selection: state.selection.map(all, 1),
    scrollIntoView: true,
    userEvent: 'input.indent',
  });
}

/** Nests the selected items under the one before them. Declines when there is none. */
export const indentItem: StateCommand = ({ state, dispatch }) => {
  const items = selectedItems(state);
  const parent = items === null ? null : siblingBefore(items.first);
  if (items === null || parent === null) return false;
  const { line, column } = markerOf(state, parent);
  dispatch(move(state, items, wordsColumn(column, line.text.slice(column))));
  return true;
};

/** Moves the selected items out of the item they are under. Declines at the top. */
export const outdentItem: StateCommand = ({ state, dispatch }) => {
  const items = selectedItems(state);
  const parent = items?.first.parent?.parent ?? null;
  if (items === null || parent === null || !isItem(parent)) return false;
  dispatch(move(state, items, markerOf(state, parent).column));
  return true;
};
