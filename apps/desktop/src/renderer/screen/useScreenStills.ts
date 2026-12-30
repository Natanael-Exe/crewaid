import { useEffect, useState } from 'react';
import type { BotWithSandbox } from '@crewaid/shared';

/**
 * The last picture seen of each running computer, by bot, as an image URL.
 *
 * One display streams at a time, so going back to a bot connects its display
 * again; until that paints, the card shows what the display last did. Held in
 * memory only, since a desktop shows whatever its bot is signed in to, and
 * dropped once the computer stops: the next one to start is another desktop.
 */
export type ScreenStills = Map<string, string>;

export function useScreenStills(bots: readonly BotWithSandbox[]): ScreenStills {
  const [stills] = useState<ScreenStills>(() => new Map());
  useEffect(() => {
    const running = new Set(
      bots.filter((bot) => bot.sandbox?.state === 'RUNNING').map((bot) => bot.id),
    );
    for (const botId of stills.keys()) if (!running.has(botId)) stills.delete(botId);
  }, [bots, stills]);
  return stills;
}
