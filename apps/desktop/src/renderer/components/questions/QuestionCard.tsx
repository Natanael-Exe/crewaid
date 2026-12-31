import { useId, useState, type ReactNode } from 'react';
import { Button, Checkbox, Input, Radio, RadioGroup, Tooltip } from '@heroui/react';
import { IconCheck, IconMessageQuestion } from '@tabler/icons-react';
import { answerText, SKIP_REPLY, type Question, type QuestionOption } from '@crewaid/shared';
import { useT } from '../../i18n/i18n';
import { shouldSubmitOnEnter } from '../composer/autoGrow';
import { formatPreviewInternalPaths } from '../markdown/internalPaths';
import {
  emptyDrafts,
  readyAnswers,
  sendsOnClick,
  toggleOption,
  toggleOther,
  writeOther,
  type QuestionDraft,
} from './questionDraft';

export interface QuestionActions {
  /** Sends the text as the person's message. */
  readonly onAnswer: (text: string) => void;
  /** A tool waits for approval, and a message sent now would decline it. */
  readonly awaitingApproval: boolean;
}

/** Why a card takes no more answers: the person replied, or a new topic left it behind. */
export type QuestionsClosed = 'answered' | 'topic';

/** What an option sends, when its label does not already say so. */
function sentText(option: QuestionOption): string | undefined {
  return option.replyText === undefined || option.replyText === option.label
    ? undefined
    : option.replyText;
}

/**
 * The questions a bot put to the person, answered by choosing.
 *
 * One component for the `ask_user` card, a handoff's "Waiting on you" section
 * and its copy in the right rail, so the same question looks and answers the
 * same wherever it is met.
 */
