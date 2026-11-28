import { AgentSession, type AgentMode, type AgentSessionOptions } from '@fishaudio/agent-client';
import type { CallLine } from '@crewaid/shared';
import { t } from '../i18n/i18n';
import type { CallConnection, CallDeps } from './callSession';

/**
 * How long the agent must have been listening before a held work status goes
 * out. Fish has no contextual update: a status is a typed, text-only user
 * message, and one sent while the agent is speaking cuts the voice off
 * mid-sentence (D-243 spike). Audio playout lags the `listening` mode change,
 * so the line waits a little past it.
 */
export const STATUS_SETTLE_MS = 1_200;

/** Typed turns echo back as user transcripts under this segment prefix. */
const TYPED_SEGMENT = 'typed_';

/** The part of a Fish session the line uses. */
export type FishSession = Pick<
  AgentSession,
  'sessionId' | 'mode' | 'sendUserMessage' | 'sendUserActivity' | 'setMicMuted' | 'end'
>;

/** `AgentSession.start`, or a test's fake of it. */
export type FishStart = (options: AgentSessionOptions) => Promise<FishSession>;

type FishLineOptions = Parameters<CallDeps['connect']>[0] & {
  readonly line: Extract<CallLine, { provider: 'fish' }>;
};

/** The Fish Audio call line over a given `start`, so tests can pass a fake session. */
export function connectFishWith(
  start: FishStart,
): (options: FishLineOptions) => Promise<CallConnection> {
  return async ({ line, askBot, events, inputDeviceId }) => {
    let session: FishSession | null = null;
    let mode: AgentMode | null = null;
    let listeningSince = Date.now();
    /** Only the latest status matters: an older one is stale by the time it could go. */
    let pendingStatus: string | null = null;
    let statusTimer: ReturnType<typeof setTimeout> | null = null;
    /** The last message sent was a status, so the agent's reply is its text-only "ok". */
    let afterStatus = false;
    let ended = false;

    const clearStatusTimer = (): void => {
      if (statusTimer !== null) clearTimeout(statusTimer);
      statusTimer = null;
    };

    /** (Re)arms the hold for the pending status, counting from when listening began. */
    const armStatus = (): void => {
      clearStatusTimer();
      if (pendingStatus === null || session === null || ended || mode !== 'listening') return;
      const wait = Math.max(0, STATUS_SETTLE_MS - (Date.now() - listeningSince));
      statusTimer = setTimeout(sendStatus, wait);
    };

    const sendStatus = (): void => {
      statusTimer = null;
      if (pendingStatus === null || session === null || ended || mode !== 'listening') return;
      const text = pendingStatus;
      pendingStatus = null;
      afterStatus = true;
      session.sendUserMessage(text, { audio: false });
    };

    /** Something just happened on the line: a held status waits a full pause again. */
    const restartHold = (): void => {
      listeningSince = Date.now();
      armStatus();
    };

    const close = (): void => {
      ended = true;
      pendingStatus = null;
      clearStatusTimer();
    };

    const live = await start({
      sessionToken: line.session,
      ...(inputDeviceId !== undefined && { audio: { inputDeviceId } }),
      clientTools: {
        ask_bot: (parameters) => {
          const request = typeof parameters.request === 'string' ? parameters.request : '';
          return request === '' ? 'Nothing was asked.' : askBot(request);
        },
      },
      callbacks: {
        onConnect: ({ sessionId }) => events.connected(sessionId),
        onDisconnect: () => {
          close();
          events.disconnected();
        },
        onModeChange: (next) => {
          const was = mode;
          mode = next;
          if (next === 'listening' && was !== 'listening') restartHold();
          else if (next !== 'listening') clearStatusTimer();
          events.mode(next === 'speaking');
        },
        onUserTranscript: ({ segmentId, final }) => {
          // A typed message echoes as a transcript; it is not the person speaking.
          if (segmentId.startsWith(TYPED_SEGMENT)) return;
          restartHold();
          if (!final) return;
          afterStatus = false;
          events.userLine();
        },
        onAgentResponse: ({ text }) => {
          if (afterStatus) return;
          events.agentLine(text);
        },
        onError: () => events.failed(t('voice.callSession.connectionProblem')),
      },
    });
    session = live;
    if (mode === null) {
      mode = live.mode;
      listeningSince = Date.now();
    }

    return {
      sendUserMessage: (text) => {
        afterStatus = false;
        live.sendUserMessage(text, { audio: true });
        // The mode change this starts arrives later; a status must not slip in first.
        restartHold();
      },
      sendContextualUpdate: (text) => {
        pendingStatus = text;
        if (statusTimer === null) armStatus();
      },
      sendUserActivity: () => live.sendUserActivity(),
      setMicMuted: (muted) => {
        // Only a microphone that was never captured can refuse, and this line captures on start.
        live.setMicMuted(muted).catch(() => undefined);
      },
      endSession: async () => {
        close();
        await live.end();
      },
    };
  };
}

/** The Fish Audio call line, for the app. */
export const connectFish: (options: FishLineOptions) => Promise<CallConnection> = connectFishWith(
  (options) => AgentSession.start(options),
);
