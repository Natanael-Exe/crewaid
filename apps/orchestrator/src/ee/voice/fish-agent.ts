import { FishCallSessionSchema } from '@crewaid/shared';
import { CallAgentError, type CallAgent, type CallAgentFactory } from './call-agent.js';

/**
 * The shared Fish Audio agent that is the voice on a call.
 *
 * Three REST calls and nothing else, and the only file that makes them: a
 * session for one conversation (whose single-use LiveKit credentials go to the
 * desktop whole), the session itself once it ends, whose `duration_seconds` is
 * what a call's minutes settle to, and the end request that stops a call the
 * desktop never hung up.
 *
 * A failure is reported by kind, never with Fish's response body.
 */

/** A session's credentials wait this long to be used; Fish's own `expires_at` is the authority. */
export const FISH_LINE_TTL_MS = 15 * 60 * 1000;

const API = 'https://api.fish.audio/v1/agent/sessions';
const TIMEOUT_MS = 15_000;
const NON_ENGLISH_CALL_VOICE_ID = '536d3a5e000945adb7038665781a4aca';

export const fishCallAgent: CallAgentFactory = (
  apiKey: string,
  agentId: string,
  fetchFn: typeof fetch = fetch,
): CallAgent => {
  async function request(
    method: 'GET' | 'POST',
    path: string,
    json: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const bound = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchFn(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          ...(json !== undefined && { 'content-type': 'application/json' }),
        },
        ...(json !== undefined && { body: JSON.stringify(json) }),
        signal: signal === undefined ? bound : AbortSignal.any([signal, bound]),
      });
    } catch {
      throw new CallAgentError('unreachable');
    }
    return res;
  }

  function refuse(res: Response): CallAgentError {
    if (res.status === 404) return new CallAgentError('not_found');
    return new CallAgentError(res.status >= 500 ? 'unreachable' : 'refused');
  }

  return {
    provider: 'fish',
    lineTtlMs: FISH_LINE_TTL_MS,

    async startLine(input, signal) {
      // Live 3 presets are English-only. A requested non-English language uses a library voice.
      const { language } = input;
      const defaultVoiceId =
        language === undefined || language === 'en' ? null : NON_ENGLISH_CALL_VOICE_ID;
      const voiceId = input.voiceId ?? defaultVoiceId;
      const res = await request(
        'POST',
        '',
        {
          agent_id: agentId,
          end_user_id: input.userId,
          overrides: {
            system_prompt: input.prompt,
            first_message: input.firstMessage,
            ...(voiceId !== null && { voice_id: voiceId }),
            ...(language !== undefined && { language }),
          },
        },
        signal,
      );
      if (!res.ok) throw refuse(res);
      const body: unknown = await res.json().catch(() => null);
      const session = FishCallSessionSchema.safeParse(body);
      if (!session.success) throw new CallAgentError('malformed');
      return {
        conversationId: session.data.session_id,
        line: { provider: 'fish', session: session.data },
      };
    },

    async conversationSeconds(conversationId, signal) {
      const res = await request('GET', `/${encodeURIComponent(conversationId)}`, undefined, signal);
      if (!res.ok) throw refuse(res);
      const body: unknown = await res.json().catch(() => null);
      if (typeof body !== 'object' || body === null) throw new CallAgentError('malformed');
      const record = body as Record<string, unknown>;
      // Anything but a finished session is not a duration yet.
      if (record['status'] === 'failed') return 0;
      if (record['status'] !== 'completed') return null;
      const seconds = record['duration_seconds'];
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        throw new CallAgentError('malformed');
      }
      return Math.ceil(seconds);
    },

    async end(conversationId, signal) {
      const res = await request(
        'POST',
        `/${encodeURIComponent(conversationId)}/end`,
        undefined,
        signal,
      );
      // 404: the session is already gone, which is what ending it was for.
      if (res.ok || res.status === 404) return;
      throw refuse(res);
    },
  };
};
