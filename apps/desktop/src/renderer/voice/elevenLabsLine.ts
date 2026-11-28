import { Conversation, type Language } from '@elevenlabs/client';
import type { CallLine } from '@crewaid/shared';
import { t } from '../i18n/i18n';
import type { CallConnection, CallDeps } from './callSession';

/**
 * Every agent language the server sends for a call in the person's language,
 * typed against the SDK's own list so a code it would refuse does
 * not compile. English is absent: the agent's default needs no override.
 */
const CALL_LANGUAGES: readonly Language[] = [
  'af',
  'ar',
  'bn',
  'cs',
  'da',
  'de',
  'el',
  'es',
  'fi',
  'fr',
  'ha',
  'he',
  'hi',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'mr',
  'nl',
  'no',
  'pl',
  'pt-br',
  'ru',
  'sv',
  'sw',
  'ta',
  'te',
  'th',
  'tr',
  'uk',
  'ur',
  'vi',
  'zh',
];

/** The ElevenLabs call line, for the app. Tests pass their own `connect`. */
export const connectElevenLabs: (
  options: Parameters<CallDeps['connect']>[0] & {
    readonly line: Extract<CallLine, { provider: 'elevenlabs' }>;
  },
) => Promise<CallConnection> = async ({ line, askBot, events, inputDeviceId }) => {
  const { signedUrl, overrides } = line;
  const language = CALL_LANGUAGES.find((code) => code === overrides.language);
  const conversation = await Conversation.startSession({
    signedUrl,
    connectionType: 'websocket',
    ...(inputDeviceId !== undefined && { inputDeviceId }),
    overrides: {
      agent: {
        prompt: { prompt: overrides.prompt },
        firstMessage: overrides.firstMessage,
        ...(language !== undefined && { language }),
      },
      tts: { voiceId: overrides.voiceId },
    },
    clientTools: {
      ask_bot: (parameters: unknown) => {
        const request =
          typeof parameters === 'object' && parameters !== null && 'request' in parameters
            ? String(parameters.request)
            : '';
        return request === '' ? 'Nothing was asked.' : askBot(request);
      },
    },
    onConnect: ({ conversationId }) => events.connected(conversationId),
    onDisconnect: () => events.disconnected(),
    onMessage: ({ message, role }) => {
      if (role === 'agent') events.agentLine(message);
      else if (role === 'user') events.userLine();
    },
    onModeChange: ({ mode }) => events.mode(mode === 'speaking'),
    onVadScore: ({ vadScore }) => events.userSpeech(vadScore > 0.5),
    onError: () => events.failed(t('voice.callSession.connectionProblem')),
  });
  return {
    sendUserMessage: (text) => conversation.sendUserMessage(text),
    sendContextualUpdate: (text) => conversation.sendContextualUpdate(text),
    sendUserActivity: () => conversation.sendUserActivity(),
    setMicMuted: (muted) => conversation.setMicMuted(muted),
    endSession: () => conversation.endSession(),
  };
};
