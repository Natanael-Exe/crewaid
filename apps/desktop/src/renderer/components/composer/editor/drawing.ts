import { syntaxTree } from '@codemirror/language';
import { StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { markerOf, wordsColumn, type MarkdownNode } from './tree';

/**
 * What the message box shows of a draft.
 *
 * The draft is the Markdown that will be sent. Its markers stay in it and are
 * only left out of the drawing, so nothing has to be turned back into Markdown
 * and nothing the person typed can change on the way. A marker is left out
 * once it means something: `**` on its own is still two stars.
 */

/** Words between two hidden markers: the whole is `from`–`to`, the words `start`–`end`. */
export interface Pair {
  readonly name: string;
  readonly from: number;
  readonly start: number;
  readonly end: number;
  readonly to: number;
}

/** The hidden start of a line, up to `to`, where its words begin. */
export interface Prefix {
  readonly to: number;
  /** What the last marker in it makes of the line. `indent` is only the spaces under a list item. */
  readonly kind: 'item' | 'quote' | 'heading' | 'indent';
  /** Where that last marker starts. */
  readonly mark: number;
}

export interface Row {
  /** How many lists, and how many quotes, the line is inside. */
  readonly depth: number;
  readonly quotes: number;
  readonly code: boolean;
  readonly prefix: Prefix | null;
}

interface Drawing {
  readonly decorations: DecorationSet;
  readonly hidden: DecorationSet;
  /** Outer pairs before the ones inside them. */
  readonly pairs: readonly Pair[];
  readonly rows: ReadonlyMap<number, Row>;
}

const PAIRED = new Set(['StrongEmphasis', 'Emphasis', 'Strikethrough', 'InlineCode', 'Autolink']);

/** Room a list level and a quote take at the start of a line, in px. The list step is the transcript's. */
const LIST_STEP = 20;
const QUOTE_STEP = 14;
const LINE_EDGE = 4;

const HIDE = Decoration.replace({});
/** Drawn as ordinary text although the parser has a name for it. */
const PLAIN = Decoration.mark({ class: 'crewaid-md-plain' });

/** A bullet or number, in the space before its item's words. */
class Marker extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  override eq(other: Marker) {
    return other.label === this.label;
  }
  toDOM(): HTMLElement {
    const marker = document.createElement('span');
    marker.className = 'crewaid-md-marker';
    marker.textContent = this.label;
    return marker;
  }
}

/** The box of a task. Its `[ ]` is hidden, so a click is the way to check it. */
class Checkbox extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  override eq(other: Checkbox) {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView): HTMLElement {
    const marker = document.createElement('span');
    marker.className = 'crewaid-md-marker';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.tabIndex = -1;
    box.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const line = view.state.doc.lineAt(view.posAtDOM(marker));
      const offset = line.text.search(/\[[ xX]\]/);
      if (offset < 0) return;
      const at = line.from + offset + 1;
      view.dispatch({
        changes: { from: at, to: at + 1, insert: this.checked ? ' ' : 'x' },
        userEvent: 'input.format',
      });
    });
    // The state above is the draft's; the browser must not flip it as well.
    box.addEventListener('click', (event) => event.preventDefault());
    marker.append(box);
    return marker;
  }
  override ignoreEvent() {
    return true;
  }
}

interface Mark {
  readonly from: number;
  readonly to: number;
  readonly kind: 'item' | 'task' | 'quote' | 'heading';
  readonly label: string;
}

/** A line while it is being read; `words` is the column its list item's words start at. */
interface Reading {
  depth: number;
  quotes: number;
  /** How many lists the line's outermost quote is inside. */
  barDepth: number;
  words: number;
  code: boolean;
  classes: string[];
  marks: Mark[];
}

/** An item that Markdown does not see yet, because an empty one cannot follow a line of text. */
const STARTED = /^ {0,3}([-*+]|1[.)])[ \t]+$/;

/**
 * A line under text that is only `-` or `=` makes that text a title in
 * Markdown. In the box it is a list being started, and the text above would
 * jump to bold and back, so such a title is not drawn as one.
 */
