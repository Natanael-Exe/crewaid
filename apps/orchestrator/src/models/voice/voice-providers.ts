import { elevenLabsVoiceProvider } from './elevenlabs-voice.js';
import { fishVoiceProvider } from './fish-voice.js';
import type { VoiceProvider, VoiceProviderId } from './voice-provider.js';

export const VOICE_PROVIDERS: Readonly<Record<VoiceProviderId, VoiceProvider>> = {
  elevenlabs: elevenLabsVoiceProvider,
  fish: fishVoiceProvider,
};
