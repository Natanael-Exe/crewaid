import { BaseTTSAdapter, BaseTranscriptionAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  FISH_API,
  FishRequestError,
  createFishSpeech,
  createFishTranscription,
} from '../src/models/voice/fish-adapters.js';
import {
  FISH_HOUSE_VOICE_ID,
  FISH_SPEECH_MODEL,
  FISH_TRANSCRIPTION_MODEL,
  fishVoiceEngine,
  fishVoiceProvider,
} from '../src/models/voice/fish-voice.js';

type RecordedRequest = {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: RequestInit['body'];
  readonly signal: AbortSignal | null | undefined;
};

function recordFetch(responder: (req: RecordedRequest) => Response | Promise<Response>): {
  fn: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body,
      signal: init?.signal,
    };
    requests.push(req);
    return responder(req);
  }) as typeof fetch;
  return { fn, requests };
}

describe('Fish Audio speech adapters and engine', () => {
  it('transcribes through /v1/asr with transcribe-1-pro and maps duration and language', async () => {
    const { fn, requests } = recordFetch(() =>
      Response.json({ text: '  hello  ', duration: 3.5, language_code: 'en' }),
    );
    const engine = fishVoiceEngine('k', fn);
    const result = await engine.transcribe({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/webm',
    });

    expect(result).toEqual({
      text: 'hello',
      languageCode: 'en',
      durationSeconds: 3.5,
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe(`${FISH_API}/v1/asr`);
    expect(req.url.endsWith('/v1/asr')).toBe(true);
    expect(req.method).toBe('POST');
    expect(req.headers.get('model')).toBe('transcribe-1-pro');
    expect(req.headers.get('authorization')).toBe('Bearer k');
    expect(req.body).toBeInstanceOf(FormData);
    const audioField = (req.body as FormData).get('audio');
    expect(audioField).toBeInstanceOf(Blob);
    expect((audioField as Blob).type).toBe('audio/webm');
    expect((audioField as Blob).size).toBe(3);
  });

  it('returns an empty transcript for audio_too_short', async () => {
    const { fn } = recordFetch(
      () => new Response(JSON.stringify({ code: 'audio_too_short' }), { status: 400 }),
    );
    const engine = fishVoiceEngine('k', fn);

    await expect(
      engine.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/webm' }),
    ).resolves.toEqual({
      text: '',
      languageCode: null,
      durationSeconds: 0,
    });
  });

  it('speaks 128 kbit/s mp3 in the requested voice', async () => {
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]);
    const { fn, requests } = recordFetch(() => new Response(mp3Bytes, { status: 200 }));
    const engine = fishVoiceEngine('k', fn);

    const bytes = await engine.speak('hello there', 'v1');

    expect(Array.from(bytes)).toEqual(Array.from(mp3Bytes));
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe(`${FISH_API}/v1/tts`);
    expect(req.method).toBe('POST');
    expect(req.headers.get('model')).toBe('s2.1-pro');
    expect(req.headers.get('authorization')).toBe('Bearer k');
    expect(req.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(String(req.body))).toEqual({
      text: 'hello there',
      reference_id: 'v1',
      format: 'mp3',
      mp3_bitrate: 128,
      sample_rate: 44100,
    });
  });

  it('lists the account’s own voices with the house voice first, once', async () => {
    const { fn, requests } = recordFetch((req) => {
      if (req.url === `${FISH_API}/model?self=true&page_size=100`) {
        return Response.json({
          items: [
            { _id: FISH_HOUSE_VOICE_ID, title: 'House Voice' },
            { _id: 'a', title: 'Voice A' },
          ],
        });
      }
      if (req.url === `${FISH_API}/model/${FISH_HOUSE_VOICE_ID}`) {
        return Response.json({ _id: FISH_HOUSE_VOICE_ID, title: 'House Voice' });
      }
      return new Response('not found', { status: 404 });
    });

    const engine = fishVoiceEngine('k', fn);
    const voices = await engine.listVoices();

    expect(voices.map((v) => v.id)).toEqual([FISH_HOUSE_VOICE_ID, 'a']);
    expect(voices).toEqual([
      { id: FISH_HOUSE_VOICE_ID, name: 'House Voice' },
      { id: 'a', name: 'Voice A' },
    ]);
    expect(requests.every((r) => r.headers.get('authorization') === 'Bearer k')).toBe(true);
    expect(requests.map((r) => r.url).sort()).toEqual([
      `${FISH_API}/model/${FISH_HOUSE_VOICE_ID}`,
      `${FISH_API}/model?self=true&page_size=100`,
    ]);
  });

  it('never puts a Fish response body in an error', async () => {
    const cases = [
      [401, 'refused'],
      [402, 'refused'],
      [500, 'unreachable'],
    ] as const;

    for (const [status, kind] of cases) {
      const { fn } = recordFetch(() => new Response('secret sk_live_x', { status }));
      const engine = fishVoiceEngine('k', fn);

      for (const run of [
        () => engine.transcribe({ bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm' }),
        () => engine.speak('hello', 'v1'),
        () => engine.listVoices(),
      ]) {
        const failure = await run().catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(FishRequestError);
        expect(failure).toMatchObject({ kind });
        expect(String(failure)).not.toContain('sk_live_x');
        expect((failure as Error).message).toBe(`Fish Audio request failed: ${kind}`);
      }
    }
  });

  it('prepends the house voice when missing or later in self=true and validates sample previews', async () => {
    const { fn } = recordFetch((req) => {
      if (req.url === `${FISH_API}/model?self=true&page_size=100`) {
        return Response.json({
          items: [
            {
              _id: 'a',
              title: 'Alpha',
              samples: [{ audio: 'javascript:alert(1)' }],
            },
            { _id: FISH_HOUSE_VOICE_ID, title: '' },
            { _id: 'b', title: 'Beta', samples: [{ audio: 'https://cdn.fish.audio/beta.mp3' }] },
            { _id: 'no-title' },
          ],
        });
      }
      return Response.json({
        _id: FISH_HOUSE_VOICE_ID,
        title: 'House Public',
        samples: [{ audio: 'https://cdn.fish.audio/house.mp3' }],
      });
    });

    const voices = await fishVoiceEngine('k', fn).listVoices();
    expect(voices).toEqual([
      {
        id: FISH_HOUSE_VOICE_ID,
        name: 'House Public',
        previewUrl: 'https://cdn.fish.audio/house.mp3',
      },
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta', previewUrl: 'https://cdn.fish.audio/beta.mp3' },
      { id: 'no-title', name: 'no-title' },
    ]);
  });

  it('maps network errors, 404, non-too-short 400, and malformed payloads to FishRequestError kinds', async () => {
    const networkEngine = fishVoiceEngine('k', (async () => {
      throw new Error('connect ECONNREFUSED sk_live_secret');
    }) as typeof fetch);
    const netErr = await networkEngine.speak('hi', 'v1').catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(FishRequestError);
    expect(netErr).toMatchObject({ kind: 'unreachable' });
    expect(String(netErr)).not.toContain('sk_live_secret');

    const notFoundEngine = fishVoiceEngine(
      'k',
      recordFetch(() => new Response('missing', { status: 404 })).fn,
    );
    await expect(notFoundEngine.listVoices()).rejects.toMatchObject({ kind: 'not_found' });

    const other400Engine = fishVoiceEngine(
      'k',
      recordFetch(
        () =>
          new Response(JSON.stringify({ code: 'bad_audio', detail: 'secret sk_live_secret' }), {
            status: 400,
          }),
      ).fn,
    );
    const bad400 = await other400Engine
      .transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/ogg' })
      .catch((e: unknown) => e);
    expect(bad400).toBeInstanceOf(FishRequestError);
    expect(bad400).toMatchObject({ kind: 'refused' });
    expect(String(bad400)).not.toContain('sk_live_secret');

    const malformedAsr = fishVoiceEngine(
      'k',
      recordFetch(() => new Response('not json', { status: 200 })).fn,
    );
    await expect(
      malformedAsr.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/wav' }),
    ).rejects.toMatchObject({ kind: 'malformed' });

    const wrongShapeAsr = fishVoiceEngine(
      'k',
      recordFetch(() => Response.json({ duration: 1.2 })).fn,
    );
    await expect(
      wrongShapeAsr.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/wav' }),
    ).rejects.toMatchObject({ kind: 'malformed' });

    const malformedList = fishVoiceEngine(
      'k',
      recordFetch(() => Response.json({ items: 'bad' })).fn,
    );
    await expect(malformedList.listVoices()).rejects.toMatchObject({ kind: 'malformed' });

    const zeroDurationAsr = fishVoiceEngine(
      'k',
      recordFetch(() => Response.json({ text: 'ok', duration: 0, language_code: null })).fn,
    );
    await expect(
      zeroDurationAsr.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/mpeg' }),
    ).resolves.toEqual({ text: 'ok', languageCode: null, durationSeconds: 0 });
  });

  it('forwards AbortSignal to fetch and exposes TanStack adapter instances and provider descriptor', async () => {
    // The request hangs until its signal aborts. TanStack AI links the
    // caller's signal to its own timeout only while the call runs, so the
    // caller has to cancel mid-request to show the signal reaches fetch.
    const { fn, requests } = recordFetch(
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true });
        }),
    );
    const controller = new AbortController();
    const engine = fishVoiceEngine('k', fn);
    const speaking = engine.speak('hello', 'v1', controller.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(requests[0]?.signal?.aborted).toBe(false);
    controller.abort();
    await expect(speaking).rejects.toThrow();
    expect(requests[0]?.signal?.aborted).toBe(true);

    expect(createFishSpeech(FISH_SPEECH_MODEL, 'k', fn)).toBeInstanceOf(BaseTTSAdapter);
    expect(createFishTranscription(FISH_TRANSCRIPTION_MODEL, 'k', fn)).toBeInstanceOf(
      BaseTranscriptionAdapter,
    );

    expect(FISH_TRANSCRIPTION_MODEL).toBe('transcribe-1-pro');
    expect(FISH_SPEECH_MODEL).toBe('s2.1-pro');
    expect(FISH_HOUSE_VOICE_ID).toBe('d715d57b81834881836be42b905978fc');
    expect(fishVoiceProvider).toEqual({
      id: 'fish',
      connectionKind: 'FISH',
      missingKeyMessage: 'Voice needs a Fish Audio key: add one under Settings → Models',
      houseVoiceId: FISH_HOUSE_VOICE_ID,
      engine: fishVoiceEngine,
    });
  });
});
