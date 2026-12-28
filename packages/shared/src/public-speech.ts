/**
 * Canonical public-speech projection and streaming output circuit-breaker.
 *
 * Keeps internal model reasoning tags, harness control directives, mid-text
 * leaked tool markup, and high-confidence degenerate repetition out of every
 * operator-facing surface (live SSE, replay, history, full-text search,
 * sidebar previews, copy, and saved message deliverables) while preserving
 * fenced code blocks, inline code spans, and legitimate long replies.
 *
 * One scanner (`createSpeechScanner`) reads the text for every surface: the
 * streaming guard feeds it provider deltas and the projection feeds it a
 * whole reply, so what streams live projects to what a reload shows.
 */

import { hasToolMarkup, stripToolMarkup } from './tool-markup.js';

const REASONING_TAG_NAMES = [
  'think',
  'thought',
  'reasoning',
  'analysis',
  'internal_thought',
  'internal-thought',
] as const;

const REASONING_NAME_PATTERN = REASONING_TAG_NAMES.join('|');

/**
 * Provider tool-call syntax when a model writes the call at the start of a reply.
 * Matches only at start of trimmed prose so explanations like
 * "Models write <tool_call> when they mean a call." are preserved.
 */
const START_TOOL_OPENERS = [
  '<tool_call>',
  '<tool_use>',
  '<function_calls>',
  '<invoke ',
  '<function=',
  '<|tool_call|>',
  '<|python_tag|>',
  '<｜tool▁calls▁begin｜>',
  '<|tool_calls_begin|>',
  // DeepSeek's DSML, written into the reply when the provider did not turn it
  // into a call; the ASCII bars are the same tag typed without the full-width ones.
  '<｜DSML｜',
  '<|DSML|',
  // Muse Glimmer's ATEM tool-call markup and channel framing.
  '<atem:function_calls>',
  '<atem:invoke ',
  '<|start|>assistant to=',
  '[TOOL_CALLS]',
] as const;

export type CorruptOutputKind = 'leaked-tool-markup' | 'runaway-repetition';

export interface CorruptOutputMatch {
  readonly kind: CorruptOutputKind;
  readonly detail: string;
}

function proseOutsideCode(text: string): string {
  return scanSpeech(text)
    .flatMap((piece) => (piece.kind === 'prose' ? [piece.text] : []))
    .join('\n');
}

/** A Markdown table row, or a list item (a bullet or a number). */
const STRUCTURED_LINE_RE = /^[ \t]*(?:\||[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/;
/** Lines from which a table or list counts toward runaway repetition. */
const STRUCTURED_BLOCK_LIMIT = 30;

/**
 * The prose the repetition rules judge. A table or list shorter than
 * `STRUCTURED_BLOCK_LIMIT` lines is left out, since a plan's placeholder
 * table or a checklist repeats rows on purpose; a longer one is judged like
 * any prose, so a model looping one row is still stopped. Blank lines between
 * list items keep a block together.
 */
function repetitionProse(prose: string): string {
  const lines = prose.split('\n');
  const kept: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!STRUCTURED_LINE_RE.test(line)) {
      kept.push(line);
      i += 1;
      continue;
    }
    let end = i;
    let rows = 0;
    for (let j = i; j < lines.length; j += 1) {
      const next = lines[j] ?? '';
      if (STRUCTURED_LINE_RE.test(next)) {
        rows += 1;
        end = j;
      } else if (next.trim() !== '') {
        break;
      }
    }
    if (rows >= STRUCTURED_BLOCK_LIMIT) {
      // Not spread into one `push`: a long enough table is too many arguments.
      for (const row of lines.slice(i, end + 1)) kept.push(row);
    }
    i = end + 1;
  }
  return kept.join('\n');
}

