import { createHash } from 'node:crypto';
import type { ChatMiddleware, ModelMessage } from '@tanstack/ai';
import { toolResultFailed } from '@crewaid/shared';
import {
  composeStrategies,
  evictOldest,
  type CompactionContext,
  type CompactionStrategy,
} from '@tanstack/ai-compaction';

import { safePreviewSlice } from '../safe-preview-slice.js';
import {
  RETAINED_SCREENSHOTS,
  countRetainedScreenshots,
  screenshotCallIds,
  stubOlderScreenshots,
} from './tool-history-projection.js';

import {
  nameToolResults,
  recallSources,
  recallStub,
  sourceIndex,
  type RecallContext,
  type RecallSources,
} from './recall-sources.js';

export const MAX_SCREENSHOTS_BEFORE_COMPACT = 6;

/**
 * What one model call is sent of a TanStack thread's history.
 *
 * A TanStack run loads the whole canonical thread; this bounds the PROVIDER's
 * copy (`providerMessages`) and never the canonical one, so the transcript,
 * replay and every later run still read everything that was said. System
 * prompts are not messages, so the identity prefix and the memory-last order
 * are untouched. It is not a spending cap: it decides how much
 * history one call carries, never whether a run may continue.
 *
 * Compact when the message budget or the screenshot limit is exceeded.
 * Retain the latest screens and clear earlier captures. If still over target,
 * summarize the oldest messages into a handoff with the goal, findings and
 * open work. For a failed summary or an oversized tail, shrink in this order:
 * 1. Deduplicate superseded `fs_read` outputs (re-read over the same/wider
 *    line range or modified later by a successful `fs_edit`/`fs_write`).
 * 2. Semantically clear bulky tool results older than the last 12, keeping
 *    short edit/write/stop receipts verbatim and retaining error tails on
 *    failed `shell` / `process_output` runs.
 * 3. Escalate by clearing remaining tool results down to the last 4 (first
 *    with semantic stubs, then collapsing retained failure tails and old
 *    receipts to one-line stubs).
 * 4. Preview oversized text results, including parallel batches that must stay together.
 * 5. Fall back to `evictOldest` at a message boundary so no tool result is
 *    ever separated from its call.
 *
 * Superseded `browser_read` page snapshots are cleared alongside Pass 1: a
 * page read three steps ago describes a page that is no longer there.
 *
 * Hysteresis. Compaction fires when the history crosses `maxTokens` and
 * compacts down to `targetTokens`, then keeps that rendition — the compacted
 * head plus whatever was appended since — until the history grows back to
 * `maxTokens`. Recompacting on every step instead would move the line between
 * cleared and kept output on every call, and a provider's prefix cache cannot
 * survive bytes that move: the gap between the two numbers is how many steps
 * read the history from cache before the next rewrite.
 */

/** Tool results kept verbatim during Pass 2 semantic clearing. */
const KEEP_RECENT_TOOL_RESULTS = 12;

/** Tool results kept verbatim during Pass 3 escalation before `evictOldest`. */
const ESCALATE_KEEP_TOOL_RESULTS = 4;

/** Maximum length for compact change receipts kept verbatim during Pass 2. */
const MAX_PRESERVED_RECEIPT_CHARS = 600;

/** Trailing output preserved on failed `shell` / `process_output` stubs in Pass 2. */
const FAILURE_TAIL_CHARS = 400;

/** Maximum inline preview length for commands, paths, and patterns in stubs. */
const INLINE_PREVIEW_CHARS = 80;

/** Tools whose short confirmation receipts form the model's working change log. */
const PRESERVED_RECEIPT_TOOLS = new Set(['fs_edit', 'fs_write', 'process_stop']);

/** Marker separating a Pass 2 failure-stub header from its retained tail. */
const TAIL_MARKER = ' cleared; tail:\n';

/**
 * An image's cost, roughly what providers charge for one at their default
 * resolution. Counting its base64 bytes instead would price a photo at
 * hundreds of thousands of tokens and evict it the moment it arrived.
 */
const IMAGE_TOKENS = 1_600;

/** Characters / 4 for text, a fixed price per image. */
export function estimateTokens(message: ModelMessage): number {
  let chars = 0;
  let images = 0;
  if (typeof message.content === 'string') chars += message.content.length;
  else if (Array.isArray(message.content))
    for (const part of message.content) {
      if (part.type === 'image') images += 1;
      else if (part.type === 'text') chars += part.content.length;
      else chars += JSON.stringify(part).length;
    }
  if (message.toolCalls !== undefined) chars += JSON.stringify(message.toolCalls).length;
  return Math.ceil(chars / 4) + images * IMAGE_TOKENS;
}

interface ToolCallMeta {
  readonly name: string;
  readonly args: Record<string, unknown> | null;
}

interface LineRange {
  readonly start: number;
  readonly end: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function indexToolCalls(messages: ReadonlyArray<ModelMessage>): Map<string, ToolCallMeta> {
  const index = new Map<string, ToolCallMeta>();
  for (const message of messages) {
    if (message.toolCalls === undefined) continue;
    for (const call of message.toolCalls) {
      index.set(call.id, {
        name: call.function.name,
        args: parseArgs(call.function.arguments),
      });
    }
  }
  return index;
}

function totalTokens(
  messages: ReadonlyArray<ModelMessage>,
  estimate: CompactionContext['estimate'],
): number {
  let sum = 0;
  for (const message of messages) sum += estimate(message);
  return sum;
}

function collectToolResultIndices(messages: ReadonlyArray<ModelMessage>): number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'tool') indices.push(i);
  }
  return indices;
}

