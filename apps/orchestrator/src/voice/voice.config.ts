import type { VoiceProviderId } from '../models/voice/voice-provider.js';

/** Which vendor serves speech (dictation, voice notes, spoken replies) and calls. */
export type VoiceConfig = {
  readonly speech: VoiceProviderId;
  readonly calls: VoiceProviderId;
};

export const VOICE_CONFIG = Symbol('VOICE_CONFIG');

const ALLOWED_PROVIDERS: readonly VoiceProviderId[] = ['elevenlabs', 'fish'];

function readSwitch(
  env: Readonly<Record<string, string | undefined>>,
  name: 'CREWAID_SPEECH_PROVIDER' | 'CREWAID_CALL_PROVIDER',
): VoiceProviderId {
  const value = (env[name] ?? '').trim().toLowerCase();
  if (value === '') return 'elevenlabs';
  if (value === 'elevenlabs' || value === 'fish') return value;
  throw new Error(
    `${name} must be one of ${ALLOWED_PROVIDERS.join(', ')} (got ${JSON.stringify(value)})`,
  );
}

/**
 * Read the speech and call provider switches, defaulting both to ElevenLabs.
 *
 * Unknown values fail boot rather than silently falling back to the default
 * vendor when an operator meant to switch providers.
 */
export function readVoiceConfig(env: Readonly<Record<string, string | undefined>>): VoiceConfig {
  return {
    speech: readSwitch(env, 'CREWAID_SPEECH_PROVIDER'),
    calls: readSwitch(env, 'CREWAID_CALL_PROVIDER'),
  };
}

let processConfig: { readonly value: VoiceConfig } | undefined;

/**
 * This process's voice provider switches, read from its environment once.
 */
export function processVoiceConfig(): VoiceConfig {
  processConfig ??= { value: readVoiceConfig(process.env) };
  return processConfig.value;
}