function normalizeClause(clause: string): string {
  return clause
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detects high-confidence degenerate repetition in non-code prose — such as
 * Gideon's `Produce. Write. Emit. Go. Now. Ok.` meltdown — while leaving
 * legitimate long prose, lists, Markdown tables, and code blocks untouched.
 * Tables and lists shorter than 30 lines are not judged at all
 * (`repetitionProse`); longer ones are judged like prose.
 */
export function detectDegenerateRepetition(text: string): CorruptOutputMatch | null {
  const prose = repetitionProse(proseOutsideCode(text));
  if (prose.length < 100) return null;

  // Rule 1: Consecutive short micro-sentence barrage (e.g. "Emit. Go. Now. Ok. Produce. Write.").
  const rawClauses = prose.split(/[.!?\n;]+/);
  let runCount = 0;
  const runFreq = new Map<string, number>();
  // How often the run's most repeated clause appears in it.
  let maxSingle = 0;
  for (const raw of rawClauses) {
    const normalized = normalizeClause(raw);
    if (normalized === '') continue;
    const wordCount = normalized.split(' ').length;
    if (wordCount >= 1 && wordCount <= 3 && normalized.length <= 24) {
      runCount += 1;
      const count = (runFreq.get(normalized) ?? 0) + 1;
      runFreq.set(normalized, count);
      maxSingle = Math.max(maxSingle, count);
      if (runCount >= 18 && runFreq.size <= Math.floor(runCount * 0.42) && maxSingle >= 4) {
        return { kind: 'runaway-repetition', detail: 'short-clause-barrage' };
      }
    } else {
      runCount = 0;
      maxSingle = 0;
      runFreq.clear();
    }
  }

  // Rule 2: Consecutive identical prose lines (>= 6 repeats of a non-trivial line).
  const lines = prose.split('\n');
  let prevLine = '';
  let sameLineCount = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '') continue;
    // Ignore markdown separators/table dividers.
    if (trimmed.length >= 8 && /[a-z]{2}/i.test(trimmed) && !/^[-|:=*_\s]+$/.test(trimmed)) {
      if (trimmed === prevLine) {
        sameLineCount += 1;
        if (sameLineCount >= 6) {
          return { kind: 'runaway-repetition', detail: 'identical-line-loop' };
        }
      } else {
        prevLine = trimmed;
        sameLineCount = 1;
      }
    } else {
      prevLine = '';
      sameLineCount = 0;
    }
  }

  // Extract normalized alphanumeric words for sliding-window & n-gram cycle checks.
  const words = prose.toLowerCase().match(/[a-z0-9]+/g);
  if (words === null || words.length < 24) return null;

  // Rule 3: Exact consecutive n-gram cycle repetition (1..12 words repeated >= 8 times).
  const maxPeriod = Math.min(12, Math.floor(words.length / 8));
  for (let period = 1; period <= maxPeriod; period += 1) {
    let matches = 0;
    for (let i = period; i < words.length; i += 1) {
      if (words[i] === words[i - period]) {
        matches += 1;
        const totalWords = matches + period;
        const cycles = Math.floor(totalWords / period);
        if (cycles >= 8 && totalWords >= 16) {
          // Ensure the repeating unit contains alphabetic text (not pure numeric table cells).
          const unit = words.slice(i - period + 1, i + 1);
          if (unit.some((word) => /[a-z]/.test(word))) {
            return { kind: 'runaway-repetition', detail: `ngram-cycle-${period}` };
          }
        }
      } else {
        matches = 0;
      }
    }
  }

  // Rule 4: Large low-diversity word window (120 consecutive words with < 14% unique words
  // and top-8 words accounting for >= 75% of the window).
  const WINDOW = 120;
  if (words.length >= WINDOW) {
    const counts = new Map<string, number>();
    for (let i = 0; i < WINDOW; i += 1) {
      const w = words[i]!;
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    const isDegenerateWindow = (): boolean => {
      if (counts.size > 16) return false;
      const top = [...counts.values()].sort((a, b) => b - a).slice(0, 8);
      const topSum = top.reduce((sum, n) => sum + n, 0);
      return topSum >= WINDOW * 0.75;
    };
    if (isDegenerateWindow()) {
      return { kind: 'runaway-repetition', detail: 'low-diversity-window' };
    }
    for (let i = WINDOW; i < words.length; i += 1) {
      const leaving = words[i - WINDOW]!;
      const entering = words[i]!;
      const leftCount = (counts.get(leaving) ?? 1) - 1;
      if (leftCount <= 0) counts.delete(leaving);
      else counts.set(leaving, leftCount);
      counts.set(entering, (counts.get(entering) ?? 0) + 1);
      if ((i - WINDOW) % 10 === 0 && isDegenerateWindow()) {
        return { kind: 'runaway-repetition', detail: 'low-diversity-window' };
      }
    }
  }

  return null;
}

// ── The speech scanner ──────────────────────────────────────────────────────

/**
 * One run of visible text, prose or code, or the place where a reasoning
 * closing tag with no opener ends a run of prose that was reasoning too.
 */
type SpeechPiece =
  | { readonly kind: 'prose' | 'code'; readonly text: string }
  | { readonly kind: 'stray-reasoning-close' };

interface SpeechScanner {
  readonly push: (text: string) => SpeechPiece[];
  readonly end: () => SpeechPiece[];
}

/**
 * The longest tag the scanner recognises. Names and attributes are bounded so
 * that a stream, which waits at most this long for a tag's `>`, decides every
 * tag exactly as a scan of the whole text does.
 */
const MAX_TAG_CHARS = 160;
/** How long a tool-call opener may be for a stream to wait for what follows it. */
const MAX_TOOL_OPENER_CHARS = 4096;
/**
 * How far past its opening backtick run a code span's closing run may start.
 * A stream waits for the closer, so without a bound one stray backtick would
 * hold back the rest of its paragraph; a longer span reads as prose.
 */
const MAX_SPAN_CHARS = 160;
const TAG_ATTRIBUTES = '(?:\\s[^>]{0,96}?)?';
const HIDDEN_NAME_PATTERN = `budget:[a-z0-9_-]{1,48}|system[-_]reminder|${REASONING_NAME_PATTERN}`;
const HIDDEN_OPEN_RE = new RegExp(`^<(${HIDDEN_NAME_PATTERN})${TAG_ATTRIBUTES}(\\/?)>`, 'i');
const HIDDEN_CLOSE_RE = new RegExp(`^<\\/(${HIDDEN_NAME_PATTERN})\\s{0,8}>`, 'i');
const REASONING_NAME_RE = new RegExp(`^(?:${REASONING_NAME_PATTERN})$`, 'i');

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Reads assistant text into visible prose and code, dropping hidden blocks,
 * for every surface: the streaming guard pushes provider deltas into it, and
 * the projection scans a whole reply. Where it waits for more text it only
 * delays output, so its pieces never depend on where a stream was cut.
 *
 * - Code is what CommonMark reads as code: a fence of three or more backticks
 *   or tildes at the start of a line, closed by a run at least as long, and a
 *   code span between equal runs of backticks in one paragraph. A backtick run
 *   that never closes is literal text. A span whose closing run starts more
 *   than `MAX_SPAN_CHARS` after its opening run is read as prose: both runs
 *   are literal, and so is every backtick run between them, so the runs after
 *   it pair as CommonMark pairs them.
 * - Hidden blocks are reasoning and harness control tags, in any letter case,
 *   with attributes: paired (counting nested openers of the same name),
 *   self-closing, or unclosed to the end of the text. Everything inside one is
 *   hidden, code included. A stray closing tag is dropped. The first stray
 *   reasoning closing tag in a run of prose means the provider's prompt
 *   template opened the block, so the prose before it, back to the last code
 *   region, was reasoning: the scanner reports it, for a whole reply to drop
 *   (a stream has already shown it), and reads on as if it were gone.
 * - A hidden tag alone at the start of its line takes its line break with it,
 *   as if the line had never been written.
 */
