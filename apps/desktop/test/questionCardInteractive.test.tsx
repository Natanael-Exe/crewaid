// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_REPLY, type Question } from '@crewaid/shared';
import { QuestionCard } from '../src/renderer/components/questions/QuestionCard';
import { WorkReceipt } from '../src/renderer/components/transcript/WorkReceipt';
// Registers the renderer of tool parts, as the app's entry does.
import '../src/renderer/components/tools/ToolCallPart';

/** What a click, a key and a typed answer send from a question card. */

const draft: Question = {
  question: 'Which draft goes first?',
  multiple: false,
  options: [{ label: 'Draft 1' }, { label: 'Draft 2', replyText: 'Go with the second draft.' }],
};
const places: Question = {
  question: 'Where should I post it?',
  multiple: true,
  options: [{ label: 'LinkedIn' }, { label: 'X' }, { label: 'Reddit' }],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

async function show(questions: readonly Question[], awaitingApproval = false) {
  const onAnswer = vi.fn();
  await act(async () => {
    root.render(
      <QuestionCard
        questions={questions}
        answered={false}
        actions={{ onAnswer, awaitingApproval }}
      />,
    );
  });
  return onAnswer;
}

function find<T extends HTMLElement>(selector: string): T {
  const element = container.querySelector<T>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
}

async function click(selector: string) {
  await act(async () => {
    find(selector).click();
  });
}

/** Radios and checkboxes are chosen through their real input. */
const choose = (option: string) => click(`[data-question-option="${option}"] input`);

async function type(selector: string, text: string) {
  const input = find<HTMLInputElement>(selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

describe('answering a question card', () => {
  it('one click answers a single question, with the words the option sends', async () => {
    const onAnswer = await show([draft]);
    await click('[data-question-option="0:1"]');
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Go with the second draft.');
  });

  it('several choices are sent together, and nothing before Send', async () => {
    const onAnswer = await show([places]);
    await choose('0:1');
    await choose('0:0');
    expect(onAnswer).not.toHaveBeenCalled();
    await click('[data-question-send]');
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('LinkedIn, X');
  });

  it('several questions are answered in one message, each on its line', async () => {
    const onAnswer = await show([draft, places]);
    await choose('0:0');
    expect(find<HTMLButtonElement>('[data-question-send]').disabled).toBe(true);
    await choose('1:2');
    await click('[data-question-send]');
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
      'Which draft goes first? Draft 1\nWhere should I post it? Reddit',
    );
  });

  it('a written answer is sent with Enter, but not while an input method composes', async () => {
    const onAnswer = await show([draft]);
    await click('[data-question-other="0"]');
    const input = await type('[data-question-other-input="0"]', 'Neither, start over');
    const enter = (isComposing: boolean) =>
      act(async () => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing }),
        );
      });
    await enter(true);
    expect(onAnswer).not.toHaveBeenCalled();
    await enter(false);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Neither, start over');
  });

  it('a blank written answer is not sent', async () => {
    const onAnswer = await show([draft]);
    await click('[data-question-other="0"]');
    const input = await type('[data-question-other-input="0"]', '   ');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await click('[data-question-send]');
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('Skip leaves the decision to the bot', async () => {
    const onAnswer = await show([draft, places]);
    await click('[data-question-skip]');
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(SKIP_REPLY);
  });

  it('sends nothing while a tool waits for approval', async () => {
    const onAnswer = await show([draft], true);
    await click('[data-question-option="0:0"]');
    await click('[data-question-skip]');
    expect(onAnswer).not.toHaveBeenCalled();
  });
});

describe('a question inside an opened work receipt', () => {
  it('is one line of the work, not a second card to answer', async () => {
    await act(async () => {
      root.render(
        <WorkReceipt
          part={{
            type: 'work-receipt',
            triggerId: 'trig-1',
            runIds: ['run-1'],
            startedAt: 1_700_000_000_000,
            workingMs: 12_000,
            steps: 1,
            failed: 0,
            live: false,
            stepMessageIds: ['a1'],
            stepRows: [
              {
                id: 'a1',
                author: 'BOT',
                createdAt: 0,
                timeLabel: '',
                parts: [
                  {
                    type: 'tool-call',
                    toolName: 'ask_user',
                    toolCallId: 'c1',
                    input: {
                      questions: [
                        { question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] },
                      ],
                    },
                    output: 'Question shown. The answer arrives as the next message.',
                    status: 'ok',
                  },
                ],
              },
            ],
          }}
          context={{
            showWork: true,
            handoffActions: { questions: { onAnswer: () => {}, awaitingApproval: false } },
          }}
        />,
      );
    });
    expect(container.textContent).toContain('Asked you a question');
    expect(container.querySelector('[data-question-card]')).toBeNull();
  });
});
