/**
 * Finds tool calls a model wrote into its prose instead of making them.
 *
 * What counts is defined by the regular expression in this module's test. It is
 * a scanner here because that expression looks through the rest of the text from
 * every opener that has no closer, so a long reply of unclosed openers would
 * hold up every other account for minutes. The scanner goes through the text
 * once: what it looks for ahead of an opener, it remembers for the next one.
 */

/** Native Crewaid tool names that must never appear as raw XML invocations in prose. */
const NATIVE_TOOL_NAMES =
  'fs_write|fs_read|fs_edit|fs_grep|fs_glob|process_[a-z_]+|code_task|local_code_task|list_local_connectors|send_message|attach_file|copy_file_to_computer|recall_tool_output|__lazy__tool__discovery__|shell|board_read|board_add|board_update|present_visual|ask_user|use_plugin_tool|find_plugin_tools|browser_[a-z_]+|task_[a-z_]+|goal_[a-z_]+|deliverable_[a-z_]+|memory_[a-z_]+';

/**
 * Where a tool call could start. Each needs more than its name, so that prose
 * which mentions a tag is left alone: a closing tag, a payload, or attributes.
 */
const OPENER = new RegExp(
  [
    '<(?<block>tool_call|tool_use)(?=[\\s>])',
    '<(?<open>function_calls(?=[\\s>])|invoke(?=\\s)|function(?==[a-z0-9_.-]))',
    `<(?<native>${NATIVE_TOOL_NAMES})(?=[\\s>])`,
    // A provider's own marker: everything after it is the call.
    '(?<sentinel><\\|(?:tool_call|python_tag|tool_calls_begin)\\|>|<｜tool▁calls▁begin｜>|<[｜|]DSML[｜|]|<atem:(?:function_calls|invoke)\\b|<\\|start\\|>assistant\\s+to=|\\[TOOL_CALLS\\]\\s*[\\{\\[])',
  ].join('|'),
  'gi',
);

const NATIVE_CLOSER = new RegExp(`<\\/(${NATIVE_TOOL_NAMES})\\s*>`, 'gi');

/** Answers "the first one at or after here" for positions that never go back. */
type Ahead<T> = (from: number) => T | null;

interface Span {
  readonly start: number;
  readonly end: number;
}

function ahead<T extends Span>(next: () => T | null): Ahead<T> {
  let current = next();
  return (from) => {
    while (current !== null && current.start < from) current = next();
    return current;
  };
}

function matchesAhead(text: string, source: string): Ahead<Span> {
  const matches = text.matchAll(new RegExp(source, 'gi'));
  return ahead(() => {
    const match = matches.next().value;
    return match === undefined ? null : { start: match.index, end: match.index + match[0].length };
  });
}

/** The tool calls written in `text`, first to last, none overlapping. */
function* toolMarkup(text: string): Generator<Span> {
  // Built when first asked for: most replies have no opener at all.
  const closers = new Map<string, Ahead<Span>>();
  const closerOf = (name: string): Ahead<Span> => {
    let closer = closers.get(name);
    if (closer === undefined) {
      closer = matchesAhead(text, `<\\/${name}\\s*>`);
      closers.set(name, closer);
    }
    return closer;
  };
  let nativeClosers: Map<string, Ahead<Span>> | null = null;
  const nativeCloserOf = (name: string): Ahead<Span> | undefined => {
    nativeClosers ??= nativeClosersByName(text);
    return nativeClosers.get(name.toLowerCase());
  };
  const tagEnd = matchesAhead(text, '>');
  // Openers with no `>` between them share one, and so what comes after it.
  const payload = matchesAhead(text, '>\\s*[\\{\\[]');

  const endOf = (match: RegExpExecArray): number | null => {
    const { block, open, native, sentinel } = match.groups ?? {};
    if (sentinel !== undefined) return text.length;
    const nameEnd = match.index + match[0].length;
    const tag = tagEnd(nameEnd);
    if (tag === null) return null;
    if (block !== undefined) {
      const closer = closerOf(block.toLowerCase())(tag.end);
      if (closer !== null) return closer.end;
      const call = payload(tag.start);
      return call?.start === tag.start ? call.end : null;
    }
    if (open !== undefined) {
      return closerOf(open.toLowerCase())(tag.end)?.end ?? text.length;
    }
    if (native === undefined) return null;
    // `<name>` alone is a call only when the same tag closes it.
    if (tag.start === nameEnd) return nativeCloserOf(native)?.(tag.end)?.end ?? null;
    if (text.charAt(tag.start - 1) === '/') return tag.end;
    return closerOf(`(?:${NATIVE_TOOL_NAMES})`)(tag.end)?.end ?? text.length;
  };

  const opener = new RegExp(OPENER);
  for (let match = opener.exec(text); match !== null; match = opener.exec(text)) {
    const end = endOf(match);
    if (end !== null) yield { start: match.index, end };
    opener.lastIndex = end ?? match.index + 1;
  }
}

function nativeClosersByName(text: string): Map<string, Ahead<Span>> {
  const found = new Map<string, Span[]>();
  for (const match of text.matchAll(NATIVE_CLOSER)) {
    const name = (match[1] ?? '').toLowerCase();
    const span = { start: match.index, end: match.index + match[0].length };
    const spans = found.get(name);
    if (spans === undefined) found.set(name, [span]);
    else spans.push(span);
  }
  return new Map(
    [...found].map(([name, spans]) => {
      const each = spans.values();
      return [name, ahead(() => each.next().value ?? null)] as const;
    }),
  );
}

export function hasToolMarkup(text: string): boolean {
  return toolMarkup(text).next().done !== true;
}

export function stripToolMarkup(text: string): string {
  let kept = '';
  let from = 0;
  for (const { start, end } of toolMarkup(text)) {
    kept += text.slice(from, start);
    from = end;
  }
  return from === 0 ? text : kept + text.slice(from);
}
