import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventType, type AnyTextAdapter } from '@tanstack/ai';
import type { ModelErrorCode } from '@crewaid/shared';
import {
  httpStatusInBody,
  isRetryableModelCode,
  normalizeModelError,
  normalizeRunError,
  providerLogDetail,
} from '../src/models/normalize-error.js';
import { withBodyStatus } from '../src/models/tanstack/cache-aware-openrouter.js';
import {
  MODEL_CALL_MAX_RETRY_AFTER_MS,
  modelCallRetryDelayMs,
  runRetryDelayMs,
  waitUnlessAborted,
} from '../src/agent/turn-retry.js';
import {
  withModelCallRetry,
  type FailedModelAttempt,
} from '../src/agent/execution/model-call-retry.js';

/**
 * A provider failure that a fresh attempt can survive must be read as one,
 * whatever shape it reaches the run in; otherwise it is `UNKNOWN`, and
 * `UNKNOWN` is never retried.
 */

/** OpenRouter's body when every upstream it tried refused, as its SDK keeps it. */
const openRouterBody = (status: number, raw: string) => ({
  code: status,
  message: 'Provider returned error',
  metadata: { provider_name: 'Google', raw },
});

describe('a provider status in the error body', () => {
  it('classifies an OpenRouter failure whose event carries no code', () => {
    const upstream = openRouterBody(429, 'model is temporarily rate-limited upstream');
    expect(normalizeRunError({ message: 'Provider returned error', rawEvent: upstream }).code).toBe(
      'RATE_LIMITED',
    );
    expect(
      normalizeRunError({
        message: 'Provider returned error',
        rawEvent: openRouterBody(502, 'upstream connect error'),
      }).code,
    ).toBe('PROVIDER_UNAVAILABLE');
    expect(
      normalizeRunError({
        message: 'Provider returned error',
        rawEvent: openRouterBody(401, 'User not found.'),
      }).code,
    ).toBe('AUTH_FAILED');
  });

  it('does not read a status inside a longer number', () => {
    // An upstream context overflow, as OpenRouter wraps it: the token count
    // contains 429, which is not a status here.
    expect(
      normalizeRunError({
        message: 'Provider returned error',
        rawEvent: openRouterBody(400, 'prompt is too long: 214290 tokens > 200000 maximum'),
      }).code,
    ).toBe('CONTEXT_OVERFLOW');
    expect(normalizeModelError(new Error('Invalid request req_8f4291: unknown field')).code).toBe(
      'INVALID_REQUEST',
    );
  });

  it('reads TanStack’s context overflow code without the text', () => {
    expect(
      normalizeRunError({
        message: 'maximum context length is 200000 tokens, you requested 214290',
        code: 'context_overflow',
        rawEvent: { code: 400 },
      }).code,
    ).toBe('CONTEXT_OVERFLOW');
  });

  it('lets a named provider code win over a status in the body', () => {
    expect(
      normalizeRunError({ message: 'slow down', code: 'rate_limit_error', rawEvent: { code: 500 } })
        .code,
    ).toBe('RATE_LIMITED');
  });

  it('reads the upstream text when there is no status at all', () => {
    expect(
      normalizeRunError({
        message: 'Provider returned error',
        rawEvent: { message: 'Provider returned error', metadata: { raw: 'Rate-limited, retry.' } },
      }).code,
    ).toBe('RATE_LIMITED');
  });

  it('takes only an HTTP error status from the body', () => {
    expect(httpStatusInBody({ code: 429 })).toBe(429);
    expect(httpStatusInBody({ status: '503' })).toBe(503);
    expect(httpStatusInBody({ code: 'rate_limit_exceeded' })).toBeUndefined();
    expect(httpStatusInBody({ code: 200 })).toBeUndefined();
    expect(httpStatusInBody('429')).toBeUndefined();
  });

  it('puts the status on the OpenRouter adapter event, so the engine passes it on', () => {
    const chunk = withBodyStatus({
      type: EventType.RUN_ERROR,
      message: 'Provider returned error',
      error: { message: 'Provider returned error' },
      rawEvent: openRouterBody(429, 'rate-limited upstream'),
    });
    expect(chunk).toMatchObject({ code: '429', error: { code: '429' } });
    // What the run's error hook receives: a plain Error with the message and code only.
    const hookError = Object.assign(new Error('Provider returned error'), { code: '429' });
    expect(normalizeModelError(hookError).code).toBe('RATE_LIMITED');
  });

  it('leaves an event that already has a code, or no status, as it is', () => {
    const coded = { type: EventType.RUN_ERROR, message: 'x', code: 'overloaded_error' } as const;
    expect(withBodyStatus(coded)).toBe(coded);
    const bare = { type: EventType.RUN_ERROR, message: 'x', rawEvent: { message: 'x' } } as const;
    expect(withBodyStatus(bare)).toBe(bare);
  });
});

