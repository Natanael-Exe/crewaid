import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { EventType, type AdapterYieldChunk } from '@tanstack/ai';

/**
 * Text-encoded tool-call markup emitted by models when the upstream provider
 * does not parse it into structured tool calls:
 * - DeepSeek DSML (`<｜DSML｜` / `<|DSML|>`)
 * - ATEM structured tool calls (`<atem:function_calls>` / `<atem:invoke>` /
 *   `<atem:parameter>`), optionally wrapped in channel-framing tokens
 *   (`<|start|>assistant to=...<|message|>` ... `<|eom|>`)
 *
 * When leaked as reply text, the call never runs and the person sees raw
 * markup. In live DeepSeek weeks this happened in 1 of 112 turns at default
 * settings, and with deferred tools it snowballed into 10 of the next 23 turns.
 */
const MARKERS = [
  '<｜DSML｜',
  '<|DSML|',
  '<atem:function_calls',
  '<atem:invoke',
  '<|start|>assistant',
] as const;
const DSML_MARKER = /<[｜|]DSML[｜|]/;
const INVOKE_OPENER = /<[｜|]DSML[｜|]\s*invoke\b/g;
const INVOKE_HEAD = /^<[｜|]DSML[｜|]\s*invoke\s+name="([^"]*)"\s*>/;
const INVOKE_CLOSER = /<\/[｜|]DSML[｜|]\s*invoke\s*>/;
const PARAMETER_OPENER = /<[｜|]DSML[｜|]\s*parameter\s+name="/g;
const PARAMETER_HEAD = /^<[｜|]DSML[｜|]\s*parameter\s+name="([^"]*)"((?:\s+[a-z_]+="[^"]*")*)\s*>/;
const PARAMETER_CLOSER = /<\/[｜|]DSML[｜|]\s*parameter\s*>/g;
/** The longest opening tag of a parameter that is read, attributes included. */
const MAX_PARAMETER_HEAD_CHARS = 4096;
const SELF_CHANNEL_BLOCK =
  /<\|start\|>assistant\s+to=self\s*<\|message\|>(?:(?!<\|start\|>)[\s\S])*?(?:<\|eom\|>|<\|eot\|>)/g;
const SELF_CHANNEL_OPENER = /<\|start\|>assistant\s+to=self\b/;
const ATEM_MARKER = /<atem:(?:function_calls|invoke)\b/;
const ATEM_BLOCK_OPENER = /<atem:function_calls\b/g;
const ATEM_BLOCK_CLOSER = /<\/atem:function_calls\s*>/g;
const ATEM_BLOCK = /<atem:function_calls\s*>([\s\S]*?)<\/atem:function_calls\s*>/g;
const ATEM_INVOKE_OPENER = /<atem:invoke\b/g;
const ATEM_INVOKE_CLOSER = /<\/atem:invoke\s*>/g;
const ATEM_INVOKE = /<atem:invoke\s+name="([^"]*)"\s*>([\s\S]*?)<\/atem:invoke\s*>/g;
const ATEM_PARAMETER_OPENER = /<atem:parameter\b/g;
const ATEM_PARAMETER_CLOSER = /<\/atem:parameter\s*>/g;
const ATEM_PARAMETER =
  /<atem:parameter\s+name="([^"]*)"((?:\s+[a-z_]+="[^"]*")*)\s*>([\s\S]*?)<\/atem:parameter\s*>/g;
const ATEM_INNER_TAG = /<\/?atem:(?:invoke|parameter)\b/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const LONGEST_MARKER = Math.max(...MARKERS.map((marker) => marker.length));

