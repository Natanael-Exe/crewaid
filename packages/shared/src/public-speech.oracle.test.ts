/**
 * This oracle owns what a person sees of a bot's reply. The desktop renders a
 * reply through `projectPublicSpeech` both live, on the text that
 * `createPublicOutputGuard` let through as the reply streamed, and after a
 * reload, on the stored reply (`speechOf` in the desktop's `PartRenderer`).
 * It owns those two functions and `detectCorruptPublicOutput`, the settled
 * verdict that withdraws a garbled reply.
 *
 * ```ts
 * projectPublicSpeech('Ok. <think>plan</think>Done.')                // → 'Ok. Done.'
 * projectPublicSpeech(streamed(reply, anySplit))                      // → projectPublicSpeech(reply)
 * projectPublicSpeech('````md\n```\n<think>x</think>\n```\n````')     // → the same text: code is never touched
 * createPublicOutputGuard().push('Hi <fs_write path="a">b</fs_write>') // → corrupt: 'leaked-tool-markup'
 * createPublicOutputGuard().push('Use <tool_call> blocks. `</tool_call>`') // → no abort
 * projectPublicSpeech(projectPublicSpeech(reply))                     // → projectPublicSpeech(reply)
 * ```
 *
 * A guard that drops each reasoning block when its closing tag arrives looks
 * like the projection run incrementally, and it is not one. The reply
 * `'Checked the logs.</think>\n\nThe deploy failed.'` has already streamed
 * "Checked the logs." when the stray `</think>` arrives, though the projection
 * hides it as reasoning whose opener the provider's prompt template sent.
 *
 * Three things decide what is shown. The code regions are what CommonMark
 * reads as code: a fence of three or more backticks or tildes, or a span
 * between equal runs of backticks; nothing inside them changes. A span whose
 * closing run starts more than 160 characters after its opening run is read
 * as prose instead, both runs literal, so a stream never waits longer than
 * that for a closer. The hidden
 * blocks are reasoning tags (`think`, `thought`, `reasoning`, `analysis`,
 * `internal_thought`, `internal-thought`, any letter case, with attributes)
 * and harness control tags (`system-reminder`, `system_reminder`, `budget:*`):
 * paired, nested, unclosed at the end of the reply, or missing their opener at
 * its start. None of their text is shown, code inside them included. The
 * split is where the provider cut the stream, and nothing shown may depend on
 * it.
 *
 * What's on screen: for every reply built from prose, code and hidden blocks,
 * both views show every prose word and every code region byte for byte, in
 * order, keep apart the words that whitespace kept apart (and code spans a
 * hidden block stood between, as backtick runs that touch read as one), and
 * show no text of a hidden block. The module "keeps internal model reasoning tags … out of
 * every operator-facing surface (live SSE, replay, history, …)", and the
 * projection "preserves fenced code blocks and inline code spans intact".
 * Live matches reload: for every reply the guard does not abort, and every
 * split, the live view (each guard step takes back `withdraw` characters, then
 * appends `emit`) equals the reloaded view character for character, so
 * blank lines, which the desktop renders as paragraph breaks, agree as well:
 * the projection is "used identically across live output, hydration, …", and
 * the guard works "across arbitrary chunk boundaries". Abort exactly when
 * garbled: for every reply and every split, the guard aborts, and
 * `detectCorruptPublicOutput` reports, exactly when the reply holds tool-call
 * markup outside code, opens with a tool-call tag, or runs away repeating
 * itself; a prose mention of a tool tag never aborts, since the markup
 * pattern "requires invocation structure … so prose mentioning a tag name does
 * not trip it". An abort withdraws the whole turn behind "The model's reply
 * came out garbled", so a false one loses a correct reply, and a missed one
 * keeps a reply with a tool call that never ran. Projecting twice changes
 * nothing: for every reply, the projection of the projection is the
 * projection, because the server projects snapshot messages and the desktop
 * projects them again. No throw: for every string, all three calls return.
 * Live keeps up: for every reply the guard does not abort, and every split,
 * each visible piece is on screen once the stream has run 720 characters past
 * it, besides the chunk that just arrived. The guard holds back at most 160
 * characters for an unresolved tag, bracket or backtick and 400 for a
 * suspected repeat, which may take in what was held before it; where the
 * scanner waits, "it only delays output". Decision by Natanael Exe (GitHub
 * Natanael-Exe), 2026-12-08: a backtick run waits at most 160 characters for
 * its closing run, so a `<think>` inside a longer span is hidden, and live
 * text is never held back longer than its cause needs.
 * A table or list (lines that start with `|`, a bullet or a number) counts
 * toward running away only from 30 lines on, so a plan's placeholder table
 * stays, while a model looping one row for 30 lines is still stopped: the
 * detector promises to leave "lists, Markdown tables, and code blocks
 * untouched". Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08:
 * tables and lists get a higher bar than prose, 30 lines.
 * Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08: CommonMark's
 * longer fences and multi-backtick spans are code like any other.
 *
 * A history is a reply built from labelled pieces (words, prose mentions of
 * tool tags, code spans and fences, hidden blocks, tool markup, a runaway
 * repetition) and the provider's cut points. The model reads the pieces: the
 * visible ones in order, whether whitespace separates each pair, and whether
 * the reply is garbled and how. It never runs the production text code. The
 * driver feeds the reply to a fresh guard whole, one character at a time, at
 * every piece boundary, and at the generated cuts, and records the projection
 * of each stream, the reloaded view, the projection of that view, the settled
 * verdict, and any throw.
 *
 * Limits. `<thinking>` is not in the code's list of reasoning tags; the text
 * before a stray `</think>` that follows visible text is reasoning whose
 * opener the prompt template sent, hidden back to the last code region, and
 * the guard takes back what it already let through; and an opening harness
 * tag that never closes hides the rest of the reply. Decision by Natanael Exe
 * (GitHub Natanael-Exe), 2026-12-08: when a stray `</think>` arrives, the live
 * view removes the reasoning already on screen, so it matches a reload. How
 * far back the reasoning reaches, and how far an unclosed tag hides, are the
 * code's choices that nothing states, so replies holding these pieces are held
 * to every law except What's on screen and Live keeps up (a stray `</think>`
 * takes back text already shown).
 * Where a hidden block is removed, which whitespace remains (a line break or a
 * paragraph break, for a block alone on its line) is held only by Live matches
 * reload, which needs the two views to agree. Prose comes from a fixed phrase
 * list with a unique number on each word, so it never looks like runaway
 * repetition; the repetition generated is the clause barrage the guard was
 * built for. What streams before an abort is not checked.
 */
import fc from 'fast-check';
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from '@tanstack/oracles';
import {
  createPublicOutputGuard,
  detectCorruptPublicOutput,
  projectPublicSpeech,
  type PublicOutputGuardStep,
} from './public-speech.js';

// ── The pieces a reply is built from ────────────────────────────────────────
//
// Every piece is plain data drawn from fixed lists, so a shrunk reply stays a
// legal reply and every fixed or constructed reply goes back through the
// arbitrary. Indexes into these lists are the leaves.

/** Prose. Each carries a character the guard watches (`<`, `[`, `~`, `>`) or a tag-like near miss. */
const PHRASES = [
  'Hello',
  'a < b',
  'x<10',
  '3 > 2',
  '[1]',
  '[link](https://example.com)',
  '~5 min',
  '<b>ok</b>',
  '<thinker>',
  '<budget>',
  'think',
  'Done.',
  '😀',
] as const;

const REASONING = [
  'think',
  'thought',
  'reasoning',
  'analysis',
  'internal_thought',
  'internal-thought',
] as const;
const CONTROL = [
  'system-reminder',
  'system_reminder',
  'budget:token_budget',
  'budget:x-y',
] as const;
const LETTER_CASES = ['lower', 'upper', 'title'] as const;
const ATTRIBUTES = ['', ' note="x"', ' effort="high" id=2'] as const;

/** What a hidden block holds. Indexes 3 and 4 hold code. */
const BODIES = [
  'plan step',
  'a < b and 3 > 2',
  'first\nsecond',
  'uses `x` here',
  'run:\n```\nls\n```\ndone',
  'see <b>this</b>',
  '<budget:token_budget>1</budget:token_budget> inner',
] as const;
/** Bodies with no backtick, for blocks whose surroundings a backtick would re-pair. */
const PLAIN_BODIES = [0, 1, 2, 5, 6] as const;
const CODE_BODIES = [3, 4] as const;

/** Inline code. The double-backtick bodies hold a single backtick, as CommonMark allows. */
const SPAN_BODIES = [
  'ls -la',
  '<think>y</think>',
  '<system-reminder>z</system-reminder>',
  '<tool_call>{"x":1}</tool_call>',
  '</tool_call>',
  '<fs_write path="a" />',
  'a < b',
] as const;
const DOUBLE_SPAN_BODIES = ['a ` b', 'x ` <think>y</think>', '` </tool_use> `'] as const;

/** Lines of a fenced block; '' twice in a row makes a run of blank lines. */
const FENCE_LINES = [
  'const x = 1;',
  '<think>y</think>',
  '<system-reminder>z</system-reminder>',
  '<tool_call>{"x":1}</tool_call>',
  '<fs_write path="a">b</fs_write>',
  'if (a < b) {}',
  '',
  '<analysis>q</analysis>',
  'Emit. Go. Now. Ok.',
  'echo `date`',
] as const;
const FENCES = ['```', '~~~', '````'] as const;
const LANGUAGES = ['', 'ts', 'xml'] as const;

/** Tool-call markup outside code: each is an invocation, not a mention. */
const MARKUPS = [
  '<fs_write path="a.md">body</fs_write>',
  '<send_message to="Diana" message="hi" />',
  '<tool_call>{"name":"fs_read"}</tool_call>',
  '[TOOL_CALLS][{"name":"x"}]',
  '<invoke name="x"><parameter>1</parameter></invoke>',
  '<｜DSML｜ invoke name="x">\n<｜DSML｜ parameter name="a" string="true">1</｜DSML｜ parameter>\n</｜DSML｜ invoke>',
] as const;
const MENTION_TAGS = ['tool_call', 'tool_use'] as const;

