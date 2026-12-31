import {
  Annotation,
  EditorState,
  Transaction,
  type ChangeSpec,
  type Extension,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { pairsAround, pairsOf, rowAt, shownText, type Pair } from './drawing';
import {
  CODE,
  continued,
  formatsOf,
  isEmphasis,
  pending,
  pendingFormats,
  setPending,
  wrapped,
} from './pending';

/**
 * Typing and deleting next to markers that are not shown.
 *
 * A person who selects half a bold phrase and deletes it did not ask for its
 * closing `**` to go. Every edit made by hand passes through here, which keeps
 * the markers that still have words, drops the ones that do not, and keeps
 * spaces outside them.
 */

/** An edit that already deals with the markers itself. */
export const arranged = Annotation.define<boolean>();

/** Typing, pasting or deleting, as opposed to the box's own list and format keys. */
function isMadeByHand(transaction: Transaction): boolean {
  return (
    transaction.docChanged &&
    // Moving the text under an input method would end its composition.
    !transaction.isUserEvent('input.type.compose') &&
    ['delete', 'input.type', 'input.paste', 'input.drop'].some((event) =>
      transaction.isUserEvent(event),
    )
  );
}

interface Edit {
  readonly from: number;
  readonly to: number;
  readonly inserted: number;
}

/** A deletion, grown over the pairs it leaves without words. */
function grown({ from, to, inserted }: Edit, pairs: readonly Pair[]) {
  // The innermost come last, so one pass from the end reaches the outermost.
  for (const pair of [...pairs].reverse()) {
    if (from > pair.start || to < pair.end) continue;
    // Words typed over a phrase take its place, unless its start went too.
    if (inserted > 0 && from > pair.from) continue;
    from = Math.min(from, pair.from);
    to = Math.max(to, pair.to);
  }
  return { from, to };
}

/** The markers inside `from`–`to` whose other half is outside it. */
function halfDeleted(state: EditorState, from: number, to: number, pairs: readonly Pair[]) {
  const marks = pairs
    .filter((pair) => pair.from < from || pair.to > to)
    .flatMap((pair) => [
      { from: pair.from, to: pair.start, opens: true },
      { from: pair.end, to: pair.to, opens: false },
    ])
    .filter((mark) => mark.from < to && mark.to > from)
    .sort((a, b) => a.from - b.from);
  // A phrase that ends where one of the same kind now begins goes on into it.
  for (let index = 0; index + 1 < marks.length; index += 1) {
    const [close, open] = [marks[index], marks[index + 1]];
    if (close === undefined || open === undefined || close.opens || !open.opens) continue;
    if (state.sliceDoc(close.from, close.to) !== state.sliceDoc(open.from, open.to)) continue;
    marks.splice(index, 2);
    index = Math.max(index - 2, -1);
  }
  return marks;
}

/** `pair` and the emphasis directly around it, sharing its markers at one end. */
function withOuter(pair: Pair, pairs: readonly Pair[], side: 'start' | 'end'): Pair[] {
  const run = [pair];
  for (const outer of [...pairs].reverse()) {
    const inner = run.at(-1) ?? pair;
    if (!isEmphasis(outer) || outer === inner) continue;
    if (side === 'end' ? outer.end === inner.to : outer.start === inner.from) run.push(outer);
  }
  return run;
}

const keepFormatting = EditorState.transactionFilter.of((transaction) => {
  if (!isMadeByHand(transaction) || transaction.annotation(arranged) === true) return transaction;
  const state = transaction.startState;
  const edits: Edit[] = [];
  transaction.changes.iterChanges((start, end, _from, _to, text) =>
    edits.push({ from: start, to: end, inserted: text.length }),
  );
  const [edit] = edits;
  if (edit === undefined || edits.length > 1) return transaction;

  const pairs = pairsOf(state);
  let { changes } = transaction;
  let { head } = transaction.newSelection.main;
  let rewritten = false;
  let { from, to } = edit;
  if (from < to) {
    const { prefix } = rowAt(state, to);
    const key = edit.inserted === 0 && state.selection.main.empty;
    // Deleting to the start of a line leaves its bullet, which has its own key.
    if (key && prefix !== null && to > prefix.to && from >= state.doc.lineAt(to).from)
      from = Math.max(from, prefix.to);
    ({ from, to } = grown({ from, to, inserted: edit.inserted }, pairs));
    const kept = halfDeleted(state, from, to, pairs);
    if (from !== edit.from || to !== edit.to || kept.length > 0) {
      const text = transaction.changes.mapPos(edit.from, -1);
      const parts: ChangeSpec[] = [
        { from, insert: transaction.newDoc.slice(text, text + edit.inserted) },
      ];
      let at = from;
      for (const mark of kept) {
        parts.push({ from: at, to: Math.max(at, mark.from) });
        at = Math.min(mark.to, to);
      }
      parts.push({ from: at, to });
      changes = state.changes(parts);
      head = from + edit.inserted;
      rewritten = true;
    }
  }

  // Markdown does not close a phrase on a space, or open one before it.
  const doc = changes.apply(state.doc);
  const moves: ChangeSpec[] = [];
  let held: ReturnType<typeof formatsOf> = [];
  const touched = pairs.filter(
    (pair) =>
      isEmphasis(pair) &&
      from <= pair.end &&
      to >= pair.start &&
      !(from <= pair.from && to >= pair.to) &&
      changes.mapPos(pair.end, 1) + (pair.to - pair.end) === changes.mapPos(pair.to, -1) &&
      changes.mapPos(pair.start, -1) - (pair.start - pair.from) === changes.mapPos(pair.from, 1),
  );
  for (const pair of touched) {
    const start = changes.mapPos(pair.start, -1);
    const end = changes.mapPos(pair.end, 1);
    const words = doc.sliceString(start, end);
    const closing = withOuter(pair, pairs, 'end');
    const opening = withOuter(pair, pairs, 'start');
    if (words.trim() === '') {
      if (touched.some((inner) => inner !== pair && inner.from >= pair.from && inner.to <= pair.to))
        continue;
      moves.push(
        { from: start - (pair.start - pair.from), to: start },
        { from: end, to: end + (pair.to - pair.end) },
      );
      if (head === end) held = formatsOf([pair]);
      head -= pair.start - pair.from;
      continue;
    }
    const after = words.length - words.trimEnd().length;
    if (after > 0 && !pairs.some((inner) => isEmphasis(inner) && inner.to === pair.end)) {
      const markers = state.sliceDoc(pair.end, closing.at(-1)?.to);
      moves.push({ from: end - after, insert: markers }, { from: end, to: end + markers.length });
      if (head === end) held = formatsOf(closing);
      if (head > end - after && head <= end) head += markers.length;
    }
    const before = words.length - words.trimStart().length;
    if (before > 0 && !pairs.some((inner) => isEmphasis(inner) && inner.from === pair.start)) {
      const markers = state.sliceDoc(opening.at(-1)?.from, pair.start);
      moves.push(
        { from: start - markers.length, to: start },
        { from: start + before, insert: markers },
      );
      if (head >= start && head <= start + before) head -= markers.length;
    }
  }
  if (moves.length > 0) {
    changes = changes.compose(EditorState.create({ doc }).changes(moves));
    rewritten = true;
  }
  if (!rewritten) return transaction;
  // A space typed with a shortcut on keeps that one on as well.
  if (held.length > 0) held = [...held, ...pendingFormats(transaction.state)];
  const event = transaction.annotation(Transaction.userEvent);
  return {
    changes,
    selection: { anchor: head },
    effects: held.length > 0 ? setPending.of(held) : [],
    scrollIntoView: true,
    ...(event === undefined ? {} : { userEvent: event }),
  };
});

const LAST_PUNCTUATION = /[\p{P}\p{S}\s]+$/u;
const FIRST_PUNCTUATION = /^[\p{P}\p{S}\s]+/u;
const MARKER = /[*_~`\\]/;

/**
 * Markdown does not read `**Note:**x` as bold: a phrase cannot end in
 * punctuation right before a letter, or start with it right after one. Text
 * without spaces between words, such as Chinese, does this all the time. The
 * punctuation then goes outside the markers; where that does not help either,
 * the markers go, because nobody typed the stars that would appear.
 */
const repairFormatting = EditorState.transactionFilter.of((transaction) => {
  if (!isMadeByHand(transaction)) return transaction;
  const { changes, startState } = transaction;
  // The whole line, because one phrase that no longer closes undoes the next.
  const near = pairsOf(startState).filter(
    (pair) =>
      (isEmphasis(pair) || pair.name === CODE.node) &&
      changes.touchesRange(
        startState.doc.lineAt(pair.from).from,
        startState.doc.lineAt(pair.to).to,
      ) !== false &&
      changes.touchesRange(pair.from, pair.start) !== 'cover' &&
      changes.touchesRange(pair.end, pair.to) !== 'cover',
  );
  if (near.length === 0) return transaction;
  const { state, newDoc: doc } = transaction;
  const { head } = transaction.newSelection.main;
  const moved = near
    .map((pair) => {
      const from = changes.mapPos(pair.from, 1);
      const to = changes.mapPos(pair.to, -1);
      const start = from + (pair.start - pair.from);
      const end = to - (pair.to - pair.end);
      const intact =
        start < end &&
        doc.sliceString(from, start) === startState.sliceDoc(pair.from, pair.start) &&
        doc.sliceString(end, to) === startState.sliceDoc(pair.end, pair.to);
      return intact ? { ...pair, from, start, end, to } : null;
    })
    .filter((pair) => pair !== null);
  const repairs: ChangeSpec[] = [];
  const still: Pair[] = [];
  for (const pair of moved) {
    const { name, from, start, end, to } = pair;
    const next = moved.find((other) => other.name === name && other.from === to);
    if (next !== undefined && doc.sliceString(end, to) === doc.sliceString(to, next.start)) {
      repairs.push({ from: end, to: next.start });
      break;
    }
    if (pairsOf(state).some((now) => now.name === name && now.from === from && now.to === to))
      continue;
    if (name === CODE.node) continue;
    const words = doc.sliceString(start, end);
    const last = LAST_PUNCTUATION.exec(words)?.[0] ?? '';
    const first = FIRST_PUNCTUATION.exec(words)?.[0] ?? '';
    const letter = (at: number) => /[^\s\p{P}\p{S}]/u.test(doc.sliceString(at, at + 1));
    const movable = (edge: string) =>
      edge !== '' && edge.length < words.length && !MARKER.test(edge);
    if (movable(last) && letter(to)) {
      repairs.push(
        { from: end - last.length, insert: doc.sliceString(end, to) },
        { from: end, to },
      );
      if (head === end) still.push(pair);
    } else if (movable(first) && from > 0 && letter(from - 1))
      repairs.push(
        { from, to: start },
        { from: start + first.length, insert: doc.sliceString(from, start) },
      );
    else repairs.push({ from, to: start }, { from: end, to });
  }
  if (repairs.length === 0) return transaction;
  const mended = state.changes(repairs);
  // Goes through here again, for a phrase around the one just repaired.
  const repaired = state.update({
    changes: mended,
    selection: { anchor: mended.mapPos(head, 1) },
    effects: still.length > 0 ? setPending.of(formatsOf(still)) : [],
    userEvent: 'input.type',
    annotations: arranged.of(true),
  });
  return [
    transaction,
    {
      changes: repaired.changes,
      selection: repaired.newSelection,
      effects: repaired.effects,
      sequential: true,
    },
  ];
});

/** The next characters when formatting is pending, or null when nothing special happens. */
function typed(state: EditorState, at: number, text: string): TransactionSpec | null {
  const formats = pendingFormats(state);
  if (formats.length === 0) return null;
  const plain = {
    changes: { from: at, insert: text },
    selection: { anchor: at + text.length },
    effects: setPending.of(formats),
  };
  if (text.trim() === '') return plain;
  const words = wrapped(text, formats);
  const before = continued(state, at);
  const spec =
    before === null
      ? {
          changes: { from: at, insert: words.text },
          selection: { anchor: at + words.wordsEnd },
          annotations: arranged.of(true),
        }
      : {
          changes: {
            from: before.end,
            to: at,
            insert: before.space + text + state.sliceDoc(before.end, at - before.space.length),
          },
          selection: { anchor: before.end + before.space.length + text.length },
          annotations: arranged.of(true),
        };
  // Markdown cannot start bold between a letter and a bracket or a backtick.
  // The formatting then waits for the next character.
  const after = state.update(spec).state;
  const on = formatsOf(pairsAround(after, after.selection.main.head));
  const shown = (draft: EditorState) => shownText(draft, 0, draft.doc.length).length;
  return formats.every((format) => on.includes(format)) &&
    shown(after) === shown(state) + text.length
    ? spec
    : plain;
}

const typeInPlace = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main } = state.selection;
  if (view.compositionStarted || !main.empty || from !== to) return false;
  // Beside a hidden marker the browser may report the character on its other side.
  if (from !== main.head && shownText(state, from, main.head) !== '') return false;
  const spec = typed(state, main.head, text);
  if (spec === null && from === main.head) return false;
  const plain = {
    changes: { from: main.head, insert: text },
    selection: { anchor: main.head + text.length },
  };
  view.dispatch(state.update(spec ?? plain, { userEvent: 'input.type', scrollIntoView: true }));
  return true;
});

/** Characters chosen through an input method are formatted once they are chosen. */
const formatComposed = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private readonly onEnd = () => {
      if (this.timer !== null) clearTimeout(this.timer);
      // The editor reads the chosen characters after this event.
      this.timer = setTimeout(() => {
        this.timer = null;
        const { state } = this.view;
        const held = state.field(pending, false) ?? null;
        const { main } = state.selection;
        if (held === null || this.view.compositionStarted || !main.empty || main.head <= held.from)
          return;
        const text = state.sliceDoc(held.from, main.head);
        if (text.trim() === '') return;
        const lead = text.length - text.trimStart().length;
        const trail = text.length - text.trimEnd().length;
        const innerFrom = held.from + lead;
        const innerTo = main.head - trail;
        const inner = text.slice(lead, text.length - trail);
        const before = lead === 0 ? continued(state, held.from) : null;
        const words = wrapped(inner, held.formats);
        const wordEnd =
          before === null
            ? innerFrom + words.wordsEnd
            : before.end + before.space.length + inner.length;
        const closeLen =
          before === null
            ? words.text.length - words.wordsEnd
            : held.from - before.space.length - before.end;
        const spec: TransactionSpec = {
          changes:
            before === null
              ? { from: innerFrom, to: innerTo, insert: words.text }
              : {
                  from: before.end,
                  to: innerTo,
                  insert:
                    before.space +
                    inner +
                    state.sliceDoc(before.end, held.from - before.space.length),
                },
          selection: { anchor: trail > 0 ? wordEnd + closeLen + trail : wordEnd },
          effects: trail > 0 ? setPending.of(held.formats) : [],
          userEvent: 'input.type',
          annotations: arranged.of(true),
        };
        const after = state.update(spec).state;
        const on = formatsOf(pairsAround(after, wordEnd));
        const shown = (draft: EditorState) => shownText(draft, 0, draft.doc.length);
        if (held.formats.every((format) => on.includes(format)) && shown(after) === shown(state))
          this.view.dispatch(spec);
      }, 0);
    };
    constructor(private readonly view: EditorView) {
      view.contentDOM.addEventListener('compositionend', this.onEnd);
    }
    destroy() {
      if (this.timer !== null) clearTimeout(this.timer);
      this.view.contentDOM.removeEventListener('compositionend', this.onEnd);
    }
  },
);

export const typing: Extension = [
  pending,
  // Filters run from the last to the first: the repair sees what the other made.
  repairFormatting,
  keepFormatting,
  typeInPlace,
  formatComposed,
];
