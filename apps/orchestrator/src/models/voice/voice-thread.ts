import { randomUUID } from 'node:crypto';

/**
 * The thread id TanStack AI requires on a speech or transcription call.
 *
 * A voice call has no conversation of its own: the engine is handed bytes or
 * text and nothing about the chat they belong to, and nothing is stored under
 * the id. Each call is therefore its own thread, named for what it does.
 */
export function voiceThreadId(activity: 'transcribe' | 'speak'): string {
  return `voice-${activity}:${randomUUID()}`;
}
