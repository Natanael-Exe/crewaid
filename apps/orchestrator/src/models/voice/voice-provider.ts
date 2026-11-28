import type { VoiceEngineFactory } from './voice-engine.js';

export type VoiceProviderId = 'elevenlabs' | 'fish';
export type SpeechConnectionKind = 'ELEVENLABS' | 'FISH';

export const VOICE_KIND: Readonly<Record<VoiceProviderId, SpeechConnectionKind>> = {
  elevenlabs: 'ELEVENLABS',
  fish: 'FISH',
};

/**
 * Everything the server needs to know about its configured speech vendor.
 *
 * Keeps provider names, connection kinds, 409 guidance and house voices out of
 * the routes and services that drive dictation, voice notes and spoken replies.
 */
export interface VoiceProvider {
  readonly id: VoiceProviderId;
  readonly connectionKind: SpeechConnectionKind;
  /** The 409 text when the person has no key for this provider. */
  readonly missingKeyMessage: string;
  readonly houseVoiceId: string;
  readonly engine: VoiceEngineFactory;
}

export const VOICE_PROVIDER = Symbol('VOICE_PROVIDER');