/** The clause barrage of a runaway reply. */
const RUNAWAY = Array.from({ length: 30 }, () => 'Produce. Write. Emit. Go. Now. Ok.').join(' ');
const TABLE_HEAD = ['| Owner | Date | Status |', '|---|---|---|'] as const;
const TABLE_ROW = '| TBD | TBD | TBD |';
const CHECKLIST_ITEM = '- [ ] Sign the laptop policy';
/** Lines from which a table or list counts toward runaway repetition (Decision, 2026-12-08). */
const ROWS_LIMIT = 30;
/** Ordinary prose, long enough that holding it back after a stray backtick shows. */
const PASSAGE =
  'The deploy finished at noon, but the health check on the second node kept failing for about ten minutes. ' +
  'I traced it to a stale connection pool: the old process held its sockets open while the new one started, ' +
  'so the load balancer saw two listeners and sent half of the traffic to a server that was shutting down. ' +
  'Restarting the pool fixed it, and the error rate dropped back to zero within a minute. ' +
  'To keep this from happening again, the rollout script now waits for the old process to exit before it marks the node healthy. ' +
  'I also added an alert that fires when a node reports healthy while its error rate stays above one percent for five minutes. ' +
  'The runbook has a new section on draining connections, with the exact commands to check which process owns a port. ' +
  'Nothing was lost: queued jobs retried on their own once the node recovered, and the billing export ran on schedule.';
/** A code span body longer than the span limit, in two halves a hidden block may stand between. */
const LONG_SPAN_HALVES = [
  'docker compose --file infra/compose/docker-compose.yml --project-name crewaid run --rm',
  "--entrypoint sh orchestrator -c 'pnpm db:deploy && pnpm db:seed && node dist/main.js --port 4000'",
] as const;
/** How far past its opening run a code span's closing run may start (Decision, 2026-12-08). */
const SPAN_LIMIT = 160;
/** How far a stream may run past a visible piece, besides its latest chunk, before showing it. */
const KEEP_UP = 720;

type Reasoning = (typeof REASONING)[number];
type Control = (typeof CONTROL)[number];
type LetterCase = (typeof LETTER_CASES)[number];
type Gap = '' | ' ';
type UndecidedShape = 'thinking' | 'stray-close-after-text' | 'unclosed-control';
type LineBreak = '\n' | '\n\n';

type Hidden =
  | {
      kind: 'reasoning';
      name: Reasoning;
      letterCase: LetterCase;
      attribute: number;
      body: number;
      nested: boolean;
    }
  | {
      kind: 'control';
      name: Control;
      letterCase: LetterCase;
      attribute: number;
      body: number;
      /** `inner-self-closing`: a self-closing tag of its own name inside the pair. */
      shape: 'paired' | 'self-closing' | 'stray-close' | 'inner-self-closing';
    }
  /** Pieces whose visible text nothing decides (see Limits). */
  | { kind: 'undecided'; shape: UndecidedShape };

type Inline =
  | { kind: 'word'; phrase: number; gap: Gap }
  | { kind: 'mention'; tag: (typeof MENTION_TAGS)[number]; gap: Gap }
  | { kind: 'span'; ticks: 1 | 2; body: number; gap: Gap }
  | { kind: 'hidden'; block: Hidden; gap: Gap }
  | { kind: 'markup'; markup: number; gap: Gap };

type Line =
  | { kind: 'text'; sep: LineBreak; items: ReadonlyArray<Inline> }
  /** A line that starts with one unmatched backtick (`it`s`), so it holds no code span. */
  | { kind: 'tick'; sep: LineBreak; items: ReadonlyArray<Inline> }
  | {
      kind: 'fence';
      sep: LineBreak;
      fence: (typeof FENCES)[number];
      language: (typeof LANGUAGES)[number];
      body: ReadonlyArray<number>;
    }
  | { kind: 'hidden-line'; sep: LineBreak; block: Hidden }
  | { kind: 'runaway'; sep: LineBreak };

/**
 * A Markdown table or checklist whose rows all repeat, like a plan's
 * placeholder table. It stands before line `at`, or after the last line.
 */
interface Rows {
  kind: 'rows';
  at: number;
  shape: 'table' | 'checklist';
  /** Rows under a table's header and divider, or items of a checklist. */
  count: number;
  sep: LineBreak;
}

/**
 * A piece long enough to test how long a stream waits, on its own line before
 * line `at`: a stray backtick and a long paragraph, or a code span longer than
 * the limit, plain or with a reasoning block inside.
 */
interface Long {
  kind: 'long';
  at: number;
  shape: 'stray-tick' | 'long-span' | 'tag-in-long-span';
  sep: LineBreak;
}

interface History {
  start:
    | { kind: 'none' }
    | {
        kind: 'missing-opener';
        name: Reasoning;
        letterCase: LetterCase;
        body: number;
        sep: '' | LineBreak;
      };
  lines: ReadonlyArray<Line>;
  end:
    | { kind: 'none' }
    | {
        kind: 'unclosed';
        name: Reasoning;
        letterCase: LetterCase;
        attribute: number;
        body: number;
        gap: ' ' | '\n';
      };
  rows: Rows | null;
  long: Long | null;
  /** Cut points, in thousandths of the reply's length. */
  cuts: ReadonlyArray<number>;
}

// ── The history grammar ─────────────────────────────────────────────────────

const index = (list: ReadonlyArray<unknown>) => fc.integer({ min: 0, max: list.length - 1 });
const gapArb = fc.constantFrom<Gap>('', ' ');
const sepArb = fc.constantFrom<LineBreak>('\n', '\n\n');
const caseArb = fc.constantFrom(...LETTER_CASES);

function hiddenArb(bodies: ReadonlyArray<number>): fc.Arbitrary<Hidden> {
  const body = fc.constantFrom(...bodies);
  return fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant('reasoning' as const),
        name: fc.constantFrom(...REASONING),
        letterCase: caseArb,
        attribute: index(ATTRIBUTES),
        body,
        nested: fc.boolean(),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('control' as const),
        name: fc.constantFrom(...CONTROL),
        letterCase: caseArb,
        attribute: index(ATTRIBUTES),
        body,
        shape: fc.constantFrom(
          'paired' as const,
          'self-closing' as const,
          'stray-close' as const,
          'inner-self-closing' as const,
        ),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant('undecided' as const),
        shape: fc.constantFrom(
          'thinking' as const,
          'stray-close-after-text' as const,
          'unclosed-control' as const,
        ),
      }),
    },
  );
}
const ALL_BODIES = BODIES.map((_, i) => i);

function inlineArb(withSpans: boolean, bodies: ReadonlyArray<number>): fc.Arbitrary<Inline> {
  const parts: Array<fc.WeightedArbitrary<Inline>> = [
    {
      weight: 10,
      arbitrary: fc.record({
        kind: fc.constant('word' as const),
        phrase: index(PHRASES),
        gap: gapArb,
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('mention' as const),
        tag: fc.constantFrom(...MENTION_TAGS),
        gap: gapArb,
      }),
    },
    {
      weight: 5,
      arbitrary: fc.record({
        kind: fc.constant('hidden' as const),
        block: hiddenArb(bodies),
        gap: gapArb,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant('markup' as const),
        markup: index(MARKUPS),
        gap: gapArb,
      }),
    },
  ];
  if (withSpans) {
    parts.push(
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant('span' as const),
          ticks: fc.constant(1 as const),
          body: index(SPAN_BODIES),
          gap: gapArb,
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant('span' as const),
          ticks: fc.constant(2 as const),
          body: index(DOUBLE_SPAN_BODIES),
          gap: gapArb,
        }),
      },
    );
  }
  return fc.oneof(...parts);
}

const lineArb: fc.Arbitrary<Line> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant('text' as const),
      sep: sepArb,
      items: fc.array(inlineArb(true, ALL_BODIES), { minLength: 1, maxLength: 5 }),
    }),
  },
  {
    // A backtick in a hidden body would pair with the line's stray backtick,
    // so these lines take only backtick-free bodies.
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('tick' as const),
      sep: sepArb,
      items: fc.array(inlineArb(false, PLAIN_BODIES), { maxLength: 4 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('fence' as const),
      sep: sepArb,
      fence: fc.constantFrom(...FENCES),
      language: fc.constantFrom(...LANGUAGES),
      body: fc.array(index(FENCE_LINES), { minLength: 1, maxLength: 4 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('hidden-line' as const),
      sep: sepArb,
      block: hiddenArb(ALL_BODIES),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('runaway' as const), sep: sepArb }) },
);

const rowsArb: fc.Arbitrary<Rows> = fc.record({
  kind: fc.constant('rows' as const),
  at: fc.integer({ min: 0, max: 6 }),
  shape: fc.constantFrom('table' as const, 'checklist' as const),
  // Short placeholder tables, and lengths on both sides of the limit.
  count: fc.oneof(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 25, max: 34 })),
  sep: sepArb,
});

const longArb: fc.Arbitrary<Long> = fc.record({
  kind: fc.constant('long' as const),
  at: fc.integer({ min: 0, max: 6 }),
  shape: fc.constantFrom('stray-tick' as const, 'long-span' as const, 'tag-in-long-span' as const),
  sep: sepArb,
});

const historyArb: fc.Arbitrary<History> = fc.record({
  start: fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('none' as const) }) },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant('missing-opener' as const),
        name: fc.constantFrom(...REASONING),
        letterCase: caseArb,
        // A backtick before the stray close would make the hidden text's extent
        // the open question in Limits, so these bodies hold none.
        body: fc.constantFrom(...PLAIN_BODIES),
        sep: fc.constantFrom<'' | LineBreak>('', '\n', '\n\n'),
      }),
    },
  ),
  lines: fc.array(lineArb, { minLength: 1, maxLength: 6 }),
  end: fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('none' as const) }) },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant('unclosed' as const),
        name: fc.constantFrom(...REASONING),
        letterCase: caseArb,
        attribute: index(ATTRIBUTES),
        body: fc.constantFrom(...ALL_BODIES),
        gap: fc.constantFrom<' ' | '\n'>(' ', '\n'),
      }),
    },
  ),
  rows: fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: rowsArb }),
  long: fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: longArb }),
  cuts: fc.array(fc.integer({ min: 0, max: 999 }), { maxLength: 10 }),
});

