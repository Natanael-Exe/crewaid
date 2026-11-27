import { t } from '../i18n/i18n';
import type { CallDeps } from './callSession';
import { connectElevenLabs } from './elevenLabsLine';

/** Connects the active call vendor's line through its own module. */
export const connectLine: CallDeps['connect'] = async (options) => {
  const { line } = options;
  switch (line.provider) {
    case 'elevenlabs':
      return await connectElevenLabs({ ...options, line });
    case 'fish':
      throw new Error(t('voice.callSession.connectionProblem'));
  }
};
