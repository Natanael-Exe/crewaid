import type { ModelMessage } from '@tanstack/ai';
import { assignTranscriptIds } from '../persistence/transcript.js';
import { disambiguateReusedCallIds } from './tool-history-dedupe.js';

export const RECALL_TOOL_NAME = 'recall_tool_output';
export const RECALL_REF = /^tr_[a-f0-9]{40}$/;

type Source = { readonly name: string; readonly ref: string; readonly offset?: number };
/** Keyed by the result row, including when a recalled page points back to a different row. */
export type RecallSources = ReadonlyMap<string, Source>;

export type RecallContext = {
  readonly runId: string;
  readonly tools: ReadonlySet<string>;
};

/** Only live results can be unnamed. Name them before a checkpoint loses the caller's run tag. */
export function nameToolResults(
  projected: readonly ModelMessage[],
  canonical: readonly ModelMessage[],
  threadId: string,
  runId: string,
): readonly ModelMessage[] {
  if (!projected.some((m) => m.role === 'tool' && !m.id)) return projected;
  const named = assignTranscriptIds(canonical, { threadId, runId });
  if (!named.ok) return projected;
  const ids = new Map<string, string>();
  const rawIds = new Map<string, string>();
  // Like dedupeToolHistory, disambiguate reused call ids before matching so
  // renamed live results still receive their persisted row id.
  for (const m of named.value) {
    if (m.role === 'tool' && m.toolCallId && m.id) rawIds.set(m.toolCallId, m.id);
  }
  for (const m of disambiguateReusedCallIds(named.value)) {
    if (m.role === 'tool' && m.toolCallId && m.id) ids.set(m.toolCallId, m.id);
  }
  return projected.map((m) => {
    if (m.role !== 'tool' || m.id || !m.toolCallId) return m;
    const id = ids.get(m.toolCallId) ?? rawIds.get(m.toolCallId.replace(/_r\d+$/, ''));
    return id ? { ...m, id } : m;
  });
}

const RECALL_NON_PAGE =
  /^(?:No earlier tool output|This result was an image\.|Nothing after character |recall_tool_output (?:failed|refused):|INVALID_ARGUMENTS:|\{"error":)/;

export function recallSources(
  messages: readonly ModelMessage[],
  calls: ReadonlyMap<string, { name: string; args: Record<string, unknown> | null }>,
  tools: ReadonlySet<string>,
): RecallSources {
  const sources = new Map<string, Source>();
  for (const message of messages) {
    if (message.role !== 'tool' || !message.id || !RECALL_REF.test(message.id)) continue;
    const call = calls.get(message.toolCallId ?? '');
    if (!call || !call.args || !tools.has(call.name)) continue;
    const { name, args } = call;
    if (name === 'fs_read' || name === 'screenshot' || name === 'capture_screen') continue;
    if (name === RECALL_TOOL_NAME) {
      if (typeof message.content !== 'string' || RECALL_NON_PAGE.test(message.content)) continue;
      const ref = args['ref'];
      const offset = args['offset'];
      if (typeof ref !== 'string' || !RECALL_REF.test(ref)) continue;
      sources.set(message.id, {
        name,
        ref,
        ...(typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 && { offset }),
      });
    } else {
      sources.set(message.id, { name, ref: message.id });
    }
  }
  return sources;
}

export function recallStub(stub: string, source: Source): string {
  const args = JSON.stringify({ ref: source.ref, offset: source.offset });
  return `${stub.slice(0, -1)} — read it again with ${RECALL_TOOL_NAME}(${args})]`;
}

const INDEX_HEADER = '\n\nEarlier sources (use recall_tool_output with ref):';
const INDEX_LIMIT = 2_400;
const INDEX_LINE =
  /^- [a-zA-Z0-9_-]{1,64} \[ref: (tr_[0-9a-f]{40})\](?: [a-zA-Z0-9.-]{1,80})?(?: offset \d{1,16})?$/;

/** Distinguish page snapshots without carrying URL credentials, paths or query strings. */
function pageHost(content: ModelMessage['content']): string {
  if (typeof content !== 'string') return '';
  const url = /^(?:Page|URL): (https?:\/\/\S+)/m.exec(content)?.[1];
  if (!url || !URL.canParse(url)) return '';
  const host = new URL(url).hostname;
  return /^[a-zA-Z0-9.-]{1,80}$/.test(host) ? ' ' + host : '';
}

/** Keep whole entries, newest first in priority, even for results the utility model never saw. */
export function sourceIndex(
  head: readonly ModelMessage[],
  previousState: string | undefined,
  sources: RecallSources,
  maxChars: number,
): string {
  const entries = new Map<string, string>();
  const prior = previousState?.split(INDEX_HEADER).slice(1).at(-1);
  if (prior) {
    for (const line of prior.split('\n')) {
      const ref = INDEX_LINE.exec(line)?.[1];
      if (ref) entries.set(ref, line);
    }
  }
  for (const message of head) {
    const source = sources.get(message.id ?? '');
    if (!source) continue;
    const { ref, name, offset } = source;
    const host = name.startsWith('browser_') ? pageHost(message.content) : '';
    const base = entries.get(ref)?.replace(/ offset \d+$/, '') ?? `- ${name} [ref: ${ref}]${host}`;
    const line = offset ? base + ' offset ' + String(offset) : base;
    entries.delete(ref);
    entries.set(ref, line);
  }
  let room = Math.min(INDEX_LIMIT, Math.floor(maxChars / 4)) - INDEX_HEADER.length;
  const lines: string[] = [];
  for (const line of [...entries.values()].reverse()) {
    room -= line.length + 1;
    if (room < 0) break;
    lines.push(line);
  }
  return lines.length ? INDEX_HEADER + '\n' + lines.reverse().join('\n') : '';
}
