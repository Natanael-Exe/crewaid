import { describe, expect, it } from 'vitest';
import { ASK_USER_ACK } from '@crewaid/shared';
import { agentInstructions } from '../src/agent/agent-instructions.js';
import { askUserTools } from '../src/agent/ask-user-tool.js';
import { toolInputJsonSchema } from '../src/agent/tool-contract.js';
import { ToolRegistry, type ToolContext } from '../src/agent/tool-registry.js';
import { EAGER_CORE_TOOLS } from '../src/agent/turn-assembly.js';
import { vocabularyFor } from '../src/agent/tool-vocabulary.js';

const context = { userId: 'user_1', botId: 'bot_1' } as unknown as ToolContext;
const question = {
  question: 'Which draft goes first?',
  options: [{ label: 'Draft 1' }, { label: 'Draft 2' }],
};

function askUser() {
  const registry = new ToolRegistry();
  for (const entry of askUserTools()) registry.register(entry);
  const definition = registry.resolveFor(context).toolSet['ask_user'];
  if (definition?.execute === undefined) throw new Error('ask_user is not registered');
  return definition;
}

describe('ask_user', () => {
  it('acknowledges a question it showed', async () => {
    await expect(
      askUser().execute?.({ questions: [question] }, { toolCallId: 'ask-1', messages: [] }),
    ).resolves.toBe(ASK_USER_ACK);
  });

  it('is sent to the model on the first call of a turn', () => {
    expect(EAGER_CORE_TOOLS.has('ask_user')).toBe(true);
  });

  it('gives the model a schema with the limits it is held to', () => {
    const schema = toolInputJsonSchema(askUser().inputSchema as never);
    expect(schema['properties']).toMatchObject({
      questions: { minItems: 1, maxItems: 4 },
    });
  });

  it('is named for a person as a question, not as a tool', () => {
    expect(vocabularyFor('ask_user', '')).toEqual({
      alias: 'ask',
      label: 'Ask you a question',
      summary: 'Shows a question in chat that you answer by choosing an option.',
    });
  });

  it('is only explained to a bot that has it', () => {
    const having = agentInstructions({ availableTools: new Set(['ask_user']) });
    expect(having).toContain('call ask_user instead of writing the choices as prose');
    expect(having).toContain('In a routine, go with your best guess');
    expect(agentInstructions({ availableTools: new Set(['update_plan']) })).not.toContain('ask_user');
  });
});
