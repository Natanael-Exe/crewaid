import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Question } from '@crewaid/shared';
import {
  QuestionCard,
  type QuestionActions,
} from '../src/renderer/components/questions/QuestionCard';
import {
  emptyDrafts,
  readyAnswers,
  sendsOnClick,
  toggleOption,
  toggleOther,
  writeOther,
} from '../src/renderer/components/questions/questionDraft';
import { answerRoute } from '../src/renderer/state/answerRoute';

/**
 * A question a bot asks on a card: what the person has chosen so far, when
 * that is an answer, and what the card offers. The markup is static here, so
 * clicking is covered by the desktop end-to-end suite.
 */

const draft: Question = {
  question: 'Which draft goes first?',
  multiple: false,
  options: [
    { label: 'Draft 1', description: 'Opens with a real admission', recommended: true },
    { label: 'Draft 2' },
    { label: 'Draft 3' },
  ],
};
const places: Question = {
  question: 'Where should I post it?',
  multiple: true,
  options: [{ label: 'LinkedIn' }, { label: 'X' }, { label: 'Reddit' }],
};

describe('where an answer goes', () => {
  const idle = {
    awaitingApproval: false,
    sending: false,
    generating: false,
    queued: [],
    text: 'Draft 3',
  };

  it('routes an answer', () => {
    expect(answerRoute(idle)).toBe('send');
    expect(answerRoute({ ...idle, generating: true })).toBe('queue');
    expect(answerRoute({ ...idle, queued: [{ text: 'earlier note' }] })).toBe('queue');
    expect(answerRoute({ ...idle, queued: [{ text: 'Draft 3' }] })).toBe('ignore');
    expect(
      answerRoute({ ...idle, generating: true, queued: [{ text: 'Draft 1', answer: true }] }),
    ).toBe('ignore');
    expect(answerRoute({ ...idle, sending: true })).toBe('ignore');
    expect(answerRoute({ ...idle, awaitingApproval: true, generating: true })).toBe('blocked');
  });
});

describe('what the person has chosen so far', () => {
  it('one click answers only a card with one single-choice question', () => {
    expect(sendsOnClick([draft])).toBe(true);
    expect(sendsOnClick([places])).toBe(false);
    expect(sendsOnClick([draft, draft])).toBe(false);
  });

  it('a single choice replaces the last one, a multiple choice adds and removes', () => {
    const questions = [draft, places];
    let drafts = emptyDrafts(questions);
    drafts = toggleOption(questions, drafts, 0, 0);
    drafts = toggleOption(questions, drafts, 0, 2);
    expect(drafts[0]?.selected).toEqual([2]);
    // Choosing it again keeps it, as a radio does.
    expect(toggleOption(questions, drafts, 0, 2)[0]?.selected).toEqual([2]);

    drafts = toggleOption(questions, drafts, 1, 1);
    drafts = toggleOption(questions, drafts, 1, 0);
    expect(drafts[1]?.selected).toEqual([0, 1]);
    expect(toggleOption(questions, drafts, 1, 1)[1]?.selected).toEqual([0]);
    expect(drafts[0]?.selected).toEqual([2]);
  });

  it('a written answer replaces a single choice and joins a multiple choice', () => {
    const questions = [draft, places];
    let drafts = emptyDrafts(questions);
    drafts = toggleOption(questions, drafts, 0, 0);
    drafts = toggleOther(questions, drafts, 0);
    expect(drafts[0]).toMatchObject({ selected: [], otherOpen: true });
    drafts = writeOther(drafts, 0, 'Neither');
    drafts = toggleOption(questions, drafts, 0, 1);
    expect(drafts[0]).toMatchObject({ selected: [1], otherOpen: false });

    drafts = toggleOption(questions, drafts, 1, 0);
    drafts = writeOther(toggleOther(questions, drafts, 1), 1, ' Mastodon ');
    expect(readyAnswers(drafts)).toEqual([{ selected: [1] }, { selected: [0], other: 'Mastodon' }]);
  });

  it('is an answer only once every question has one', () => {
    const questions = [draft, places];
    let drafts = emptyDrafts(questions);
    expect(readyAnswers(drafts)).toBeNull();
    drafts = toggleOption(questions, drafts, 0, 0);
    expect(readyAnswers(drafts)).toBeNull();
    // An open but blank field is not an answer.
    drafts = writeOther(toggleOther(questions, drafts, 1), 1, '   ');
    expect(readyAnswers(drafts)).toBeNull();
    drafts = writeOther(drafts, 1, 'Mastodon');
    expect(readyAnswers(drafts)).toEqual([{ selected: [0] }, { selected: [], other: 'Mastodon' }]);
  });
});

