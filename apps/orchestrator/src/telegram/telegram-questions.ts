import { answerText, SKIP_REPLY, type Question } from '@crewaid/shared';
import type { TelegramButton } from './telegram.protocol.js';

/**
 * A bot's question as Telegram buttons, and what a tap on one means.
 *
 * Nothing is stored between taps. Each button names the question by its
 * message's sequence, and each option of a multiple choice carries the whole
 * selection that tapping it leads to, so a redraw is all a toggle needs and a
 * restart loses nothing.
 */

export type QuestionTap =
  | { readonly kind: 'answer'; readonly sequence: number; readonly option: number }
  | { readonly kind: 'toggle'; readonly sequence: number; readonly mask: number }
  | { readonly kind: 'send'; readonly sequence: number; readonly mask: number }
  | { readonly kind: 'skip'; readonly sequence: number };

/** `ask_user` allows this many options and a handoff fewer. */
const MAX_OPTIONS = 6;
/** The column is a 32-bit integer; a larger number would fail the query. */
const MAX_SEQUENCE = 2_147_483_647;
const MAX_LABEL = 60;

/**
 * Buttons for a message with one question. Several questions have no buttons:
 * their answers belong in one message, so the person types it.
 */
export function questionButtons(
  sequence: number,
  questions: readonly Question[],
  mask = 0,
): TelegramButton[][] | undefined {
  const [question] = questions;
  if (question === undefined || questions.length > 1) return undefined;
  const options = question.options.map(({ label }, option): TelegramButton[] => {
    // Cut by character: half an emoji would make Telegram refuse the message.
    const text = Array.from(label).slice(0, MAX_LABEL).join('');
    if (!question.multiple) return [{ text, callback_data: `qo:${sequence}:${option}` }];
    const bit = 1 << option;
    return [
      {
        text: (mask & bit) === 0 ? text : `✓ ${text}`,
        callback_data: `qt:${sequence}:${mask ^ bit}`,
      },
    ];
  });
  const skip = { text: 'Skip', callback_data: `qk:${sequence}` };
  const send = { text: 'Send', callback_data: `qs:${sequence}:${mask}` };
  return [...options, question.multiple && mask !== 0 ? [send, skip] : [skip]];
}

/** Redrawn buttons for a multiple-choice toggle, or undefined when the mask does not fit. */
export function toggledButtons(
  sequence: number,
  questions: readonly Question[],
  mask: number,
): TelegramButton[][] | undefined {
  const [question] = questions;
  if (
    question === undefined ||
    questions.length > 1 ||
    !question.multiple ||
    mask < 0 ||
    mask >= 1 << question.options.length
  ) {
    return undefined;
  }
  return questionButtons(sequence, questions, mask);
}

/** Null for anything these buttons do not carry. */
export function parseQuestionTap(data: string): QuestionTap | null {
  const match = /^q([otsk]):(\d{1,10})(?::(\d{1,2}))?$/.exec(data);
  if (match === null) return null;
  const sequence = Number(match[2]);
  if (sequence > MAX_SEQUENCE) return null;
  if (match[1] === 'k') return match[3] === undefined ? { kind: 'skip', sequence } : null;
  if (match[3] === undefined) return null;
  const value = Number(match[3]);
  if (match[1] === 'o') {
    return value < MAX_OPTIONS ? { kind: 'answer', sequence, option: value } : null;
  }
  if (value >= 1 << MAX_OPTIONS) return null;
  if (match[1] === 't') return { kind: 'toggle', sequence, mask: value };
  return value === 0 ? null : { kind: 'send', sequence, mask: value };
}

/** The message a tap sends, or null when the question has no such choice. */
export function tapText(
  tap: Exclude<QuestionTap, { readonly kind: 'toggle' }>,
  questions: readonly Question[],
): string | null {
  const [question] = questions;
  if (question === undefined || questions.length > 1) return null;
  if (tap.kind === 'skip') return SKIP_REPLY;
  if (tap.kind === 'answer' && question.multiple) return null;
  if (tap.kind === 'send' && !question.multiple) return null;
  const count = question.options.length;
  if (tap.kind === 'answer' ? tap.option >= count : tap.mask >= 1 << count) return null;
  const selected =
    tap.kind === 'answer'
      ? [tap.option]
      : question.options.flatMap((_, option) => ((tap.mask & (1 << option)) === 0 ? [] : [option]));
  return answerText(questions, [{ selected }]);
}