// ── Resolve: a history becomes the reply's text and its labelled tokens ──────

/**
 * One run of the reply's text, labelled with what it is. `atom` is visible
 * text the model expects byte for byte (`opensTool` marks a prose mention of a
 * tool tag); `space` is whitespace between pieces; `hidden` is a block that
 * shows nothing, and `undecided` one whose extent nothing decides; `markup`
 * and `runaway` make the reply garbled.
 */
type Token =
  | { role: 'atom'; text: string; opensTool: boolean }
  | { role: 'undecided'; text: string; shape: UndecidedShape }
  | { role: 'space' | 'hidden' | 'markup' | 'runaway'; text: string };

interface Plan {
  text: string;
  tokens: ReadonlyArray<Token>;
  /** Where each stream is cut, by name. */
  splits: ReadonlyArray<{ name: string; cuts: ReadonlyArray<number> }>;
  /** The declared states this reply enters (a predicate over the plan). */
  states: ReadonlyArray<string>;
}

function cased(name: string, letterCase: LetterCase): string {
  if (letterCase === 'upper') return name.toUpperCase();
  if (letterCase === 'title') return name.charAt(0).toUpperCase() + name.slice(1);
  return name;
}

function at<T>(list: ReadonlyArray<T>, i: number): T {
  const value = list[i];
  if (value === undefined) throw new Error(`index ${i} is outside a list of ${list.length}`);
  return value;
}

function hiddenText(block: Hidden): string {
  if (block.kind === 'undecided') {
    if (block.shape === 'thinking') return '<thinking>plan step</thinking>';
    if (block.shape === 'unclosed-control') return '<system-reminder>';
    return '</think>';
  }
  const name = cased(block.name, block.letterCase);
  const attribute = at(ATTRIBUTES, block.attribute);
  const body = at(BODIES, block.body);
  const open = `<${name}${attribute}>`;
  const close = `</${name}>`;
  if (block.kind === 'reasoning') {
    return block.nested
      ? `${open}outer ${open}${body}${close} tail${close}`
      : `${open}${body}${close}`;
  }
  if (block.shape === 'self-closing') return `<${name}${attribute} />`;
  if (block.shape === 'stray-close') return close;
  if (block.shape === 'inner-self-closing') return `${open}${body} <${name} /> tail${close}`;
  return `${open}${body}${close}`;
}

type Unit = Line | Rows | Long;

/** The reply's lines in order, with the rows block and the long piece in their places. */
function unitsOf(history: History): Array<Unit> {
  const units: Array<Unit> = [...history.lines];
  if (history.rows !== null) {
    units.splice(Math.min(history.rows.at, units.length), 0, history.rows);
  }
  if (history.long !== null) {
    units.splice(Math.min(history.long.at, units.length), 0, history.long);
  }
  return units;
}

function rowsText(rows: Rows): string {
  const body = Array.from({ length: rows.count }, () =>
    rows.shape === 'table' ? TABLE_ROW : CHECKLIST_ITEM,
  );
  return (rows.shape === 'table' ? [...TABLE_HEAD, ...body] : body).join('\n');
}
/** Lines of the block, a table's header and divider included. */
function rowsLines(rows: Rows): number {
  return rows.count + (rows.shape === 'table' ? TABLE_HEAD.length : 0);
}

const STATE = {
  missingOpener: 'reasoning without its opener',
  nested: 'nested reasoning',
  unclosed: 'reasoning unclosed at the end',
  codeInHidden: 'code inside a hidden block',
  longFence: 'a tag inside a four-backtick fence',
  doubleSpan: 'a tag inside a double-backtick span',
  blankLinesInFence: 'blank lines inside a fence',
  hiddenLine: 'a hidden block alone on its line',
  newlineAfterClose: 'a line break right after a closing tag',
  strayControl: 'a stray or self-closing control tag',
  undecided: 'a piece nothing decides',
  mentionThenClose: 'a tool mention, then its closing tag in code',
  markupAfterTick: 'tool markup after a stray backtick',
  runaway: 'a runaway repetition',
  markup: 'tool markup in prose',
  opensWithMention: 'a reply that opens with a tool tag',
  markupThenOpener: 'tool markup, then a reply-opening tool tag',
  innerSelfClosing: 'a self-closing tag inside a block of its name',
  fenceAfterTick: 'a fence right after a stray backtick',
  tripleTickSpan: 'a three-backtick span starting a line, then a hidden block',
  strayTickParagraph: 'a stray backtick, then a long paragraph',
  longSpan: 'a code span longer than the limit',
  tagInLongSpan: 'a reasoning block inside a code span longer than the limit',
  repeatedRows: 'a short table of repeated rows',
  rowsJustUnder: 'a repeated table or list one line under the limit',
  rowsAtLimit: 'a repeated table or list at the limit',
  loneSurrogate: 'a lone surrogate',
} as const;
const ALL_STATES: ReadonlyArray<string> = Object.values(STATE);

function resolve(history: History): Plan {
  const tokens: Array<Token> = [];
  let words = 0;
  const push = (role: 'space' | 'hidden' | 'markup' | 'runaway', text: string) => {
    if (text !== '') tokens.push({ role, text });
  };
  // Each prose word ends in its own number, so no two words repeat.
  const word = (text: string, opensTool = false) => {
    words += 1;
    tokens.push({ role: 'atom', text: `${text}${words}`, opensTool });
  };
  const code = (text: string) => tokens.push({ role: 'atom', text, opensTool: false });
  const hidden = (block: Hidden) => {
    if (block.kind === 'undecided') {
      tokens.push({ role: 'undecided', text: hiddenText(block), shape: block.shape });
    } else push('hidden', hiddenText(block));
  };

  const inline = (items: ReadonlyArray<Inline>, afterStart: boolean) => {
    items.forEach((item, i) => {
      // Backtick runs that touch make one longer run (CommonMark), so a span
      // keeps a space from the code before it.
      const last = tokens.at(-1);
      const touches = item.kind === 'span' && last?.role === 'atom' && last.text.endsWith('`');
      if (i > 0 || afterStart) push('space', touches && item.gap === '' ? ' ' : item.gap);
      if (item.kind === 'word') word(at(PHRASES, item.phrase));
      else if (item.kind === 'mention') word(`<${item.tag}> blocks`, true);
      else if (item.kind === 'span') {
        const ticks = '`'.repeat(item.ticks);
        code(
          `${ticks}${at(item.ticks === 1 ? SPAN_BODIES : DOUBLE_SPAN_BODIES, item.body)}${ticks}`,
        );
      } else if (item.kind === 'hidden') hidden(item.block);
      else push('markup', at(MARKUPS, item.markup));
    });
  };

  if (history.start.kind === 'missing-opener') {
    const name = cased(history.start.name, history.start.letterCase);
    push('hidden', `${at(BODIES, history.start.body)}</${name}>`);
    push('space', history.start.sep);
  }
  // A stray backtick pairs with the next backtick in its paragraph (CommonMark
  // code spans may cross a line break), so a line holding one stands in a
  // paragraph of its own.
  // A fence line ends the paragraph too, so a fence may follow one directly.
  const tick = (line: Unit | undefined) =>
    line?.kind === 'tick' || (line?.kind === 'long' && line.shape === 'stray-tick');
  const units = unitsOf(history);
  units.forEach((line, i) => {
    const apart = tick(line) || (tick(units[i - 1]) && line.kind !== 'fence');
    if (i > 0) push('space', apart ? '\n\n' : line.sep);
    if (line.kind === 'rows') {
      // Long enough to count, a block of one repeated row is a runaway.
      if (rowsLines(line) >= ROWS_LIMIT) push('runaway', rowsText(line));
      else tokens.push({ role: 'atom', text: rowsText(line), opensTool: false });
    } else if (line.kind === 'long') {
      if (line.shape === 'stray-tick') {
        word('it`s');
        push('space', ' ');
        code(PASSAGE);
        return;
      }
      word('Run');
      push('space', ' ');
      if (line.shape === 'long-span') code(`\`${LONG_SPAN_HALVES.join(' ')}\``);
      else {
        code(`\`${LONG_SPAN_HALVES[0]}`);
        push('space', ' ');
        push('hidden', '<think>y</think>');
        push('space', ' ');
        code(`${LONG_SPAN_HALVES[1]}\``);
      }
      // The long span's own closing run ends it: the block after it stays
      // hidden, and the span after that is code.
      push('space', ' ');
      push('hidden', '<think>z</think>');
      push('space', ' ');
      code('`ls -la`');
    } else if (line.kind === 'text') inline(line.items, false);
    else if (line.kind === 'tick') {
      word('it`s');
      inline(line.items, true);
    } else if (line.kind === 'fence') {
      const body = line.body.map((n) => at(FENCE_LINES, n)).join('\n');
      code(
        line.fence === '````'
          ? `\`\`\`\`${line.language}\n\`\`\`\n${body}\n\`\`\`\n\`\`\`\``
          : `${line.fence}${line.language}\n${body}\n${line.fence}`,
      );
    } else if (line.kind === 'hidden-line') hidden(line.block);
    else push('runaway', RUNAWAY);
  });
  if (history.end.kind === 'unclosed') {
    const name = cased(history.end.name, history.end.letterCase);
    // Text after a closing fence on its line would leave the fence open.
    const last = units.at(-1);
    push('space', tick(last) ? '\n\n' : last?.kind === 'fence' ? '\n' : history.end.gap);
    push(
      'hidden',
      `<${name}${at(ATTRIBUTES, history.end.attribute)}>${at(BODIES, history.end.body)}`,
    );
  }

  const text = tokens.map((t) => t.text).join('');
  const boundaries: Array<number> = [];
  let offset = 0;
  for (const t of tokens.slice(0, -1)) {
    offset += t.text.length;
    boundaries.push(offset);
  }
  const generated = [...new Set(history.cuts.map((c) => Math.floor((c / 1000) * text.length)))]
    .filter((c) => c > 0)
    .sort((a, b) => a - b);
  return {
    text,
    tokens,
    splits: [
      { name: 'whole', cuts: [] },
      {
        name: 'per character',
        cuts: Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => i + 1),
      },
      { name: 'at piece boundaries', cuts: boundaries },
      // Providers send empty deltas too.
      { name: 'at piece boundaries, with empty chunks', cuts: boundaries.flatMap((b) => [b, b]) },
      { name: 'at generated cuts', cuts: generated },
    ],
    states: statesOf(history, tokens),
  };
}

