import { describe, expect, it } from 'vitest';
import { readVoiceConfig } from '../src/voice/voice.config.js';

describe('voice config', () => {
  it('defaults both switches to elevenlabs', () => {
    expect(readVoiceConfig({})).toEqual({ speech: 'elevenlabs', calls: 'elevenlabs' });
    expect(readVoiceConfig({ CREWAID_SPEECH_PROVIDER: '', CREWAID_CALL_PROVIDER: '   ' })).toEqual({
      speech: 'elevenlabs',
      calls: 'elevenlabs',
    });
  });

  it('reads each switch on its own', () => {
    expect(readVoiceConfig({ CREWAID_SPEECH_PROVIDER: ' Fish ' })).toEqual({
      speech: 'fish',
      calls: 'elevenlabs',
    });
    expect(readVoiceConfig({ CREWAID_CALL_PROVIDER: 'FISH' })).toEqual({
      speech: 'elevenlabs',
      calls: 'fish',
    });
  });

  it('refuses an unknown provider, naming the allowed values', () => {
    expect(() => readVoiceConfig({ CREWAID_CALL_PROVIDER: 'deepgram' })).toThrow(
      /CREWAID_CALL_PROVIDER must be one of elevenlabs, fish \(got "deepgram"\)/,
    );
    expect(() => readVoiceConfig({ CREWAID_SPEECH_PROVIDER: 'x' })).toThrow(
      /CREWAID_SPEECH_PROVIDER must be one of elevenlabs, fish \(got "x"\)/,
    );
  });
});