function isTitleByAccident({ name, lastChild }: MarkdownNode): boolean {
  if (name !== 'SetextHeading1' && name !== 'SetextHeading2') return false;
  return lastChild !== null && lastChild.to - lastChild.from === 1;
}

/** The number the sent message will show: counted from the first item's, whatever was typed. */
function labelOf(state: EditorState, item: MarkdownNode | null): string {
  if (item?.parent?.name !== 'OrderedList') return '•';
  const items = item.parent.getChildren('ListItem');
  const first = Number.parseInt(state.sliceDoc(items[0]?.from, item.parent.to).trimStart(), 10);
  return `${first + items.findIndex(({ from }) => from === item.from)}.`;
}

function pairOf(state: EditorState, node: MarkdownNode): Pair | null {
  const { name, from, to, firstChild, lastChild } = node;
  if (firstChild === null || lastChild === null) return null;
  let start = firstChild.to;
  let end = lastChild.from;
  if (name === 'Link') {
    if (node.getChild('URL') === null) return null;
    end = node.getChildren('LinkMark')[1]?.from ?? start;
  } else if (!PAIRED.has(name)) return null;
  const words = state.sliceDoc(start, end);
  // Code that starts or ends with a backtick has a space there to keep it apart.
  if (name === 'InlineCode' && /^ (?:`.*|.*`) $/s.test(words)) {
    start += 1;
    end -= 1;
  }
  return start < end ? { name, from, start, end, to } : null;
}

/** The hidden start of a line: every marker it opens with, and the spaces around them. */
function readPrefix(
  state: EditorState,
  number: number,
  row: Reading,
  atCaret: boolean,
): { prefix: Prefix | null; marker: Marker | Checkbox | null } {
  const line = state.doc.line(number);
  const spaces = (at: number) => /^[ \t]*/.exec(line.text.slice(at - line.from))?.[0].length ?? 0;
  let to = line.from;
  let prefix: Prefix | null = null;
  let marker: Marker | Checkbox | null = null;
  const take = (mark: Mark, end: number) => {
    to = end;
    prefix = { to, kind: mark.kind === 'task' ? 'item' : mark.kind, mark: mark.from };
  };
  const drawItem = (mark: Mark) => {
    const gap = spaces(mark.to);
    // More than four is an item that starts with indented code.
    take(mark, mark.to + (mark.to + gap === line.to || gap > 4 ? 1 : gap));
    marker = new Marker(mark.label);
  };
  for (const mark of row.marks) {
    if (mark.from !== to + spaces(to)) break;
    const gap = spaces(mark.to);
    if (mark.kind === 'quote') {
      // A lone `>` may be the start of something else, such as `>:(`.
      if (atCaret && row.quotes === 1 && mark.to === line.to) break;
      take(mark, mark.to + Math.min(gap, 1));
    } else if (gap === 0) {
      if (mark.kind !== 'item') break;
      if (atCaret || mark.to < line.to) row.depth -= 1;
      else {
        take(mark, mark.to);
        marker = new Marker(mark.label);
      }
      break;
    } else if (mark.kind === 'item') drawItem(mark);
    else if (mark.kind === 'task') {
      to = mark.to + 1;
      prefix = { to, kind: 'item', mark: prefix === null ? mark.from : prefix.mark };
      marker = new Checkbox(mark.label === 'x');
    } else {
      take(mark, mark.to + gap);
      row.classes.push(`crewaid-md-h${Math.min(Number(mark.label), 3)}`);
    }
  }
  const rest = line.text.slice(to - line.from);
  // Later on it is what Markdown says it is. At the end it is left out when sent.
  const unfinished = atCaret || number === state.doc.lines;
  const started = unfinished && !row.code && marker === null ? STARTED.exec(rest)?.[1] : undefined;
  if (started !== undefined) {
    const from = to + spaces(to);
    row.depth += 1;
    drawItem({
      from,
      to: from + started.length,
      kind: 'item',
      label: started.length > 1 ? '1.' : '•',
    });
  } else if (row.depth > 0 && marker === null && rest.trim() !== '') {
    // A line that belongs to the item above it. Code keeps what is its own.
    const own = to - line.from;
    const gap = row.code ? Math.min(spaces(to), Math.max(row.words - own, 0)) : spaces(to);
    if (gap > 0) prefix = { to: to + gap, kind: 'indent', mark: to };
  }
  return { prefix, marker };
}