describe('the question card', () => {
  const actions: QuestionActions = { onAnswer: () => {}, awaitingApproval: false };
  const card = (questions: readonly Question[], over: Partial<QuestionActions> = {}) =>
    renderToStaticMarkup(<QuestionCard questions={questions} actions={{ ...actions, ...over }} />);
  const tag = (html: string, marker: string) =>
    html.match(new RegExp(`<[a-z]+[^>]*${marker}[^>]*>`))?.[0] ?? '';

  it('offers one single-choice question as buttons that answer by themselves', () => {
    const html = card([draft]);
    expect(tag(html, 'data-question-option="0:0"')).toMatch(/^<button/);
    expect(html).toContain('data-question-option="0:2"');
    expect(html).toContain('Which draft goes first?');
    expect(html).toContain('Opens with a real admission');
    expect(html).toContain('Recommended');
    expect(html).toContain('data-question-other="0"');
    expect(html).toContain('data-question-skip');
    expect(html).not.toContain('data-question-send');
    expect(html).not.toContain('Choose any number');
  });

  it('asks for Send when several options or several questions are open', () => {
    const many = card([places]);
    expect(many).toContain('Choose any number');
    expect(many).toContain('type="checkbox"');
    expect(tag(many, 'data-question-send')).toContain('disabled');

    const several = card([draft, places]);
    expect(several).toContain('type="radio"');
    expect(several).toContain('data-question-option="1:2"');
    expect(tag(several, 'data-question-send')).toContain('disabled');
  });

  it('waits while a tool needs approval, and says why', () => {
    const html = card([draft], { awaitingApproval: true });
    expect(html).toContain('Approve or decline the pending action first, then answer here.');
    for (const marker of [
      'data-question-option="0:0"',
      'data-question-skip',
      'data-question-other',
    ])
      expect(tag(html, marker)).toContain('disabled');
    expect(card([draft])).not.toContain('Approve or decline the pending action');
  });

  it('shows what a handoff option will send when a list has room for it', () => {
    const handoff: Question = {
      question: 'Which scope?',
      multiple: false,
      options: [
        { label: 'Option B', replyText: 'Approve Option B: ship ads now.' },
        { label: 'Hold', replyText: 'Hold' },
      ],
      recommendation: 'Option B ships tomorrow.',
      consequence: 'Costs a day.',
    };
    const list = card([handoff, handoff]);
    expect(list).toContain('Approve Option B: ship ads now.');
    expect(list).toContain('Option B ships tomorrow.');
    expect(list).toContain('Costs a day.');
  });

  it('keeps internal paths off its face', () => {
    const html = card([{ ...draft, question: 'Send /home/bot/groups/x/raw-notes.md now?' }]);
    expect(html).not.toContain('/home/bot/groups');
  });

  it('only lists the questions once the person has replied', () => {
    const html = renderToStaticMarkup(
      <QuestionCard questions={[draft, places]} closed="answered" actions={actions} />,
    );
    expect(html).toContain('Answered');
    expect(html).toContain('Which draft goes first?');
    expect(html).toContain('Where should I post it?');
    expect(html).not.toMatch(/<button|<input|data-question-option/);
  });
});
