import { z } from 'zod';
import type { VisualDecisionOption } from './visuals.js';

/**
 * Questions a bot puts to the person, and the message their choice sends.
 *
 * Two things ask: the `ask_user` tool and the "Waiting on you" part of a
 * handoff card. Both are read into one `Question` shape here, so the desktop
 * card, the right rail and Telegram show the same options and send the same
 * words for the same choice.
 */

/** What the model reads once the card is on screen. Also marks a call that asked. */
export const ASK_USER_ACK = 'Question shown. The answer arrives as the next message.';

/** Sent when the person leaves the decision to the bot. */
export const SKIP_REPLY = 'Use your best judgment.';

const AskUserOptionSchema = z.object({
  label: z.string().trim().min(1).max(100).describe('A short choice, 1–5 words when possible.'),
  description: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('What choosing this means, when the label does not say it.'),
  recommended: z.boolean().optional().describe('Set on the option you would choose.'),
});

const AskUserQuestionSchema = z.object({
  question: z.string().trim().min(1).max(300),
  multiple: z
    .boolean()
    .optional()
    .describe('True when the person may choose several options. Defaults to one.'),
  options: z
    .array(AskUserOptionSchema)
    .min(2)
    .max(6)
    // The answer is the label, so two equal labels would send the same words
    // for different choices.
    .refine(
      (options) =>
        new Set(options.map((option) => option.label.toLowerCase())).size === options.length,
      { message: 'Each option needs a different label.' },
    ),
});

export const AskUserInputSchema = z.object({
  questions: z.array(AskUserQuestionSchema).min(1).max(4),
});
export type AskUserInput = z.infer<typeof AskUserInputSchema>;

export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
  /** Handoff options only: what is sent instead of the label. */
  readonly replyText?: string;
}

export interface Question {
  readonly question: string;
  readonly multiple: boolean;
  readonly options: readonly QuestionOption[];
  /** Handoff questions only. */
  readonly recommendation?: string;
  /** Handoff questions only. */
  readonly consequence?: string;
}

/** `selected` holds option indexes: a handoff may repeat a label. */
export interface QuestionAnswer {
  readonly selected: readonly number[];
  readonly other?: string;
}

/** The questions of an `ask_user` call, or null when its arguments are not valid. */
export function askUserQuestions(input: unknown): readonly Question[] | null {
  const parsed = AskUserInputSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data.questions.map((asked) => ({
    question: asked.question,
    multiple: asked.multiple ?? false,
    options: asked.options.map((option) => ({
      label: option.label,
      ...(option.description === undefined ? {} : { description: option.description }),
      ...(option.recommended === undefined ? {} : { recommended: option.recommended }),
    })),
  }));
}

/** A handoff's decisions, from the stored arguments (null or absent) or from the drawn card. */
export interface HandoffDecisions {
  readonly waitingOnYou?:
    | readonly {
        readonly question: string;
        readonly recommendation?: string | null | undefined;
        readonly consequence?: string | null | undefined;
        readonly options: readonly VisualDecisionOption[];
      }[]
    | null
    | undefined;
}

export function handoffQuestions(block: HandoffDecisions): readonly Question[] {
  return (block.waitingOnYou ?? []).map((decision) => ({
    question: decision.question,
    multiple: false,
    options: decision.options.map(({ label, replyText }) => ({ label, replyText })),
    ...(decision.recommendation == null ? {} : { recommendation: decision.recommendation }),
    ...(decision.consequence == null ? {} : { consequence: decision.consequence }),
  }));
}

/**
 * The message an answered card sends. One question sends the choice alone; with
 * several, each line repeats its question so the bot can tell them apart.
 */
export function answerText(
  questions: readonly Question[],
  answers: readonly QuestionAnswer[],
): string {
  const lines = questions.map((question, index) => {
    const answer = answers[index];
    const chosen = question.options
      .filter((_, option) => answer?.selected.includes(option) === true)
      .map((option) => option.replyText ?? option.label);
    const other = answer?.other?.trim() ?? '';
    return [...chosen, ...(other === '' ? [] : [other])].join(', ');
  });
  if (questions.length === 1) return lines[0] ?? '';
  return questions
    .map((question, index) => `${question.question} ${lines[index] ?? ''}`)
    .join('\n');
}

/** Questions and options as text, for a reader with no card: Telegram and a spoken reply. */
export function formatQuestions(questions: readonly Question[]): string {
  return questions
    .map((question) =>
      [
        `${question.question}${question.multiple ? ' (choose any number)' : ''}`,
        ...question.options.map(
          (option) =>
            `• ${option.label}${option.recommended === true ? ' (recommended)' : ''}` +
            (option.description === undefined ? '' : ` — ${option.description}`),
        ),
      ].join('\n'),
    )
    .join('\n\n');
}
