import { HttpException } from '@nestjs/common';
import { NativeToolInputs } from '@crewaid/shared';
import type { SendVoiceNoteInput, SentVoiceNote } from '../voice/spoken-reply.service.js';
import { tool } from './tool-contract.js';
import {
  OBSERVING_BUILTIN,
  type RegisteredTool,
  type ToolBehavior,
  type ToolContext,
} from './tool-registry.js';

/** Shared model-facing description used by both `voiceTools` and `ToolsController`. */
export const VOICE_NOTE_TOOL_DESCRIPTION =
  'Synthesize spoken prose in your configured voice and send it as a playable voice note directly in this chat. ' +
  'Use when the user sends a voice message or asks for a voice note, audio reply, or spoken summary. ' +
  'Write naturally for the ear — plain spoken prose without markdown, code blocks, or raw URLs — and do not write out the spoken script as chat text first.';

/**
 * Built-in chat presentation tool: speaking to the user in this thread has no
 * external side effect, and vault secrets must never be sent to an external TTS provider.
 */
export const VOICE_NOTE_BEHAVIOR: ToolBehavior = {
  ...OBSERVING_BUILTIN,
  forbidSecretResolution: true,
};

export interface VoiceNoteSender {
  configured(userId: string): Promise<boolean>;
  sendVoiceNote(input: SendVoiceNoteInput): Promise<SentVoiceNote>;
}

export interface VoiceToolsDeps {
  readonly voiceNotes: VoiceNoteSender;
}

const FAILURE_FALLBACK_GUIDANCE =
  'Tell the user you could not generate the voice note (including this reason) and ask whether they want you to reply with the text instead — do not send the full spoken text unless they ask.';

/**
 * Per-turn built-in voice-note tool (`send_voice_note`).
 * Offered conditionally when the account has a configured speech provider
 * (Fish Audio or ElevenLabs, hosted or BYOK).
 */
export function voiceTools(deps: VoiceToolsDeps): RegisteredTool[] {
  return [
    {
      name: 'send_voice_note',
      behavior: VOICE_NOTE_BEHAVIOR,
      build: (context: ToolContext) =>
        tool({
          description: VOICE_NOTE_TOOL_DESCRIPTION,
          inputSchema: NativeToolInputs.send_voice_note,
          execute: async (input, options) => {
            try {
              const sent = await deps.voiceNotes.sendVoiceNote({
                userId: context.userId,
                botId: context.botId,
                messageId: await context.attachmentHost(options.toolCallId),
                toolCallId: context.announceToolCallId ?? options.toolCallId,
                text: input.text,
                signal: options.abortSignal,
              });
              const seconds = Math.max(1, Math.round(sent.durationMs / 1000));
              return (
                `Voice note sent (${seconds}s, attachmentId=${sent.attachmentId}). ` +
                'The playable voice note is already in chat; do not repeat it in text. Only add a brief text message if there is visual detail (such as a link, path, or code snippet) that could not be spoken.'
              );
            } catch (error) {
              return formatVoiceToolError(error);
            }
          },
        }),
    },
  ];
}

function formatVoiceToolError(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const message =
      typeof response === 'string'
        ? response
        : typeof response === 'object' &&
            response !== null &&
            'message' in response &&
            typeof (response as { message?: unknown }).message === 'string'
          ? (response as { message: string }).message
          : error.message;
    const reason = message.trim() || 'The speech service could not be reached.';
    return `send_voice_note failed: ${reason} ${FAILURE_FALLBACK_GUIDANCE}`;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return `send_voice_note failed: Voice synthesis was cancelled. ${FAILURE_FALLBACK_GUIDANCE}`;
  }
  return `send_voice_note failed: Could not synthesize or attach the voice note. ${FAILURE_FALLBACK_GUIDANCE}`;
}