describe('a dropped connection', () => {
  it.each([
    'terminated',
    'fetch failed',
    'Connection error.',
    'read ECONNRESET',
    'socket hang up',
    'UND_ERR_SOCKET other side closed',
  ])('reads %j as transient', (message) => {
    const { code } = normalizeModelError(new Error(message));
    expect(code).toBe('PROVIDER_UNAVAILABLE');
    expect(isRetryableModelCode(code)).toBe(true);
  });

  it('does not retry a host name that does not exist', () => {
    const { code } = normalizeModelError(new Error('getaddrinfo ENOTFOUND llm.example.invalid'));
    expect(isRetryableModelCode(code)).toBe(false);
  });

  it('reads a connect timeout as a timeout', () => {
    expect(normalizeModelError(new Error('connect ETIMEDOUT 104.18.2.1:443')).code).toBe('TIMEOUT');
  });

  it('does not read the same words inside a longer sentence as one', () => {
    expect(
      normalizeModelError(new Error('The conversation was terminated by the moderation layer'))
        .code,
    ).not.toBe('PROVIDER_UNAVAILABLE');
  });
});

describe('what the log line keeps of the provider’s words', () => {
  it('joins the message and the upstream text', () => {
    expect(
      providerLogDetail({
        message: 'Provider returned error',
        rawEvent: openRouterBody(429, 'temporarily rate-limited upstream'),
      }),
    ).toBe('Provider returned error | temporarily rate-limited upstream');
  });

  it('hides a key and bounds the length', () => {
    const detail = providerLogDetail(
      new Error(`Incorrect API key provided: sk-proj-abcdefghijklmnop. ${'x'.repeat(1_000)}`),
    );
    expect(detail).toContain('[hidden]');
    expect(detail).not.toContain('sk-proj-abcdefghijklmnop');
    expect(detail?.length).toBeLessThanOrEqual(300);
  });

  it('says nothing when there is nothing to say', () => {
    expect(providerLogDetail(new Error(''))).toBeUndefined();
    expect(providerLogDetail(42)).toBeUndefined();
  });
});

describe('the waits between attempts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const middle = () => 0.5;

  it('waits longer for each retry inside the run, then stops', () => {
    expect(modelCallRetryDelayMs(1, undefined, middle)).toBe(2_000);
    expect(modelCallRetryDelayMs(2, undefined, middle)).toBe(8_000);
    expect(modelCallRetryDelayMs(3, undefined, middle)).toBeUndefined();
  });

  it('spreads the wait so bots that failed together do not retry together', () => {
    expect(modelCallRetryDelayMs(1, undefined, () => 0)).toBe(1_600);
    expect(modelCallRetryDelayMs(1, undefined, () => 1)).toBe(2_400);
  });

  it('honours a provider’s retry-after, up to a bound', () => {
    expect(modelCallRetryDelayMs(1, 5_000, middle)).toBe(5_000);
    expect(modelCallRetryDelayMs(1, MODEL_CALL_MAX_RETRY_AFTER_MS + 1, middle)).toBeUndefined();
  });

  it('never waits less than the backoff for a short retry-after', () => {
    // The OpenRouter adapter's hint on every streamed 5xx.
    expect(modelCallRetryDelayMs(1, 500, middle)).toBe(2_000);
    expect(modelCallRetryDelayMs(2, 500, middle)).toBe(8_000);
    expect(modelCallRetryDelayMs(1, 500, () => 0)).toBe(1_600);
  });

  it('waits longer before each whole-run retry, and keeps the last wait after that', () => {
    expect([1, 2, 3, 4, 5, 6].map((attempt) => runRetryDelayMs(attempt, middle))).toEqual([
      5_000, 15_000, 30_000, 60_000, 120_000, 120_000,
    ]);
  });

  it('ends a wait early when the run is stopped', async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const waited = waitUnlessAborted(10_000, stop.signal);
    stop.abort();
    await expect(waited).resolves.toBe(false);
    const full = waitUnlessAborted(10_000, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(full).resolves.toBe(true);
  });
});

