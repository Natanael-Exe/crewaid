import { generateSpeech, generateTranscription, listVoices, type CatalogVoice } from '@tanstack/ai';
import { VoiceOptionSchema, type VoiceOption } from '@crewaid/shared';
import { FishRequestError, createFishSpeech, createFishTranscription } from './fish-adapters.js';
import type { Transcript, VoiceEngine } from './voice-engine.js';
import type { VoiceProvider } from './voice-provider.js';
import { voiceThreadId } from './voice-thread.js';

export const FISH_TRANSCRIPTION_MODEL = 'transcribe-1-pro';
export const FISH_SPEECH_MODEL = 's2.1-pro';
/** Public Fish library voice for spoken replies when the bot has no voice selected. */
export const FISH_HOUSE_VOICE_ID = 'd715d57b81834881836be42b905978fc';

/** Long enough for a five-minute clip to upload and transcribe. */
const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** A reply capped near 2,500 characters synthesizes in a few seconds. */
const SPEAK_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = 15_000;

/**
 * Fish Audio speech engine, built per key and routed through TanStack AI's
 * transcription and TTS activities.
 */
export function fishVoiceEngine(apiKey: string, fetchFn?: typeof fetch): VoiceEngine {
  const transcriber = createFishTranscription(FISH_TRANSCRIPTION_MODEL, apiKey, fetchFn);
  const speaker = createFishSpeech(FISH_SPEECH_MODEL, apiKey, fetchFn, {
    houseVoiceId: FISH_HOUSE_VOICE_ID,
  });

  return {
    async transcribe(audio, signal): Promise<Transcript> {
      try {
        const result = await generateTranscription({
          adapter: transcriber,
          threadId: voiceThreadId('transcribe'),
          // The default library error logger prints unredacted errors to stderr.
          debug: false,
          // Copied into a plain ArrayBuffer: a Blob part may not be a shared one.
          audio: new Blob([new Uint8Array(audio.bytes)], { type: audio.mimeType }),
          timeout: TRANSCRIBE_TIMEOUT_MS,
          ...(signal === undefined ? {} : { abortSignal: signal }),
        });
        return {
          text: result.text.trim(),
          languageCode: result.language ?? null,
          durationSeconds: result.duration ?? null,
        };
      } catch (error) {
        if (error instanceof FishRequestError && error.kind === 'too_short') {
          return { text: '', languageCode: null, durationSeconds: 0 };
        }
        throw error;
      }
    },

    async speak(text, voiceId, signal): Promise<Uint8Array> {
      const result = await generateSpeech({
        adapter: speaker,
        threadId: voiceThreadId('speak'),
        debug: false,
        text,
        voice: voiceId,
        format: 'mp3',
        timeout: SPEAK_TIMEOUT_MS,
        ...(signal === undefined ? {} : { abortSignal: signal }),
      });
      return Buffer.from(result.audio, 'base64');
    },

    async listVoices(signal) {
      // This activity takes no `timeout`, so the bound rides on the signal.
      const bound = AbortSignal.timeout(LIST_TIMEOUT_MS);
      const result = await listVoices({
        adapter: speaker,
        abortSignal: signal === undefined ? bound : AbortSignal.any([signal, bound]),
      });
      return toVoiceOptions(result.voices);
    },
  };
}

export const fishVoiceProvider: VoiceProvider = {
  id: 'fish',
  connectionKind: 'FISH',
  missingKeyMessage: 'Voice needs a Fish Audio key: add one under Settings → Models',
  houseVoiceId: FISH_HOUSE_VOICE_ID,
  engine: fishVoiceEngine,
};

function toVoiceOptions(voices: readonly CatalogVoice[]): VoiceOption[] {
  return voices.map((voice) => {
    // A missing or unusable preview must not remove an otherwise usable voice.
    const preview = VoiceOptionSchema.shape.previewUrl.safeParse(voice.previewUrl);
    return {
      id: voice.voiceId,
      name: voice.name ?? voice.voiceId,
      ...(preview.success && preview.data !== undefined ? { previewUrl: preview.data } : {}),
    };
  });
}