function createSpeechScanner(initial = ''): SpeechScanner {
  type Mode =
    | { kind: 'prose' }
    /** Inside a fenced block; `atLineStart` when the buffer starts a line of it. */
    | { kind: 'fence'; char: string; length: number; atLineStart: boolean }
    /**
     * After an opening backtick run whose closer is not known yet: the buffer
     * holds what follows the run, searched up to `searchFrom` so far.
     */
    | { kind: 'span'; length: number; searchFrom: number }
    /** Inside a hidden block; `depth` counts open tags of the same name. */
    | { kind: 'hidden'; name: string; depth: number }
    /** Right after a hidden tag that stood at the start of its line. */
    | { kind: 'vanishing' };

  let buffer = initial;
  let mode: Mode = { kind: 'prose' };
  // Whether the output's current line shows anything but spaces: fences open,
  // and hidden lines vanish, only at the start of a line.
  let lineHasContent = false;
  // `lineHasContent` where the last code region ended, for a dropped prose run.
  let lineHasContentAfterCode = false;
  let reasoningDroppedInRun = false;
  // The last character shown, as of now and as of the last code region, and
  // whether hidden text was removed after it: backtick runs that a removal
  // brings together read as one longer run (CommonMark), which pairs the code
  // around it differently, so a space keeps them apart.
  let lastShown = '';
  let lastShownAfterCode = '';
  let removedSinceShown = false;
  // After a span too long to wait for, the length of its opening run: until a
  // run of that length closes it, or its paragraph ends, backtick runs are
  // literal, as they would have been inside the span.
  let longSpanTicks = 0;
  // Line breaks shown since the last character that is not whitespace: two
  // make a blank line, which ends a paragraph.
  let breaksSinceContent = 0;
  let pieces: SpeechPiece[] = [];

  const append = (kind: 'prose' | 'code', text: string): void => {
    lastShown = text.charAt(text.length - 1);
    const last = pieces.at(-1);
    if (last !== undefined && last.kind === kind) {
      pieces[pieces.length - 1] = { kind, text: last.text + text };
    } else {
      pieces.push({ kind, text });
    }
    const newline = text.lastIndexOf('\n');
    const shown = /[^ \t\r]/.test(newline === -1 ? text : text.slice(newline + 1));
    lineHasContent = newline === -1 ? lineHasContent || shown : shown;
    // A blank line anywhere in what is shown, counting the line breaks before
    // this text, ends the paragraph.
    if (/\n[ \t\r]*\n/.test('\n'.repeat(Math.min(breaksSinceContent, 1)) + text)) {
      longSpanTicks = 0;
    }
    const content = text.search(/[^ \t\r\n][ \t\r\n]*$/);
    const trailing = content === -1 ? text : text.slice(content + 1);
    const breaks = trailing.split('\n').length - 1;
    breaksSinceContent = content === -1 ? breaksSinceContent + breaks : breaks;
    if (kind === 'code') {
      lineHasContentAfterCode = lineHasContent;
      lastShownAfterCode = lastShown;
      reasoningDroppedInRun = false;
    }
  };

  const emit = (kind: 'prose' | 'code', text: string): void => {
    if (text === '') return;
    if (removedSinceShown && lastShown === '`' && text.startsWith('`')) append('prose', ' ');
    removedSinceShown = false;
    append(kind, text);
  };

  const afterHiddenTag = (): Mode => (lineHasContent ? { kind: 'prose' } : { kind: 'vanishing' });

  // Each step returns whether it made progress; false means wait for more text.

  const backtickOrTilde = (final: boolean): boolean => {
    const char = buffer.charAt(0);
    let run = 1;
    while (buffer.charAt(run) === char) run += 1;
    if (run === buffer.length && !final) return false;
    if (!lineHasContent && run >= 3) {
      const newline = buffer.indexOf('\n', run);
      if (newline === -1 && !final) return false;
      const info = buffer.slice(run, newline === -1 ? buffer.length : newline);
      // CommonMark: a backtick fence's info string holds no backtick.
      if (char === '~' || !info.includes('`')) {
        const opener = newline === -1 ? buffer : buffer.slice(0, newline + 1);
        // A fence ends the paragraph, and a long span's run of literals with it.
        longSpanTicks = 0;
        emit('code', opener);
        buffer = buffer.slice(opener.length);
        mode = { kind: 'fence', char, length: run, atLineStart: newline !== -1 };
        return true;
      }
    }
    if (char === '`' && longSpanTicks > 0) {
      if (run === longSpanTicks) longSpanTicks = 0;
      emit('prose', buffer.slice(0, run));
      buffer = buffer.slice(run);
      return true;
    }
    if (char === '`') {
      buffer = buffer.slice(run);
      mode = { kind: 'span', length: run, searchFrom: 0 };
      return true;
    }
    emit('prose', buffer.slice(0, run));
    buffer = buffer.slice(run);
    return true;
  };

  const bracket = (final: boolean): boolean => {
    // Wait until `[TOOL_CALLS]` and its first payload character can be judged.
    if (!final && ('[TOOL_CALLS]'.startsWith(buffer) || /^\[TOOL_CALLS\]\s*$/.test(buffer))) {
      return false;
    }
    emit('prose', '[');
    buffer = buffer.slice(1);
    return true;
  };

  const angle = (final: boolean): boolean => {
    const open = HIDDEN_OPEN_RE.exec(buffer);
    if (open !== null) {
      buffer = buffer.slice(open[0].length);
      removedSinceShown = true;
      if (open[2] === '/') mode = afterHiddenTag();
      else mode = { kind: 'hidden', name: (open[1] ?? '').toLowerCase(), depth: 1 };
      return true;
    }
    const close = HIDDEN_CLOSE_RE.exec(buffer);
    if (close !== null) {
      buffer = buffer.slice(close[0].length);
      removedSinceShown = true;
      if (REASONING_NAME_RE.test(close[1] ?? '') && !reasoningDroppedInRun) {
        pieces.push({ kind: 'stray-reasoning-close' });
        reasoningDroppedInRun = true;
        lineHasContent = lineHasContentAfterCode;
        lastShown = lastShownAfterCode;
        // No code shows while a long span's runs are literal, so its opening
        // run went with the dropped prose.
        longSpanTicks = 0;
      }
      mode = afterHiddenTag();
      return true;
    }
    if (!final) {
      // Hold a possible tag until its `>` arrives, so the guard sees a hidden
      // tag or a tool-call opener whole before any of it streams.
      // The length goes first, so a long text is not searched from every `<`.
      if (buffer.length < MAX_TAG_CHARS && !buffer.includes('>') && isPotentialTagPrefix(buffer)) {
        return false;
      }
      // Hold `<|start|>assistant to=` past the `>` in `<|start|>` so the guard
      // sees the whole channel header before any of it streams.
      if (buffer.length < MAX_TAG_CHARS && isPotentialChannelPrefix(buffer)) {
        return false;
      }
      // After `<tool_call>` or `<tool_use>`, the next character tells a prose
      // mention from a payload.
      if (endsWithToolOpener(buffer)) return false;
    }
    emit('prose', '<');
    buffer = buffer.slice(1);
    return true;
  };

  const prose = (final: boolean): boolean => {
    if (buffer === '') return false;
    const next = findNextSpecial(buffer);
    if (next === -1) {
      emit('prose', buffer);
      buffer = '';
      return true;
    }
    if (next > 0) {
      emit('prose', buffer.slice(0, next));
      buffer = buffer.slice(next);
      return true;
    }
    const char = buffer.charAt(0);
    if (char === '`' || char === '~') return backtickOrTilde(final);
    if (char === '[') return bracket(final);
    return angle(final);
  };

  const fence = (state: Extract<Mode, { kind: 'fence' }>, final: boolean): boolean => {
    if (buffer === '') return false;
    const newline = buffer.indexOf('\n');
    const line = newline === -1 ? buffer : buffer.slice(0, newline);
    if (state.atLineStart) {
      const closing = new RegExp(`^ {0,3}${state.char}{${state.length},}[ \\t\\r]*$`);
      if (closing.test(line) && (newline !== -1 || final)) {
        // The line ending belongs to the closing fence line (CommonMark): as
        // prose, a stray reasoning close could take it back and glue the next
        // words onto the fence, which then no longer closes.
        const closer = newline === -1 ? buffer : buffer.slice(0, newline + 1);
        emit('code', closer);
        buffer = buffer.slice(closer.length);
        mode = { kind: 'prose' };
        return true;
      }
      const couldClose = new RegExp(`^ {0,3}${state.char}*[ \\t\\r]*$`);
      if (newline === -1 && !final && couldClose.test(line)) return false;
    }
    const piece = newline === -1 ? buffer : buffer.slice(0, newline + 1);
    emit('code', piece);
    buffer = buffer.slice(piece.length);
    state.atLineStart = newline !== -1;
    return true;
  };

  const span = (state: Extract<Mode, { kind: 'span' }>, final: boolean): boolean => {
    const literal = (): boolean => {
      // No closer in this paragraph: the run is text, and what followed it is
      // read again as prose.
      emit('prose', '`'.repeat(state.length));
      mode = { kind: 'prose' };
      return true;
    };
    let i = state.searchFrom;
    while (i < buffer.length) {
      if (i > MAX_SPAN_CHARS) {
        // Too long to wait for: the run is text, what follows is read as
        // prose, and the run that would have closed the span is text too.
        longSpanTicks = state.length;
        return literal();
      }
      const char = buffer.charAt(i);
      if (char === '`') {
        let end = i + 1;
        while (buffer.charAt(end) === '`') end += 1;
        if (end === buffer.length && !final) {
          state.searchFrom = i;
          return false;
        }
        if (end - i === state.length) {
          emit('code', '`'.repeat(state.length) + buffer.slice(0, end));
          buffer = buffer.slice(end);
          mode = { kind: 'prose' };
          return true;
        }
        i = end;
        continue;
      }
      if (char === '\n') {
        // A blank line or a fence ends the paragraph, and the span with it.
        const rest = buffer.slice(i + 1);
        const lineEnd = rest.indexOf('\n');
        const line = lineEnd === -1 ? rest : rest.slice(0, lineEnd);
        const complete = lineEnd !== -1 || final;
        if (/^[ \t\r]*$/.test(line)) {
          if (!complete) {
            state.searchFrom = i;
            return false;
          }
          return literal();
        }
        if (/^ {0,3}(?:```|~~~)/.test(line)) return literal();
        if (!complete && /^ {0,3}(?:`{1,2}|~{1,2})$/.test(line)) {
          state.searchFrom = i;
          return false;
        }
      }
      i += 1;
    }
    if (!final) {
      state.searchFrom = i;
      return false;
    }
    return literal();
  };

  const hidden = (state: Extract<Mode, { kind: 'hidden' }>, final: boolean): boolean => {
    const name = escapeRegExp(state.name);
    const closeRe = new RegExp(`^<\\/${name}\\s{0,8}>`, 'i');
    const openRe = new RegExp(`^<${name}${TAG_ATTRIBUTES}(\\/?)>`, 'i');
    let from = 0;
    for (;;) {
      const at = buffer.indexOf('<', from);
      if (at === -1) {
        buffer = '';
        return false;
      }
      const rest = buffer.slice(at);
      const close = closeRe.exec(rest);
      if (close !== null) {
        buffer = rest.slice(close[0].length);
        state.depth -= 1;
        if (state.depth === 0) mode = afterHiddenTag();
        return true;
      }
      const open = openRe.exec(rest);
      if (open !== null) {
        buffer = rest.slice(open[0].length);
        if (open[1] !== '/') state.depth += 1;
        return true;
      }
      if (!final && rest.length < MAX_TAG_CHARS && !rest.includes('>')) {
        const lower = rest.toLowerCase();
        const couldBeTag = [`<${state.name}`, `</${state.name}`].some(
          (tag) => tag.startsWith(lower) || lower.startsWith(tag),
        );
        if (couldBeTag) {
          buffer = rest;
          return false;
        }
      }
      from = at + 1;
    }
  };

  const vanishing = (final: boolean): boolean => {
    const lineBreak = /^[ \t]*\r?\n/.exec(buffer);
    if (lineBreak !== null) {
      buffer = buffer.slice(lineBreak[0].length);
    } else if (!final && /^[ \t]*\r?$/.test(buffer)) {
      return false;
    }
    mode = { kind: 'prose' };
    return true;
  };

  const step = (final: boolean): boolean => {
    switch (mode.kind) {
      case 'prose':
        return prose(final);
      case 'fence':
        return fence(mode, final);
      case 'span':
        return span(mode, final);
      case 'hidden':
        return hidden(mode, final);
      case 'vanishing':
        return vanishing(final);
    }
  };

  const run = (final: boolean): SpeechPiece[] => {
    while (step(final)) {
      // Each step consumed text or changed mode.
    }
    const out = pieces;
    pieces = [];
    return out;
  };

  return {
    push(text) {
      buffer += text;
      return run(false);
    },
    end() {
      return run(true);
    },
  };
}