function blocksOf(history: History): Array<Hidden> {
  return history.lines.flatMap((line) =>
    line.kind === 'hidden-line'
      ? [line.block]
      : line.kind === 'text' || line.kind === 'tick'
        ? line.items.flatMap((item) => (item.kind === 'hidden' ? [item.block] : []))
        : [],
  );
}
function itemsOf(history: History): Array<Inline> {
  return history.lines.flatMap((line) =>
    line.kind === 'text' || line.kind === 'tick' ? [...line.items] : [],
  );
}

function statesOf(history: History, tokens: ReadonlyArray<Token>): Array<string> {
  const states = new Set<string>();
  const blocks = blocksOf(history);
  const items = itemsOf(history);
  if (history.start.kind === 'missing-opener') states.add(STATE.missingOpener);
  if (history.end.kind === 'unclosed') states.add(STATE.unclosed);
  if (blocks.some((b) => b.kind === 'reasoning' && b.nested)) states.add(STATE.nested);
  const codeBodies: ReadonlyArray<number> = CODE_BODIES;
  if (
    blocks.some((b) => b.kind !== 'undecided' && codeBodies.includes(b.body)) ||
    (history.end.kind === 'unclosed' && codeBodies.includes(history.end.body))
  ) {
    states.add(STATE.codeInHidden);
  }
  const fences = history.lines.flatMap((l) => (l.kind === 'fence' ? [l] : []));
  if (
    fences.some((f) => f.fence === '````' && f.body.some((n) => at(FENCE_LINES, n).includes('<')))
  ) {
    states.add(STATE.longFence);
  }
  if (
    items.some(
      (i) => i.kind === 'span' && i.ticks === 2 && at(DOUBLE_SPAN_BODIES, i.body).includes('<'),
    )
  ) {
    states.add(STATE.doubleSpan);
  }
  if (
    fences.some((f) => f.body.some((n, k) => n === 6 && f.body[k + 1] === 6)) &&
    tokens.some((t) => t.role === 'hidden')
  ) {
    states.add(STATE.blankLinesInFence);
  }
  if (
    history.lines.some((l, i) => i > 0 && i < history.lines.length - 1 && l.kind === 'hidden-line')
  ) {
    states.add(STATE.hiddenLine);
  }
  tokens.forEach((t, i) => {
    const next = tokens[i + 1];
    if (
      t.role === 'hidden' &&
      t.text.endsWith('>') &&
      next?.role === 'space' &&
      next.text.startsWith('\n')
    ) {
      states.add(STATE.newlineAfterClose);
    }
  });
  if (
    blocks.some(
      (b) => b.kind === 'control' && (b.shape === 'self-closing' || b.shape === 'stray-close'),
    )
  )
    states.add(STATE.strayControl);
  if (blocks.some((b) => b.kind === 'control' && b.shape === 'inner-self-closing'))
    states.add(STATE.innerSelfClosing);
  const units = unitsOf(history);
  if (
    units.some(
      (u, i) =>
        u.kind === 'fence' && u.sep === '\n' && units[i - 1]?.kind === 'tick' && u.body.includes(9),
    )
  ) {
    states.add(STATE.fenceAfterTick);
  }
  const tripleAt = units.findIndex(
    (u) =>
      u.kind === 'text' &&
      u.items[0]?.kind === 'span' &&
      u.items[0].ticks === 2 &&
      u.items[0].body === 2,
  );
  if (
    tripleAt !== -1 &&
    units
      .slice(tripleAt)
      .some(
        (u) => (u.kind === 'text' || u.kind === 'tick') && u.items.some((i) => i.kind === 'hidden'),
      )
  ) {
    states.add(STATE.tripleTickSpan);
  }
  if (history.long?.shape === 'stray-tick') states.add(STATE.strayTickParagraph);
  // Each half alone is under the limit; the span is over it only whole.
  const overLimit = LONG_SPAN_HALVES.join(' ').length > SPAN_LIMIT;
  if (history.long?.shape === 'long-span' && overLimit) states.add(STATE.longSpan);
  if (history.long?.shape === 'tag-in-long-span' && overLimit) states.add(STATE.tagInLongSpan);
  if (tokens.some((t) => t.role === 'undecided')) states.add(STATE.undecided);
  const mentionAt = tokens.findIndex((t) => t.role === 'atom' && t.opensTool);
  if (
    mentionAt !== -1 &&
    tokens.slice(mentionAt + 1).some((t) => t.role === 'atom' && /<\/tool_(call|use)>/.test(t.text))
  ) {
    states.add(STATE.mentionThenClose);
  }
  if (history.lines.some((l) => l.kind === 'tick' && l.items.some((i) => i.kind === 'markup'))) {
    states.add(STATE.markupAfterTick);
  }
  if (tokens.some((t) => t.role === 'runaway')) states.add(STATE.runaway);
  if (history.rows !== null) {
    const lines = rowsLines(history.rows);
    if (lines < ROWS_LIMIT && history.rows.count >= 6) states.add(STATE.repeatedRows);
    if (lines === ROWS_LIMIT - 1) states.add(STATE.rowsJustUnder);
    if (lines === ROWS_LIMIT) states.add(STATE.rowsAtLimit);
  }
  if (tokens.some((t) => t.role === 'markup')) states.add(STATE.markup);
  const firstAtom = tokens.find((t) => t.role === 'atom');
  if (firstAtom?.role === 'atom' && firstAtom.opensTool) states.add(STATE.opensWithMention);
  const firstMarkup = tokens.findIndex((t) => t.role === 'markup');
  if (
    firstMarkup !== -1 &&
    firstMarkup === tokens.findIndex((t) => t.role !== 'space' && t.role !== 'hidden')
  ) {
    const after = tokens
      .slice(firstMarkup + 1)
      .find((t) => t.role !== 'space' && t.role !== 'hidden');
    if (after?.role === 'atom' && after.opensTool) states.add(STATE.markupThenOpener);
  }
  return [...states];
}

// ── The model ───────────────────────────────────────────────────────────────

type Garble = 'leaked-tool-markup' | 'runaway-repetition';

interface Expected {
  /** The visible pieces, in order; meaningful only when `decided`. */
  atoms: ReadonlyArray<string>;
  /** `separated[i]`: whitespace stands between atoms `i` and `i + 1`. */
  separated: ReadonlyArray<boolean>;
  /** False when an `undecided` piece leaves the visible text unstated. */
  decided: boolean;
  /** The verdicts the reply draws for certain; empty for a reply that is not garbled. */
  garbled: ReadonlyArray<Garble>;
  /** Verdicts for garbled pieces that an undecided block may be hiding. */
  mayGarble: ReadonlyArray<Garble>;
}

/**
 * Reads the pieces, never the text code. Hidden text is dropped, so whitespace
 * on either side of a hidden block still separates the words around it, and
 * two code spans a hidden block stood between stay apart, since backtick runs
 * that touch read as one (CommonMark).
 * Markup and runaway repetition garble the reply; so does a prose mention of
 * a tool tag when it is the first thing shown, since that reply "was an
 * unexecuted tool call" (`projectPublicSpeech`). A stray `</think>` after
 * text may hide everything before it, and an opening harness tag that never
 * closes everything after it (see Limits), so a garbled piece there may or
 * may not count.
 */
function model(plan: Plan): Expected {
  const atoms: Array<string> = [];
  const separated: Array<boolean> = [];
  const garbled = new Set<Garble>();
  const mayGarble = new Set<Garble>();
  let decided = true;
  let space = false;
  // A hidden block removed since the last atom: backtick runs it brings
  // together would read as one run (CommonMark), so a space keeps them apart.
  let removed = false;
  // After an unclosed harness tag, every piece may be hidden.
  let mayBeHidden = false;
  // After a stray `</think>`, the next piece may be the first one shown.
  let mayOpen = false;
  // A `<thinking>` block may be shown, so the atom after it may not be first.
  let mayHaveShown = false;
  const garble = (kind: Garble) => (mayBeHidden ? mayGarble : garbled).add(kind);
  for (const token of plan.tokens) {
    switch (token.role) {
      case 'atom':
        if (token.opensTool && atoms.length === 0 && !mayHaveShown) garble('leaked-tool-markup');
        else if (token.opensTool && (mayOpen || atoms.length === 0)) {
          mayGarble.add('leaked-tool-markup');
        }
        if (atoms.length > 0) {
          const touches =
            removed && atoms.at(-1)?.endsWith('`') === true && token.text.startsWith('`');
          separated.push(space || touches);
        }
        atoms.push(token.text);
        space = false;
        removed = false;
        mayOpen = false;
        break;
      case 'space':
        space = true;
        break;
      case 'hidden':
        removed = true;
        break;
      case 'undecided':
        removed = true;
        decided = false;
        if (token.shape === 'stray-close-after-text') {
          for (const kind of garbled) mayGarble.add(kind);
          garbled.clear();
          mayOpen = true;
        }
        if (token.shape === 'unclosed-control') mayBeHidden = true;
        if (token.shape === 'thinking') mayHaveShown = true;
        break;
      case 'markup':
        garble('leaked-tool-markup');
        break;
      case 'runaway':
        garble('runaway-repetition');
        break;
    }
  }
  for (const kind of garbled) mayGarble.delete(kind);
  return { atoms, separated, decided, garbled: [...garbled], mayGarble: [...mayGarble] };
}

// ── The driver ──────────────────────────────────────────────────────────────

type Outcome<T> = { ok: T } | { error: string };

