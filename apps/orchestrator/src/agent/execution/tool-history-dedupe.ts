import type { ModelMessage } from '@tanstack/ai';

export type ToolHistoryDedupe = {
  readonly messages: ModelMessage[];
  /** Tool calls dropped because an earlier assistant message already made them. */
  readonly droppedCalls: number;
  /** Tool results folded into an earlier result for the same call. */
  readonly droppedResults: number;
};

interface CallIdState {
  effectiveId: string;
  name: string;
  args: string;
  turn: string | number;
  runId: string | undefined;
  assistantId: string | undefined;
  reuses: number;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalizeJsonValue(record[key])]),
    );
  }
  return value;
}

function normalizeCallArguments(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return `json:${JSON.stringify(canonicalizeJsonValue(parsed))}`;
  } catch {
    return `raw:${raw}`;
  }
}

/**
 * Rename reused tool call ids on the provider copy when a provider resets its
 * per-turn counter (for example `call_0`, `call_1`). The same command in
 * a new turn is a fresh observation. Within a turn, or when the same
 * assistant row is replayed, identical calls can still be folded.
 *
 * Walks forward deterministically: the first call with an id keeps it; a later
 * assistant call with the same raw id keeps the current effective id when its
 * tool name and key-order-independent JSON arguments (or raw string if
 * unparseable) match a repeat in that turn, and otherwise takes
 * `${id}_r${n}` (`n = 1, 2, …`). Each subsequent `tool` message with that raw
 * id takes the current effective id until the next assistant call reuses it.
 */
export function disambiguateReusedCallIds(messages: readonly ModelMessage[]): ModelMessage[] {
  const reservedIds = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      for (const call of message.toolCalls) reservedIds.add(call.id);
    } else if (message.role === 'tool' && message.toolCallId !== undefined) {
      reservedIds.add(message.toolCallId);
    }
  }

  const stateByRawId = new Map<string, CallIdState>();
  const out: ModelMessage[] = [];

  let turn: string | number = -1;
  for (const [index, message] of messages.entries()) {
    // Synthetic screenshot follow-ups have no row id and carry image parts.
    if (message.role === 'user' && (message.id || typeof message.content === 'string')) {
      turn = message.id ?? index;
    }
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      // An automatic continuation can start a new run without a user row.
      const tag: unknown = message.metadata?.['tanstack'];
      const run = typeof tag === 'object' && tag !== null && 'run' in tag ? tag.run : undefined;
      const runId =
        typeof run === 'object' && run !== null && 'id' in run && typeof run.id === 'string'
          ? run.id
          : undefined;
      let changed = false;
      const rewritten = message.toolCalls.map((call) => {
        const rawId = call.id;
        const name = call.function.name;
        const args = call.function.arguments;
        const previous = stateByRawId.get(rawId);

        if (previous === undefined) {
          stateByRawId.set(rawId, {
            effectiveId: rawId,
            name,
            args,
            turn,
            runId,
            assistantId: message.id,
            reuses: 0,
          });
          return call;
        }

        const sameRow = message.id !== undefined && message.id === previous.assistantId;
        const sameTurn =
          previous.turn === turn &&
          (runId === undefined || previous.runId === undefined || previous.runId === runId);
        if (
          (sameTurn || sameRow) &&
          previous.name === name &&
          (previous.args === args ||
            normalizeCallArguments(previous.args) === normalizeCallArguments(args))
        ) {
          if (previous.effectiveId === rawId) return call;
          changed = true;
          return { ...call, id: previous.effectiveId };
        }

        let nextReuse = previous.reuses + 1;
        let candidate = `${rawId}_r${String(nextReuse)}`;
        while (reservedIds.has(candidate)) {
          nextReuse += 1;
          candidate = `${rawId}_r${String(nextReuse)}`;
        }
        reservedIds.add(candidate);
        previous.effectiveId = candidate;
        previous.name = name;
        previous.args = args;
        previous.turn = turn;
        previous.runId = runId;
        previous.assistantId = message.id;
        previous.reuses = nextReuse;
        changed = true;
        return { ...call, id: candidate };
      });
      out.push(changed ? { ...message, toolCalls: rewritten } : message);
      continue;
    }

    if (message.role === 'tool' && message.toolCallId !== undefined) {
      const state = stateByRawId.get(message.toolCallId);
      if (state !== undefined && state.effectiveId !== message.toolCallId) {
        out.push({ ...message, toolCallId: state.effectiveId });
        continue;
      }
    }

    out.push(message);
  }

  return out;
}

