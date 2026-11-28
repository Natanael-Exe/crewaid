import { describe, expect, it } from 'vitest';
import { SUPPORTED_LOCALES } from '@crewaid/shared';
import { CallAgentError, type CallLineInput } from '../../src/ee/voice/call-agent.js';
import { FISH_LINE_TTL_MS, fishCallAgent } from '../../src/ee/voice/fish-agent.js';
import { fishAgentLanguage } from '../../src/ee/billing/call-language.js';

type Asked = {
  url: string;
  method: string | undefined;
  authorization: string | null;
  body: unknown;
};

/** A fetch that answers one canned response and records what it was asked. */
function fakeFetch(status: number, body: unknown) {
  const asked: Asked[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({
      url: String(input),
      method: init?.method,
      authorization: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
      status,
    });
  }) as typeof fetch;
  return { fn, asked };
}

const SESSION = {
  session_id: 'sess_1',
  expires_at: '2026-11-27T12:15:00Z',
  max_duration_seconds: 1800,
  transport: 'livekit',
  livekit_url: 'wss://fish.livekit.cloud',
  token: 'lk-token',
};

const LINE_INPUT: CallLineInput = {
  prompt: 'You are the voice of Quill.',
  firstMessage: "Hi, it's Quill.",
  voiceId: 'voice-quill',
  maxDurationSeconds: 1800,
  userId: 'user_1',
};

describe('D-243 — the call agent, over Fish Audio’s REST API', () => {
  it('starts a session with the overrides and the end user, and returns it whole', async () => {
    const { fn, asked } = fakeFetch(201, SESSION);
    const agent = fishCallAgent('fk_1', 'agent_1', fn);
    expect(agent.provider).toBe('fish');
    expect(agent.lineTtlMs).toBe(FISH_LINE_TTL_MS);
    expect(await agent.startLine({ ...LINE_INPUT, language: 'pt' })).toEqual({
      conversationId: 'sess_1',
      line: { provider: 'fish', session: SESSION },
    });
    expect(asked).toEqual([
      {
        url: 'https://api.fish.audio/v1/agent/sessions',
        method: 'POST',
        authorization: 'Bearer fk_1',
        body: {
          agent_id: 'agent_1',
          end_user_id: 'user_1',
          overrides: {
            system_prompt: LINE_INPUT.prompt,
            first_message: LINE_INPUT.firstMessage,
            voice_id: LINE_INPUT.voiceId,
            language: 'pt',
          },
        },
      },
    ]);
  });

  it('leaves language out of the overrides when there is none', async () => {
    const { fn, asked } = fakeFetch(201, SESSION);
    await fishCallAgent('k', 'a', fn).startLine(LINE_INPUT);
    const overrides = (asked[0]?.body as { overrides: Record<string, unknown> }).overrides;
    expect('language' in overrides).toBe(false);
  });

  it.each([undefined, 'en'])(
    'uses the agent voice with no bot voice and language %s',
    async (language) => {
      const { fn, asked } = fakeFetch(201, SESSION);
      await fishCallAgent('k', 'a', fn).startLine({
        ...LINE_INPUT,
        voiceId: null,
        ...(language !== undefined && { language }),
      });
      expect(asked[0]?.body).not.toHaveProperty('overrides.voice_id');
    },
  );

  it('sends the library fallback when the call requests a non-English language', async () => {
    const { fn, asked } = fakeFetch(201, SESSION);
    await fishCallAgent('k', 'a', fn).startLine({ ...LINE_INPUT, voiceId: null, language: 'pt' });
    expect(asked[0]?.body).toMatchObject({
      overrides: { language: 'pt', voice_id: '536d3a5e000945adb7038665781a4aca' },
    });
  });

  it('refuses a session that does not match its schema as malformed', async () => {
    for (const bad of [
      { ...SESSION, transport: 'websocket' },
      { ...SESSION, livekit_url: 'https://elsewhere.example' },
      { ...SESSION, token: undefined },
      'nope',
    ]) {
      const { fn } = fakeFetch(201, bad);
      await expect(fishCallAgent('k', 'a', fn).startLine(LINE_INPUT)).rejects.toMatchObject({
        kind: 'malformed',
      });
    }
  });

  it('reads a completed session’s duration, rounded up to the second', async () => {
    const { fn, asked } = fakeFetch(200, { status: 'completed', duration_seconds: 61.2 });
    expect(await fishCallAgent('k', 'a', fn).conversationSeconds('sess_1')).toBe(62);
    expect(asked[0]).toMatchObject({
      url: 'https://api.fish.audio/v1/agent/sessions/sess_1',
      method: 'GET',
    });
  });

  it('counts a failed session (nobody joined) as nothing', async () => {
    const { fn } = fakeFetch(200, { status: 'failed', end_reason: 'no_participant' });
    expect(await fishCallAgent('k', 'a', fn).conversationSeconds('sess_1')).toBe(0);
  });

  it('says nothing yet about a session still running', async () => {
    for (const status of ['in_progress', 'active', 'created']) {
      const { fn } = fakeFetch(200, { status, duration_seconds: 5 });
      expect(await fishCallAgent('k', 'a', fn).conversationSeconds('sess_1')).toBeNull();
    }
  });

  it('refuses a completed session with no usable duration', async () => {
    const { fn } = fakeFetch(200, { status: 'completed' });
    await expect(fishCallAgent('k', 'a', fn).conversationSeconds('sess_1')).rejects.toMatchObject({
      kind: 'malformed',
    });
  });

  it('reports an unknown session as not_found', async () => {
    const { fn } = fakeFetch(404, { message: 'no such session' });
    await expect(fishCallAgent('k', 'a', fn).conversationSeconds('sess_x')).rejects.toMatchObject({
      kind: 'not_found',
    });
  });

  it('end posts to /end, and resolves on 204 and on 404', async () => {
    for (const status of [204, 404]) {
      const { fn, asked } = fakeFetch(status, undefined);
      await expect(fishCallAgent('k', 'a', fn).end('sess_1')).resolves.toBeUndefined();
      expect(asked).toMatchObject([
        { url: 'https://api.fish.audio/v1/agent/sessions/sess_1/end', method: 'POST' },
      ]);
    }
  });

  it('end reports another failure by kind', async () => {
    const { fn } = fakeFetch(503, undefined);
    await expect(fishCallAgent('k', 'a', fn).end('sess_1')).rejects.toMatchObject({
      kind: 'unreachable',
    });
  });

  it('reports a failure by kind, never with Fish’s own words', async () => {
    const cases = [
      [401, 'refused'],
      [404, 'not_found'],
      [503, 'unreachable'],
    ] as const;
    for (const [status, kind] of cases) {
      const { fn } = fakeFetch(status, { message: 'invalid api key fk_secret' });
      const agent = fishCallAgent('k', 'a', fn);
      const failures = await Promise.all([
        agent.startLine(LINE_INPUT).catch((error: unknown) => error),
        agent.conversationSeconds('sess_1').catch((error: unknown) => error),
        agent.end('sess_1').catch((error: unknown) => error),
      ]);
      for (const failure of failures) {
        // A 404 on end is a success, not a failure.
        if (failure === undefined) continue;
        expect(failure).toBeInstanceOf(CallAgentError);
        expect(String(failure)).not.toContain('fk_secret');
      }
      expect(failures[0]).toMatchObject({ kind });
    }
  });

  it('reports a network failure as unreachable', async () => {
    const fn = (async () => {
      throw new Error('socket hang up fk_secret');
    }) as typeof fetch;
    const failure = await fishCallAgent('k', 'a', fn)
      .startLine(LINE_INPUT)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: 'unreachable' });
    expect(String(failure)).not.toContain('fk_secret');
  });
});