function lineDecoration(row: Reading, hasWords: boolean): Decoration | null {
  const attributes: Record<string, string> = {};
  // Each line reads in its own direction, and code always left to right. One
  // without words gets no direction of its own, so the caret waits on the side
  // the app's language starts from.
  if (row.code) attributes['dir'] = 'ltr';
  else if (hasWords) attributes['dir'] = 'auto';
  const indent = row.depth * LIST_STEP + row.quotes * QUOTE_STEP;
  if (indent > 0)
    attributes['style'] = row.code
      ? `margin-inline-start: ${indent}px`
      : `padding-inline-start: ${LINE_EDGE + indent}px`;
  if (row.quotes > 0) {
    row.classes.push('crewaid-md-quote-line');
    if (row.barDepth > 0) attributes['style'] += `; --bar: ${row.barDepth * LIST_STEP}px`;
  }
  if (row.classes.length > 0) attributes['class'] = row.classes.join(' ');
  return Object.keys(attributes).length === 0 ? null : Decoration.line({ attributes });
}

function read(state: EditorState): Drawing {
  const { doc } = state;
  const { main } = state.selection;
  const caretLine = main.empty ? doc.lineAt(main.head).number : 0;
  const readings = new Map<number, Reading>();
  const rowOf = (number: number) => {
    let row = readings.get(number);
    if (row === undefined) {
      row = { depth: 0, quotes: 0, barDepth: 0, words: 0, code: false, classes: [], marks: [] };
      readings.set(number, row);
    }
    return row;
  };
  const eachRow = ({ from, to }: MarkdownNode, change: (row: Reading) => void) => {
    const last = doc.lineAt(to).number;
    for (let number = doc.lineAt(from).number; number <= last; number += 1) change(rowOf(number));
  };
  const drawn: Range<Decoration>[] = [];
  const hidden: Range<Decoration>[] = [];
  const pairs: Pair[] = [];
  const mark = ({ from, to }: MarkdownNode, kind: Mark['kind'], label = '') =>
    rowOf(doc.lineAt(from).number).marks.push({ from, to, kind, label });

  syntaxTree(state).iterate({
    enter: ({ name, node }) => {
      if (name === 'Blockquote')
        eachRow(node, (row) => {
          if (row.quotes === 0) row.barDepth = row.depth;
          row.quotes += 1;
        });
      else if (name === 'ListItem') {
        const { line, column } = markerOf(state, node);
        const words = wordsColumn(column, line.text.slice(column));
        eachRow(node, (row) => {
          row.depth += 1;
          row.words = words;
        });
      } else if (name === 'QuoteMark') mark(node, 'quote');
      else if (name === 'ListMark') mark(node, 'item', labelOf(state, node.parent));
      else if (name === 'TaskMarker')
        mark(node, 'task', /x/i.test(state.sliceDoc(node.from, node.to)) ? 'x' : '');
      else if (name === 'HeaderMark') {
        const level = /^ATXHeading(\d)$/.exec(node.parent?.name ?? '')?.[1];
        if (level !== undefined && node.prevSibling === null) mark(node, 'heading', level);
      } else if (name === 'FencedCode' || name === 'CodeBlock') {
        eachRow(node, (row) => {
          row.code = true;
          row.classes.push('crewaid-md-code-line');
        });
        const first = doc.lineAt(node.from).number;
        for (const fence of node.getChildren('CodeMark')) {
          const { number } = doc.lineAt(fence.from);
          // Still on one line, it is being typed and there is no block to show.
          if (doc.lineAt(node.to).number === first) continue;
          rowOf(number).classes.push('crewaid-md-fence');
          if (number !== caretLine) hidden.push(HIDE.range(fence.from, fence.to));
        }
      } else if (isTitleByAccident(node))
        eachRow(node, (row) => row.classes.push('crewaid-md-untitled'));
      else {
        const pair = pairOf(state, node);
        // `**bold*` on the way to `**bold**`: not italic after a star.
        const halfTyped =
          name === 'Emphasis' &&
          node.from > 0 &&
          node.to === main.head &&
          state.sliceDoc(node.from - 1, node.from) === state.sliceDoc(node.from, node.from + 1);
        if (halfTyped || (pair === null && (name === 'Link' || name === 'Image')))
          drawn.push(PLAIN.range(node.from, node.to));
        else if (pair !== null) {
          pairs.push(pair);
          hidden.push(HIDE.range(pair.from, pair.start), HIDE.range(pair.end, pair.to));
          const url = name === 'Link' ? node.getChild('URL') : null;
          if (url !== null)
            drawn.push(
              Decoration.mark({
                attributes: { title: state.sliceDoc(url.from, url.to) },
              }).range(pair.start, pair.end),
            );
        }
      }
    },
  });

  const rows = new Map<number, Row>();
  for (let number = 1; number <= doc.lines; number += 1) {
    const line = doc.line(number);
    const row = rowOf(number);
    const { prefix, marker } = readPrefix(state, number, row, number === caretLine);
    // A multi-line link's hidden destination can cover a later line's quote or
    // list prefix; skip the overlapping prefix so replace ranges stay disjoint.
    const visiblePrefix =
      prefix !== null && !hidden.some(({ from, to }) => from < prefix.to && to > line.from)
        ? prefix
        : null;
    if (visiblePrefix !== null)
      hidden.push(
        (marker === null ? HIDE : Decoration.replace({ widget: marker })).range(
          line.from,
          visiblePrefix.to,
        ),
      );
    const words = line.text.slice((visiblePrefix?.to ?? line.from) - line.from);
    const decoration = lineDecoration(row, words.trim() !== '');
    if (decoration !== null) drawn.push(decoration.range(line.from));
    rows.set(number, {
      depth: row.depth,
      quotes: row.quotes,
      code: row.code,
      prefix: visiblePrefix,
    });
  }
  return {
    decorations: Decoration.set([...drawn, ...hidden], true),
    hidden: Decoration.set(hidden, true),
    pairs,
    rows,
  };
}