describe('a model call retried inside the run', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  type Chunk = { readonly type: string } & Record<string, unknown>;
  const started: Chunk = { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: 0 };
  const text: Chunk = {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: 'm',
    delta: 'hi',
    timestamp: 0,
  };
  const finished: Chunk = { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', timestamp: 0 };
  const failed: Chunk = { type: EventType.RUN_ERROR, message: 'Too Many Requests', timestamp: 0 };

  /** An adapter that answers each call with the next script, and keeps its own state private. */
  class ScriptedAdapter {
    readonly name = 'scripted';
    #calls = 0;
    constructor(private readonly scripts: readonly (readonly Chunk[])[]) {}
    calls(): number {
      return this.#calls;
    }
    async *chatStream(): AsyncIterable<Chunk> {
      const script = this.scripts[this.#calls] ?? [];
      this.#calls += 1;
      for (const chunk of script) yield chunk;
    }
  }

  function wrap(adapter: ScriptedAdapter, code: ModelErrorCode = 'RATE_LIMITED') {
    const attempts: FailedModelAttempt[] = [];
    const wrapped = withModelCallRetry(adapter as unknown as AnyTextAdapter, {
      classify: () => code,
      onFailedAttempt: (attempt) => attempts.push(attempt),
    });
    return { wrapped, attempts };
  }

  async function drain(wrapped: AnyTextAdapter): Promise<Chunk[]> {
    vi.useFakeTimers();
    const out: Chunk[] = [];
    const done = (async () => {
      const options = { request: {} } as Parameters<AnyTextAdapter['chatStream']>[0];
      for await (const chunk of wrapped.chatStream(options)) out.push(chunk as Chunk);
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    return out;
  }

  it('calls again after a failure that produced nothing, and the engine sees one call', async () => {
    const adapter = new ScriptedAdapter([
      [started, failed],
      [started, text, finished],
    ]);
    const { wrapped, attempts } = wrap(adapter);

    expect((await drain(wrapped)).map((chunk) => chunk.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.RUN_FINISHED,
    ]);
    expect(adapter.calls()).toBe(2);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ code: 'RATE_LIMITED', attempt: 1 });
    expect(attempts[0]?.retryInMs).toBeGreaterThan(0);
  });

  it('never repeats a call that already streamed output', async () => {
    const adapter = new ScriptedAdapter([
      [started, text, failed],
      [started, text, finished],
    ]);
    const { wrapped, attempts } = wrap(adapter);

    expect((await drain(wrapped)).map((chunk) => chunk.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.RUN_ERROR,
    ]);
    expect(adapter.calls()).toBe(1);
    expect(attempts).toEqual([]);
  });

  it('passes a failure that is not transient straight on', async () => {
    const adapter = new ScriptedAdapter([
      [started, failed],
      [started, finished],
    ]);
    const { wrapped, attempts } = wrap(adapter, 'AUTH_FAILED');

    expect((await drain(wrapped)).at(-1)).toBe(failed);
    expect(adapter.calls()).toBe(1);
    expect(attempts).toEqual([
      expect.objectContaining({ code: 'AUTH_FAILED', attempt: 1, retryInMs: undefined }),
    ]);
  });

  it('gives up after two retries with the last failure as the adapter sent it', async () => {
    const adapter = new ScriptedAdapter([
      [started, failed],
      [started, failed],
      [started, failed],
    ]);
    const { wrapped, attempts } = wrap(adapter);

    const out = await drain(wrapped);
    expect(out.map((chunk) => chunk.type)).toEqual([EventType.RUN_STARTED, EventType.RUN_ERROR]);
    expect(adapter.calls()).toBe(3);
    expect(attempts.map((attempt) => attempt.retryInMs === undefined)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('leaves the adapter’s other members working on the adapter itself', () => {
    const adapter = new ScriptedAdapter([]);
    const wrapped = withModelCallRetry(adapter as unknown as AnyTextAdapter, {
      classify: () => 'UNKNOWN',
      onFailedAttempt: () => undefined,
    }) as unknown as ScriptedAdapter;

    expect(wrapped.name).toBe('scripted');
    expect(wrapped.calls()).toBe(0);
  });
});
