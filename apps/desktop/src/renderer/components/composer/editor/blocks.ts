import { insertNewlineKeepIndent } from '@codemirror/commands';
import { insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import {
  findClusterBreak,
  type EditorState,
  type Line,
  type StateCommand,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { hiddenIn, pairsAround, rowAt, shownIn, shownText, type Prefix } from './drawing';
import { outdentItem } from './listIndent';
import { continued, pendingFormats, setPending } from './pending';
import { inCodeBlock, nodeAround } from './tree';
import { arranged } from './typing';

/**
 * New lines and deletion, where a line's bullet, number or quote bar is
 * something the person sees and its Markdown is not.
 */

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

function run(state: EditorState, command: StateCommand): Transaction | null {
  let result: Transaction | null = null;
  command({
    state,
    dispatch: (transaction) => {
      result = transaction;
    },
  });
  return result;
}

/**
 * Takes the last marker off the start of a line. In Markdown a line of text
 * right under a list item belongs to that item, so a blank line keeps the two
 * apart, and another keeps the items below in a list of their own.
 */
function withoutMarker(state: EditorState, line: Line, prefix: Prefix): TransactionSpec {
  const { doc } = state;
  const row = rowAt(state, line.from);
  const rest = doc.sliceString(prefix.to, line.to);
  const inside = (number: number) => {
    if (number < 1 || number > doc.lines) return false;
    const other = rowAt(state, doc.line(number).from);
    return prefix.kind === 'item' ? other.depth > 0 : other.quotes >= row.quotes;
  };
  const outer = /^(?:[ \t]*>[ \t]?)*/.exec(line.text.slice(0, prefix.mark - line.from))?.[0] ?? '';
  const blank = outer.trimEnd();
  const before = prefix.kind !== 'heading' && inside(line.number - 1) ? `${blank}\n` : '';
  const after = prefix.kind === 'item' && inside(line.number + 1) ? `\n${blank}` : '';
  return {
    changes: { from: line.from, to: line.to, insert: before + outer + rest + after },
    selection: { anchor: line.from + before.length + outer.length },
  };
}

/**
 * The draft with its formatting closed before the caret and opened again after
 * it, and how long that opening is.
 */
function splitFormatting(state: EditorState): { split: Transaction; reopened: number } {
  let at = state.selection.main.head;
  let around = pairsAround(state, at);
  for (let [pair] = around; pair !== undefined; [pair] = around) {
    if (shownText(state, at, pair.end).trim() === '') at = pair.to;
    else if (shownText(state, pair.start, at).trim() === '') at = pair.from;
    else break;
    around = pairsAround(state, at);
  }
  if (around.length === 0)
    return { split: state.update({ selection: { anchor: at } }), reopened: 0 };
  const line = state.doc.lineAt(at);
  const before = /[ \t]*$/.exec(line.text.slice(0, at - line.from))?.[0].length ?? 0;
  const after = /^[ \t]*/.exec(line.text.slice(at - line.from))?.[0].length ?? 0;
  const closing = around.map((pair) => state.sliceDoc(pair.end, pair.to)).join('');
  const opening = around
    .map((pair) => state.sliceDoc(pair.from, pair.start))
    .reverse()
    .join('');
  return {
    split: state.update({
      changes: { from: at - before, to: at + after, insert: closing + opening },
      selection: { anchor: at - before + closing.length },
    }),
    reopened: opening.length,
  };
}

/** An empty item above the one whose first word the caret is at. */
const itemAbove: StateCommand = ({ state, dispatch }) => {
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const { prefix } = rowAt(state, head);
  if (prefix?.kind !== 'item' || head !== prefix.to) return false;
  const item = line.text.slice(0, prefix.to - line.from).replace(/\[[xX]\]/, '[ ]');
  dispatch(
    state.update({
      changes: { from: line.from, insert: `${item}\n` },
      selection: { anchor: head + item.length + 1 },
    }),
  );
  return true;
};

/** A new line: the next item in a list or quote, an ordinary line elsewhere. */
export const newLine: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  const line = state.doc.lineAt(main.head);
  const { prefix, depth } = rowAt(state, main.head);
  const last = { scrollIntoView: true, userEvent: 'input', annotations: arranged.of(true) };
  if (main.empty && prefix !== null && line.text.slice(prefix.to - line.from).trim() === '') {
    // On an empty item or quote line it means "enough of this".
    if (prefix.kind === 'item' && depth > 1 && outdentItem({ state, dispatch })) return true;
    if (prefix.kind === 'item' || prefix.kind === 'quote') {
      dispatch(state.update(withoutMarker(state, line, prefix), last));
      return true;
    }
  }
  const emptied = main.empty
    ? state.update({})
    : state.update({
        changes: { from: main.from, to: main.to },
        selection: { anchor: main.from },
        userEvent: 'delete.selection',
      });
  const { split, reopened } = splitFormatting(emptied.state);
  const added =
    run(split.state, itemAbove) ??
    run(split.state, continueMarkup) ??
    run(split.state, insertNewlineKeepIndent) ??
    split;
  dispatch(
    state.update(
      {
        changes: emptied.changes.compose(split.changes).compose(added.changes),
        selection: { anchor: added.newSelection.main.head + reopened },
      },
      last,
    ),
  );
  return true;
};

/** What Backspace does where a line's words begin, or null when that is nothing special. */
function backspaceAtStart(state: EditorState, line: Line): TransactionSpec | null {
  const { prefix, quotes, depth } = rowAt(state, line.from);
  const above = line.number > 1 ? state.doc.line(line.number - 1) : null;
  const join = (from: Line): TransactionSpec => ({
    changes: { from: from.to, to: prefix?.to ?? line.from },
    selection: { anchor: from.to },
  });
  if (prefix === null) {
    const block =
      above === null
        ? null
        : nodeAround(state, above.to, above.to, -1, ({ name }) => name === 'FencedCode');
    if (above === null || block === null) return above === null ? {} : join(above);
    const closed = block.getChildren('CodeMark').length > 1;
    // The first line of a fenced code block: the fences go and the code stays.
    if (block.from >= above.from) {
      const last = state.doc.lineAt(block.to);
      return {
        changes: [
          { from: above.from, to: line.from },
          ...(closed ? [{ from: Math.max(last.from - 1, line.from), to: last.to }] : []),
        ],
        selection: { anchor: above.from },
      };
    }
    // Right under one: words joined to its last fence would open it again.
    if (closed && state.doc.lineAt(block.to).number === above.number && line.length > 0)
      return { selection: { anchor: above.from - 1 } };
    return join(above);
  }
  const outer = above === null ? null : rowAt(state, above.from);
  const empty = state.sliceDoc(prefix.to, line.to).trim() === '';
  if (above !== null && outer !== null) {
    if (prefix.kind === 'indent') return join(above);
    if (prefix.kind === 'quote' && outer.quotes >= quotes) return join(above);
    if (prefix.kind === 'item' && empty && outer.depth > 0) return join(above);
  }
  if (prefix.kind === 'heading' || prefix.kind === 'indent')
    return {
      changes: { from: prefix.mark, to: prefix.to },
      selection: { anchor: prefix.mark },
    };
  if (prefix.kind === 'item' && depth > 1) {
    const back = run(state, outdentItem);
    if (back !== null) return { changes: back.changes, selection: back.newSelection };
  }
  return withoutMarker(state, line, prefix);
}

/** Steps over hidden markers that touch `position`. */
function overHidden(state: EditorState, position: number, back: boolean): number {
  let at = position;
  for (;;) {
    const gap = hiddenIn(state, at, at).find(
      ({ from, to }) => from < to && (back ? to === at : from === at),
    );
    if (gap === undefined) return at;
    at = back ? gap.from : gap.to;
  }
}

export const backspace: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  if (!main.empty) return false;
  const at = overHidden(state, main.head, true);
  const line = state.doc.lineAt(at);
  if (at === line.from) {
    const spec = backspaceAtStart(state, line);
    if (spec === null) return false;
    dispatch(
      state.update(spec, {
        scrollIntoView: true,
        userEvent: 'delete.backward',
        annotations: arranged.of(true),
      }),
    );
    return true;
  }
  const formats = pendingFormats(state);
  const before = formats.length > 0 ? continued(state, main.head) : null;
  if (before !== null && before.space !== '') {
    // Back over the space that was typed after a phrase still being written.
    const anchor = before.space.length === 1 ? before.end : at - 1;
    dispatch(
      state.update({
        changes: { from: at - 1, to: at },
        selection: { anchor },
        effects: before.space.length === 1 ? [] : setPending.of(formats),
        scrollIntoView: true,
        userEvent: 'delete.backward',
        annotations: arranged.of(true),
      }),
    );
    return true;
  }
  if (at === main.head) return false;
  const from = line.from + findClusterBreak(line.text, at - line.from, false);
  dispatch(
    state.update({
      changes: { from, to: at },
      selection: { anchor: from },
      scrollIntoView: true,
      userEvent: 'delete.backward',
    }),
  );
  return true;
};