/** Scans a whole text at once, never waiting. */
function scanSpeech(text: string): SpeechPiece[] {
  return createSpeechScanner(text).end();
}

// ── Settled text ────────────────────────────────────────────────────────────

interface VisiblePiece {
  readonly kind: 'prose' | 'code';
  readonly text: string;
}

/** A reply's visible pieces, without the prose a stray reasoning close ends. */
function visibleSpeech(text: string): VisiblePiece[] {
  const visible: VisiblePiece[] = [];
  for (const piece of scanSpeech(text)) {
    if (piece.kind === 'stray-reasoning-close') {
      while (visible.at(-1)?.kind === 'prose') visible.pop();
      continue;
    }
    const last = visible.at(-1);
    if (last !== undefined && last.kind === piece.kind) {
      visible[visible.length - 1] = { kind: piece.kind, text: last.text + piece.text };
    } else {
      visible.push(piece);
    }
  }
  return visible;
}

function joinPieces(pieces: ReadonlyArray<VisiblePiece>): string {
  return pieces.map((piece) => piece.text).join('');
}

function opensWithToolCall(text: string): boolean {
  const trimmed = text.trimStart();
  return START_TOOL_OPENERS.some((opener) => trimmed.startsWith(opener));
}

/**
 * Makes whitespace that renders the same either way canonical, so that every
 * path to a reply gives one string: blank lines before it, runs of blank
 * lines, and whitespace after it. Code keeps every byte.
 */