export function QuestionCard({
  questions,
  closed,
  actions,
}: {
  readonly questions: readonly Question[];
  /** Absent while the questions still wait. */
  readonly closed?: QuestionsClosed | undefined;
  readonly actions?: QuestionActions | undefined;
}): ReactNode {
  const t = useT();
  const id = useId();
  const [drafts, setDrafts] = useState(() => emptyDrafts(questions));
  const pathLabel = t('tools.path');
  const clean = (value: string) => formatPreviewInternalPaths(value, pathLabel);

  if (closed !== undefined) {
    return (
      <div data-questions-closed={closed} className="flex flex-col gap-1.5 text-muted">
        <h4 className="m-0 text-micro font-semibold uppercase tracking-[0.04em]">
          {t('visuals.handoff.decisionsHistory')} ·{' '}
          {t(
            closed === 'answered'
              ? 'visuals.handoff.decisionsAnswered'
              : 'visuals.handoff.decisionsClosed',
          )}
        </h4>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption">
          {questions.map((question, index) => (
            <li key={index}>{clean(question.question)}</li>
          ))}
        </ul>
      </div>
    );
  }

  const direct = sendsOnClick(questions);
  const locked = actions === undefined || actions.awaitingApproval;
  const answers = readyAnswers(drafts);
  const send = () => {
    if (!locked && answers !== null) actions.onAnswer(answerText(questions, answers));
  };
  // Options that send on click leave nothing for a footer but Skip, which then
  // sits beside Other instead of taking a row of its own.
  const hasFooter = !direct || drafts[0]?.otherOpen === true;
  const skip = (
    <Button
      size="sm"
      variant="ghost"
      data-question-skip
      isDisabled={locked}
      onPress={() => actions?.onAnswer(SKIP_REPLY)}
      className="ms-auto h-7 rounded-full px-3 text-caption text-muted hover:text-foreground"
    >
      {t('visuals.question.skip')}
    </Button>
  );

  return (
    <div
      data-question-card
      className="flex flex-col gap-3 rounded-xl border border-needs-you/25 bg-needs-you/5 px-3.5 py-3"
    >
      <h4 className="m-0 flex items-center gap-1.5 text-micro font-semibold uppercase tracking-[0.04em] text-needs-you">
        <IconMessageQuestion aria-hidden className="size-3.5" stroke={1.9} />
        <span>{t('visuals.handoff.waitingOnYou')}</span>
      </h4>
      {questions.map((question, index) => {
        const draft = drafts[index] ?? { selected: [], otherOpen: false, other: '' };
        const labelId = `${id}-${index}`;
        return (
          <div key={index} data-question={index} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <p id={labelId} className="m-0 text-footnote font-semibold text-foreground">
                {clean(question.question)}
              </p>
              {question.multiple ? (
                <span className="text-micro text-muted">{t('visuals.question.chooseAny')}</span>
              ) : null}
            </div>
            <QuestionContext question={question} clean={clean} />
            {direct ? (
              <OptionButtons
                question={question}
                index={index}
                labelId={labelId}
                locked={locked}
                clean={clean}
                onChoose={(option) => {
                  actions?.onAnswer(answerText(questions, [{ selected: [option] }]));
                }}
              />
            ) : (
              <OptionList
                question={question}
                index={index}
                labelId={labelId}
                draft={draft}
                locked={locked}
                clean={clean}
                onChoose={(option) => {
                  setDrafts((current) => toggleOption(questions, current, index, option));
                }}
              />
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                data-question-other={index}
                aria-expanded={draft.otherOpen}
                isDisabled={locked}
                onPress={() => {
                  setDrafts((current) => toggleOther(questions, current, index));
                }}
                className="-ms-2 h-7 rounded-full px-2 text-caption text-muted hover:text-foreground"
              >
                {t('visuals.question.other')}
              </Button>
              {draft.otherOpen ? (
                <Input
                  autoFocus
                  variant="secondary"
                  data-question-other-input={index}
                  aria-label={t('visuals.question.otherLabel')}
                  aria-describedby={labelId}
                  placeholder={t('visuals.question.otherLabel')}
                  value={draft.other}
                  disabled={locked}
                  onChange={(event) => {
                    const text = event.target.value;
                    setDrafts((current) => writeOther(current, index, text));
                  }}
                  onKeyDown={(event) => {
                    if (
                      !shouldSubmitOnEnter({
                        key: event.key,
                        shiftKey: event.shiftKey,
                        isComposing: event.nativeEvent.isComposing,
                        keyCode: event.keyCode,
                      })
                    )
                      return;
                    event.preventDefault();
                    send();
                  }}
                  className="min-w-40 flex-1 text-footnote"
                />
              ) : null}
              {hasFooter ? null : skip}
            </div>
          </div>
        );
      })}
      {actions?.awaitingApproval === true ? (
        <p data-question-blocked role="status" className="m-0 text-caption text-muted">
          {t('visuals.question.settleApproval')}
        </p>
      ) : null}
      {hasFooter ? (
        <div className="flex items-center gap-2">
          {skip}
          <Button
            size="sm"
            variant="primary"
            data-question-send
            isDisabled={locked || answers === null}
            onPress={send}
            className="h-7 rounded-full px-3 text-caption font-medium"
          >
            {t('visuals.question.send')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** What a handoff says beside its question: the bot's advice and what is at stake. */
function QuestionContext({
  question,
  clean,
}: {
  readonly question: Question;
  readonly clean: (value: string) => string;
}): ReactNode {
  const t = useT();
  return (
    <>
      {question.recommendation === undefined ? null : (
        <p className="m-0 flex items-start gap-1.5 text-caption text-foreground">
          <IconCheck aria-hidden className="mt-0.5 size-3.5 shrink-0 text-needs-you" stroke={2} />
          <span>
            <strong className="font-medium">{t('visuals.handoff.recommendation')}:</strong>{' '}
            {clean(question.recommendation)}
          </span>
        </p>
      )}
      {question.consequence === undefined ? null : (
        <p className="m-0 text-caption text-muted">
          <strong className="font-medium text-foreground">
            {t('visuals.handoff.consequence')}:
          </strong>{' '}
          {clean(question.consequence)}
        </p>
      )}
    </>
  );
}

/**
 * Options that answer on click. Buttons rather than radios, because arrow keys
 * move a radio's selection and would send an answer the person only passed.
 */
function OptionButtons({
  question,
  index,
  labelId,
  locked,
  clean,
  onChoose,
}: {
  readonly question: Question;
  readonly index: number;
  readonly labelId: string;
  readonly locked: boolean;
  readonly clean: (value: string) => string;
  readonly onChoose: (option: number) => void;
}): ReactNode {
  const t = useT();
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-wrap gap-1.5">
      {question.options.map((option, at) => {
        const detailId = `${labelId}-${at}`;
        const sent = sentText(option);
        const button = (
          <Button
            size="sm"
            variant="secondary"
            data-question-option={`${index}:${at}`}
            {...(option.description === undefined ? {} : { 'aria-describedby': detailId })}
            isDisabled={locked}
            onPress={() => onChoose(at)}
            className="h-auto min-h-7 max-w-full whitespace-normal rounded-full border border-border bg-surface px-3 py-1 text-start text-caption font-medium text-foreground hover:border-needs-you/50"
          >
            <span>
              {clean(option.label)}
              {option.recommended === true ? (
                <span className="text-muted"> · {t('visuals.question.recommended')}</span>
              ) : null}
            </span>
          </Button>
        );
        return (
          <div
            key={at}
            // A described option has its line to itself, so its description
            // cannot read as belonging to the button after it.
            className={`flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 ${option.description === undefined ? '' : 'basis-full'}`}
          >
            {sent === undefined ? (
              button
            ) : (
              <Tooltip delay={400}>
                {button}
                <Tooltip.Content placement="top" className="max-w-[min(85vw,360px)] text-caption">
                  {clean(sent)}
                </Tooltip.Content>
              </Tooltip>
            )}
            {option.description === undefined ? null : (
              <span id={detailId} className="text-caption text-muted">
                {clean(option.description)}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Options that wait for Send: radios for one answer, checkboxes for any number. */
function OptionList({
  question,
  index,
  labelId,
  draft,
  locked,
  clean,
  onChoose,
}: {
  readonly question: Question;
  readonly index: number;
  readonly labelId: string;
  readonly draft: QuestionDraft;
  readonly locked: boolean;
  readonly clean: (value: string) => string;
  readonly onChoose: (option: number) => void;
}): ReactNode {
  const t = useT();
  const words = (option: QuestionOption) => {
    // A row has room for what the option sends, and a tooltip on a radio's
    // hidden input would never open on hover.
    const detail = option.description ?? sentText(option);
    return (
      <span className="flex min-w-0 flex-col text-footnote text-foreground">
        <span>
          {clean(option.label)}
          {option.recommended === true ? (
            <span className="text-muted"> · {t('visuals.question.recommended')}</span>
          ) : null}
        </span>
        {detail === undefined ? null : (
          <span className="text-caption text-muted">{clean(detail)}</span>
        )}
      </span>
    );
  };
  if (question.multiple) {
    return (
      <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
        {question.options.map((option, at) => (
          <Checkbox
            key={at}
            data-question-option={`${index}:${at}`}
            isSelected={draft.selected.includes(at)}
            isDisabled={locked}
            onChange={() => onChoose(at)}
          >
            <Checkbox.Content className="flex items-start gap-2.5">
              <Checkbox.Control className="mt-0.5 shrink-0">
                <Checkbox.Indicator />
              </Checkbox.Control>
              {words(option)}
            </Checkbox.Content>
          </Checkbox>
        ))}
      </div>
    );
  }
  const [chosen] = draft.selected;
  return (
    <RadioGroup
      aria-labelledby={labelId}
      value={chosen === undefined ? null : String(chosen)}
      isDisabled={locked}
      onChange={(value) => onChoose(Number(value))}
      // The group spaces its radios with a top margin sized for a page.
      className="flex flex-col gap-1.5 [&_[data-slot=radio]]:mt-0"
    >
      {question.options.map((option, at) => (
        <Radio key={at} value={String(at)} data-question-option={`${index}:${at}`}>
          <Radio.Content className="flex items-start gap-2.5">
            <Radio.Control className="mt-0.5 shrink-0">
              <Radio.Indicator />
            </Radio.Control>
            {words(option)}
          </Radio.Content>
        </Radio>
      ))}
    </RadioGroup>
  );
}