const field = StateField.define<Drawing>({
  create: read,
  update: (drawing, transaction) =>
    transaction.docChanged ||
    transaction.selection !== undefined ||
    syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      ? read(transaction.state)
      : drawing,
  provide: (self) => [
    EditorView.decorations.from(self, ({ decorations }) => decorations),
    // The caret goes over a hidden marker in one step, never into it.
    EditorView.atomicRanges.of((view) => view.state.field(self).hidden),
  ],
});

export const drawing: Extension = field;

export function rowAt(state: EditorState, position: number): Row {
  const row = state.field(field).rows.get(state.doc.lineAt(position).number);
  return row ?? { depth: 0, quotes: 0, code: false, prefix: null };
}

export function pairsOf(state: EditorState): readonly Pair[] {
  return state.field(field).pairs;
}

/** The pairs whose words hold `position`, the innermost first. */
export function pairsAround(state: EditorState, position: number): Pair[] {
  return pairsOf(state)
    .filter(({ start, end }) => start <= position && position <= end)
    .reverse();
}

/** The hidden ranges that touch `from`–`to`, in order. */
export function hiddenIn(state: EditorState, from: number, to: number) {
  const ranges: { from: number; to: number }[] = [];
  state.field(field).hidden.between(from, to, (start, end) => {
    ranges.push({ from: start, to: end });
  });
  return ranges;
}

/** The parts of `from`–`to` the person can see. */
export function shownIn(state: EditorState, from: number, to: number) {
  const parts: { from: number; to: number }[] = [];
  let at = from;
  for (const gap of hiddenIn(state, from, to)) {
    if (gap.from > at) parts.push({ from: at, to: gap.from });
    at = Math.max(at, gap.to);
  }
  if (at < to) parts.push({ from: at, to });
  return parts;
}

/** What the person sees between two positions, in either order. */
export function shownText(state: EditorState, from: number, to: number): string {
  return shownIn(state, Math.min(from, to), Math.max(from, to))
    .map((part) => state.sliceDoc(part.from, part.to))
    .join('');
}
