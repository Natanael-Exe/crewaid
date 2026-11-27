import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallLine } from '@crewaid/shared';
import type { CallEvents } from '../src/renderer/voice/callSession';
import { STATUS_SETTLE_MS, connectFishWith, type FishStart } from '../src/renderer/voice/fishLine';
import { t } from '../src/renderer/i18n/i18n';

type FishOptions = Parameters<FishStart>[0];
type Mode = 'listening' | 'thinking' | 'speaking';

const LINE: Extract<CallLine, { provider: 'fish' }> = {
  provider: 'fish',
  session: {
    session_id: 'sess_fish_1',
    livekit_url: 'wss://agents.fish.audio',
    token: 'livekit-token',
    expires_at: '2026-11-27T16:00:00Z',
    max_duration_seconds: 1800,
    transport: 'livekit',
  },
};

/** A fake Fish session whose callbacks the test fires by hand. */
function fishHarness(initialMode: Mode = 'listening') {
  const sent: Array<{ text: string; audio: boolean | undefined }> = [];
  const lines: string[] = [];
  const calls: string[] = [];
  let options: FishOptions | null = null;
  const session = {
    sessionId: LINE.session.session_id,
    mode: initialMode as Mode,
    sendUserMessage: vi.fn((text: string, opts?: { audio?: boolean }) => {
      sent.push({ text, audio: opts?.audio });
    }),
    sendUserActivity: vi.fn(),
    setMicMuted: vi.fn(async (_muted: boolean) => undefined),
    end: vi.fn(async () => undefined),
  };
  const start = vi.fn(async (given: FishOptions) => {
    options = given;
    given.callbacks?.onConnect?.({ sessionId: session.sessionId });
    return session;
  });
  const events: CallEvents = {
    connected: (id) => calls.push(`connected:${id}`),
    disconnected: () => calls.push('disconnected'),
    agentLine: (text) => lines.push(text),
    userLine: () => calls.push('userLine'),
    userSpeech: () => calls.push('userSpeech'),
    mode: (speaking) => calls.push(`mode:${String(speaking)}`),
    failed: (message) => calls.push(`failed:${message}`),
  };
  const opened = (inputDeviceId?: string) =>
    connectFishWith(start)({
      line: LINE,
      askBot: (request) => `asked:${request}`,
      events,
      ...(inputDeviceId !== undefined && { inputDeviceId }),
    });
  const callbacks = () => {
    if (options === null) throw new Error('not started');
    return options.callbacks ?? {};
  };
  const mode = (next: Mode) => {
    session.mode = next;
    callbacks().onModeChange?.(next);
  };
  return {
    sent,
    lines,
    calls,
    session,
    start,
    opened,
    callbacks,
    mode,
    options: () => options,
  };
}