export interface TextToolCall {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/**
 * The calls written as DSML or ATEM in `markup`, or none when any of it cannot
 * be read: a call that is cut off, unbalanced, or badly named fails the whole
 * reply, so a partial reading never runs some of what the model meant and drops
 * the rest.
 *
 * Each DSML call is looked for only up to the next call's opener, and each
 * closing tag only once, so the time this takes follows the length of the markup.
 */
export function parseTextToolCalls(markup: string): TextToolCall[] {
  if (DSML_MARKER.test(markup)) {
    return parseDsmlToolCalls(markup);
  }
  const withoutSelf = stripSelfChannelBlocks(markup);
  if (withoutSelf === null) return [];
  if (ATEM_MARKER.test(withoutSelf)) {
    return parseAtemToolCalls(withoutSelf);
  }
  return [];
}

function stripSelfChannelBlocks(markup: string): string | null {
  const stripped = markup.replace(SELF_CHANNEL_BLOCK, '');
  return SELF_CHANNEL_OPENER.test(stripped) ? null : stripped;
}

function parseDsmlToolCalls(markup: string): TextToolCall[] {
  const openers = Array.from(markup.matchAll(INVOKE_OPENER), (match) => match.index);
  const calls: TextToolCall[] = [];
  for (const [index, at] of openers.entries()) {
    const invoke = markup.slice(at, openers[index + 1]);
    const head = INVOKE_HEAD.exec(invoke);
    if (head === null) return [];
    const name = head[1] ?? '';
    if (!TOOL_NAME.test(name)) return [];
    const rest = invoke.slice(head[0].length);
    const end = rest.search(INVOKE_CLOSER);
    if (end === -1) return [];
    const input = readParameters(rest.slice(0, end));
    if (input === null) return [];
    calls.push({ name, input });
  }
  return calls;
}

/** The arguments written in a call, or null when one has no name. */
function readParameters(body: string): Record<string, unknown> | null {
  const entries: Array<[string, unknown]> = [];
  const opener = new RegExp(PARAMETER_OPENER);
  const closer = new RegExp(PARAMETER_CLOSER);
  for (let open = opener.exec(body); open !== null; open = opener.exec(body)) {
    const head = PARAMETER_HEAD.exec(body.slice(open.index, open.index + MAX_PARAMETER_HEAD_CHARS));
    // Not a parameter after all: the next one can start inside what it looked like.
    if (head === null) continue;
    const from = open.index + head[0].length;
    closer.lastIndex = from;
    const close = closer.exec(body);
    // With no closing tag left, no later parameter has one either.
    if (close === null) break;
    const key = head[1] ?? '';
    if (key === '') return null;
    const raw = body.slice(from, close.index);
    // `string="true"` marks the value as text; anything else is JSON.
    entries.push([key, /\bstring="true"/.test(head[2] ?? '') ? raw : readJson(raw)]);
    opener.lastIndex = closer.lastIndex;
  }
  // `fromEntries` defines each key as an own property, so a parameter named
  // `__proto__` stays a plain argument.
  return Object.fromEntries(entries);
}

function parseAtemToolCalls(markup: string): TextToolCall[] {
  const wrapperOpen = markup.match(ATEM_BLOCK_OPENER)?.length ?? 0;
  const wrapperClose = markup.match(ATEM_BLOCK_CLOSER)?.length ?? 0;
  if (wrapperOpen !== wrapperClose) return [];

  let scopes: string[];
  if (wrapperOpen > 0) {
    const blocks = [...markup.matchAll(ATEM_BLOCK)];
    if (blocks.length !== wrapperOpen) return [];
    const outsideBlocks = markup.replace(ATEM_BLOCK, '');
    if (ATEM_INNER_TAG.test(outsideBlocks)) return [];
    scopes = blocks.map((block) => block[1] ?? '');
  } else {
    scopes = [markup];
  }

  const calls: TextToolCall[] = [];
  let totalOpened = 0;
  let totalClosed = 0;
  let totalParamsOpened = 0;
  let totalParamsClosed = 0;
  let totalEntries = 0;

  for (const scope of scopes) {
    const opened = scope.match(ATEM_INVOKE_OPENER)?.length ?? 0;
    const closed = scope.match(ATEM_INVOKE_CLOSER)?.length ?? 0;
    if (opened !== closed) return [];
    totalOpened += opened;
    totalClosed += closed;
    totalParamsOpened += scope.match(ATEM_PARAMETER_OPENER)?.length ?? 0;
    totalParamsClosed += scope.match(ATEM_PARAMETER_CLOSER)?.length ?? 0;

    let scopeCalls = 0;
    for (const invoke of scope.matchAll(ATEM_INVOKE)) {
      const name = invoke[1] ?? '';
      if (!TOOL_NAME.test(name)) return [];
      const body = invoke[2] ?? '';
      const paramsOpened = body.match(ATEM_PARAMETER_OPENER)?.length ?? 0;
      const paramsClosed = body.match(ATEM_PARAMETER_CLOSER)?.length ?? 0;
      if (paramsOpened !== paramsClosed) return [];
      const entries: Array<[string, unknown]> = [];
      for (const parameter of body.matchAll(ATEM_PARAMETER)) {
        const key = parameter[1] ?? '';
        if (key === '') return [];
        const raw = parameter[3] ?? '';
        // `string="true"` marks the value as text; anything else is JSON.
        entries.push([key, /\bstring="true"/.test(parameter[2] ?? '') ? raw : readJson(raw)]);
      }
      if (entries.length !== paramsOpened || entries.length !== paramsClosed) return [];
      totalEntries += entries.length;
      // `fromEntries` defines each key as an own property, so a parameter named
      // `__proto__` stays a plain argument.
      calls.push({ name, input: Object.fromEntries(entries) });
      scopeCalls += 1;
    }
    if (scopeCalls !== opened) return [];
  }

  if (
    totalOpened === 0 ||
    calls.length !== totalOpened ||
    calls.length !== totalClosed ||
    totalParamsOpened !== totalEntries ||
    totalParamsClosed !== totalEntries
  ) {
    return [];
  }
  return calls;
}

function readJson(raw: string): unknown {
  try {
    return JSON.parse(raw.trim()) as unknown;
  } catch {
    return raw;
  }
}

function markerAt(text: string): number {
  const found = MARKERS.map((marker) => text.indexOf(marker)).filter((at) => at >= 0);
  return found.length === 0 ? -1 : Math.min(...found);
}

/** How many trailing characters could be the start of a marker the next delta completes. */
function partialMarkerLength(text: string): number {
  for (let length = Math.min(LONGEST_MARKER - 1, text.length); length > 0; length -= 1) {
    const tail = text.slice(-length);
    if (MARKERS.some((marker) => marker.startsWith(tail))) return length;
  }
  return 0;
}

type TextStart = Extract<AdapterYieldChunk, { type: EventType.TEXT_MESSAGE_START }>;
type TextContent = Extract<AdapterYieldChunk, { type: EventType.TEXT_MESSAGE_CONTENT }>;

export interface TextToolCallHooks {
  /** Names only: the arguments are the person's data. */
  readonly recovered?: (names: readonly string[]) => void;
  readonly unreadable?: () => void;
}

/**
 * Turns DSML or ATEM calls written into a model step's text back into tool calls.
 *
 * Text before the first marker streams as usual; a marker split across deltas
 * is held until it is known. From the marker on, the step's text is held. At
 * the step's end, readable calls go out as ordinary `TOOL_CALL_*` events, so
 * the engine runs them (an unknown tool comes back to the model as an error),
 * history records a call instead of markup, and the step finishes for tools.
 * Text after the calls is dropped: the model wrote it before seeing a result.
 * Unreadable markup goes out as text, where the reply guard withdraws it and
 * fails the turn rather than showing it.
 */
export async function* recoverTextToolCalls(
  stream: AsyncIterable<AdapterYieldChunk>,
  hooks: TextToolCallHooks = {},
): AsyncIterable<AdapterYieldChunk> {
  let start: TextStart | null = null;
  let started = false;
  let content: TextContent | null = null;
  let shown = '';
  let held = '';
  let markup: string | null = null;
  let recovered = 0;

  function* text(piece: string): Generator<AdapterYieldChunk> {
    if (piece === '' || content === null) return;
    if (!started && start !== null) {
      started = true;
      yield start;
    }
    shown += piece;
    yield {
      ...content,
      delta: piece,
      ...('content' in content ? { content: shown } : {}),
    };
  }

  function* settle(): Generator<AdapterYieldChunk> {
    if (markup === null) {
      const rest = held;
      held = '';
      yield* text(rest);
      return;
    }
    const written = markup;
    markup = null;
    const calls = parseTextToolCalls(written);
    if (calls.length === 0) {
      hooks.unreadable?.();
      yield* text(written);
      return;
    }
    const parentMessageId = start?.messageId ?? content?.messageId;
    for (const call of calls) {
      const toolCallId = `call_text_${randomUUID()}`;
      const args = JSON.stringify(call.input);
      // No `index`: the engine then files each call after those it has.
      yield {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: call.name,
        ...(parentMessageId === undefined ? {} : { parentMessageId }),
        timestamp: Date.now(),
      };
      yield { type: EventType.TOOL_CALL_ARGS, toolCallId, timestamp: Date.now(), delta: args };
      yield {
        type: EventType.TOOL_CALL_END,
        toolCallId,
        toolCallName: call.name,
        timestamp: Date.now(),
        args,
        input: call.input,
      };
    }
    recovered += calls.length;
    hooks.recovered?.(calls.map((call) => call.name));
  }

  for await (const chunk of stream) {
    switch (chunk.type) {
      case EventType.TEXT_MESSAGE_START:
        // Held until there is text to show: a reply that is only a call has
        // no text message, as a native call has none.
        start = chunk;
        continue;
      case EventType.TEXT_MESSAGE_CONTENT: {
        content = chunk;
        if (markup !== null) {
          markup += chunk.delta;
          continue;
        }
        const incoming = held + chunk.delta;
        held = '';
        const at = markerAt(incoming);
        if (at >= 0) {
          yield* text(incoming.slice(0, at));
          markup = incoming.slice(at);
          continue;
        }
        const keep = partialMarkerLength(incoming);
        held = incoming.slice(incoming.length - keep);
        yield* text(incoming.slice(0, incoming.length - keep));
        continue;
      }
      case EventType.TEXT_MESSAGE_END:
        yield* settle();
        if (started) yield chunk;
        start = null;
        started = false;
        continue;
      case EventType.RUN_FINISHED:
        yield* settle();
        yield recovered > 0 ? { ...chunk, finishReason: 'tool_calls' } : chunk;
        recovered = 0;
        continue;
      case EventType.RUN_ERROR:
        markup = null;
        held = '';
        recovered = 0;
        yield chunk;
        continue;
      default:
        yield chunk;
    }
  }
}

const logger = new Logger('TextToolCalls');

/**
 * A step's stream with DSML or ATEM calls recovered, when its request declared tools.
 * With none declared there is nothing a call could run, so markup stays text
 * and the reply guard handles it.
 */
export function withTextToolCalls(
  stream: AsyncIterable<AdapterYieldChunk>,
  declaredTools: number,
): AsyncIterable<AdapterYieldChunk> {
  if (declaredTools === 0) return stream;
  return recoverTextToolCalls(stream, {
    recovered: (names) =>
      logger.warn(`ran ${names.length} tool call(s) the model wrote as text: ${names.join(', ')}`),
    unreadable: () => logger.warn('the model wrote tool-call markup that could not be read'),
  });
}
