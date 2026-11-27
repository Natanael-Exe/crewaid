import type { CallDeps } from './callSession';
import { connectElevenLabs } from './elevenLabsLine';
import { connectFish } from './fishLine';

/** Connects the active call vendor's line through its own module. */
export const connectLine: CallDeps['connect'] = async (options) => {
  const { line } = options;
  switch (line.provider) {
    case 'elevenlabs':
      return await connectElevenLabs({ ...options, line });
    case 'fish':
      return await connectFish({ ...options, line });
  }
};