function normalizeSpeech(pieces: ReadonlyArray<VisiblePiece>): string {
  return pieces
    .map((piece, index) => {
      if (piece.kind === 'code') return piece.text;
      let text = piece.text.replace(/\n[ \t\r]*\n(?:[ \t\r]*\n)+/g, '\n\n');
      if (index === 0) text = text.replace(/^(?:[ \t\r]*\n)+/, '');
      if (index === pieces.length - 1) text = text.trimEnd();
      return text;
    })
    .join('');
}

/**
 * Classifies whether a settled or in-flight assistant text contains corrupt
 * output that should abort/withdraw a reply: leaked tool-call markup outside
 * code or high-confidence degenerate repetition.
 */
export function detectCorruptPublicOutput(text: string): CorruptOutputMatch | null {
  if (text.trim() === '') return null;

  // Judge only what would be shown: reasoning and control blocks are not speech.
  const pieces = visibleSpeech(text);
  const visible = joinPieces(pieces);
  if (opensWithToolCall(visible)) {
    return { kind: 'leaked-tool-markup', detail: 'start-tool-opener' };
  }
  if (pieces.some((piece) => piece.kind === 'prose' && hasToolMarkup(piece.text))) {
    return { kind: 'leaked-tool-markup', detail: 'mid-text-tool-markup' };
  }
  return detectDegenerateRepetition(visible);
}

