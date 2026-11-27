import type {
  CatalogVoice,
  ListVoicesOptions,
  ListVoicesResult,
  TTSOptions,
  TTSResult,
  TranscriptionOptions,
  TranscriptionResult,
} from '@tanstack/ai';
import { BaseTTSAdapter, BaseTranscriptionAdapter } from '@tanstack/ai/adapters';

export const FISH_API = 'https://api.fish.audio';

export type FishRequestErrorKind =
  'unreachable' | 'refused' | 'not_found' | 'malformed' | 'too_short';

/**
 * Failure returned by Fish Audio HTTP requests.
 *
 * Carries only a coarse `kind` so a vendor's response body never enters a
 * thrown message, HTTP response, or log.
 */
export class FishRequestError extends Error {
  constructor(readonly kind: FishRequestErrorKind) {
    super(`Fish Audio request failed: ${kind}`);
    this.name = 'FishRequestError';
  }
}

export type FishSpeechOptions = {
  /** Public library voice prepended to the account's own voice catalog. */
  readonly houseVoiceId?: string;
};

const DEFAULT_MP3_BITRATE = 128;
const DEFAULT_SAMPLE_RATE = 44100;

/**
 * TanStack TTS adapter backed by Fish Audio's `/v1/tts` and `/model` endpoints.
 */
export class FishSpeechAdapter extends BaseTTSAdapter {
  readonly name = 'fish' as const;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly houseVoiceId: string | undefined;

  constructor(
    model: string,
    apiKey: string,
    fetchFn: typeof fetch = fetch,
    options?: FishSpeechOptions,
  ) {
    super(model, { apiKey });
    this.apiKey = apiKey;
    this.fetchFn = fetchFn;
    this.houseVoiceId = options?.houseVoiceId;
  }

  async generateSpeech(options: TTSOptions): Promise<TTSResult> {
    options.logger?.request(`activity=generateSpeech provider=fish model=${this.model}`, {
      provider: 'fish',
      model: this.model,
    });
    const format = options.format ?? 'mp3';
    try {
      const payload = {
        text: options.text,
        ...(options.voice === undefined ? {} : { reference_id: options.voice }),
        format,
        ...(format === 'mp3' ? { mp3_bitrate: DEFAULT_MP3_BITRATE } : {}),
        sample_rate: DEFAULT_SAMPLE_RATE,
      };
      const res = await sendFishRequest(this.fetchFn, this.apiKey, '/v1/tts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          model: this.model,
        },
        body: JSON.stringify(payload),
        ...(options.abortSignal === undefined ? {} : { signal: options.abortSignal }),
      });
      let buffer: ArrayBuffer;
      try {
        buffer = await res.arrayBuffer();
      } catch {
        throw new FishRequestError('unreachable');
      }
      return {
        id: this.generateId(),
        model: this.model,
        audio: Buffer.from(buffer).toString('base64'),
        format,
        contentType: contentTypeForFormat(format),
      };
    } catch (error) {
      options.logger?.errors('fish.generateSpeech fatal', {
        error,
        source: 'fish.generateSpeech',
      });
      throw error;
    }
  }

  override async listVoices(options?: ListVoicesOptions): Promise<ListVoicesResult> {
    const signal = options?.abortSignal;
    const catalogPromise = fetchFishJson(
      this.fetchFn,
      this.apiKey,
      '/model?self=true&page_size=100',
      {
        method: 'GET',
        ...(signal === undefined ? {} : { signal }),
      },
    );

    if (this.houseVoiceId === undefined) {
      const catalogBody = await catalogPromise;
      return { voices: deduplicateVoices(parseModelItems(catalogBody)) };
    }

    const housePromise = fetchFishJson(
      this.fetchFn,
      this.apiKey,
      `/model/${encodeURIComponent(this.houseVoiceId)}`,
      {
        method: 'GET',
        ...(signal === undefined ? {} : { signal }),
      },
    );
    const [catalogBody, houseBody] = await Promise.all([catalogPromise, housePromise]);
    const houseVoice = toCatalogVoice(houseBody);
    const selfVoices = parseModelItems(catalogBody);
    return { voices: deduplicateVoices([houseVoice, ...selfVoices]) };
  }
}

