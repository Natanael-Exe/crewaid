import type { ModelMessage } from '@tanstack/ai';
import { describe, expect, it } from 'vitest';
import { ASK_USER_ACK } from '@crewaid/shared';
import { agentInstructions } from '../src/agent/agent-instructions.js';
import { askUserTools } from '../src/agent/ask-user-tool.js';
import { endedOnQuestion } from '../src/agent/execution/question-stop.js';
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

describe('endedOnQuestion', () => {
  const call = (id: string, name: string) => ({
    id,
    type: 'function' as const,
    function: { name, arguments: '{}' },
  });
  const step = (...toolCalls: ReturnType<typeof call>[]): ModelMessage => ({
    role: 'assistant',
    content: '',
    toolCalls,
  });
  const result = (toolCallId: string, content: string): ModelMessage => ({
    role: 'tool',
    toolCallId,
    content,
  });
  const asked = [step(call('a', 'ask_user')), result('a', ASK_USER_ACK)];

  it('sees a question that was shown', () => {
    expect(endedOnQuestion(asked)).toBe(true);
  });

  it('sees it beside other work in the same step', () => {
    expect(
      endedOnQuestion([
        step(call('w', 'fs_read'), call('a', 'ask_user')),
        result('w', 'contents'),
        result('a', ASK_USER_ACK),
      ]),
    ).toBe(true);
  });

  it('lets the bot carry on from a question that was refused', () => {
    expect(
      endedOnQuestion([step(call('a', 'ask_user')), result('a', 'INVALID_ARGUMENTS: questions')]),
    ).toBe(false);
  });

  it('waits for a question that has no result yet', () => {
    expect(endedOnQuestion([step(call('a', 'ask_user'))])).toBe(false);
  });

  it('does not take another tool that returns the same words for a question', () => {
    expect(endedOnQuestion([step(call('w', 'fs_read')), result('w', ASK_USER_ACK)])).toBe(false);
  });

  it('is over once the person answered or the bot worked on', () => {
    expect(endedOnQuestion([...asked, { role: 'user', content: 'Draft 2' }])).toBe(false);
    expect(endedOnQuestion([...asked, step(call('w', 'fs_read')), result('w', 'ok')])).toBe(false);
  });
});