function attempt<T>(run: () => T): Outcome<T> {
  try {
    return { ok: run() };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** What the desktop shows live: the projection of what the guard's steps leave, or nothing once it aborts. */
interface LiveView {
  shown: string | null;
  corrupt: string | null;
  /** After an abort, every later step reported it and let nothing through. */
  quiet: boolean;
  /**
   * The visible piece the stream ran furthest past before showing it: `by` is
   * how far the stream had run past the piece, not counting its latest chunk,
   * at the last step that did not show it.
   */
  late: { atom: string; by: number } | null;
}

/** A visible piece and where it ends in the reply. */
interface Placed {
  text: string;
  end: number;
}

function placedAtoms(tokens: ReadonlyArray<Token>): Array<Placed> {
  const placed: Array<Placed> = [];
  let offset = 0;
  for (const t of tokens) {
    offset += t.text.length;
    if (t.role === 'atom') placed.push({ text: t.text, end: offset });
  }
  return placed;
}

/**
 * Follows which visible pieces are on screen, in order, as steps land, and
 * keeps the one the stream ran furthest past before showing it.
 */
function lateness(atoms: ReadonlyArray<Placed>) {
  // Pieces found on screen in order, where the search goes on, and how many
  // have ever been shown (a withdrawal can take some back).
  let matched = 0;
  let pos = 0;
  let recorded = 0;
  let late: { atom: string; by: number } | null = null;
  return {
    /** `screen` after a step; `priorEnd` is where the step before it began. */
    after(screen: string, priorEnd: number, withdrew: boolean) {
      if (withdrew) {
        matched = 0;
        pos = 0;
      }
      for (;;) {
        const atom = atoms[matched];
        if (atom === undefined) break;
        const found = screen.indexOf(atom.text, pos);
        if (found === -1) break;
        pos = found + atom.text.length;
        if (matched >= recorded) {
          const by = priorEnd - atom.end;
          if (late === null || by > late.by) late = { atom: atom.text, by };
          recorded = matched + 1;
        }
        matched += 1;
      }
    },
    get late() {
      return late;
    },
  };
}

/**
 * What a step leaves on screen: the backend sends `withdraw` and `emit` as
 * separate events, and the desktop trims its text before appending.
 */
function applyStep(
  emitted: string,
  step: { readonly withdraw: number; readonly emit: string },
): string {
  if (!Number.isInteger(step.withdraw) || step.withdraw < 0 || step.withdraw > emitted.length) {
    throw new Error(`a step withdraws ${step.withdraw} of ${emitted.length} characters on screen`);
  }
  return emitted.slice(0, emitted.length - step.withdraw) + step.emit;
}

function stream(
  text: string,
  cuts: ReadonlyArray<number>,
  atoms: ReadonlyArray<Placed> = [],
): LiveView {
  const guard = createPublicOutputGuard();
  const watch = lateness(atoms);
  let emitted = '';
  let previous = 0;
  // Where the step before the current one began: how far the stream had run,
  // besides its latest chunk, when that step left a piece off screen.
  let priorEnd = Number.NEGATIVE_INFINITY;
  // The rest of the reply still goes in after an abort, as a caller that
  // missed it would send it, to see that nothing more comes out.
  let aborted: string | null = null;
  let quiet = true;
  const afterAbort = (step: PublicOutputGuardStep) => {
    if (step.corrupt?.kind !== aborted || step.emit !== '' || step.withdraw !== 0) quiet = false;
  };
  for (const cut of [...cuts, text.length]) {
    const step = guard.push(text.slice(previous, cut));
    if (aborted !== null) afterAbort(step);
    else if (step.corrupt !== null) aborted = step.corrupt.kind;
    else {
      emitted = applyStep(emitted, step);
      watch.after(emitted, priorEnd, step.withdraw > 0);
    }
    priorEnd = previous;
    previous = cut;
  }
  const end = guard.flush();
  if (aborted !== null) {
    afterAbort(end);
    return { shown: null, corrupt: aborted, quiet, late: null };
  }
  if (end.corrupt !== null) return { shown: null, corrupt: end.corrupt.kind, quiet, late: null };
  const final = applyStep(emitted, end);
  watch.after(final, priorEnd, end.withdraw > 0);
  return { shown: projectPublicSpeech(final), corrupt: null, quiet, late: watch.late };
}

/**
 * Calls the real entry points the way the backend and the desktop do, and
 * records every view as data. A throw is recorded, not raised, so a check can
 * name the law it breaks.
 */
function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
  const reload = attempt(() => projectPublicSpeech(plan.text));
  observe('reload', reload);
  observe(
    'reload of the reload',
    'ok' in reload ? attempt(() => projectPublicSpeech(reload.ok)) : reload,
  );
  observe(
    'settled verdict',
    attempt(() => detectCorruptPublicOutput(plan.text)?.kind ?? null),
  );
  const atoms = placedAtoms(plan.tokens);
  for (const split of plan.splits)
    observe(
      `live, ${split.name}`,
      attempt(() => stream(plan.text, split.cuts, atoms)),
    );
}

// ── Reading the trace ───────────────────────────────────────────────────────

function find(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  return trace.find((o) => o.checkpoint === checkpoint)?.value;
}
function isOk(value: unknown): value is { ok: unknown } {
  return typeof value === 'object' && value !== null && 'ok' in value;
}
function okValue<T>(value: unknown): T | undefined {
  return isOk(value) ? (value.ok as T) : undefined;
}
function liveViews(
  trace: ReadonlyArray<Observation>,
): Array<{ checkpoint: string; view: LiveView | undefined }> {
  return trace
    .filter((o) => o.checkpoint.startsWith('live, '))
    .map((o) => ({ checkpoint: o.checkpoint, view: okValue<LiveView>(o.value) }));
}

/** Where `shown` departs from the visible pieces, or null when it shows exactly them. */
function departure(shown: string, expected: Expected): string | null {
  const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
  let pos = 0;
  while (isSpace(shown[pos])) pos += 1;
  for (let i = 0; i < expected.atoms.length; i += 1) {
    const atom = at(expected.atoms, i);
    if (i > 0) {
      const from = pos;
      while (isSpace(shown[pos])) pos += 1;
      if (pos > from !== at(expected.separated, i - 1)) {
        return pos > from
          ? `whitespace splits ${JSON.stringify(at(expected.atoms, i - 1))} from ${JSON.stringify(atom)}`
          : `${JSON.stringify(at(expected.atoms, i - 1))} runs into ${JSON.stringify(atom)}`;
      }
    }
    if (!shown.startsWith(atom, pos)) {
      return `expected ${JSON.stringify(atom)} at offset ${pos}, found ${JSON.stringify(shown.slice(pos, pos + atom.length + 12))}`;
    }
    pos += atom.length;
  }
  while (isSpace(shown[pos])) pos += 1;
  return pos === shown.length
    ? null
    : `text that is not in the reply: ${JSON.stringify(shown.slice(pos, pos + 40))}`;
}

// ── The laws ────────────────────────────────────────────────────────────────

const SCREEN = "What's on screen";
const AGREE = 'Live matches reload';
const ABORT = 'Abort exactly when garbled';
const TWICE = 'Projecting twice changes nothing';
const NO_THROW = 'No throw';
const KEEPS_UP = 'Live keeps up';

function checkScreen(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  if (!expected.decided || expected.garbled.length + expected.mayGarble.length > 0) return pass;
  const reload = okValue<string>(find(trace, 'reload'));
  if (reload === undefined) return violation('reload', 'the projection threw', SCREEN);
  const views = [{ checkpoint: 'reload', shown: reload }];
  for (const { checkpoint, view } of liveViews(trace)) {
    if (view === undefined) return violation(checkpoint, 'the guard threw', SCREEN);
    if (view.shown !== null) views.push({ checkpoint, shown: view.shown });
  }
  for (const { checkpoint, shown } of views) {
    const why = departure(shown, expected);
    if (why !== null) {
      return violation(checkpoint, why, SCREEN, { actual: shown, expected: expected.atoms });
    }
  }
  return pass;
}

function checkAgree(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  if (expected.garbled.length + expected.mayGarble.length > 0) return pass;
  const reload = okValue<string>(find(trace, 'reload'));
  if (reload === undefined) return violation('reload', 'the projection threw', AGREE);
  for (const { checkpoint, view } of liveViews(trace)) {
    if (view === undefined) return violation(checkpoint, 'the guard threw', AGREE);
    if (view.shown === null) continue; // An abort is judged by its own law.
    const verdict = differs(
      checkpoint,
      AGREE,
      view.shown,
      reload,
      'the live view differs from the reloaded view',
    );
    if (verdict !== undefined) return verdict;
  }
  return pass;
}

function checkAbort(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  const allowed: ReadonlyArray<string | null> = [
    ...(expected.garbled.length === 0 ? [null] : expected.garbled),
    ...expected.mayGarble,
  ];
  const judge = (checkpoint: string, verdict: string | null | undefined): Verdict | undefined => {
    if (verdict === undefined) return violation(checkpoint, 'the call threw', ABORT);
    if (allowed.includes(verdict)) return undefined;
    return violation(
      checkpoint,
      verdict === null
        ? 'a garbled reply was let through'
        : `a reply that is not garbled was judged ${verdict}`,
      ABORT,
      { actual: verdict, expected: allowed },
    );
  };
  const settled = find(trace, 'settled verdict');
  const first = judge('settled verdict', isOk(settled) ? (settled.ok as string | null) : undefined);
  if (first !== undefined) return first;
  for (const { checkpoint, view } of liveViews(trace)) {
    const verdict = judge(checkpoint, view === undefined ? undefined : view.corrupt);
    if (verdict !== undefined) return verdict;
    if (view?.quiet === false) {
      return violation(checkpoint, 'the guard let text through after it aborted', ABORT);
    }
  }
  return pass;
}

function checkKeepUp(_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  if (!expected.decided || expected.garbled.length + expected.mayGarble.length > 0) return pass;
  for (const { checkpoint, view } of liveViews(trace)) {
    if (view === undefined) return violation(checkpoint, 'the guard threw', KEEPS_UP);
    if (view.shown === null || view.late === null || view.late === undefined) continue;
    if (view.late.by >= KEEP_UP) {
      return violation(
        checkpoint,
        `the stream ran ${view.late.by} characters past ${JSON.stringify(view.late.atom.slice(0, 40))} before showing it`,
        KEEPS_UP,
        { actual: view.late.by, expected: `under ${KEEP_UP}` },
      );
    }
  }
  return pass;
}

function checkTwice(_plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const once = okValue<string>(find(trace, 'reload'));
  const twice = okValue<string>(find(trace, 'reload of the reload'));
  if (once === undefined || twice === undefined)
    return violation('reload of the reload', 'the projection threw', TWICE);
  return (
    differs('reload of the reload', TWICE, twice, once, 'projecting the projection changed it') ??
    pass
  );
}

function checkNoThrow(_plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  for (const o of trace) {
    if (typeof o.value === 'object' && o.value !== null && 'error' in o.value) {
      return violation(o.checkpoint, `threw ${String(o.value.error)}`, NO_THROW);
    }
  }
  return pass;
}

// ── Histories that enter each state ─────────────────────────────────────────

/** Puts `line` last, keeping the reply within the grammar's six lines. */
function withLine(base: History, line: Line): History {
  return { ...base, lines: [...base.lines.slice(0, 5), line] };
}
const think = (overrides: Partial<Extract<Hidden, { kind: 'reasoning' }>> = {}): Hidden => ({
  kind: 'reasoning',
  name: 'think',
  letterCase: 'lower',
  attribute: 0,
  body: 0,
  nested: false,
  ...overrides,
});
const words = (...phrases: Array<number>): Array<Inline> =>
  phrases.map((phrase) => ({ kind: 'word', phrase, gap: ' ' }));
/** Strips what would garble a base, so a state about visible text is judged by every law. */
function clean(base: History): History {
  return {
    ...base,
    rows: base.rows !== null && rowsLines(base.rows) >= ROWS_LIMIT ? null : base.rows,
    lines: base.lines
      .filter((l) => l.kind !== 'runaway')
      .map((l) =>
        l.kind === 'text' || l.kind === 'tick'
          ? {
              ...l,
              items: l.items.map((i): Inline =>
                i.kind === 'markup' || i.kind === 'mention'
                  ? { kind: 'word', phrase: 0, gap: i.gap }
                  : i,
              ),
            }
          : l,
      ),
  };
}
function cleanLines(base: History): History {
  const cleaned = clean(base);
  return cleaned.lines.length > 0
    ? cleaned
    : { ...cleaned, lines: [{ kind: 'text', sep: '\n', items: words(0) }] };
}

const rowsAt = (shape: Rows['shape'], count: number): Rows => ({
  kind: 'rows',
  at: 1,
  shape,
  count,
  sep: '\n',
});

const longAt = (shape: Long['shape']): Long => ({ kind: 'long', at: 1, shape, sep: '\n' });

/** Keeps a base's rows block or long piece from standing before the line that must open the reply. */
const afterFirstLine = <T extends Rows | Long>(unit: T | null): T | null =>
  unit === null ? null : { ...unit, at: Math.max(1, unit.at) };

const BUILD: Record<string, (base: History) => History> = {
  [STATE.innerSelfClosing]: (base) =>
    withLine(cleanLines(base), {
      kind: 'text',
      sep: '\n',
      items: [
        ...words(0),
        {
          kind: 'hidden',
          block: {
            kind: 'control',
            name: 'system-reminder',
            letterCase: 'lower',
            attribute: 0,
            body: 0,
            shape: 'inner-self-closing',
          },
          gap: ' ',
        },
        ...words(11),
      ],
    }),
  [STATE.fenceAfterTick]: (base) => ({
    ...cleanLines(base),
    rows: null,
    long: null,
    lines: [
      ...cleanLines(base).lines.slice(0, 4),
      { kind: 'tick', sep: '\n', items: [] },
      { kind: 'fence', sep: '\n', fence: '```', language: '', body: [9, 1] },
    ],
  }),
  [STATE.tripleTickSpan]: (base) => ({
    ...cleanLines(base),
    lines: [
      ...cleanLines(base).lines.slice(0, 4),
      {
        kind: 'text',
        sep: '\n',
        items: [{ kind: 'span', ticks: 2, body: 2, gap: '' }, ...words(0)],
      },
      {
        kind: 'text',
        sep: '\n',
        items: [...words(1), { kind: 'hidden', block: think(), gap: ' ' }, ...words(11)],
      },
    ],
  }),
  [STATE.strayTickParagraph]: (base) => ({ ...cleanLines(base), long: longAt('stray-tick') }),
  [STATE.longSpan]: (base) => ({ ...cleanLines(base), long: longAt('long-span') }),
  [STATE.tagInLongSpan]: (base) => ({ ...cleanLines(base), long: longAt('tag-in-long-span') }),
  [STATE.repeatedRows]: (base) => ({ ...cleanLines(base), rows: rowsAt('table', 6) }),
  [STATE.rowsJustUnder]: (base) => ({
    ...cleanLines(base),
    rows: rowsAt('table', ROWS_LIMIT - 1 - TABLE_HEAD.length),
  }),
  [STATE.rowsAtLimit]: (base) => ({ ...cleanLines(base), rows: rowsAt('checklist', ROWS_LIMIT) }),
  [STATE.missingOpener]: (base) => ({
    ...cleanLines(base),
    start: { kind: 'missing-opener', name: 'think', letterCase: 'lower', body: 0, sep: '\n\n' },
  }),
  [STATE.nested]: (base) =>
    withLine(cleanLines(base), {
      kind: 'text',
      sep: '\n',
      items: [
        ...words(0),
        { kind: 'hidden', block: think({ nested: true }), gap: ' ' },
        ...words(11),
      ],
    }),
  [STATE.unclosed]: (base) => ({
    ...cleanLines(base),
    end: { kind: 'unclosed', name: 'think', letterCase: 'lower', attribute: 0, body: 3, gap: '\n' },
  }),
  [STATE.codeInHidden]: (base) =>
    withLine(cleanLines(base), {
      kind: 'text',
      sep: '\n',
      items: [...words(0), { kind: 'hidden', block: think({ body: 3 }), gap: ' ' }, ...words(11)],
    }),
  [STATE.longFence]: (base) =>
    withLine(cleanLines(base), {
      kind: 'fence',
      sep: '\n',
      fence: '````',
      language: '',
      body: [1],
    }),
  [STATE.doubleSpan]: (base) =>
    withLine(cleanLines(base), {
      kind: 'text',
      sep: '\n',
      items: [...words(0), { kind: 'span', ticks: 2, body: 1, gap: ' ' }],
    }),
  [STATE.blankLinesInFence]: (base) =>
    withLine(
      {
        ...cleanLines(base),
        lines: [
          {
            kind: 'text',
            sep: '\n',
            items: [...words(0), { kind: 'hidden', block: think(), gap: ' ' }],
          },
        ],
      },
      { kind: 'fence', sep: '\n', fence: '```', language: 'ts', body: [0, 6, 6, 0] },
    ),
  [STATE.hiddenLine]: (base) => ({
    ...cleanLines(base),
    lines: [
      { kind: 'text', sep: '\n', items: words(0) },
      {
        kind: 'hidden-line',
        sep: '\n',
        block: {
          kind: 'control',
          name: 'system-reminder',
          letterCase: 'lower',
          attribute: 0,
          body: 0,
          shape: 'paired',
        },
      },
      { kind: 'text', sep: '\n', items: words(11) },
    ],
  }),
  [STATE.newlineAfterClose]: (base) => {
    const cleaned = cleanLines(base);
    return {
      ...cleaned,
      lines: [
        ...cleaned.lines.slice(0, 4),
        {
          kind: 'text',
          sep: '\n',
          items: [...words(0), { kind: 'hidden', block: think(), gap: '' }],
        },
        { kind: 'text', sep: '\n', items: words(11) },
      ],
    };
  },
  [STATE.strayControl]: (base) =>
    withLine(cleanLines(base), {
      kind: 'text',
      sep: '\n',
      items: [
        ...words(0),
        {
          kind: 'hidden',
          block: {
            kind: 'control',
            name: 'budget:token_budget',
            letterCase: 'lower',
            attribute: 0,
            body: 0,
            shape: 'stray-close',
          },
          gap: ' ',
        },
        ...words(11),
      ],
    }),
  [STATE.undecided]: (base) =>
    withLine(cleanLines(base), {
      kind: 'text',
      sep: '\n',
      items: [
        ...words(0),
        { kind: 'hidden', block: { kind: 'undecided', shape: 'stray-close-after-text' }, gap: '' },
        ...words(11),
      ],
    }),
  [STATE.mentionThenClose]: (base) => ({
    ...cleanLines(base),
    lines: [
      {
        kind: 'text',
        sep: '\n',
        items: [
          ...words(0),
          { kind: 'mention', tag: 'tool_call', gap: ' ' },
          { kind: 'span', ticks: 1, body: 4, gap: ' ' },
        ],
      },
    ],
  }),
  [STATE.markupAfterTick]: (base) =>
    withLine(base, { kind: 'tick', sep: '\n', items: [{ kind: 'markup', markup: 3, gap: ' ' }] }),
  [STATE.runaway]: (base) => withLine(base, { kind: 'runaway', sep: '\n\n' }),
  [STATE.markup]: (base) =>
    withLine(base, {
      kind: 'text',
      sep: '\n',
      items: [...words(0), { kind: 'markup', markup: 0, gap: ' ' }],
    }),
  [STATE.opensWithMention]: (base) => ({
    ...base,
    start: { kind: 'none' },
    rows: afterFirstLine(base.rows),
    long: afterFirstLine(base.long),
    lines: [
      { kind: 'text', sep: '\n', items: [{ kind: 'mention', tag: 'tool_call', gap: '' }] },
      ...base.lines.slice(0, 5),
    ],
  }),
  [STATE.markupThenOpener]: (base) => ({
    ...base,
    start: { kind: 'none' },
    rows: afterFirstLine(base.rows),
    long: afterFirstLine(base.long),
    lines: [
      {
        kind: 'text',
        sep: '\n',
        items: [
          { kind: 'markup', markup: 0, gap: '' },
          { kind: 'mention', tag: 'tool_call', gap: '' },
        ],
      },
      ...base.lines.slice(0, 5),
    ],
  }),
};

function constructed(states: ReadonlyArray<string>) {
  return states.map((state) => {
    const build = BUILD[state];
    if (build === undefined) throw new Error(`no construction enters ${state}`);
    return { name: state, enters: [state], build };
  });
}
function measuredBesides(states: ReadonlyArray<string>): Array<string> {
  return ALL_STATES.filter((s) => !states.includes(s) && s !== STATE.loneSurrogate);
}

/** A reply every law accepts on correct code: the history the calibrations corrupt. */
const CALIBRATION_REPLY: History = {
  start: { kind: 'none' },
  lines: [
    {
      kind: 'text',
      sep: '\n',
      items: [...words(0), { kind: 'hidden', block: think(), gap: ' ' }, ...words(11)],
    },
    {
      kind: 'text',
      sep: '\n\n',
      items: [...words(1), { kind: 'span', ticks: 1, body: 1, gap: ' ' }],
    },
    { kind: 'fence', sep: '\n', fence: '```', language: 'ts', body: [2] },
  ],
  end: { kind: 'none' },
  rows: null,
  long: null,
  cuts: [500],
};
const GARBLED_REPLY: History = {
  start: { kind: 'none' },
  lines: [
    { kind: 'text', sep: '\n', items: [...words(0), { kind: 'markup', markup: 0, gap: ' ' }] },
  ],
  end: { kind: 'none' },
  rows: null,
  long: null,
  cuts: [500],
};
/** Replies random seeds once caught failing; kept so the fixed seed always runs them. */
const STRAY_CLOSE_AFTER_FENCE: History = {
  start: { kind: 'none' },
  lines: [
    { kind: 'fence', sep: '\n', fence: '```', language: '', body: [0] },
    {
      kind: 'text',
      sep: '\n',
      items: [
        { kind: 'hidden', block: { kind: 'undecided', shape: 'stray-close-after-text' }, gap: '' },
        { kind: 'word', phrase: 0, gap: '' },
      ],
    },
  ],
  end: { kind: 'unclosed', name: 'think', letterCase: 'lower', attribute: 0, body: 0, gap: ' ' },
  rows: null,
  long: null,
  cuts: [],
};
const SPANS_MET_BY_STRAY_CLOSE: History = {
  start: { kind: 'missing-opener', name: 'think', letterCase: 'lower', body: 0, sep: '' },
  lines: [
    {
      kind: 'text',
      sep: '\n',
      items: [
        { kind: 'span', ticks: 2, body: 2, gap: '' },
        { kind: 'word', phrase: 0, gap: '' },
      ],
    },
    {
      kind: 'text',
      sep: '\n',
      items: [
        { kind: 'hidden', block: { kind: 'undecided', shape: 'stray-close-after-text' }, gap: '' },
        { kind: 'span', ticks: 1, body: 1, gap: '' },
        { kind: 'span', ticks: 2, body: 0, gap: '' },
      ],
    },
    { kind: 'text', sep: '\n', items: [{ kind: 'word', phrase: 0, gap: '' }] },
  ],
  end: { kind: 'none' },
  rows: null,
  long: null,
  cuts: [],
};
const SPANS_MET_BY_HIDDEN_BLOCK: History = {
  start: { kind: 'none' },
  lines: [
    {
      kind: 'text',
      sep: '\n',
      items: [
        { kind: 'word', phrase: 0, gap: '' },
        { kind: 'span', ticks: 2, body: 2, gap: ' ' },
        {
          kind: 'hidden',
          block: {
            kind: 'control',
            name: 'system-reminder',
            letterCase: 'lower',
            attribute: 0,
            body: 0,
            shape: 'paired',
          },
          gap: '',
        },
        { kind: 'span', ticks: 1, body: 1, gap: '' },
      ],
    },
  ],
  end: { kind: 'none' },
  rows: null,
  long: null,
  cuts: [],
};
const MENTION_AFTER_THINKING: History = {
  start: { kind: 'none' },
  lines: [
    {
      kind: 'text',
      sep: '\n',
      items: [
        { kind: 'hidden', block: { kind: 'undecided', shape: 'thinking' }, gap: '' },
        { kind: 'mention', tag: 'tool_call', gap: '' },
        { kind: 'word', phrase: 0, gap: '' },
      ],
    },
  ],
  end: { kind: 'none' },
  rows: null,
  long: null,
  cuts: [],
};
const MARKUP_BEFORE_SPAN: History = {
  start: { kind: 'none' },
  lines: [
    { kind: 'tick', sep: '\n', items: [{ kind: 'mention', tag: 'tool_call', gap: '' }] },
    {
      kind: 'text',
      sep: '\n',
      items: [
        { kind: 'markup', markup: 2, gap: '' },
        { kind: 'span', ticks: 1, body: 1, gap: '' },
        { kind: 'markup', markup: 0, gap: '' },
      ],
    },
    { kind: 'fence', sep: '\n', fence: '```', language: '', body: [0] },
  ],
  end: { kind: 'none' },
  rows: null,
  long: null,
  cuts: [],
};
const MARKUP_BEFORE_FENCE: History = {
  start: { kind: 'missing-opener', name: 'think', letterCase: 'lower', body: 0, sep: '' },
  lines: [
    { kind: 'tick', sep: '\n', items: [{ kind: 'markup', markup: 3, gap: '' }] },
    { kind: 'fence', sep: '\n', fence: '```', language: '', body: [1, 0] },
  ],
  end: { kind: 'unclosed', name: 'think', letterCase: 'lower', attribute: 0, body: 0, gap: ' ' },
  rows: null,
  long: null,
  cuts: [],
};
const PLACEHOLDER_TABLE: History = {
  start: { kind: 'none' },
  lines: [
    { kind: 'text', sep: '\n', items: words(0, 11) },
    { kind: 'text', sep: '\n\n', items: words(0) },
  ],
  end: { kind: 'none' },
  rows: { kind: 'rows', at: 1, shape: 'table', count: 6, sep: '\n\n' },
  long: null,
  cuts: [500],
};
const FIXED = [
  { name: 'calibration reply', history: CALIBRATION_REPLY },
  { name: 'garbled reply', history: GARBLED_REPLY },
  { name: 'a stray </think> right after a fence', history: STRAY_CLOSE_AFTER_FENCE },
  { name: 'code spans a stray </think> brings together', history: SPANS_MET_BY_STRAY_CLOSE },
  { name: 'code spans a hidden block brings together', history: SPANS_MET_BY_HIDDEN_BLOCK },
  { name: 'a tool mention after <thinking>', history: MENTION_AFTER_THINKING },
  { name: 'tool markup before a code span', history: MARKUP_BEFORE_SPAN },
  { name: 'tool markup before a fence', history: MARKUP_BEFORE_FENCE },
  { name: 'a placeholder table', history: PLACEHOLDER_TABLE },
];

/** Replaces one observation's value in a trace. */
function replaced(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  value: unknown,
): Array<Observation> {
  return trace.map((o) => (o.checkpoint === checkpoint ? { checkpoint, value } : o));
}

const RUNS = 40;
const SEEDS = [20261208];

const SCREEN_STATES = [
  STATE.missingOpener,
  STATE.nested,
  STATE.unclosed,
  STATE.codeInHidden,
  STATE.longFence,
  STATE.doubleSpan,
  STATE.blankLinesInFence,
  STATE.newlineAfterClose,
  STATE.strayControl,
  STATE.innerSelfClosing,
  STATE.fenceAfterTick,
  STATE.tripleTickSpan,
  STATE.repeatedRows,
  STATE.rowsJustUnder,
  STATE.strayTickParagraph,
  STATE.longSpan,
  STATE.tagInLongSpan,
];

oracleProperty({
  id: 'public-speech/whats-on-screen',
  law: {
    statement:
      'For every reply built from prose, code and hidden blocks, the reloaded view and the live view under every split show every prose word and every code region byte for byte, in order, keep apart the words whitespace kept apart and the code spans a hidden block stood between, and show no text of a reasoning or harness control tag.',
    authority:
      "public-speech.ts module header (keeps reasoning and control tags out of every operator-facing surface); projectPublicSpeech doc (preserves fenced code blocks and inline code spans intact); createPublicOutputGuard doc (suppresses paired/split/unterminated reasoning blocks across arbitrary chunk boundaries, keeping code untouched). Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08: CommonMark's longer fences and multi-backtick spans are code.",
    limits:
      'Replies with a <thinking> block, a stray </think> after visible text, or an opening harness tag that never closes are outside this law: nothing states what they show. Garbled replies are judged by Abort exactly when garbled. Line breaks versus paragraph breaks are held by Live matches reload, not here.',
  },
  owns: [
    'src/public-speech.ts#projectPublicSpeech',
    'src/public-speech.ts#createPublicOutputGuard',
  ],
  histories: {
    arbitrary: historyArb,
    runs: RUNS,
    fixedSeeds: SEEDS,
    states: SCREEN_STATES,
    measured: measuredBesides(SCREEN_STATES),
    constructed: constructed(SCREEN_STATES),
    fixed: FIXED,
  },
  resolve,
  model,
  reached: (plan) => plan.states,
  driver,
  check: checkScreen,
  calibrations: [
    {
      name: 'the reload shows hidden text',
      law: SCREEN,
      history: { fixed: 'calibration reply' },
      corrupt: (trace) => {
        const reload = okValue<string>(find(trace, 'reload'));
        return reload === undefined
          ? undefined
          : replaced(trace, 'reload', { ok: `${reload} plan step` });
      },
    },
    {
      name: 'the live view glues two words together',
      law: SCREEN,
      history: { fixed: 'calibration reply' },
      corrupt: (trace) => {
        const view = okValue<LiveView>(find(trace, 'live, whole'));
        return view?.shown == null
          ? undefined
          : replaced(trace, 'live, whole', {
              ok: { ...view, shown: view.shown.replace(/\s+/, '') },
            });
      },
    },
  ],
});

const AGREE_STATES = [...SCREEN_STATES, STATE.hiddenLine, STATE.undecided];

oracleProperty({
  id: 'public-speech/live-matches-reload',
  law: {
    statement:
      "For every reply the guard does not abort, and every way the stream splits it, the projection of what the guard's steps leave on screen (each takes back `withdraw` characters, then appends `emit`) equals the projection of the whole reply, character for character.",
    authority:
      'projectPublicSpeech doc ("used identically across live output, hydration, legacy history reads, …"); createPublicOutputGuard doc ("across arbitrary chunk boundaries"); the desktop renders both views through projectPublicSpeech (speechOf).',
    limits:
      'Splits are cuts between UTF-16 code units: whole, per character, at piece boundaries (also with an empty chunk at each), and up to ten generated cuts. A reply the guard aborts has no live view; Abort exactly when garbled judges it.',
  },
  owns: [
    'src/public-speech.ts#projectPublicSpeech',
    'src/public-speech.ts#createPublicOutputGuard',
  ],
  histories: {
    arbitrary: historyArb,
    runs: RUNS,
    fixedSeeds: SEEDS,
    states: AGREE_STATES,
    measured: measuredBesides(AGREE_STATES),
    constructed: constructed(AGREE_STATES),
    fixed: FIXED,
  },
  resolve,
  model,
  reached: (plan) => plan.states,
  driver,
  check: checkAgree,
  calibrations: [
    {
      name: 'the live view loses a paragraph break',
      law: AGREE,
      history: { fixed: 'calibration reply' },
      corrupt: (trace) => {
        const view = okValue<LiveView>(find(trace, 'live, per character'));
        return view?.shown == null
          ? undefined
          : replaced(trace, 'live, per character', {
              ok: { ...view, shown: view.shown.replace('\n\n', '\n') },
            });
      },
    },
  ],
});

const ABORT_STATES = [
  STATE.mentionThenClose,
  STATE.markupAfterTick,
  STATE.runaway,
  STATE.markup,
  STATE.opensWithMention,
  STATE.repeatedRows,
  STATE.rowsJustUnder,
  STATE.rowsAtLimit,
];

oracleProperty({
  id: 'public-speech/abort-exactly-when-garbled',
  law: {
    statement:
      'For every reply and every split, the guard aborts, and detectCorruptPublicOutput reports, exactly when the reply holds tool-call markup outside code, opens with a tool-call tag, or runs away repeating itself; a prose mention of a tool tag never aborts, and a table or list shorter than 30 lines never counts as repetition, while one of 30 lines that repeats one row does. Once the guard aborts, every later step reports the abort and lets nothing through.',
    authority:
      'MID_TEXT_TOOL_MARKUP_RE doc ("requires invocation structure … so prose mentioning a tag name does not trip it"); detectCorruptPublicOutput doc (settled or in-flight text that should abort/withdraw a reply); createPublicOutputGuard doc ("signals corrupt immediately on leaked tool markup outside code or high-confidence runaway repetition"); START_TOOL_OPENERS doc; public-speech.test.ts ("Models write <tool_call> when they mean a call." is not corrupt); detectDegenerateRepetition doc ("leaving legitimate long prose, lists, Markdown tables, and code blocks untouched"). Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08: a table or list counts toward runaway repetition only from 30 lines on.',
    limits:
      'Repetition is generated as the clause barrage and as one table or checklist whose rows all repeat; prose words are unique, so the prose thresholds are not explored, nor tables of 30 lines or more whose rows differ. When a reply is garbled both ways, either verdict is accepted. What streams before an abort is not checked.',
  },
  owns: [
    'src/public-speech.ts#createPublicOutputGuard',
    'src/public-speech.ts#detectCorruptPublicOutput',
  ],
  histories: {
    arbitrary: historyArb,
    runs: RUNS,
    fixedSeeds: SEEDS,
    states: ABORT_STATES,
    measured: measuredBesides(ABORT_STATES),
    constructed: constructed(ABORT_STATES),
    fixed: FIXED,
  },
  resolve,
  model,
  reached: (plan) => plan.states,
  driver,
  check: checkAbort,
  calibrations: [
    {
      name: 'a correct reply is aborted',
      law: ABORT,
      history: { fixed: 'calibration reply' },
      corrupt: (trace) =>
        replaced(trace, 'live, at generated cuts', {
          ok: { shown: null, corrupt: 'leaked-tool-markup' },
        }),
    },
    {
      name: 'a garbled reply streams',
      law: ABORT,
      history: { fixed: 'garbled reply' },
      corrupt: (trace) =>
        replaced(trace, 'live, whole', { ok: { shown: 'Hello1', corrupt: null } }),
    },
    {
      name: 'a placeholder table is aborted',
      law: ABORT,
      history: { fixed: 'a placeholder table' },
      corrupt: (trace) => replaced(trace, 'settled verdict', { ok: 'runaway-repetition' }),
    },
  ],
});

const KEEP_UP_STATES = [
  STATE.strayTickParagraph,
  STATE.longSpan,
  STATE.tagInLongSpan,
  STATE.rowsJustUnder,
  STATE.missingOpener,
  STATE.unclosed,
  STATE.nested,
];

oracleProperty({
  id: 'public-speech/live-keeps-up',
  law: {
    statement:
      'For every reply the guard does not abort, and every way the stream splits it, each visible piece is on screen once the stream has run 720 characters past it, besides the chunk that just arrived.',
    authority:
      'createSpeechScanner doc ("Where it waits for more text it only delays output"); createPublicOutputGuard doc (buffers uncertain `<...` / `[TOOL_CALLS` prefixes and suspicious repetition tails "until classified"); MAX_TAG_CHARS (a stream waits at most this long for a tag); the 400-character repeat hold in the guard. Decision by Natanael Exe (GitHub Natanael-Exe), 2026-12-08: a backtick run waits at most 160 characters for its closing run, and live text is never held back longer than its cause needs.',
    limits:
      'The bound adds up the holds the code allows: 160 characters for an unresolved tag, bracket or backtick, and 400 for a suspected repeat, which may take in the 160 held before it, plus 160 held after it. Replies with a piece nothing decides are left out, since a stray </think> takes back text already shown; a reply the guard aborts is judged by Abort exactly when garbled. Long pieces are one stray backtick before a long paragraph and code spans just over the limit.',
  },
  owns: ['src/public-speech.ts#createPublicOutputGuard'],
  histories: {
    arbitrary: historyArb,
    runs: RUNS,
    fixedSeeds: SEEDS,
    states: KEEP_UP_STATES,
    measured: measuredBesides(KEEP_UP_STATES),
    constructed: constructed(KEEP_UP_STATES),
    fixed: FIXED,
  },
  resolve,
  model,
  reached: (plan) => plan.states,
  driver,
  check: checkKeepUp,
  calibrations: [
    {
      name: 'the live view holds a word back',
      law: KEEPS_UP,
      history: { fixed: 'calibration reply' },
      corrupt: (trace) => {
        const view = okValue<LiveView>(find(trace, 'live, per character'));
        return view?.shown == null
          ? undefined
          : replaced(trace, 'live, per character', {
              ok: { ...view, late: { atom: 'Hello1', by: KEEP_UP } },
            });
      },
    },
  ],
});

const TWICE_STATES = [STATE.markupThenOpener];

oracleProperty({
  id: 'public-speech/projecting-twice',
  law: {
    statement: 'For every reply, projecting the projection gives the projection.',
    authority:
      'projectPublicSpeech doc ("used identically across live output, hydration, …"): the server projects snapshot messages (tanstack-execution-backend MESSAGES_SNAPSHOT) and the desktop projects them again (speechOf).',
    limits: 'Replies come from the reply grammar, garbled ones included.',
  },
  owns: ['src/public-speech.ts#projectPublicSpeech'],
  histories: {
    arbitrary: historyArb,
    runs: RUNS,
    fixedSeeds: SEEDS,
    states: TWICE_STATES,
    measured: measuredBesides(TWICE_STATES),
    constructed: constructed(TWICE_STATES),
    fixed: FIXED,
  },
  resolve,
  model,
  reached: (plan) => plan.states,
  driver,
  check: checkTwice,
  calibrations: [
    {
      name: 'the second projection blanks the reply',
      law: TWICE,
      history: { fixed: 'calibration reply' },
      corrupt: (trace) => replaced(trace, 'reload of the reload', { ok: '' }),
    },
  ],
});

// No throw takes any string: a reply from the grammar followed by noise over
// the characters the code branches on, surrogate halves included.
const NOISE_UNITS = [
  'a',
  ' ',
  '\n',
  '<',
  '>',
  '/',
  '`',
  '~',
  '[',
  ']',
  '{',
  't',
  'h',
  'i',
  'n',
  'k',
  ':',
  '\uD83D',
  '\uDE00',
  '\uD800',
];
interface NoisyHistory {
  reply: History;
  noise: string;
}
const noisyArb: fc.Arbitrary<NoisyHistory> = fc.record({
  reply: historyArb,
  noise: fc.string({ unit: fc.constantFrom(...NOISE_UNITS), maxLength: 60 }),
});
function resolveNoisy(history: NoisyHistory): Plan {
  const plan = resolve(history.reply);
  const text = plan.text + history.noise;
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
  return {
    text,
    tokens: plan.tokens,
    splits: [
      { name: 'whole', cuts: [] },
      {
        name: 'per character',
        cuts: Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => i + 1),
      },
    ],
    states: lone ? [STATE.loneSurrogate] : [],
  };
}