/**
 * TanStack transcription adapter backed by Fish Audio's `/v1/asr` endpoint.
 */
export class FishTranscriptionAdapter extends BaseTranscriptionAdapter {
  readonly name = 'fish' as const;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(model: string, apiKey: string, fetchFn: typeof fetch = fetch) {
    super(model, { apiKey });
    this.apiKey = apiKey;
    this.fetchFn = fetchFn;
  }

  async transcribe(options: TranscriptionOptions): Promise<TranscriptionResult> {
    options.logger?.request(`activity=generateTranscription provider=fish model=${this.model}`, {
      provider: 'fish',
      model: this.model,
    });
    try {
      const { blob, filename } = toAudioBlob(options.audio);
      const form = new FormData();
      form.append('audio', blob, filename);
      if (options.language !== undefined && options.language !== '') {
        form.append('language', options.language);
      }
      const body = await fetchFishJson(this.fetchFn, this.apiKey, '/v1/asr', {
        method: 'POST',
        headers: { model: this.model },
        body: form,
        ...(options.abortSignal === undefined ? {} : { signal: options.abortSignal }),
      });
      return parseTranscriptionResponse(this.generateId(), this.model, body);
    } catch (error) {
      options.logger?.errors('fish.generateTranscription fatal', {
        error,
        source: 'fish.generateTranscription',
      });
      throw error;
    }
  }
}

export function createFishSpeech(
  model: string,
  apiKey: string,
  fetchFn?: typeof fetch,
  options?: FishSpeechOptions,
): BaseTTSAdapter {
  return new FishSpeechAdapter(model, apiKey, fetchFn, options);
}

export function createFishTranscription(
  model: string,
  apiKey: string,
  fetchFn?: typeof fetch,
): BaseTranscriptionAdapter {
  return new FishTranscriptionAdapter(model, apiKey, fetchFn);
}

type FishRequestInit = {
  readonly method: 'GET' | 'POST';
  readonly headers?: Record<string, string>;
  readonly body?: NonNullable<RequestInit['body']>;
  readonly signal?: AbortSignal;
};

