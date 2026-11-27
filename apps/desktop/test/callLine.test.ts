import { describe, expect, it, vi } from 'vitest';
import type { CallLine } from '@crewaid/shared';
import type { CallDeps, CallEvents } from '../src/renderer/voice/callSession';

const connection = {
  sendUserMessage: vi.fn(),
  sendContextualUpdate: vi.fn(),
  sendUserActivity: vi.fn(),
  setMicMuted: vi.fn(),
  endSession: vi.fn(async () => undefined),
};

vi.mock('../src/renderer/voice/elevenLabsLine', () => ({
  connectElevenLabs: vi.fn(async () => connection),
}));
vi.mock('../src/renderer/voice/fishLine', () => ({
  connectFish: vi.fn(async () => connection),
}));

const { connectLine } = await import('../src/renderer/voice/callLine');
const { connectElevenLabs } = await import('../src/renderer/voice/elevenLabsLine');
const { connectFish } = await import('../src/renderer/voice/fishLine');

const events: CallEvents = {
  connected: () => undefined,
  disconnected: () => undefined,
  agentLine: () => undefined,
  userLine: () => undefined,
  userSpeech: () => undefined,
  mode: () => undefined,
  failed: () => undefined,
};

const askBot = (): string => 'Sent.';

function options(line: CallLine): Parameters<CallDeps['connect']>[0] {
  return { line, askBot, events, inputDeviceId: 'mic-1' };
}

describe('connectLine', () => {
  it('connects an ElevenLabs line through elevenLabsLine', async () => {
    const line: CallLine = {
      provider: 'elevenlabs',
      signedUrl: 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=a',
      overrides: { prompt: 'p', firstMessage: 'Hi', voiceId: 'v', maxDurationSeconds: 600 },
    };
    expect(await connectLine(options(line))).toBe(connection);
    expect(connectElevenLabs).toHaveBeenCalledWith(options(line));
    expect(connectFish).not.toHaveBeenCalled();
  });

  it('connects a Fish line through fishLine', async () => {
    vi.mocked(connectElevenLabs).mockClear();
    const line: CallLine = {
      provider: 'fish',
      session: {
        session_id: 'sess_1',
        livekit_url: 'wss://agents.fish.audio',
        token: 'tok',
        expires_at: '2026-11-27T16:00:00Z',
        max_duration_seconds: 1800,
        transport: 'livekit',
      },
    };
    expect(await connectLine(options(line))).toBe(connection);
    expect(connectFish).toHaveBeenCalledWith(options(line));
    expect(connectElevenLabs).not.toHaveBeenCalled();
  });
});
