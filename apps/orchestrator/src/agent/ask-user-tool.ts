import { ASK_USER_ACK, NativeToolInputs } from '@crewaid/shared';
import { tool } from './tool-contract.js';
import { OBSERVING_BUILTIN, type RegisteredTool } from './tool-registry.js';

export function askUserTools(): RegisteredTool[] {
  return [
    {
      name: 'ask_user',
      // Classified with the reads, like `present_visual`: showing a question
      // changes nothing, and an approval prompt in front of it would make the
      // person answer twice.
      behavior: OBSERVING_BUILTIN,
      build: () =>
        tool({
          description:
            'Ask the person 1–4 questions they answer by choosing options on a card. Use it when ' +
            'you need a decision that is theirs to make, or when a wrong guess is costly to undo. ' +
            'It ends your turn, and the answer arrives as their next message, so finish other ' +
            'work first. The card already offers "Other" and "Skip"; do not list them. An answer ' +
            'never approves a tool.',
          inputSchema: NativeToolInputs.ask_user,
          execute: () => ASK_USER_ACK,
        }),
    },
  ];
}