async function sendFishRequest(
  fetchFn: typeof fetch,
  apiKey: string,
  path: string,
  init: FishRequestInit,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(`${FISH_API}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
  } catch {
    throw new FishRequestError('unreachable');
  }
  if (!res.ok) {
    throw await mapHttpError(res);
  }
  return res;
}

async function fetchFishJson(
  fetchFn: typeof fetch,
  apiKey: string,
  path: string,
  init: FishRequestInit,
): Promise<Record<string, unknown>> {
  const res = await sendFishRequest(fetchFn, apiKey, path, init);
  const body: unknown = await res.json().catch(() => null);
  if (!isRecord(body)) {
    throw new FishRequestError('malformed');
  }
  return body;
}

async function mapHttpError(res: Response): Promise<FishRequestError> {
  if (res.status === 404) return new FishRequestError('not_found');
  if (res.status >= 500) return new FishRequestError('unreachable');
  if (res.status === 400) {
    const body: unknown = await res.json().catch(() => null);
    if (isRecord(body) && body['code'] === 'audio_too_short') {
      return new FishRequestError('too_short');
    }
  }
  return new FishRequestError('refused');
}

function parseTranscriptionResponse(
  id: string,
  model: string,
  body: Record<string, unknown>,
): TranscriptionResult {
  const text = body['text'];
  if (typeof text !== 'string') {
    throw new FishRequestError('malformed');
  }
  const rawLanguage = body['language_code'];
  let language: string | undefined;
  if (typeof rawLanguage === 'string') {
    if (rawLanguage !== '') language = rawLanguage;
  } else if (rawLanguage !== undefined && rawLanguage !== null) {
    throw new FishRequestError('malformed');
  }

  const rawDuration = body['duration'];
  let duration: number | undefined;
  if (typeof rawDuration === 'number') {
    if (!Number.isFinite(rawDuration) || rawDuration < 0) {
      throw new FishRequestError('malformed');
    }
    duration = rawDuration;
  } else if (rawDuration !== undefined && rawDuration !== null) {
    throw new FishRequestError('malformed');
  }

  return {
    id,
    model,
    text,
    ...(language === undefined ? {} : { language }),
    ...(duration === undefined ? {} : { duration }),
  };
}

function parseModelItems(body: Record<string, unknown>): CatalogVoice[] {
  const rawItems = body['items'];
  if (!Array.isArray(rawItems)) {
    throw new FishRequestError('malformed');
  }
  return rawItems.map((item) => {
    if (!isRecord(item)) {
      throw new FishRequestError('malformed');
    }
    return toCatalogVoice(item);
  });
}

function toCatalogVoice(item: Record<string, unknown>): CatalogVoice {
  const id = item['_id'];
  if (typeof id !== 'string' || id.trim() === '') {
    throw new FishRequestError('malformed');
  }
  const title =
    typeof item['title'] === 'string' && item['title'].trim() !== '' ? item['title'] : undefined;
  const description =
    typeof item['description'] === 'string' && item['description'].trim() !== ''
      ? item['description']
      : undefined;
  const previewUrl = extractSampleUrl(item['samples']);
  return {
    voiceId: id,
    ...(title === undefined ? {} : { name: title }),
    ...(description === undefined ? {} : { description }),
    ...(previewUrl === undefined ? {} : { previewUrl }),
  };
}

function extractSampleUrl(samples: unknown): string | undefined {
  if (!Array.isArray(samples)) return undefined;
  for (const sample of samples) {
    if (isRecord(sample) && typeof sample['audio'] === 'string' && sample['audio'] !== '') {
      return sample['audio'];
    }
  }
  return undefined;
}

function deduplicateVoices(voices: readonly CatalogVoice[]): CatalogVoice[] {
  const seen = new Set<string>();
  const result: CatalogVoice[] = [];
  for (const voice of voices) {
    if (seen.has(voice.voiceId)) continue;
    seen.add(voice.voiceId);
    result.push(voice);
  }
  return result;
}

function toAudioBlob(audio: TranscriptionOptions['audio']): { blob: Blob; filename: string } {
  if (typeof File !== 'undefined' && audio instanceof File) {
    return { blob: audio, filename: audio.name };
  }
  if (audio instanceof Blob) {
    return { blob: audio, filename: `audio.${extensionForMime(audio.type)}` };
  }
  if (audio instanceof ArrayBuffer) {
    return { blob: new Blob([audio]), filename: 'audio.bin' };
  }
  const dataBlob = dataUrlToBlob(audio);
  if (dataBlob !== undefined) {
    return { blob: dataBlob, filename: `audio.${extensionForMime(dataBlob.type)}` };
  }
  const bytes = Buffer.from(audio, 'base64');
  return { blob: new Blob([bytes]), filename: 'audio.bin' };
}

function dataUrlToBlob(value: string): Blob | undefined {
  if (!value.startsWith('data:')) return undefined;
  const commaIndex = value.indexOf(',');
  if (commaIndex === -1) return undefined;
  const header = value.slice(5, commaIndex);
  const payload = value.slice(commaIndex + 1);
  const mimeType = header.split(';')[0] || 'application/octet-stream';
  if (/;base64$/i.test(header)) {
    return new Blob([Buffer.from(payload, 'base64')], { type: mimeType });
  }
  return new Blob([decodeURIComponent(payload)], { type: mimeType });
}

function extensionForMime(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase();
  switch (base) {
    case 'audio/ogg':
      return 'ogg';
    case 'audio/mp4':
      return 'm4a';
    case 'audio/mpeg':
      return 'mp3';
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/webm':
      return 'webm';
    default:
      return 'bin';
  }
}

function contentTypeForFormat(format: NonNullable<TTSOptions['format']>): string {
  switch (format) {
    case 'mp3':
      return 'audio/mpeg';
    case 'opus':
      return 'audio/opus';
    case 'aac':
      return 'audio/aac';
    case 'flac':
      return 'audio/flac';
    case 'wav':
      return 'audio/wav';
    case 'pcm':
      return 'audio/pcm';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
