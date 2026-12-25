import { EventType, type AnyTextAdapter } from '@tanstack/ai';
import type { ModelErrorCode } from '@crewaid/shared';
import type { StructuredLogger } from '../../logging/structured-logger.js';
import { isRetryableModelCode, normalizeRunError } from '../../models/normalize-error.js';
import { modelCallRetryDelayMs, waitUnlessAborted } from '../turn-retry.js';

export type ChatStreamOptions = Parameters<AnyTextAdapter['chatStream']>[0];
export type AdapterChunk =
  ReturnType<AnyTextAdapter['chatStream']> extends AsyncIterable<infer C> ? C : never;
export type ModelCallFailure = Extract<AdapterChunk, { type: typeof EventType.RUN_ERROR }>;

export type FailedModelAttempt = {
  readonly error: ModelCallFailure;
  readonly code: ModelErrorCode;
  /** Counts from 1 for the first call of this step. */
  readonly attempt: number;
  /** The wait before the next attempt; undefined when there is none. */
  readonly retryInMs: number | undefined;
};

export type ModelCallRetryHooks = {
  /** The failure's code, read the way the run reads it. */
  readonly classify: (error: ModelCallFailure) => ModelErrorCode;
  /** Told of every failed attempt, retried or not. */
  readonly onFailedAttempt: (attempt: FailedModelAttempt) => void;
};

/**
 * The adapter, calling the model again when a call fails with a transient
 * error before it produced anything.
 *
 * A burst of 429s or a dropped connection is usually over in seconds, so the
 * run waits and tries again rather than failing: the person sees the bot
 * still thinking, not an error. A call that already streamed output is never
 * repeated, so nothing reaches the person twice. A failure that is not
 * transient, the last attempt's failure, or a Stop during the wait goes on
 * exactly as the adapter sent it, and the retry between runs may still take
 * over from there.
 *
 * This wraps the adapter rather than using TanStack's `onModelError` hook.
 * With that hook registered, the engine holds back each call's `RUN_STARTED`
 * and reads on, so a call it was about to drop — a run stopped by its step
 * ceiling — sends its provider request anyway. Here `RUN_STARTED` passes at
 * once, and the engine drops that call before the request, as it does today.
 */
export function withModelCallRetry<A extends AnyTextAdapter>(
  adapter: A,
  hooks: ModelCallRetryHooks,
): A {
  async function* chatStream(options: ChatStreamOptions): AsyncIterable<AdapterChunk> {
    let startSent = false;
    for (let attempt = 1; ; attempt += 1) {
      let produced = false;
      let failure: ModelCallFailure | undefined;
      for await (const chunk of adapter.chatStream(options)) {
        if (chunk.type === EventType.RUN_STARTED) {
          // One call to the engine, however many attempts it took.
          if (!startSent) yield chunk;
          startSent = true;
          continue;
        }
        if (chunk.type === EventType.RUN_ERROR && !produced) {
          failure = chunk;
          break;
        }
        produced = true;
        yield chunk;
      }
      if (failure === undefined) return;
      const code = hooks.classify(failure);
      const retryInMs = isRetryableModelCode(code)
        ? modelCallRetryDelayMs(attempt, failure.retryAfterMs)
        : undefined;
      hooks.onFailedAttempt({ error: failure, code, attempt, retryInMs });
      if (retryInMs === undefined || !(await waitUnlessAborted(retryInMs, signalOf(options)))) {
        yield failure;
        return;
      }
    }
  }

  return withChatStream(adapter, chatStream);
}

/** The adapter with its model calls going through `chatStream`. */
export function withChatStream<A extends AnyTextAdapter>(
  adapter: A,
  chatStream: (options: ChatStreamOptions) => AsyncIterable<AdapterChunk>,
): A {
  return new Proxy(adapter, {
    get(target, key) {
      if (key === 'chatStream') return chatStream;
      const value: unknown = Reflect.get(target, key, target);
      // Bound to the adapter itself, whose methods may read private state.
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

/** The call's abort signal: a Stop ends the wait as it ends the request. */
function signalOf(options: ChatStreamOptions): AbortSignal | undefined {
  const signal: unknown = options.request?.signal;
  return signal instanceof AbortSignal ? signal : undefined;
}

/** Apply the same pre-output retry boundary to a child model, never replay its tools. */
export function withChildModelRetry<A extends AnyTextAdapter>(
  adapter: A,
  modelId: string,
  logger?: Pick<StructuredLogger, 'warn'>,
): A {
  return withModelCallRetry(adapter, {
    classify: (error) => normalizeRunError(error, { modelId }).code,
    onFailedAttempt: ({ code, attempt, retryInMs }) => {
      logger?.warn('turn.child.model.error', { modelId, errorCode: code, attempt, retryInMs });
    },
  });
}