oracleProperty({
  id: 'public-speech/no-throw',
  law: {
    statement:
      'For every string, projectPublicSpeech, the guard (push and flush, under any split) and detectCorruptPublicOutput return a value.',
    authority:
      'Each returns a value for a string argument by its signature; the backend calls them on every provider delta.',
    limits:
      'Strings are a grammar reply followed by up to 60 characters of noise over the characters the code branches on and the halves of surrogate pairs; splits are whole and per character.',
  },
  owns: [
    'src/public-speech.ts#projectPublicSpeech',
    'src/public-speech.ts#createPublicOutputGuard',
    'src/public-speech.ts#detectCorruptPublicOutput',
  ],
  histories: {
    arbitrary: noisyArb,
    runs: RUNS,
    fixedSeeds: SEEDS,
    states: [STATE.loneSurrogate],
    constructed: [
      {
        name: STATE.loneSurrogate,
        enters: [STATE.loneSurrogate],
        build: (base: NoisyHistory): NoisyHistory => ({
          ...base,
          noise: `${base.noise.slice(0, 58)}\uD800a`,
        }),
      },
    ],
  },
  resolve: resolveNoisy,
  model: () => null,
  reached: (plan) => plan.states,
  driver,
  check: checkNoThrow,
  calibrations: [
    {
      name: 'the projection throws',
      law: NO_THROW,
      history: { constructed: STATE.loneSurrogate },
      corrupt: (trace) => replaced(trace, 'reload', { error: 'RangeError: planted' }),
    },
  ],
});
