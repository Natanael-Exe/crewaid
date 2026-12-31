import { describe, expect, it } from 'vitest';
import {
  answerText,
  ASK_USER_ACK,
  askUserQuestions,
  AskUserInputSchema,
  formatQuestions,
  handoffQuestions,
  type Question,
} from './questions.js';
import { toolResultFailed } from './run-display.js';
import { VisualHandoffBlockSchema } from './visuals.js';

const drafts: Question = {
  question: 'Which draft goes first?',
  multiple: false,
  options: [
    { label: 'Draft 1', recommended: true, description: 'Opens with a real admission' },
    { label: 'Draft 3' },
  ],
};
const places: Question = {
  question: 'Where should I post it?',
  multiple: true,
  options: [{ label: 'LinkedIn' }, { label: 'X' }, { label: 'Reddit' }],
};

function input(overrides: { question?: string; options?: unknown[] } = {}): unknown {
  return {
    questions: [
      { question: 'Which draft?', options: [{ label: 'A' }, { label: 'B' }], ...overrides },
    ],
  };
}

describe('the answer to a question card', () => {
  it('answers one question with the label alone', () => {
    expect(answerText([drafts], [{ selected: [1] }])).toBe('Draft 3');
  });

  it('lists several choices in the order of the options, not of the clicks', () => {
    expect(answerText([places], [{ selected: [1, 0] }])).toBe('LinkedIn, X');
  });

  it('answers several questions on one line each', () => {
    expect(answerText([places, drafts], [{ selected: [0, 1] }, { selected: [1] }])).toBe(
      'Where should I post it? LinkedIn, X\nWhich draft goes first? Draft 3',
    );
  });

  it('puts a written answer after the chosen ones', () => {
    expect(answerText([drafts], [{ selected: [], other: ' Neither ' }])).toBe('Neither');
    expect(answerText([places], [{ selected: [0], other: 'Threads' }])).toBe('LinkedIn, Threads');
  });

  it('ignores a blank written answer', () => {
    expect(answerText([places], [{ selected: [0], other: '  ' }])).toBe('LinkedIn');
  });

  it('sends a handoff option as its reply text', () => {
    const ship: Question = {
      question: 'Ship?',
      multiple: false,
      options: [{ label: 'Yes', replyText: 'Ship it today.' }],
    };
    expect(answerText([ship], [{ selected: [0] }])).toBe('Ship it today.');
  });
});

describe('what a bot may ask', () => {
  it('reads a call as questions, single choice unless it says otherwise', () => {
    expect(askUserQuestions(input())).toEqual([
      { question: 'Which draft?', multiple: false, options: [{ label: 'A' }, { label: 'B' }] },
    ]);
  });

  it('refuses two options the answer could not tell apart', () => {
    const twice = input({ options: [{ label: 'Draft' }, { label: ' draft ' }] });
    expect(AskUserInputSchema.safeParse(twice).success).toBe(false);
    expect(askUserQuestions(twice)).toBeNull();
  });

  it.each([
    ['no questions', { questions: [] }],
    ['five questions', { questions: Array.from({ length: 5 }, () => drafts) }],
    ['one option', input({ options: [{ label: 'A' }] })],
    [
      'seven options',
      input({ options: Array.from({ length: 7 }, (_, at) => ({ label: `Option ${String(at)}` })) }),
    ],
    ['a blank question', input({ question: '  ' })],
    ['a question over 300 characters', input({ question: 'q'.repeat(301) })],
    [
      'a label over 100 characters',
      input({ options: [{ label: 'l'.repeat(101) }, { label: 'B' }] }),
    ],
    [
      'a description over 200 characters',
      input({ options: [{ label: 'A', description: 'd'.repeat(201) }, { label: 'B' }] }),
    ],
  ])('refuses %s', (_name, value) => {
    expect(AskUserInputSchema.safeParse(value).success).toBe(false);
  });

  it('accepts the largest allowed card', () => {
    const question = {
      question: 'q'.repeat(300),
      multiple: true,
      options: Array.from({ length: 6 }, (_, at) => ({
        label: `${String(at)}${'l'.repeat(99)}`,
        description: 'd'.repeat(200),
      })),
    };
    expect(
      AskUserInputSchema.safeParse({ questions: Array.from({ length: 4 }, () => question) })
        .success,
    ).toBe(true);
  });

  it('acknowledges a shown question with text no reader takes for a failure', () => {
    expect(toolResultFailed('ask_user', ASK_USER_ACK)).toBe(false);
  });

  it.each([
    'RUN_CANCELLED: the run was stopped and this call was not repeated.',
    'RUN_FAILED: the resumed run ended before this call completed.',
    'RUN_LIMIT_REACHED: this call did not run because the turn reached its step or time limit.',
    '',
  ])('takes any other result for a question nobody saw: %s', (result) => {
    expect(toolResultFailed('ask_user', result)).toBe(true);
  });
});

describe('a handoff asks the same way', () => {
  it('reads its decisions as single-choice questions', () => {
    const block = VisualHandoffBlockSchema.parse({
      kind: 'handoff',
      outcome: 'Packet ready.',
      waitingOnYou: [
        {
          id: 'd1',
          question: 'Confirm route',
          recommendation: 'Route B',
          consequence: 'Saves a week.',
          options: [{ label: 'Route B', replyText: 'Go with Route B.' }],
        },
      ],
    });
    expect(handoffQuestions(block)).toEqual([
      {
        question: 'Confirm route',
        multiple: false,
        recommendation: 'Route B',
        consequence: 'Saves a week.',
        options: [{ label: 'Route B', replyText: 'Go with Route B.' }],
      },
    ]);
  });

  it('reads a handoff as the model wrote it, with null for what it left out', () => {
    const decision = {
      id: 'route',
      question: 'Confirm route',
      recommendation: null,
      consequence: null,
      options: [{ label: 'Route B', replyText: 'Go with Route B.' }],
    };
    expect(handoffQuestions({ waitingOnYou: [decision] })).toEqual([
      { question: 'Confirm route', multiple: false, options: decision.options },
    ]);
    expect(handoffQuestions({ waitingOnYou: null })).toEqual([]);
    expect(handoffQuestions({})).toEqual([]);
  });
});

describe('questions as plain text', () => {
  it('lists the options under the question', () => {
    expect(formatQuestions([drafts])).toBe(
      'Which draft goes first?\n• Draft 1 (recommended) — Opens with a real admission\n• Draft 3',
    );
  });

  it('says when several options can be chosen, and separates questions', () => {
    expect(formatQuestions([places, drafts])).toBe(
      'Where should I post it? (choose any number)\n• LinkedIn\n• X\n• Reddit\n\n' +
        'Which draft goes first?\n• Draft 1 (recommended) — Opens with a real admission\n• Draft 3',
    );
  });
});
