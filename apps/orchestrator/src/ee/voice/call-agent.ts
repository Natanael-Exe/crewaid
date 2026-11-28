import type { CallLine } from '@crewaid/shared';
import type { VoiceProviderId } from '../../models/voice/voice-provider.js';

/** Inputs the call service supplies when minting a live call line. */
export type CallLineInput = {
  readonly prompt: string;
  readonly firstMessage: string;
  /** A saved voice for this bot, or null to use the call agent’s default. */
  readonly voiceId: string | null;
  readonly language?: string;
  readonly maxDurationSeconds: number;
  readonly userId: string;
};

/** A minted call line and the vendor conversation id that settles it. */
export type StartedLine = {
  readonly conversationId: string;
  readonly line: CallLine;
};

/** Vendor-neutral hosted call agent for starting, counting, and ending calls. */
export interface CallAgent {
  readonly provider: VoiceProviderId;
  /** How long a minted line can wait to be used. */
  readonly lineTtlMs: number;
  startLine(input: CallLineInput, signal?: AbortSignal): Promise<StartedLine>;
  /**
   * How long a conversation lasted by the vendor's own count, or null while it
   * has not finished. Throws `CallAgentError` when the vendor cannot answer.
   */
  conversationSeconds(conversationId: string, signal?: AbortSignal): Promise<number | null>;
  end(conversationId: string, signal?: AbortSignal): Promise<void>;
}

/** Vendor-neutral failure classification; never carries vendor response bodies. */
export class CallAgentError extends Error {
  constructor(readonly kind: 'unreachable' | 'refused' | 'not_found' | 'malformed') {
    super(`Call agent request failed: ${kind}`);
    this.name = 'CallAgentError';
  }
}

export type CallAgentFactory = (
  apiKey: string,
  agentId: string,
  fetchFn?: typeof fetch,
) => CallAgent;

export type CallAgentFactories = Readonly<Partial<Record<VoiceProviderId, CallAgentFactory>>>;

export const CALL_AGENT_FACTORIES = Symbol('CALL_AGENT_FACTORIES');