function readStringArg(args: Record<string, unknown> | null, key: string): string | null {
  if (args === null) return null;
  const value = args[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function readPositiveIntArg(args: Record<string, unknown> | null, key: string): number | null {
  if (args === null) return null;
  const value = args[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

function normalizePath(rawPath: string): string {
  let normalized = rawPath.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

function previewInline(value: string, maxChars = INLINE_PREVIEW_CHARS): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function formatCharCount(chars: number): string {
  if (chars < 1_000) return `${String(chars)} chars`;
  return `${(chars / 1_000).toFixed(1)}k chars`;
}

function describeContentSize(content: ModelMessage['content']): string {
  if (typeof content === 'string') return formatCharCount(content.length);
  if (Array.isArray(content)) {
    let images = 0;
    let chars = 0;
    for (const part of content) {
      if (part.type === 'image') images += 1;
      else if (part.type === 'text') chars += part.content.length;
      else chars += JSON.stringify(part).length;
    }
    const parts: string[] = [];
    if (images > 0) parts.push(images === 1 ? '1 image' : `${String(images)} images`);
    if (chars > 0) parts.push(formatCharCount(chars));
    return parts.length > 0 ? parts.join(', ') : '0 chars';
  }
  return '0 chars';
}

function isClearedStub(content: ModelMessage['content']): boolean {
  if (typeof content !== 'string') return false;
  if (!content.startsWith('[earlier ') || !content.endsWith(']')) return false;
  const firstNewline = content.indexOf('\n');
  const firstLine = firstNewline === -1 ? content : content.slice(0, firstNewline);
  return firstLine.includes(' cleared');
}

function formatRangeSuffix(args: Record<string, unknown> | null): string {
  const start = readPositiveIntArg(args, 'startLine');
  const end = readPositiveIntArg(args, 'endLine');
  if (start === null && end === null) return '';
  if (start !== null && end !== null) return ` (lines ${String(start)}-${String(end)})`;
  if (start !== null) return ` (from line ${String(start)})`;
  return ` (lines 1-${String(end)})`;
}

const READ_FOOTER_RE = /\[lines (\d+)[–-](\d+) of [\d,]+(?: — [^\]]+)?\]$/;

function extractReadRange(args: Record<string, unknown> | null, text: string): LineRange {
  const footerMatch = READ_FOOTER_RE.exec(text.trimEnd());
  if (footerMatch !== null) {
    const start = Number(footerMatch[1]);
    const end = Number(footerMatch[2]);
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
      return { start, end };
    }
  }
  const start = readPositiveIntArg(args, 'startLine') ?? 1;
  const end = readPositiveIntArg(args, 'endLine') ?? Number.POSITIVE_INFINITY;
  return { start, end };
}

function rangeCovers(later: LineRange, earlier: LineRange): boolean {
  return later.start <= earlier.start && later.end >= earlier.end;
}

/**
 * Whether a tool result reports a refusal, cancellation or failure, so a
 * rejected re-read or edit is never mistaken for a fresh read or mutation.
 */
function isRefusalOrFailure(toolName: string, text: string): boolean {
  return toolResultFailed(toolName, text);
}

function isSuccessfulFsRead(text: string): boolean {
  return !isRefusalOrFailure('fs_read', text) && !text.startsWith('fs_read: ');
}

function isSuccessfulMutation(toolName: 'fs_edit' | 'fs_write', text: string): boolean {
  return !isRefusalOrFailure(toolName, text);
}

const EDITED_PATH_RE = /^edited (.+?) \(\d+ replacement/;
const WROTE_PATH_RE = /^wrote [\d,]+ bytes to (.+)$/;

function extractMutationPaths(
  toolName: 'fs_edit' | 'fs_write',
  args: Record<string, unknown> | null,
  text: string,
): string[] {
  const paths = new Set<string>();
  const argPath = readStringArg(args, 'path');
  if (argPath !== null) paths.add(normalizePath(argPath));
  const firstLine = text.split('\n', 1)[0] ?? '';
  const match =
    toolName === 'fs_edit' ? EDITED_PATH_RE.exec(firstLine) : WROTE_PATH_RE.exec(firstLine);
  if (match?.[1] !== undefined && match[1].trim() !== '') {
    paths.add(normalizePath(match[1]));
  }
  return [...paths];
}

function extractTail(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= FAILURE_TAIL_CHARS) return trimmed.trimStart();
  return trimmed.slice(trimmed.length - FAILURE_TAIL_CHARS).trimStart();
}

interface CommandStatus {
  readonly label: string | null;
  readonly failed: boolean;
}

const SHELL_EXIT_RE = /^exit (-?\d+)\b/;

function inspectShellResult(text: string): CommandStatus {
  const exitMatch = SHELL_EXIT_RE.exec(text);
  if (exitMatch?.[1] !== undefined) {
    const code = Number(exitMatch[1]);
    return { label: `exit ${exitMatch[1]}`, failed: code !== 0 };
  }
  if (text.startsWith('shell: the command was still running after')) {
    return { label: 'timed out', failed: true };
  }
  if (isRefusalOrFailure('shell', text)) {
    return { label: 'failed', failed: true };
  }
  return { label: null, failed: false };
}

const PROCESS_HEADER_RE = /^([^\s·]+) · (.+)$/;
const PROCESS_EXIT_RE = /^exited \(code (-?\d+)\)(?:, reason: (.+))?/;
const STARTED_PROCESS_RE = /^Started background process (\S+)/;
const STOPPED_PROCESS_RE = /^Stopped (\S+) · (.+)$/;

function inspectProcessOutput(
  args: Record<string, unknown> | null,
  text: string,
): { readonly processId: string | null; readonly status: CommandStatus } {
  const firstLine = text.split('\n', 1)[0] ?? '';
  const argId = readStringArg(args, 'processId');
  const headerMatch = PROCESS_HEADER_RE.exec(firstLine);
  const processId = argId ?? headerMatch?.[1] ?? null;
  const statusText = headerMatch?.[2] ?? '';

  if (text.startsWith('process_output failed:')) {
    return { processId, status: { label: 'failed', failed: true } };
  }
  const exitMatch = PROCESS_EXIT_RE.exec(statusText);
  if (exitMatch?.[1] !== undefined) {
    const code = Number(exitMatch[1]);
    const reason = exitMatch[2]?.trim();
    const label =
      reason !== undefined && reason !== ''
        ? `exit ${exitMatch[1]}, ${reason}`
        : `exit ${exitMatch[1]}`;
    const failed = code !== 0 || reason === 'timeout' || reason === 'error';
    return { processId, status: { label, failed } };
  }
  if (statusText.startsWith('running')) {
    return { processId, status: { label: 'running', failed: false } };
  }
  if (statusText.startsWith('exited')) {
    const failed = statusText.includes('timeout') || statusText.includes('error');
    return { processId, status: { label: previewInline(statusText, 40), failed } };
  }
  return { processId, status: { label: null, failed: false } };
}

function buildSemanticStub(
  meta: ToolCallMeta | undefined,
  content: ModelMessage['content'],
  options: { readonly includeFailureTail: boolean },
): string {
  const size = describeContentSize(content);
  const text = typeof content === 'string' ? content : null;

  if (meta === undefined) {
    return `[earlier tool output cleared (${size})]`;
  }

  const { name, args } = meta;

  switch (name) {
    case 'fs_read': {
      const target = readStringArg(args, 'path');
      const range = formatRangeSuffix(args);
      if (target === null) {
        return `[earlier fs_read output cleared (${size}) — re-read with fs_read if needed]`;
      }
      return `[earlier fs_read of ${previewInline(target)}${range} cleared (${size}) — re-read with fs_read if needed]`;
    }
    case 'fs_edit':
    case 'fs_write': {
      const target = readStringArg(args, 'path');
      return target === null
        ? `[earlier ${name} output cleared (${size})]`
        : `[earlier ${name} of ${previewInline(target)} cleared (${size})]`;
    }
    case 'fs_grep': {
      const pattern = readStringArg(args, 'pattern');
      const target = readStringArg(args, 'path');
      const glob = readStringArg(args, 'glob');
      const parts = ['earlier fs_grep'];
      if (pattern !== null) parts.push(`for ${JSON.stringify(previewInline(pattern, 50))}`);
      if (target !== null) parts.push(`in ${previewInline(target, 50)}`);
      if (glob !== null) parts.push(`glob ${JSON.stringify(previewInline(glob, 30))}`);
      return `[${parts.join(' ')} cleared (${size})]`;
    }
    case 'fs_glob': {
      const pattern = readStringArg(args, 'pattern');
      const target = readStringArg(args, 'path');
      const parts = ['earlier fs_glob'];
      if (pattern !== null) parts.push(`for ${JSON.stringify(previewInline(pattern, 50))}`);
      if (target !== null) parts.push(`in ${previewInline(target, 50)}`);
      return `[${parts.join(' ')} cleared (${size})]`;
    }
    case 'shell': {
      const command = readStringArg(args, 'command');
      const cmdPart = command === null ? '' : ` ${JSON.stringify(previewInline(command))}`;
      const status = text === null ? { label: null, failed: false } : inspectShellResult(text);
      const detail = status.label === null ? size : `${status.label}, ${size}`;
      const header = `[earlier shell${cmdPart} (${detail}) cleared`;
      if (options.includeFailureTail && status.failed && text !== null) {
        const tail = extractTail(text);
        if (tail !== '') return `${header}; tail:\n${tail}]`;
      }
      return `${header}]`;
    }
    case 'process_output': {
      const inspected =
        text === null
          ? { processId: readStringArg(args, 'processId'), status: { label: null, failed: false } }
          : inspectProcessOutput(args, text);
      const idPart =
        inspected.processId === null ? '' : ` ${previewInline(inspected.processId, 40)}`;
      const detail = inspected.status.label === null ? size : `${inspected.status.label}, ${size}`;
      const header = `[earlier process_output${idPart} (${detail}) cleared`;
      if (options.includeFailureTail && inspected.status.failed && text !== null) {
        const tail = extractTail(text);
        if (tail !== '') return `${header}; tail:\n${tail}]`;
      }
      return `${header}]`;
    }
    case 'process_start': {
      const firstLine = text?.split('\n', 1)[0] ?? '';
      const startedId = STARTED_PROCESS_RE.exec(firstLine)?.[1] ?? null;
      const command = readStringArg(args, 'command');
      const idPart = startedId === null ? '' : ` ${startedId}`;
      const cmdPart = command === null ? '' : ` ${JSON.stringify(previewInline(command, 60))}`;
      return `[earlier process_start${idPart}${cmdPart} cleared (${size})]`;
    }
    case 'process_stop': {
      const firstLine = text?.split('\n', 1)[0] ?? '';
      const stoppedMatch = STOPPED_PROCESS_RE.exec(firstLine);
      const processId = readStringArg(args, 'processId') ?? stoppedMatch?.[1] ?? null;
      const idPart = processId === null ? '' : ` ${previewInline(processId, 40)}`;
      return `[earlier process_stop${idPart} cleared (${size})]`;
    }
    default:
      return `[earlier ${name} output cleared (${size})]`;
  }
}

function collapseFailureTail(stub: string): string | null {
  const markerIndex = stub.indexOf(TAIL_MARKER);
  if (markerIndex === -1) return null;
  return `${stub.slice(0, markerIndex)} cleared]`;
}

function tryReplaceMessage(
  next: ModelMessage[],
  index: number,
  replacementContent: string,
  estimate: CompactionContext['estimate'],
  sources?: RecallSources,
): number {
  const current = next[index];
  if (current === undefined) return 0;
  const source = sources?.get(current.id ?? '');
  if (source) replacementContent = recallStub(replacementContent, source);
  if (current.content === replacementContent) return 0;
  const candidate: ModelMessage = { ...current, content: replacementContent };
  const saved = estimate(current) - estimate(candidate);
  if (saved <= 0) return 0;
  next[index] = candidate;
  return saved;
}

/**
 * Pass 1: deduplicate stale `fs_read` results whose file was re-read over the
 * same or wider line range, or modified by a later successful `fs_edit`/`fs_write`.
 * Clears oldest-first and stops as soon as estimated tokens fit within `maxTokens`.
 */
function dedupeSupersededReads(): CompactionStrategy {
  return (messages, ctx) => {
    const callsById = indexToolCalls(messages);

    interface ReadEvent {
      readonly index: number;
      readonly normPath: string;
      readonly displayPath: string;
      readonly rangeSuffix: string;
      readonly range: LineRange;
    }

    interface LaterEvent {
      readonly index: number;
      readonly kind: 'read' | 'mutate';
      readonly range?: LineRange;
    }

    const reads: ReadEvent[] = [];
    const laterByPath = new Map<string, LaterEvent[]>();
    const recordLater = (normPath: string, event: LaterEvent): void => {
      const existing = laterByPath.get(normPath);
      if (existing !== undefined) existing.push(event);
      else laterByPath.set(normPath, [event]);
    };

    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i];
      if (message === undefined || message.role !== 'tool' || message.toolCallId === undefined) {
        continue;
      }
      const meta = callsById.get(message.toolCallId);
      if (meta === undefined || typeof message.content !== 'string') continue;

      if (meta.name === 'fs_read') {
        const rawPath = readStringArg(meta.args, 'path');
        if (rawPath === null) continue;
        const normPath = normalizePath(rawPath);
        if (isClearedStub(message.content)) continue;
        if (!isSuccessfulFsRead(message.content)) continue;
        const range = extractReadRange(meta.args, message.content);
        reads.push({
          index: i,
          normPath,
          displayPath: previewInline(rawPath),
          rangeSuffix: formatRangeSuffix(meta.args),
          range,
        });
        recordLater(normPath, { index: i, kind: 'read', range });
      } else if (meta.name === 'fs_edit' || meta.name === 'fs_write') {
        if (!isSuccessfulMutation(meta.name, message.content)) continue;
        for (const normPath of extractMutationPaths(meta.name, meta.args, message.content)) {
          recordLater(normPath, { index: i, kind: 'mutate' });
        }
      }
    }

    if (reads.length === 0) return null;

    let runningTokens = totalTokens(messages, ctx.estimate);
    const next = [...messages];
    let changed = false;

    for (const read of reads) {
      if (runningTokens <= ctx.maxTokens) break;
      const candidates = laterByPath.get(read.normPath);
      if (candidates === undefined) continue;
      const superseded = candidates.some(
        (event) =>
          event.index > read.index &&
          (event.kind === 'mutate' ||
            (event.range !== undefined && rangeCovers(event.range, read.range))),
      );
      if (!superseded) continue;

      const stub = `[earlier fs_read of ${read.displayPath}${read.rangeSuffix} cleared (re-read or edited later)]`;
      const saved = tryReplaceMessage(next, read.index, stub, ctx.estimate);
      if (saved > 0) {
        runningTokens -= saved;
        changed = true;
      }
    }

    return changed ? next : null;
  };
}

/**
 * Pass 2: replace bulky tool outputs older than the last `KEEP_RECENT_TOOL_RESULTS`
 * with compact semantic stubs, preserving short change receipts (`fs_edit`,
 * `fs_write`, `process_stop`) verbatim and keeping error tails on failed
 * `shell` / `process_output` runs.
 */
function clearOlderToolResults(sources?: RecallSources): CompactionStrategy {
  return (messages, ctx) => {
    const toolIndices = collectToolResultIndices(messages);
    if (toolIndices.length <= KEEP_RECENT_TOOL_RESULTS) return null;

    const clearBefore = toolIndices[toolIndices.length - KEEP_RECENT_TOOL_RESULTS] ?? 0;
    const callsById = indexToolCalls(messages);
    let runningTokens = totalTokens(messages, ctx.estimate);
    const next = [...messages];
    let changed = false;

    for (const index of toolIndices) {
      if (index >= clearBefore || runningTokens <= ctx.maxTokens) break;
      const message = next[index];
      if (message === undefined) continue;
      if (isClearedStub(message.content)) continue;

      const meta = message.toolCallId === undefined ? undefined : callsById.get(message.toolCallId);
      if (
        meta !== undefined &&
        PRESERVED_RECEIPT_TOOLS.has(meta.name) &&
        typeof message.content === 'string' &&
        message.content.length <= MAX_PRESERVED_RECEIPT_CHARS
      ) {
        continue;
      }

      const stub = buildSemanticStub(meta, message.content, { includeFailureTail: true });
      const saved = tryReplaceMessage(next, index, stub, ctx.estimate, sources);
      if (saved > 0) {
        runningTokens -= saved;
        changed = true;
      }
    }

    return changed ? next : null;
  };
}

/**
 * Pass 3: when Pass 1 and Pass 2 are not enough, narrow the verbatim window
 * from 12 down to 4 tool results (using semantic stubs first), and if still
 * over budget collapse retained failure tails and old edit receipts into
 * one-line stubs before falling back to `evictOldest`.
 */
function escalateToolClearing(sources?: RecallSources): CompactionStrategy {
  return (messages, ctx) => {
    const toolIndices = collectToolResultIndices(messages);
    if (toolIndices.length <= ESCALATE_KEEP_TOOL_RESULTS) return null;

    const clearBefore = toolIndices[toolIndices.length - ESCALATE_KEEP_TOOL_RESULTS] ?? 0;
    const callsById = indexToolCalls(messages);
    let runningTokens = totalTokens(messages, ctx.estimate);
    const next = [...messages];
    let changed = false;

    // 3a: semantically clear bulky results in the 5..12 recency band first.
    for (const index of toolIndices) {
      if (index >= clearBefore || runningTokens <= ctx.maxTokens) break;
      const message = next[index];
      if (message === undefined) continue;
      if (isClearedStub(message.content)) continue;

      const meta = message.toolCallId === undefined ? undefined : callsById.get(message.toolCallId);
      if (
        meta !== undefined &&
        PRESERVED_RECEIPT_TOOLS.has(meta.name) &&
        typeof message.content === 'string' &&
        message.content.length <= MAX_PRESERVED_RECEIPT_CHARS
      ) {
        continue;
      }

      const stub = buildSemanticStub(meta, message.content, { includeFailureTail: true });
      const saved = tryReplaceMessage(next, index, stub, ctx.estimate, sources);
      if (saved > 0) {
        runningTokens -= saved;
        changed = true;
      }
    }

    // 3b: if still over budget, trim retained failure tails and old short receipts.
    if (runningTokens > ctx.maxTokens) {
      for (const index of toolIndices) {
        if (index >= clearBefore || runningTokens <= ctx.maxTokens) break;
        const message = next[index];
        if (message === undefined) continue;

        if (typeof message.content === 'string' && isClearedStub(message.content)) {
          const collapsed = collapseFailureTail(message.content);
          if (collapsed === null) continue;
          const saved = tryReplaceMessage(next, index, collapsed, ctx.estimate, sources);
          if (saved > 0) {
            runningTokens -= saved;
            changed = true;
          }
          continue;
        }

        const meta =
          message.toolCallId === undefined ? undefined : callsById.get(message.toolCallId);
        const stub = buildSemanticStub(meta, message.content, { includeFailureTail: false });
        const saved = tryReplaceMessage(next, index, stub, ctx.estimate, sources);
        if (saved > 0) {
          runningTokens -= saved;
          changed = true;
        }
      }
    }

    return changed ? next : null;
  };
}

/**
 * Pass 1b: clear superseded page reads and snapshots embedded in actions.
 *
 * A snapshot is the page as it was, and the agent acts on the page as it is;
 * an older one is never what the next click is about, and its element
 * references are already stale. Failed reads are left alone — the error is
 * the record of why the agent tried again.
 */
function dedupeBrowserSnapshots(sources?: RecallSources): CompactionStrategy {
  return (messages, ctx) => {
    const callsById = indexToolCalls(messages);
    const snapshots: number[] = [];
    for (const index of collectToolResultIndices(messages)) {
      const message = messages[index];
      const call = callsById.get(message?.toolCallId ?? '');
      if (message === undefined || call === undefined) continue;
      const hasReadAfter =
        ['browser_navigate', 'browser_click', 'browser_type'].includes(call.name) &&
        typeof message.content === 'string' &&
        /^URL: .+\nTitle: /.test(message.content);
      if (call.name !== 'browser_read' && !hasReadAfter) continue;
      if (isClearedStub(message.content)) continue;
      if (typeof message.content === 'string' && isRefusalOrFailure(call.name, message.content))
        continue;
      snapshots.push(index);
    }
    if (snapshots.length <= 1) return null;

    const next = [...messages];
    let running = totalTokens(messages, ctx.estimate);
    let changed = false;
    for (const index of snapshots.slice(0, -1)) {
      if (running <= ctx.maxTokens) break;
      const saved = tryReplaceMessage(
        next,
        index,
        `[earlier browser_read cleared: superseded by a later page snapshot — call browser_read for the page as it is now]`,
        ctx.estimate,
        sources,
      );
      if (saved > 0) {
        running -= saved;
        changed = true;
      }
    }
    return changed ? next : null;
  };
}

/**
 * Last pass before eviction: when earlier clearing still leaves the history
 * over `ctx.maxTokens`, shorten any string tool result larger than half the
 * budget to a leading preview with a notice (and recall reference when
 * available). Leave media to screenshot handling.
 */
function boundOversizedToolResults(sources?: RecallSources): CompactionStrategy {
  return (messages, ctx) => {
    let runningTokens = totalTokens(messages, ctx.estimate);
    if (runningTokens <= ctx.maxTokens) return null;

    const toolIndices = collectToolResultIndices(messages);
    if (toolIndices.length === 0) return null;

    const callsById = indexToolCalls(messages);
    const halfBudget = ctx.maxTokens / 2;
    // Eviction always retains a trailing batch together with its caller. The
    // batch can exceed the budget even if none of its results does alone.
    const caller = messages.findLastIndex((message) => message.role !== 'tool');
    const batchSize = messages.length - caller - 1;
    const callerMessage = messages[caller];
    const callerTokens = callerMessage === undefined ? 0 : ctx.estimate(callerMessage);
    const batchTokens = totalTokens(messages.slice(caller + 1), ctx.estimate);
    const batchBudget =
      batchSize > 0 && callerTokens + batchTokens > ctx.maxTokens
        ? Math.max(0, ctx.maxTokens - callerTokens) / batchSize
        : halfBudget;
    const next = [...messages];
    let changed = false;

    for (const index of toolIndices) {
      if (runningTokens <= ctx.maxTokens) break;
      const message = next[index];
      const limit = index > caller ? Math.min(batchBudget, halfBudget) : halfBudget;
      if (message === undefined || ctx.estimate(message) <= limit) continue;
      const content = message.content;
      if (content === null) continue;
      let text: string;
      if (typeof content === 'string') {
        text = content;
      } else {
        if (!content.every((part) => part.type === 'text')) continue;
        text = content.map((part) => part.content).join('\n');
      }
      // Keep half the allocation as text at four characters per token.
      const preview = safePreviewSlice(text, Math.min(8_000, Math.floor(limit * 2)));
      if (preview.length === text.length) continue;

      const toolName =
        (message.toolCallId === undefined ? undefined : callsById.get(message.toolCallId)?.name) ??
        'tool';
      const shortened = `${preview}\n[${toolName} output shortened: showing ${String(preview.length)} of ${String(text.length)} characters]`;
      const saved = tryReplaceMessage(next, index, shortened, ctx.estimate, sources);
      if (saved > 0) {
        runningTokens -= saved;
        changed = true;
      }
    }

    return changed ? next : null;
  };
}

/**
 * Writes the head of a history down as a handoff note. It is shown the head
 * as it was, tool output included, because what the bot read is usually what
 * the rest of the work needs. Returns the summary text; an empty answer or a
 * throw falls back to clearing tool output and dropping the oldest messages.
 */
export type SessionSummarizer = (
  head: readonly ModelMessage[],
  signal?: AbortSignal,
  /** Still visible to the agent, provided only to scope the findings. */
  request?: ModelMessage,
  sources?: RecallSources,
) => Promise<string>;

/**
 * What one compaction did, for the run's log. This middleware calls the
 * library's strategies itself rather than through `withCompaction`, so the
 * report is its own shape, not the library's `CompactionInfo`.
 */
export type CompactionReport = {
  /** Estimated tokens before compaction. */
  readonly before: number;
  /** Estimated tokens after compaction. */
  readonly after: number;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  /** True when the head was replaced by a `<session_state>` summary. */
  readonly summarized: boolean;
};

/** The provider copy a compaction produced, and the history it was made from. */
type Checkpoint = {
  /** How many of the history's messages the rendition covers. */
  readonly sourceCount: number;
  /** One digest per covered message, to prove the history underneath is unchanged. */
  readonly digests: readonly string[];
  readonly compacted: readonly ModelMessage[];
};

const evictWithMarker = evictOldest({
  marker: (count) => `[${String(count)} earlier message(s) omitted to save context.]`,
});

/**
 * Compaction for one run's provider copy.
 *
 * `targetTokens` defaults to `maxTokens`, which compacts just under the
 * trigger as the library did; callers that want the cache to survive between
 * compactions pass a lower target (`compactionBudget`). `summarize` enables
 * the `<session_state>` pass. The checkpoint lives for the run; a new run
 * compacts its history afresh.
 *
 * A pinned message (`pinMessageId`, or the first message with
 * `pinFirstMessage`) is never summarized, cleared or evicted: it is the
 * request the run is working on, and a paraphrase of it is how a bot ends up
 * asked the same thing twice. Keep its position in the surviving tail or
 * put it ahead of that tail, after any persistent handoff.
 */
export function providerCompaction(input: {
  readonly maxTokens: number;
  readonly targetTokens?: number;
  readonly pinFirstMessage?: boolean;
  /** Keep this message verbatim, wherever it is in the history. */
  readonly pinMessageId?: string;
  readonly summarize?: SessionSummarizer;
  readonly recall?: RecallContext;
  readonly onCompact?: (info: CompactionReport) => void;
  /** Called whenever a new compacted rendition is produced, with the covered canonical messages. */
  readonly onCheckpoint?: (checkpoint: {
    readonly compacted: readonly ModelMessage[];
    readonly coveredMessages: readonly ModelMessage[];
  }) => void;
}): ChatMiddleware {
  const trigger = input.maxTokens;
  const target = Math.min(input.targetTokens ?? trigger, trigger);
  let checkpoint: Checkpoint | undefined;
  return {
    name: 'crewaid-compaction',
    async onConfig(ctx, config) {
      if (ctx.phase !== 'beforeModel') return;
      const source = config.providerMessages ?? config.messages;
      const reused =
        checkpoint !== undefined && covers(checkpoint, source) ? checkpoint : undefined;
      const working =
        reused === undefined ? source : [...reused.compacted, ...source.slice(reused.sourceCount)];
      const before = totalTokens(working, estimateTokens);
      const calls = screenshotCallIds(working);
      const screenshots = countRetainedScreenshots(working, calls);
      if (before <= trigger && screenshots <= MAX_SCREENSHOTS_BEFORE_COMPACT) {
        return reused === undefined ? undefined : { providerMessages: working };
      }

      const visible =
        screenshots > RETAINED_SCREENSHOTS ? stubOlderScreenshots(working, calls) : working;
      const recall = config.toolChoice === 'none' ? undefined : input.recall;
      const trimmed = recall
        ? nameToolResults(visible, config.messages, ctx.threadId, recall.runId)
        : visible;
      const sources = recall
        ? recallSources(trimmed, indexToolCalls(trimmed), recall.tools)
        : undefined;
      const pinIndex =
        input.pinMessageId !== undefined
          ? trimmed.findIndex((message) => message.id === input.pinMessageId)
          : input.pinFirstMessage
            ? 0
            : -1;
      const request = trimmed[pinIndex];
      // Both summary and eviction always retain the last message. Leave a
      // final request in place so the previous reply can be dropped in full.
      const pinned = pinIndex === trimmed.length - 1 ? undefined : request;
      const rest =
        pinned === undefined
          ? trimmed
          : [...trimmed.slice(0, pinIndex), ...trimmed.slice(pinIndex + 1)];
      const summarize = input.summarize;
      const result = await compactTo(
        rest,
        pinned ? Math.max(1, target - estimateTokens(pinned)) : target,
        summarize ? (head, signal) => summarize(head, signal, request, sources) : undefined,
        ctx.signal,
        ctx.threadId,
        sources,
      );
      const messages = [...result.messages];
      if (pinned !== undefined) {
        // The next run looks for persisted state at index zero. Only the
        // single-run coding and delegated loops need the task itself first
        // so pinFirstMessage still finds it on the next compaction.
        const tailStart = rest.length - result.retained;
        const first = messages[0];
        const afterState =
          input.pinMessageId !== undefined && first && isSessionState(first) ? 1 : 0;
        const at =
          pinIndex >= tailStart
            ? messages.length - result.retained + (pinIndex - tailStart)
            : afterState;
        messages.splice(at, 0, pinned);
      }
      // Closing / tool-less steps intentionally omit recall hints; never store
      // that stripped compaction in-memory or persist it over the saved state.
      if (config.toolChoice !== 'none') {
        checkpoint = {
          sourceCount: source.length,
          digests: source.map(digest),
          compacted: messages,
        };
        input.onCheckpoint?.({
          compacted: messages,
          coveredMessages: config.messages,
        });
      }
      input.onCompact?.({
        before,
        after: totalTokens(messages, estimateTokens),
        messagesBefore: working.length,
        messagesAfter: messages.length,
        summarized: result.summarized,
      });
      return { providerMessages: messages };
    },
  };
}

function covers(checkpoint: Checkpoint, source: readonly ModelMessage[]): boolean {
  if (source.length < checkpoint.sourceCount) return false;
  for (let index = 0; index < checkpoint.sourceCount; index += 1) {
    const message = source[index];
    if (message === undefined || digest(message) !== checkpoint.digests[index]) return false;
  }
  return true;
}

function digest(message: ModelMessage): string {
  return createHash('sha256').update(JSON.stringify(message)).digest('base64');
}

type Compacted = {
  readonly messages: ModelMessage[];
  readonly summarized: boolean;
  /** How many messages at the end of `messages` are the input's own last messages, in order. */
  readonly retained: number;
};

/**
 * Bring `messages` under `target`.
 *
 * With a summarizer, the head is written down first, from the messages as
 * they were: clearing tool output before summarizing (the old order) threw
 * away exactly what the bot had read — a page, a search result, an inbox —
 * and left a stub saying only that a call happened, so the work carried on
 * without the facts it had gathered. Clearing and eviction are the fallback
 * for a failed summary, and for a kept tail that is still too large.
 */
async function compactTo(
  messages: readonly ModelMessage[],
  target: number,
  summarize: SessionSummarizer | undefined,
  signal: AbortSignal | undefined,
  threadId: string,
  sources?: RecallSources,
): Promise<Compacted> {
  // Replacing old screenshots alone may have brought the history under
  // target. Keep all the remaining text and avoid a utility call in that case.
  if (totalTokens(messages, estimateTokens) <= target) {
    return { messages: [...messages], summarized: false, retained: messages.length };
  }
  const ctx: CompactionContext = {
    maxTokens: target,
    estimate: estimateTokens,
    // The library strategies used here (eviction and Crewaid's tool clearing)
    // make no model call, so they have no usage to report; the session
    // summary is a separate call with its own metering.
    addUsage: () => undefined,
    threadId,
  };

  const clearToolOutput = composeStrategies(
    dedupeSupersededReads(),
    dedupeBrowserSnapshots(sources),
    clearOlderToolResults(sources),
    escalateToolClearing(sources),
    boundOversizedToolResults(sources),
  );

  if (summarize !== undefined) {
    const summarized = await summarizeHead(messages, target, summarize, signal, sources);
    if (summarized !== null) {
      const { state, tail } = summarized;
      if (totalTokens([state, ...tail], estimateTokens) <= target) {
        return { messages: [state, ...tail], summarized: true, retained: tail.length };
      }
      return { ...(await fitAfterState(state, tail, ctx, clearToolOutput)), summarized: true };
    }
  }

  const cleared = (await clearToolOutput(messages, ctx)) ?? [...messages];
  if (totalTokens(cleared, estimateTokens) <= target) {
    return { messages: cleared, summarized: false, retained: cleared.length };
  }
  const state = cleared[0];
  if (state && isSessionState(state)) {
    return {
      ...(await fitAfterState(state, cleared.slice(1), ctx, clearToolOutput)),
      summarized: false,
    };
  }
  const kept = await evictWithMarker(cleared, ctx);
  return kept === null
    ? { messages: cleared, summarized: false, retained: cleared.length }
    : { messages: kept, summarized: false, retained: kept.length - 1 };
}

/** Keep `state` first and shrink what follows it into the rest of the budget. */
async function fitAfterState(
  state: ModelMessage,
  tail: readonly ModelMessage[],
  ctx: CompactionContext,
  clearToolOutput: CompactionStrategy,
): Promise<{ readonly messages: ModelMessage[]; readonly retained: number }> {
  const room = { ...ctx, maxTokens: Math.max(1, ctx.maxTokens - estimateTokens(state)) };
  const cleared = (await clearToolOutput(tail, room)) ?? [...tail];
  if (totalTokens(cleared, estimateTokens) <= room.maxTokens) {
    return { messages: [state, ...cleared], retained: cleared.length };
  }
  const kept = await evictWithMarker(cleared, room);
  return kept === null
    ? { messages: [state, ...cleared], retained: cleared.length }
    : { messages: [state, ...kept], retained: kept.length - 1 };
}

/**
 * Upper bound on a handoff summary so a rambling utility model cannot blow the
 * budget. Room for findings, not only a goal and a decision list: a research
 * turn's handoff is mostly what it found.
 */
export const MAX_SUMMARY_CHARS = 16_000;

/**
 * Replace the oldest messages with one `<session_state>` row.
 *
 * Keeps about half the target verbatim from the end, preferring a user-turn
 * boundary and falling back to any safe assistant boundary (zero pending tool
 * calls) so long single-turn tool loops still summarize instead of dropping
 * history. Returns null when there is nothing to summarize or the summarizer
 * fails, so the caller falls back to clearing and eviction.
 */
async function summarizeHead(
  messages: readonly ModelMessage[],
  target: number,
  summarize: SessionSummarizer,
  signal: AbortSignal | undefined,
  sources?: RecallSources,
): Promise<{ readonly state: ModelMessage; readonly tail: ModelMessage[] } | null> {
  const cut = keepFrom(messages, Math.floor(target / 2));
  if (cut <= 0) return null;
  const head = messages.slice(0, cut);
  // Nothing new to fold in: summarizing the last summary again would buy a
  // model call per step for the same bytes, while the turn that keeps the
  // history over budget sits in the kept tail. Clearing handles that.
  if (head.every(isSessionState)) return null;
  let summary: string;
  try {
    summary = (await summarize(head, signal)).trim();
  } catch {
    return null;
  }
  if (summary === '') return null;
  const maxChars = Math.min(MAX_SUMMARY_CHARS, Math.max(1_000, target * 2));
  const previous = head[0];
  const prior =
    previous && isSessionState(previous) && typeof previous.content === 'string'
      ? previous.content
      : undefined;
  const index = sources ? sourceIndex(head, prior, sources, maxChars) : '';
  const room = maxChars - index.length;
  if (summary.length > room) {
    summary = `${summary.slice(0, room - 1).trimEnd()}…`;
  }
  summary += index;
  return {
    state: {
      role: 'user',
      id: SESSION_STATE_ID,
      content: `${SESSION_STATE_HEADER}\n<session_state>\n${summary}\n</session_state>`,
    },
    tail: messages.slice(cut),
  };
}

/** How a summary row introduces itself, and how one is recognised. */
export const SESSION_STATE_ID = 'crewaid:compaction:session-state';
const SESSION_STATE_HEADER =
  '[The earlier part of this conversation, summarized to save context. ' +
  'It is a record, not a new request.]';

export function isSessionState(message: ModelMessage): boolean {
  return (
    message.role === 'user' &&
    typeof message.content === 'string' &&
    message.id === SESSION_STATE_ID &&
    message.content.startsWith(SESSION_STATE_HEADER + '\n<session_state>\n') &&
    message.content.endsWith('\n</session_state>')
  );
}

/**
 * The index the kept tail starts at: prefers the latest safe `user` boundary
 * whose suffix fits `keepTokens`, and falls back to safe `assistant` step
 * boundaries (where no prior tool call is still awaiting its result) so long
 * single-turn agent loops can still summarize without splitting a tool pair.
 */
function keepFrom(messages: readonly ModelMessage[], keepTokens: number): number {
  const safeUser = new Set<number>();
  const safeAssistant = new Set<number>();
  const pendingCalls = new Set<string>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (index > 0 && pendingCalls.size === 0) {
      if (message.role === 'user') safeUser.add(index);
      else if (message.role === 'assistant') safeAssistant.add(index);
    }
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) pendingCalls.add(call.id);
    } else if (message.role === 'tool' && message.toolCallId !== undefined) {
      pendingCalls.delete(message.toolCallId);
    }
  }

  // Prefer a user-turn cut when one fits inside `keepTokens`.
  const userCut = pickCut(messages, keepTokens, safeUser, true);
  if (userCut !== -1) return userCut;

  // Otherwise allow any safe user or assistant step boundary (including inside
  // a single-turn multi-step tool loop), keeping the suffix within `keepTokens`
  // when possible or falling back to the latest safe boundary.
  const anySafe = new Set<number>([...safeUser, ...safeAssistant]);
  return pickCut(messages, keepTokens, anySafe, false);
}

function pickCut(
  messages: readonly ModelMessage[],
  keepTokens: number,
  candidates: ReadonlySet<number>,
  requireFit: boolean,
): number {
  let suffix = 0;
  let best = -1;
  for (let index = messages.length - 1; index > 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    suffix += estimateTokens(message);
    if (!candidates.has(index)) continue;
    if (suffix > keepTokens) {
      if (best !== -1 || requireFit) break;
      return index;
    }
    best = index;
  }
  return best;
}
