import { describe, expect, it } from 'vitest';
import { SKIP_REPLY, type Question } from '@crewaid/shared';
import {
  parseQuestionTap,
  questionButtons,
  tapText,
  toggledButtons,
} from '../src/telegram/telegram-questions.js';

const one: Question = {
  question: 'Which draft goes first?',
  multiple: false,
  options: [{ label: 'Draft 1' }, { label: 'Draft 2', replyText: 'Go with the second draft.' }],
};
const many: Question = {
  question: 'Where should I post it?',
  multiple: true,
  options: [{ label: 'LinkedIn' }, { label: 'X' }, { label: 'Reddit' }],
};
const texts = (question: Question, mask?: number) =>
  questionButtons(41, [question], mask)?.map((row) => row.map((button) => button.text));
const taps = (question: Question, mask?: number) =>
  questionButtons(41, [question], mask)
    ?.flat()
    .map((button) => parseQuestionTap(button.callback_data));

describe('question buttons', () => {
  it('gives a single choice one row per option, then Skip', () => {
    expect(texts(one)).toEqual([['Draft 1'], ['Draft 2'], ['Skip']]);
    expect(taps(one)).toEqual([
      { kind: 'answer', sequence: 41, option: 0 },
      { kind: 'answer', sequence: 41, option: 1 },
      { kind: 'skip', sequence: 41 },
    ]);
  });

  it('marks what is chosen of a multiple choice, and offers Send only then', () => {
    expect(texts(many)).toEqual([['LinkedIn'], ['X'], ['Reddit'], ['Skip']]);
    expect(texts(many, 0b101)).toEqual([['✓ LinkedIn'], ['X'], ['✓ Reddit'], ['Send', 'Skip']]);
  });

  it('puts on each toggle the choice that tapping it leads to', () => {
    expect(taps(many, 0b101)).toEqual([
      { kind: 'toggle', sequence: 41, mask: 0b100 },
      { kind: 'toggle', sequence: 41, mask: 0b111 },
      { kind: 'toggle', sequence: 41, mask: 0b001 },
      { kind: 'send', sequence: 41, mask: 0b101 },
      { kind: 'skip', sequence: 41 },
    ]);
  });

  it('leaves none and several questions to a typed answer', () => {
    expect(questionButtons(41, [])).toBeUndefined();
    expect(questionButtons(41, [one, many])).toBeUndefined();
  });

  it('fits Telegram: 64 bytes of data, and a label cut between characters', () => {
    const label = `${'x'.repeat(59)}😀 and the rest`;
    const buttons = questionButtons(2_147_483_647, [
      { ...many, options: Array.from({ length: 6 }, () => ({ label })) },
    ])!.flat();
    for (const button of buttons)
      expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
    expect(buttons[0]!.text).toBe(`${'x'.repeat(59)}😀`);
  });

  it('reads nothing from data it did not write', () => {
    for (const data of [
      '',
      'qo:41',
      'qo:41:-1',
      'qo:-41:1',
      'qo:41:6',
      'qo:41:1:2',
      'qt:41:64',
      'qs:41:0',
      'qk:41:1',
      'qk:2147483648',
      'qx:41:1',
      ' qk:41',
      'b:41',
    ])
      expect(parseQuestionTap(data), data).toBeNull();
  });
});

describe('what a tap sends', () => {
  it('is the words of the choice, as the card in the app sends them', () => {
    expect(tapText({ kind: 'answer', sequence: 41, option: 1 }, [one])).toBe(
      'Go with the second draft.',
    );
    expect(tapText({ kind: 'send', sequence: 41, mask: 0b011 }, [many])).toBe('LinkedIn, X');
    expect(tapText({ kind: 'skip', sequence: 41 }, [many])).toBe(SKIP_REPLY);
  });

  it('is nothing for a choice the question does not have', () => {
    expect(tapText({ kind: 'answer', sequence: 41, option: 2 }, [one])).toBeNull();
    expect(tapText({ kind: 'answer', sequence: 41, option: 0 }, [many])).toBeNull();
    expect(tapText({ kind: 'send', sequence: 41, mask: 0b01 }, [one])).toBeNull();
    expect(tapText({ kind: 'send', sequence: 41, mask: 0b1001 }, [many])).toBeNull();
    expect(tapText({ kind: 'skip', sequence: 41 }, [])).toBeNull();
    expect(tapText({ kind: 'answer', sequence: 41, option: 0 }, [one, many])).toBeNull();
  });

  it('validates toggle masks against multiple-choice options', () => {
    expect(toggledButtons(41, [many], 0b101)).toBeDefined();
    expect(toggledButtons(41, [many], 0b1000)).toBeUndefined();
    expect(toggledButtons(41, [many], -1)).toBeUndefined();
    expect(toggledButtons(41, [one], 0b01)).toBeUndefined();
    expect(toggledButtons(41, [many, one], 0b01)).toBeUndefined();
  });
});