/**
 * How often markup may turn up only once other markup is gone. A reply that
 * goes on past this was built out of tags split around tags, one round for
 * each, and has no speech in it to save.
 */
const MAX_STRIP_ROUNDS = 16;

/**
 * Canonical projection from stored/raw assistant text to safe public speech.
 *
 * Used identically across live output, hydration, legacy history reads,
 * full-text search, sidebar previews, copy, and saved message deliverables:
 * - Preserves fenced code blocks and inline code spans intact.
 * - Strips model control tags and paired/split/unterminated reasoning tags.
 * - Strips leaked tool-call markup outside code.
 * - Suppresses corrupt runaway-repetition messages entirely so legacy
 *   meltdowns vanish from history, search, previews, copy, and deliverables.
 * - Is idempotent, because the server projects snapshot messages that the
 *   desktop projects again.
 */
export function projectPublicSpeech(text: string): string {
  if (text === '') return '';

  let pieces = visibleSpeech(text);
  const visible = joinPieces(pieces);
  if (visible.trim() === '') return '';

  // High-confidence runaway repetition marks the entire message as corrupt output.
  if (detectDegenerateRepetition(visible) !== null) return '';

  // Start-of-reply raw tool-call opener: entire reply was an unexecuted tool call.
  if (opensWithToolCall(visible)) return '';

  // Removing markup can change how the rest reads: a pattern that runs to the
  // end of its prose takes the line break before a fence with it, or the blank
  // line that kept a stray backtick from pairing. So the result is read again
  // until removing markup changes nothing. Every round shortens the text.
  for (let round = 0; ; round += 1) {
    const current = joinPieces(pieces);
    const stripped = joinPieces(
      pieces.map((piece) =>
        piece.kind === 'code' ? piece : { kind: piece.kind, text: stripToolMarkup(piece.text) },
      ),
    );
    if (stripped === current) break;
    if (round === MAX_STRIP_ROUNDS) return '';
    pieces = visibleSpeech(stripped);
  }
  const cleaned = normalizeSpeech(pieces);
  // Removing markup can leave a reply that a second projection would blank,
  // so the result is judged again.
  if (
    cleaned.trim() === '' ||
    opensWithToolCall(cleaned) ||
    detectDegenerateRepetition(cleaned) !== null
  ) {
    return '';
  }
  return cleaned;
}

/**
 * AG-UI CUSTOM event that carries a guard step's `withdraw` to clients, ahead
 * of the step's text: `{ messageId, length }`, the UTF-16 code units to remove
 * from the end of that message's streamed text.
 */
export const TEXT_WITHDRAWN_EVENT = 'crewaid.text.withdrawn';

export interface PublicOutputGuardStep {
  /**
   * UTF-16 code units to take back from the end of what earlier steps let
   * through, before `emit` is appended. Non-zero only when a stray reasoning
   * close turns prose already streamed into reasoning, so the live view keeps
   * matching the projection of the whole reply.
   */
  readonly withdraw: number;
  readonly emit: string;
  readonly corrupt: CorruptOutputMatch | null;
}

export interface PublicOutputGuard {
  readonly push: (delta: string) => PublicOutputGuardStep;
  readonly flush: () => PublicOutputGuardStep;
}

const STREAM_OPENER_PREFIXES = [
  '<budget:',
  '</budget:',
  '<system-reminder',
  '</system-reminder',
  '<system_reminder',
  '</system_reminder',
  '<think',
  '</think',
  '<thought',
  '</thought',
  '<reasoning',
  '</reasoning',
  '<analysis',
  '</analysis',
  '<internal_thought',
  '</internal_thought',
  '<internal-thought',
  '</internal-thought',
  ...START_TOOL_OPENERS,
  '<fs_write',
  '<fs_read',
  '<fs_edit',
  '<fs_grep',
  '<fs_glob',
  '<process_',
  '<send_message',
  '<attach_file',
  '<copy_file_to_computer',
  '<recall_tool_output',
  '<__lazy__tool__discovery__',
  '<shell',
  '<board_read',
  '<board_add',
  '<board_update',
  '<present_visual',
  '<use_plugin_tool',
  '<find_plugin_tools',
  '<browser_',
  '<task_',
  '<goal_',
  '<deliverable_',
  '<memory_',
] as const;

