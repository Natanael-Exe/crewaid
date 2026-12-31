import type { Question, QuestionAnswer } from '@crewaid/shared';

/**
 * What the person has chosen on a question card and not sent yet. Pure, so the
 * rules for when a choice is an answer hold without rendering the card.
 */
export interface QuestionDraft {
  /** Option indexes, ascending. */
  readonly selected: readonly number[];
  readonly otherOpen: boolean;
  /** Kept while "Other" is closed, so opening it again does not lose the words. */
  readonly other: string;
}

export function emptyDrafts(questions: readonly Question[]): readonly QuestionDraft[] {
  return questions.map(() => ({ selected: [], otherOpen: false, other: '' }));
}

/** One question with one answer needs no Send: the click is the answer. */
export function sendsOnClick(questions: readonly Question[]): boolean {
  return questions.length === 1 && questions[0]?.multiple === false;
}

export function toggleOption(
  questions: readonly Question[],
  drafts: readonly QuestionDraft[],
  question: number,
  option: number,
): readonly QuestionDraft[] {
  return change(drafts, question, (draft) => {
    // "Other" is one more answer, so a single choice closes it.
    if (questions[question]?.multiple !== true)
      return { ...draft, selected: [option], otherOpen: false };
    const selected = draft.selected.includes(option)
      ? draft.selected.filter((chosen) => chosen !== option)
      : [...draft.selected, option].sort((a, b) => a - b);
    return { ...draft, selected };
  });
}

export function toggleOther(
  questions: readonly Question[],
  drafts: readonly QuestionDraft[],
  question: number,
): readonly QuestionDraft[] {
  return change(drafts, question, (draft) => ({
    ...draft,
    otherOpen: !draft.otherOpen,
    selected: draft.otherOpen || questions[question]?.multiple === true ? draft.selected : [],
  }));
}

export function writeOther(
  drafts: readonly QuestionDraft[],
  question: number,
  text: string,
): readonly QuestionDraft[] {
  return change(drafts, question, (draft) => ({ ...draft, other: text }));
}

/** The answers, or null until every question has one. */
export function readyAnswers(drafts: readonly QuestionDraft[]): readonly QuestionAnswer[] | null {
  const answers = drafts.map(({ selected, otherOpen, other }): QuestionAnswer => {
    const written = otherOpen ? other.trim() : '';
    return { selected, ...(written === '' ? {} : { other: written }) };
  });
  const complete = answers.every(
    (answer) => answer.selected.length > 0 || answer.other !== undefined,
  );
  return complete ? answers : null;
}

function change(
  drafts: readonly QuestionDraft[],
  question: number,
  next: (draft: QuestionDraft) => QuestionDraft,
): readonly QuestionDraft[] {
  return drafts.map((draft, index) => (index === question ? next(draft) : draft));
}
