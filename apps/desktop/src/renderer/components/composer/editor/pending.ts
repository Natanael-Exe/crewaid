import { StateEffect, StateField, type EditorState } from '@codemirror/state';
import { pairsOf, type Pair } from './drawing';

/**
 * Formatting that is switched on and has no words yet.
 *
 * Markdown has no way to write it: `****` is four stars, and `**big **` is not
 * bold. So it is kept beside the draft until the next word arrives, and the
 * draft is valid Markdown after every key.
 */

export interface Format {
  readonly node: string;
  readonly marker: string;
}
export const BOLD: Format = { node: 'StrongEmphasis', marker: '**' };
export const ITALIC: Format = { node: 'Emphasis', marker: '*' };
const STRIKE: Format = { node: 'Strikethrough', marker: '~~' };
export const CODE: Format = { node: 'InlineCode', marker: '`' };
/** Code goes innermost, because inside it a marker is a character. */
const NESTING = [BOLD, ITALIC, STRIKE, CODE];

/** Formatting that a space at either end undoes. */
export const isEmphasis = ({ name }: Pair) =>
  name === BOLD.node || name === ITALIC.node || name === STRIKE.node;

export const setPending = StateEffect.define<readonly Format[]>();

interface Pending {
  readonly formats: readonly Format[];
  /** Where the words will start. */
  readonly from: number;
}

export const pending = StateField.define<Pending | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects)
      if (effect.is(setPending))
        return effect.value.length === 0
          ? null
          : { formats: effect.value, from: transaction.newSelection.main.head };
    if (value === null) return null;
    if (transaction.docChanged && transaction.isUserEvent('input.type.compose'))
      return { ...value, from: transaction.changes.mapPos(value.from, -1) };
    return transaction.docChanged || transaction.selection !== undefined ? null : value;
  },
});

export function pendingFormats(state: EditorState): readonly Format[] {
  return state.field(pending)?.formats ?? [];
}

export function formatsOf(pairs: readonly Pair[]): Format[] {
  return NESTING.filter(({ node }) => pairs.some(({ name }) => name === node));
}

export function wrapped(words: string, formats: readonly Format[]) {
  const markers = NESTING.filter((format) => formats.includes(format)).map(({ marker }) => marker);
  const open = markers.join('');
  return { text: open + words + markers.reverse().join(''), wordsEnd: open.length + words.length };
}

/** The pairs that all close at `position`, one inside the other, the innermost first. */
export function closedAt(state: EditorState, position: number): Pair[] {
  const closed: Pair[] = [];
  let at = position;
  for (const pair of pairsOf(state))
    if (pair.to === at) {
      closed.unshift(pair);
      at = pair.end;
    }
  return closed;
}

/** The emphasis that opens at `position`, or null. */
export function openedAt(state: EditorState, position: number, format: Format): Pair | null {
  return pairsOf(state).find(({ from, name }) => from === position && name === format.node) ?? null;
}

/** The formatted words before `position` that the pending formatting goes on from, or null. */
export function continued(state: EditorState, position: number) {
  const formats = pendingFormats(state);
  const line = state.doc.lineAt(position);
  const space = /[ \t]*$/.exec(line.text.slice(0, position - line.from))?.[0] ?? '';
  const closed = closedAt(state, position - space.length);
  const same = formatsOf(closed);
  const [innermost] = closed;
  if (innermost === undefined || same.length !== formats.length || same.length !== closed.length)
    return null;
  return same.every((format) => formats.includes(format)) ? { end: innermost.end, space } : null;
}