const REPETITION_TAIL_LIMIT = 4096;
/**
 * How much new prose the guard lets by before it judges repetition again within
 * one step. Judging reads the whole tail, so judging after each of the many
 * short runs that code cuts a large step into would read it thousands of times.
 */
const REPETITION_STRIDE = 1024;

/** Whether the text is `<tool_call>` or `<tool_use>`, with nothing after it but spaces. */
function endsWithToolOpener(text: string): boolean {
  if (!/^<(?:tool_call|tool_use)[\s>]/i.test(text)) return false;
  const end = text.slice(0, MAX_TOOL_OPENER_CHARS).indexOf('>');
  return end !== -1 && /^\s*$/.test(text.slice(end + 1));
}

const CHANNEL_OPENER = '<|start|>assistant to=';

function isPotentialChannelPrefix(fragment: string): boolean {
  const lower = fragment.toLowerCase();
  if (!lower.startsWith('<|start|>')) return false;
  if (CHANNEL_OPENER.startsWith(lower) && lower.length < CHANNEL_OPENER.length) return true;
  return /^<\|start\|>assistant\s+(?:t(?:o)?)?$/.test(lower);
}

function isPotentialTagPrefix(fragment: string): boolean {
  const lower = fragment.toLowerCase();
  return STREAM_OPENER_PREFIXES.some(
    (opener) => opener.toLowerCase().startsWith(lower) || lower.startsWith(opener.toLowerCase()),
  );
}

/**
 * Counts consecutive trailing short 1–3 word clauses that already show repetition
 * so the streaming guard can hold uncertain output BEFORE it leaks to chat.
 */
