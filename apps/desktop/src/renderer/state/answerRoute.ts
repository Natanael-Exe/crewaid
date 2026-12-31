/**
 * What a chosen answer does.
 *
 * - `send`: it goes out as the person's message now.
 * - `queue`: the bot is working or has messages waiting, so it waits its turn.
 * - `ignore`: the same click again, before the first one closed the card.
 * - `blocked`: a tool waits for approval, and any message sent then declines
 *   that tool. A click on another card must not decide that.
 */
export type AnswerRoute = 'send' | 'queue' | 'ignore' | 'blocked';

export function answerRoute(state: {
  readonly awaitingApproval: boolean;
  readonly sending: boolean;
  readonly generating: boolean;
  /** The texts already waiting to be sent to this bot. */
  readonly queued: readonly string[];
  readonly text: string;
}): AnswerRoute {
  if (state.awaitingApproval) return 'blocked';
  if (state.sending || state.queued.includes(state.text)) return 'ignore';
  return state.generating || state.queued.length > 0 ? 'queue' : 'send';
}
