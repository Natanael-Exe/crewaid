import { EventType } from '@tanstack/ai';

import {
  withChatStream,
  type AdapterChunk,
  type ChatStreamOptions,
} from '../../src/agent/execution/model-call-retry.js';
import type { EvalModelSpec } from './model-env.js';

/**
 * Keeps the raw text of a model's last reply.
 *
 * The services under test repair or discard what they cannot use: an unreadable
 * proactive reply becomes "silent", and a malformed memory operation is dropped.
 * Scoring only what they return would credit a model for its broken answers.
 */
export class ReplyCapture {
  private text = '';
  private finished = false;

  /** The same model, with each reply it streams recorded here. */
  watch(spec: EvalModelSpec): EvalModelSpec {
    const record = (chunk: AdapterChunk) => {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) this.text += chunk.delta;
      else if (chunk.type === EventType.RUN_FINISHED) this.finished = true;
    };
    const reset = () => this.reset();
    const { adapter } = spec;
    async function* chatStream(options: ChatStreamOptions): AsyncIterable<AdapterChunk> {
      reset();
      for await (const chunk of adapter.chatStream(options)) {
        record(chunk);
        yield chunk;
      }
    }
    return { ...spec, adapter: withChatStream(adapter, chatStream) };
  }

  reset(): void {
    this.text = '';
    this.finished = false;
  }

  /** The last reply in full, or null when no call has finished since the reset. */
  reply(): string | null {
    return this.finished ? this.text : null;
  }

  /**
   * The raw reply to one service call. A service that throws after the reply
   * finished is refusing the model's answer, which is for the scorer to judge.
   * With no finished reply the call itself failed, and that error stands.
   */
  async replyTo(call: () => Promise<unknown>): Promise<string> {
    this.reset();
    try {
      await call();
    } catch (error) {
      if (this.reply() === null) throw error;
    }
    const reply = this.reply();
    if (reply === null) throw new Error('The model call finished without a reply.');
    return reply;
  }
}
