import { syntaxTree } from '@codemirror/language';
import type { EditorState, Line } from '@codemirror/state';

/** Questions about the parsed draft that more than one part of the message box asks. */

export type MarkdownNode = ReturnType<typeof syntaxTree>['topNode'];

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

export function isCodeBlock({ name }: { readonly name: string }): boolean {
  return name === 'FencedCode' || name === 'CodeBlock';
}

export function inCodeBlock(state: EditorState, position: number): boolean {
  return nodeAround(state, position, position, -1, isCodeBlock) !== null;
}

/** Where a list item's marker is. The item itself starts before its indentation. */
export function markerOf(state: EditorState, item: MarkdownNode): { line: Line; column: number } {
  const position = item.getChild('ListMark')?.from ?? item.from;
  const line = state.doc.lineAt(position);
  return { line, column: position - line.from };
}

/** The column where a list item's words start, given the text from its marker on. */
export function wordsColumn(column: number, fromMarker: string): number {
  const [, marker = '', space = ''] = /^(\S+)( *)/.exec(fromMarker) ?? [];
  const written = fromMarker.length > marker.length + space.length;
  return column + marker.length + (written && space.length <= 4 ? space.length : 1);
}
