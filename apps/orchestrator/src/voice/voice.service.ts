import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  baseMimeType,
  VOICE_MIME_TYPES,
  VOICE_ALLOWANCE_EXHAUSTED_CODE,
  type VoiceNoteResponse,
  type VoiceOption,
  type VoiceTranscriptionResponse,
} from '@crewaid/shared';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { CredentialService } from '../credentials/credential.service.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import {
  HOSTED_VOICE,
  type HostedVoice,
  VoiceAllowanceExhaustedError,
  type VoiceUsage,
} from '../models/voice/hosted-voice.port.js';
import {
  VOICE_ENGINE_FACTORY,
  estimatedSeconds,
  estimatedSpokenSeconds,
  spokenDurationMs,
  type Transcript,
  type VoiceEngine,
  type VoiceEngineFactory,
} from '../models/voice/voice-engine.js';
import { VOICE_PROVIDER, type VoiceProvider } from '../models/voice/voice-provider.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The largest clip either route takes. Five minutes of opus is near 1.2 MB;
 * the slack is for recorders that pick a higher bitrate, and the bound is what
 * keeps a dropped Stop button from becoming an hour of metered transcription.
 */
export const VOICE_MAX_BYTES = 10 * 1024 * 1024;
/** Target maximum characters per streamed TTS sentence chunk (D-250). */
export const DEFAULT_TTS_CHUNK_CHARS = 420;

export type SpokenAudioChunk = {
  readonly index: number;
  readonly total: number;
  readonly text: string;
  readonly audio: Uint8Array;
};

/**
 * Splits spoken prose cleanly on paragraph and sentence boundaries so long
 * replies can synthesize sentence-by-sentence with low time-to-first-audio
 * while keeping short replies as one single TTS call (D-250).
 */
export function splitSpeechSentences(text: string, maxChunkChars = DEFAULT_TTS_CHUNK_CHARS): string[] {
  const normalized = text.trim();
  if (normalized === '') return [];
  const cap = Math.max(40, Math.trunc(maxChunkChars));
  if (normalized.length <= cap) return [normalized];

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part !== '');

  const rawUnits: string[] = [];
  for (const paragraph of paragraphs) {
    const sentences = paragraph.match(/[^.!?…]+(?:[.!?…]+|$)/g) ?? [paragraph];
    for (const sentence of sentences) {
      const trimmed = sentence.trim();
      if (trimmed === '') continue;
      if (trimmed.length <= cap) {
        rawUnits.push(trimmed);
        continue;
      }
      // Split overly long single sentences on word boundaries so no chunk exceeds `cap`.
      let remaining = trimmed;
      while (remaining.length > cap) {
        const window = remaining.slice(0, cap);
        const breakAt = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(' '));
        const cut = breakAt > Math.floor(cap / 3) ? breakAt + 1 : cap;
        rawUnits.push(remaining.slice(0, cut).trim());
        remaining = remaining.slice(cut).trim();
      }
      if (remaining !== '') rawUnits.push(remaining);
    }
  }

  const chunks: string[] = [];
  let current = '';
  for (const unit of rawUnits) {
    if (current === '') {
      current = unit;
    } else if (current.length + 1 + unit.length <= cap) {
      current = `${current} ${unit}`;
    } else {
      chunks.push(current);
      current = unit;
    }
  }
  if (current !== '') chunks.push(current);
  return chunks;
}

type UploadedClip = {
  readonly originalname?: string;
  readonly mimetype?: string;
  readonly buffer?: Buffer;
};

type Access = {
  readonly engine: VoiceEngine;
  /** Runs one provider call, counted against a plan when the key is Crewaid's. */
  meter<T>(
    usage: VoiceUsage,
    estimateSeconds: number,
    run: () => Promise<{ readonly value: T; readonly seconds: number }>,
  ): Promise<T>;
};

