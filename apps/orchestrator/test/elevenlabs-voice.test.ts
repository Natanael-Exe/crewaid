import { afterEach, describe, expect, it, vi } from 'vitest';
import { elevenLabsVoiceEngine } from '../src/models/voice/elevenlabs-voice.js';

/** What a person said, or a bot is about to say, and the key it is billed to. */
const PRIVATE = 'my card ends in 4242';
const KEY = 'sk_test_not_a_real_key';

describe('a failed ElevenLabs call', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Everything a call writes to the process's own output while it fails. */
  async function outputOf(call: () => Promise<unknown>): Promise<string> {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({ detail: { status: 'invalid', message: PRIVATE } }, { status: 400 }),
        ),
      ),
    );
    const written: unknown[] = [];
    for (const method of ['debug', 'error', 'info', 'log', 'warn'] as const) {
      vi.spyOn(console, method).mockImplementation((...parts) => {
        written.push(...parts);
      });
    }
    await expect(call()).rejects.toThrow();
    return written.map(String).join('\n');
  }

  const engine = elevenLabsVoiceEngine(KEY);

  it.each([
    ['speaking', () => engine.speak(PRIVATE, 'voice')],
    [
      'transcribing',
      () => engine.transcribe({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg' }),
    ],
    ['listing voices', () => engine.listVoices()],
  ])('is not written to the server log by the library when %s', async (_what, call) => {
    expect(await outputOf(call)).toBe('');
  });
});