describe('D-243 — Fish’s agent language for a Crewaid locale', () => {
  it('maps each locale to a code on Fish’s list, and omits the rest', () => {
    expect(fishAgentLanguage(null)).toBeUndefined();
    expect(fishAgentLanguage('en')).toBeUndefined();
    expect(fishAgentLanguage('pt')).toBe('pt');
    expect(fishAgentLanguage('nb')).toBe('no');
    expect(fishAgentLanguage('zh-Hans')).toBe('zh');
    expect(fishAgentLanguage('zh-Hant')).toBe('zh');
    expect(fishAgentLanguage('ha')).toBeUndefined();
    expect(fishAgentLanguage('sw')).toBeUndefined();
  });
});

/** The 52 values Fish's voice & language docs list for an agent's `language`. */
const FISH_LANGUAGES = new Set(
  (
    'en ja zh ko es fr de pt it nl ar hi id tr ru bg sr hr cs sk pl uk ro hu el sv da no fi et lv lt ' +
    'ca he fa ur kk ka hy bn ta te kn mr gu pa ne th vi ms tl af'
  ).split(' '),
);

describe('D-243 — every locale maps into Fish’s own list', () => {
  it('never sends Fish a language it does not list', () => {
    expect(FISH_LANGUAGES.size).toBe(52);
    for (const locale of SUPPORTED_LOCALES) {
      const code = fishAgentLanguage(locale);
      if (code !== undefined) expect(FISH_LANGUAGES.has(code), locale).toBe(true);
    }
  });
});