/**
 * Listening and speaking for one person.
 *
 * Whose key does the work is decided here and nowhere else: Crewaid's, when
 * this server carries the hosted key (a cloud server, metered against the
 * plan), otherwise the person's own ElevenLabs connection. Nothing a caller
 * sends can choose between them.
 */
@Injectable()
export class VoiceService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CredentialService) private readonly credentials: CredentialService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(VOICE_ENGINE_FACTORY) private readonly engines: VoiceEngineFactory,
    @Inject(VOICE_PROVIDER) private readonly provider: VoiceProvider,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(HOSTED_VOICE) private readonly hosted?: HostedVoice,
  ) {}

  /** Whether this person can dictate, send voice messages and hear replies. */
  async configured(userId: string): Promise<boolean> {
    return this.hosted !== undefined || (await this.ownConnectionId(userId)) !== null;
  }

  /** Dictation: the words, and nothing kept. */
  async transcribe(userId: string, clip: UploadedClip): Promise<VoiceTranscriptionResponse> {
    const audio = admitClip(clip);
    const transcript = await this.listen(userId, audio);
    return { text: transcript.text, languageCode: transcript.languageCode };
  }

  /**
   * A voice message: transcribed first, so a clip nobody could make out
   * leaves nothing behind, then stored unclaimed like any upload.
   */
  async storeNote(userId: string, clip: UploadedClip): Promise<VoiceNoteResponse> {
    const audio = admitClip(clip);
    const transcript = await this.listen(userId, audio);
    if (transcript.text === '') {
      throw new BadRequestException('No speech was heard in that recording');
    }
    const stored = await this.attachments.store(
      { userId },
      {
        originalname: `voice-message.${extensionFor(audio.mimeType)}`,
        mimetype: audio.mimeType,
        size: audio.bytes.length,
        buffer: audio.bytes,
      },
      {
        kind: 'VOICE_NOTE',
        durationMs:
          transcript.durationSeconds === null
            ? null
            : Math.round(transcript.durationSeconds * 1000),
      },
    );
    return {
      attachment: {
        id: stored.id,
        filename: stored.filename,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        storageKey: stored.storageKey,
        kind: stored.kind,
        durationMs: stored.durationMs,
      },
      transcript: transcript.text,
    };
  }

  async voices(userId: string): Promise<VoiceOption[]> {
    const access = await this.access(userId);
    try {
      return await access.engine.listVoices();
    } catch (error) {
      throw this.unreachable('voice.list.failed', error);
    }
  }

  /** One mp3 of `text`, for a spoken reply. Throws as the routes do. */
  async speak(
    userId: string,
    text: string,
    voiceId: string | null,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const access = await this.access(userId);
    return access.meter('speak', estimatedSpokenSeconds(text), async () => {
      let value: Uint8Array;
      try {
        value = await access.engine.speak(text, voiceId ?? this.provider.houseVoiceId, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw this.unreachable('voice.speak.failed', error);
      }
      return { value, seconds: spokenDurationMs(value.length) / 1000 };
    });
  }

  /**
   * Sentence-chunked streaming TTS synthesis (D-250). Short replies take the
   * single-call fast path; multi-sentence replies synthesize chunk-by-chunk,
   * invoking `onChunk` immediately as each chunk completes and returning the
   * concatenated mp3 bytes for durable attachment storage.
   */
  async speakStreamed(
    userId: string,
    text: string,
    voiceId: string | null,
    onChunk?: (chunk: SpokenAudioChunk) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const chunks = splitSpeechSentences(text);
    if (chunks.length <= 1) {
      const audio = await this.speak(userId, chunks[0] ?? text, voiceId, signal);
      if (onChunk !== undefined && chunks[0] !== undefined) {
        await onChunk({ index: 0, total: 1, text: chunks[0], audio });
      }
      return audio;
    }
    const access = await this.access(userId);
    const resolvedVoice = voiceId ?? this.provider.houseVoiceId;
    return access.meter('speak', estimatedSpokenSeconds(text), async () => {
      const parts: Buffer[] = [];
      for (const [index, chunkText] of chunks.entries()) {
        signal?.throwIfAborted();
        let audio: Uint8Array;
        try {
          audio = await access.engine.speak(chunkText, resolvedVoice, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          throw this.unreachable('voice.speak.failed', error);
        }
        parts.push(Buffer.from(audio));
        if (onChunk !== undefined) {
          await onChunk({ index, total: chunks.length, text: chunkText, audio });
        }
      }
      const combined = Buffer.concat(parts);
      return { value: combined, seconds: spokenDurationMs(combined.length) / 1000 };
    });
  }

  private async listen(
    userId: string,
    audio: { readonly bytes: Buffer; readonly mimeType: string },
  ): Promise<Transcript> {
    const access = await this.access(userId);
    return access.meter('listen', estimatedSeconds(audio.bytes.length), async () => {
      let transcript: Transcript;
      try {
        transcript = await access.engine.transcribe(audio);
      } catch (error) {
        throw this.unreachable('voice.transcribe.failed', error);
      }
      return {
        value: transcript,
        seconds: transcript.durationSeconds ?? estimatedSeconds(audio.bytes.length),
      };
    });
  }

  private async access(userId: string): Promise<Access> {
    const hosted = this.hosted;
    if (hosted !== undefined) {
      return {
        engine: this.engines(hosted.apiKey),
        meter: async (usage, estimate, run) => {
          try {
            return await hosted.meter(userId, usage, estimate, run);
          } catch (error) {
            if (error instanceof VoiceAllowanceExhaustedError) {
              throw new HttpException(
                {
                  statusCode: 402,
                  code: VOICE_ALLOWANCE_EXHAUSTED_CODE,
                  usage: error.usage,
                  message:
                    error.usage === 'listen'
                      ? 'This period’s dictation and voice-message minutes are used up. They reset when your plan renews.'
                      : 'This period’s spoken-reply minutes are used up. They reset when your plan renews.',
                },
                HttpStatus.PAYMENT_REQUIRED,
              );
            }
            throw error;
          }
        },
      };
    }
    const connectionId = await this.ownConnectionId(userId);
    const key =
      connectionId === null ? null : await this.credentials.credentialFor(userId, connectionId);
    if (key === null) {
      throw new ConflictException(this.provider.missingKeyMessage);
    }
    return {
      engine: this.engines(key),
      meter: async (_usage, _estimate, run) => (await run()).value,
    };
  }

  private async ownConnectionId(userId: string): Promise<string | null> {
    const row = await this.prisma.providerConnection.findFirst({
      where: { userId, kind: this.provider.connectionKind, state: 'ACTIVE' },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /**
   * The rule for models holds for speech too: a vendor's error text never
   * reaches the person. The log keeps the class, never the message, because
   * a provider error can echo the request.
   */
  private unreachable(event: string, error: unknown): BadGatewayException {
    this.logger.warn(event, { errorName: error instanceof Error ? error.name : typeof error });
    return new BadGatewayException('The speech service could not be reached. Try again.');
  }
}

function admitClip(clip: UploadedClip): { bytes: Buffer; mimeType: string } {
  if (clip.buffer === undefined || clip.buffer.length === 0) {
    throw new BadRequestException('Empty recording');
  }
  if (clip.buffer.length > VOICE_MAX_BYTES) {
    throw new PayloadTooLargeException(`Recording exceeds ${VOICE_MAX_BYTES} bytes`);
  }
  const mimeType = baseMimeType(clip.mimetype);
  if (!VOICE_MIME_TYPES.includes(mimeType)) {
    throw new BadRequestException(`Unsupported recording type: ${mimeType}`);
  }
  return { bytes: clip.buffer, mimeType };
}

function extensionFor(mimeType: string): string {
  switch (mimeType) {
    case 'audio/ogg':
      return 'ogg';
    case 'audio/mp4':
      return 'm4a';
    case 'audio/mpeg':
      return 'mp3';
    case 'audio/wav':
      return 'wav';
    default:
      return 'webm';
  }
}