/**
 * Make every tool call id appear at most once as a call and once as a result
 * in what a provider is sent.
 *
 * Providers refuse a request that answers one call twice (OpenAI's Responses
 * API rejects a second `function_call_output` for a `call_id`; Anthropic a
 * second `tool_result` for a `tool_use_id`), and the refusal repeats on every
 * turn because the history is reloaded the same way. A thread can come to hold
 * such a pair through a compacted head that overlaps the rows loaded after it,
 * or an engine resume that appends a result its loaded history already had.
 *
 * Ids that repeat across runs for different calls are renamed on the provider
 * copy first (`disambiguateReusedCallIds`) so neither observation is lost;
 * only a true repeat of the same call is folded here, keeping the first
 * result's place right after its call and taking the last result's content.
 * The stored rows are left as they are.
 */
export function dedupeToolHistory(messages: readonly ModelMessage[]): ToolHistoryDedupe {
  const disambiguated = disambiguateReusedCallIds(messages);
  const lastResult = new Map<string, ModelMessage>();
  const answeredRawIds = new Set<string>();
  const paired = new Map<string, NonNullable<ModelMessage['toolCalls']>[number]>();
  // Walk backwards to find the closest preceding call to each last result.
  // An unanswered repeat after a result must not change that result's caller.
  for (let index = disambiguated.length - 1; index >= 0; index--) {
    const message = disambiguated[index];
    if (!message) continue;
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      const rawId = messages[index]?.toolCallId;
      if (rawId !== undefined) answeredRawIds.add(rawId);
      if (!lastResult.has(message.toolCallId)) lastResult.set(message.toolCallId, message);
    } else if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        if (lastResult.has(call.id) && !paired.has(call.id)) paired.set(call.id, call);
      }
    }
  }

  const seenCalls = new Set<string>();
  const seenResults = new Set<string>();
  const out: ModelMessage[] = [];
  let droppedCalls = 0;
  let droppedResults = 0;
  for (const [index, message] of disambiguated.entries()) {
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      if (seenResults.has(message.toolCallId)) {
        droppedResults += 1;
        continue;
      }
      seenResults.add(message.toolCallId);
      const latest = lastResult.get(message.toolCallId) ?? message;
      out.push(latest === message ? message : { ...latest });
      continue;
    }
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      const fresh = message.toolCalls.flatMap((call, slot) => {
        if (seenCalls.has(call.id)) return [];
        // Renaming must not resurrect an unanswered repeat. A provider needs
        // a result for each call, and only the other occurrence has one.
        const rawId = messages[index]?.toolCalls?.[slot]?.id ?? call.id;
        if (!paired.has(call.id) && answeredRawIds.has(rawId)) return [];
        seenCalls.add(call.id);
        return [paired.get(call.id) ?? call];
      });
      if (
        fresh.length === message.toolCalls.length &&
        fresh.every((call, i) => call === message.toolCalls?.[i])
      ) {
        out.push(message);
        continue;
      }
      droppedCalls += message.toolCalls.length - fresh.length;
      const { toolCalls: _dropped, ...rest } = message;
      if (fresh.length > 0) {
        out.push({ ...rest, toolCalls: fresh });
      } else if (hasContent(message.content)) {
        out.push(rest);
      }
      continue;
    }
    out.push(message);
  }
  return { messages: out, droppedCalls, droppedResults };
}

function hasContent(content: ModelMessage['content']): boolean {
  if (content === null || content === undefined) return false;
  if (typeof content === 'string') return content.trim() !== '';
  return content.length > 0;
}