describe('fishLine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads answers aloud and status updates as text only', async () => {
    const fish = fishHarness('listening');
    const line = await fish.opened();
    vi.advanceTimersByTime(STATUS_SETTLE_MS);
    line.sendUserMessage('Read this answer to the user as Quill: done.');
    expect(fish.sent).toEqual([
      { text: 'Read this answer to the user as Quill: done.', audio: true },
    ]);
    line.sendContextualUpdate('Work status: working on "x".');
    vi.advanceTimersByTime(STATUS_SETTLE_MS);
    expect(fish.sent.at(-1)).toEqual({ text: 'Work status: working on "x".', audio: false });
    line.sendUserActivity();
    expect(fish.session.sendUserActivity).toHaveBeenCalledOnce();
    line.setMicMuted(true);
    expect(fish.session.setMicMuted).toHaveBeenCalledWith(true);
    await line.endSession();
    expect(fish.session.end).toHaveBeenCalledOnce();
  });

  it('holds a status update while the agent speaks and sends only the latest once it has listened for STATUS_SETTLE_MS', async () => {
    const fish = fishHarness('speaking');
    const line = await fish.opened();
    line.sendContextualUpdate('Work status: a');
    line.sendContextualUpdate('Work status: b');
    vi.advanceTimersByTime(STATUS_SETTLE_MS * 5);
    expect(fish.sent).toEqual([]);
    fish.mode('listening');
    vi.advanceTimersByTime(STATUS_SETTLE_MS - 1);
    expect(fish.sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fish.sent).toEqual([{ text: 'Work status: b', audio: false }]);
    vi.advanceTimersByTime(STATUS_SETTLE_MS * 5);
    expect(fish.sent).toHaveLength(1);
  });

  it('restarts the wait when the agent starts thinking again', async () => {
    const fish = fishHarness('speaking');
    const line = await fish.opened();
    line.sendContextualUpdate('Work status: a');
    fish.mode('listening');
    vi.advanceTimersByTime(STATUS_SETTLE_MS - 200);
    fish.mode('thinking');
    vi.advanceTimersByTime(STATUS_SETTLE_MS);
    expect(fish.sent).toEqual([]);
    fish.mode('listening');
    vi.advanceTimersByTime(STATUS_SETTLE_MS - 1);
    expect(fish.sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fish.sent).toEqual([{ text: 'Work status: a', audio: false }]);
  });

  it('restarts the wait when the person speaks, but not for a typed echo', async () => {
    const fish = fishHarness('listening');
    const line = await fish.opened();
    vi.advanceTimersByTime(STATUS_SETTLE_MS);
    line.sendContextualUpdate('Work status: a');
    // Long enough listening already: the status goes at once.
    vi.advanceTimersByTime(0);
    expect(fish.sent).toEqual([{ text: 'Work status: a', audio: false }]);

    line.sendContextualUpdate('Work status: b');
    fish
      .callbacks()
      .onUserTranscript?.({ segmentId: 'typed_1', text: 'Work status: a', final: true });
    expect(fish.calls).not.toContain('userLine');
    vi.advanceTimersByTime(0);
    expect(fish.sent.at(-1)).toEqual({ text: 'Work status: b', audio: false });

    line.sendContextualUpdate('Work status: c');
    fish.callbacks().onUserTranscript?.({ segmentId: 'seg_1', text: 'hang on', final: false });
    vi.advanceTimersByTime(STATUS_SETTLE_MS - 1);
    expect(fish.sent).toHaveLength(2);
    fish.callbacks().onUserTranscript?.({ segmentId: 'seg_1', text: 'hang on a sec', final: true });
    expect(fish.calls).toContain('userLine');
    vi.advanceTimersByTime(STATUS_SETTLE_MS - 1);
    expect(fish.sent).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fish.sent.at(-1)).toEqual({ text: 'Work status: c', audio: false });
  });

  it('does not caption the reply to a status update', async () => {
    const fish = fishHarness('listening');
    const line = await fish.opened();
    const respond = (text: string) =>
      fish.callbacks().onAgentResponse?.({ segmentId: `agent_${text}`, text });
    respond('Hi, Quill here.');
    vi.advanceTimersByTime(STATUS_SETTLE_MS);
    line.sendContextualUpdate('Work status: working on "x".');
    vi.advanceTimersByTime(0);
    respond('ok');
    line.sendUserMessage('Read this answer to the user as Quill: done.');
    respond('Done.');
    expect(fish.lines).toEqual(['Hi, Quill here.', 'Done.']);
  });

  it('relays ask_bot and returns its acknowledgement', async () => {
    const fish = fishHarness();
    await fish.opened();
    const askBot = fish.options()?.clientTools?.ask_bot;
    if (askBot === undefined) throw new Error('ask_bot is not registered');
    const context = { callId: 'c1', toolName: 'ask_bot' };
    expect(await askBot({ request: 'Fix the build' }, context)).toBe('asked:Fix the build');
    expect(await askBot({}, context)).toBe('Nothing was asked.');
    expect(await askBot({ request: 42 }, context)).toBe('Nothing was asked.');
  });

  it('reports the session id when it connects', async () => {
    const fish = fishHarness();
    await fish.opened();
    expect(fish.options()?.sessionToken).toEqual(LINE.session);
    expect(fish.calls).toEqual(['connected:sess_fish_1']);
    fish.mode('speaking');
    fish.mode('listening');
    fish
      .callbacks()
      .onError?.(Object.assign(new Error('boom'), { code: 'connection_failed' }) as never);
    fish.callbacks().onDisconnect?.({ reason: 'user_hangup' });
    expect(fish.calls).toEqual([
      'connected:sess_fish_1',
      'mode:true',
      'mode:false',
      `failed:${t('voice.callSession.connectionProblem')}`,
      'disconnected',
    ]);
    expect(fish.calls).not.toContain('userSpeech');
  });

  it('opens the chosen microphone', async () => {
    const chosen = fishHarness();
    await chosen.opened('mic-2');
    expect(chosen.options()?.audio).toEqual({ inputDeviceId: 'mic-2' });
    const system = fishHarness();
    await system.opened();
    expect(system.options()).not.toHaveProperty('audio');
  });
});