function hasSuspiciousTrailingClauses(tailProse: string): boolean {
  // Rows that cannot trip yet are not held back either.
  const rawClauses = repetitionProse(tailProse).split(/[.!?\n;]+/);
  let runCount = 0;
  const seen = new Map<string, number>();
  for (let i = rawClauses.length - 1; i >= 0; i -= 1) {
    const normalized = normalizeClause(rawClauses[i] ?? '');
    if (normalized === '') continue;
    const words = normalized.split(' ').length;
    if (words >= 1 && words <= 3 && normalized.length <= 24) {
      runCount += 1;
      seen.set(normalized, (seen.get(normalized) ?? 0) + 1);
      if (runCount >= 6) {
        let maxSingle = 0;
        for (const count of seen.values()) {
          if (count > maxSingle) maxSingle = count;
        }
        if (maxSingle >= 2 && seen.size <= Math.ceil(runCount * 0.7)) return true;
      }
      if (runCount >= 24) break;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Stateful streaming guard for live assistant text:
 * - Reads deltas with the same scanner as `projectPublicSpeech`, so control
 *   tags and paired/split/unterminated reasoning blocks are suppressed across
 *   arbitrary chunk boundaries while fenced and inline code stay untouched,
 *   and the projection of what it emits equals the projection of the reply.
 * - Buffers uncertain `<...` / `[TOOL_CALLS` prefixes and suspicious short-clause
 *   repetition tails until classified.
 * - Takes back (`withdraw`) the prose it already let through since the last
 *   code region when a stray reasoning close shows that prose was reasoning
 *   whose opener the prompt template sent, as the projection hides it.
 * - Signals `corrupt` immediately on leaked tool markup outside code or
 *   high-confidence runaway repetition so the orchestrator can abort & withdraw.
 */
export function createPublicOutputGuard(): PublicOutputGuard {
  const scanner = createSpeechScanner();
  let pendingRepeatHold = '';
  // Prose emitted recently, with code regions as line breaks, for repetition,
  // and how much of its end has not been judged yet.
  let recentProse = '';
  let unjudged = 0;
  // Prose since the last code region: tool markup is judged within one prose
  // run, as `detectCorruptPublicOutput` judges it, so a prose mention of a tag
  // never pairs with a closing tag inside code.
  let proseRun = '';
  let hasEmitted = false;
  let corruptMatch: CorruptOutputMatch | null = null;
  // A stray reasoning close turns the prose since the last code region into
  // reasoning (`visibleSpeech`). What that prose changed is kept as it stood
  // at the region, so it can be taken back: how much of it went out, and the
  // state that judges what comes next.
  let runEmitted = 0;
  let recentProseAtRunStart = '';
  let unjudgedAtRunStart = 0;
  let hasEmittedAtRunStart = false;

  const trip = (match: CorruptOutputMatch): string => {
    corruptMatch = match;
    pendingRepeatHold = '';
    return '';
  };

  // What has not been judged stays, along with as much before it as any
  // judgement looks at.
  const remember = (text: string): void => {
    recentProse = (recentProse + text).slice(-(REPETITION_TAIL_LIMIT + unjudged));
  };

  const inspectCode = (chunk: string): string => {
    // Code is emitted immediately, without repetition or markup checks.
    const out = pendingRepeatHold + chunk;
    remember(`${pendingRepeatHold}\n`);
    pendingRepeatHold = '';
    proseRun = '';
    // Code pieces are never empty, so code always counts as shown.
    hasEmitted = true;
    runEmitted = 0;
    recentProseAtRunStart = recentProse;
    unjudgedAtRunStart = unjudged;
    hasEmittedAtRunStart = hasEmitted;
    return out;
  };

  /**
   * `last` is whether this prose ends the step. Prose with code after it goes
   * out with that code whatever it says, so only the last is ever held back.
   */
  const inspectProse = (chunk: string, last: boolean, final: boolean): string => {
    const combinedTail = recentProse + pendingRepeatHold + chunk;

    // Check for leaked tool markup at the very start of speech or mid-text.
    if (!hasEmitted && opensWithToolCall(combinedTail)) {
      return trip({ kind: 'leaked-tool-markup', detail: 'start-tool-opener' });
    }
    if (hasToolMarkup(proseRun + pendingRepeatHold + chunk)) {
      return trip({ kind: 'leaked-tool-markup', detail: 'mid-text-tool-markup' });
    }

    unjudged += chunk.length;
    if (last || unjudged >= REPETITION_STRIDE) {
      const rep = detectDegenerateRepetition(combinedTail);
      if (rep !== null) return trip(rep);
      unjudged = 0;
    }

    // Hold suspicious short repetitive bursts until either normal prose resumes or it trips.
    if (
      last &&
      !final &&
      pendingRepeatHold.length < 400 &&
      hasSuspiciousTrailingClauses(combinedTail)
    ) {
      pendingRepeatHold += chunk;
      return '';
    }

    const emitNow = pendingRepeatHold + chunk;
    pendingRepeatHold = '';
    remember(emitNow);
    proseRun = (proseRun + emitNow).slice(-REPETITION_TAIL_LIMIT);
    runEmitted += emitNow.length;
    if (emitNow.trim() !== '') hasEmitted = true;
    return emitNow;
  };

  // Takes the current prose run back: first from this step's text, the rest
  // from what earlier steps let through. The run is always the tail of both,
  // since any code region would have ended it.
  const withdrawRun = (emitted: string): { emitted: string; earlier: number } => {
    const inStep = Math.min(runEmitted, emitted.length);
    const earlier = runEmitted - inStep;
    runEmitted = 0;
    pendingRepeatHold = '';
    proseRun = '';
    recentProse = recentProseAtRunStart;
    unjudged = unjudgedAtRunStart;
    hasEmitted = hasEmittedAtRunStart;
    return { emitted: emitted.slice(0, emitted.length - inStep), earlier };
  };

  const feed = (pieces: ReadonlyArray<SpeechPiece>, final: boolean): PublicOutputGuardStep => {
    let emitted = '';
    let withdraw = 0;
    for (const [index, piece] of pieces.entries()) {
      if (corruptMatch !== null) break;
      if (piece.kind === 'code') emitted += inspectCode(piece.text);
      else if (piece.kind === 'prose') {
        emitted += inspectProse(piece.text, index === pieces.length - 1, false);
      } else {
        const taken = withdrawRun(emitted);
        emitted = taken.emitted;
        withdraw += taken.earlier;
      }
    }
    // The step can end in code, with the prose before it not judged yet.
    if (corruptMatch === null && unjudged > 0) {
      const rep = detectDegenerateRepetition(recentProse);
      if (rep !== null) trip(rep);
      unjudged = 0;
    }
    if (final && corruptMatch === null) emitted += inspectProse('', true, true);
    if (corruptMatch !== null) return { withdraw: 0, emit: '', corrupt: corruptMatch };
    return { withdraw, emit: emitted, corrupt: null };
  };

  return {
    push(delta: string): PublicOutputGuardStep {
      if (corruptMatch !== null) return { withdraw: 0, emit: '', corrupt: corruptMatch };
      if (delta === '') return { withdraw: 0, emit: '', corrupt: null };
      return feed(scanner.push(delta), false);
    },
    flush(): PublicOutputGuardStep {
      if (corruptMatch !== null) return { withdraw: 0, emit: '', corrupt: corruptMatch };
      return feed(scanner.end(), true);
    },
  };
}

/** Prefix carried by internal model-visible trigger rows (`author: 'USER'`). */
export const SYSTEM_EVENT_PREFIX = '[System Event]';

const INTERNAL_CONTINUATION_NOTICE_RE =
  /^Paused[^\n]*\. Still working — carrying on for (?:one more round|up to [\d,]+ more rounds)\.$/;

const INTERNAL_BUDGET_WRAP_UP_NOTICE_RE =
  /^This workflow used its token budget \([^)\n]+\), so new delegation is paused\. Work already in progress can still finish and report back\.$/;

/**
 * Whether a stored or streamed message is internal orchestration plumbing that
 * belongs in model context or server logs rather than the user's conversation,
 * sidebar previews, transcript search, or memory distillation.
 *
 * Model-visible wakeups (`[System Event] ...`) must be stored with `author: 'USER'`
 * so the model reads them as turns (`SYSTEM` rows are omitted from model context),
 * while historical automatic continuation and token-budget pause notices were
 * written as `SYSTEM` rows before being retired from chat.
 */
export function isHiddenOperatorMessage(author: string, content: string): boolean {
  if (author === 'USER') {
    return content.startsWith(SYSTEM_EVENT_PREFIX);
  }
  if (author === 'SYSTEM') {
    return (
      INTERNAL_CONTINUATION_NOTICE_RE.test(content) ||
      INTERNAL_BUDGET_WRAP_UP_NOTICE_RE.test(content)
    );
  }
  return false;
}

/**
 * One search for any of them: asking for each in turn would read to the end of
 * the text for the ones that are not there, at every one that is.
 */
function findNextSpecial(text: string): number {
  return text.search(/[<[`~]/);
}