export const deleteForward: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  if (!main.empty) return false;
  const at = overHidden(state, main.head, false);
  const line = state.doc.lineAt(at);
  let to = line.from + findClusterBreak(line.text, at - line.from, true);
  if (at === line.to) {
    if (line.number === state.doc.lines) return true;
    // The next line joins this one without its bullet.
    to = rowAt(state, line.to + 1).prefix?.to ?? line.to + 1;
  }
  dispatch(
    state.update({
      changes: { from: at, to },
      scrollIntoView: true,
      userEvent: 'delete.forward',
    }),
  );
  return true;
};

const WORD_BEFORE = /(?:[\p{L}\p{N}\p{M}_]+|[^\s\p{L}\p{N}\p{M}_]+)?\s*$/u;
const WORD_AFTER = /^\s*(?:[\p{L}\p{N}\p{M}_]+|[^\s\p{L}\p{N}\p{M}_]+)?/u;

/** Deletes a word of what is shown. The library's own would stop at a hidden marker. */
function deleteWord(back: boolean): StateCommand {
  return ({ state, dispatch }) => {
    const { main } = state.selection;
    if (!main.empty) return false;
    const line = state.doc.lineAt(main.head);
    const start = Math.min(rowAt(state, main.head).prefix?.to ?? line.from, main.head);
    const parts = back ? shownIn(state, start, main.head) : shownIn(state, main.head, line.to);
    const text = parts.map(({ from, to }) => state.sliceDoc(from, to)).join('');
    let left = (back ? WORD_BEFORE : WORD_AFTER).exec(text)?.[0].length ?? 0;
    if (left === 0) return (back ? backspace : deleteForward)({ state, dispatch });
    let edge = main.head;
    for (const { from, to } of back ? parts.reverse() : parts) {
      const taken = Math.min(left, to - from);
      edge = back ? to - taken : from + taken;
      left -= taken;
      if (left === 0) break;
    }
    const last = parts[0];
    dispatch(
      state.update({
        changes: back
          ? { from: edge, to: last?.to ?? main.head }
          : { from: last?.from ?? main.head, to: edge },
        ...(back ? { selection: { anchor: edge } } : {}),
        scrollIntoView: true,
        userEvent: back ? 'delete.backward' : 'delete.forward',
      }),
    );
    return true;
  };
}

export const deleteWordBackward = deleteWord(true);
export const deleteWordForward = deleteWord(false);

/** What to send: the draft without a list item that has no words yet. */
export function finished(state: EditorState): string {
  const { doc } = state;
  const line = doc.line(doc.lines);
  const { prefix } = rowAt(state, doc.length);
  const started = prefix?.kind === 'item' && state.sliceDoc(prefix.to).trim() === '';
  return started && !inCodeBlock(state, line.from) && line.number > 1
    ? doc.sliceString(0, line.from - 1)
    : doc.toString();
}
