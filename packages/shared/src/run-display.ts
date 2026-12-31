import { PluginBridgeCallSchema, USE_PLUGIN_TOOL } from './agent.js';
import { ASK_USER_ACK, askUserQuestions } from './questions.js';
import { PresentVisualInputSchema } from './visuals.js';

/**
 * Which of a run's rows the person sees as chat bubbles (D-259).
 *
 * A bot writing beside each action ("Opening the dropdown…") is narrating its
 * work, and nothing in the text says so: a reply can be bold and a step can be
 * long. What does say so is structure. A run that finished on its own ends on a
 * step with no tool calls, so the last text of such a run is what the bot ended
 * the request with. Everything else it wrote while working is step text, which
 * the chat folds behind one receipt instead of showing as bubbles.
 *
 * This is the one place that answers the question, so the transcript, the
 * sidebar, unread counts and Telegram cannot disagree about it. It sees ids and
 * structure only, never message text.
 */

/**
 * Bumped whenever the rule's answer for stored rows changes, so runs decided by
 * an older rule are decided again on their next read.
 */
export const RUN_DISPLAY_RULE = 2;

export type RunDisplayStatus = 'running' | 'interrupted' | 'completed' | 'failed' | 'aborted';

export interface RunToolCall {
  /** The model's toolCallId. */
  readonly id: string;
  readonly name: string;
  /** The parsed call arguments. */
  readonly input: unknown;
  /** The TOOL row answering this call, or null while it has no answer. */
  readonly resultMessageId: string | null;
  /** The result errored or the approval was denied. */
  readonly failed: boolean;
  readonly approvalRequested: boolean;
  /** The tool's result row holds an attachment the person keeps (D-215). */
  readonly hasAttachment?: boolean;
}

/** One stored assistant row: the text a model step wrote and the calls it made. */
export interface RunStep {
  readonly id: string;
  readonly hasText: boolean;
  readonly toolCalls: readonly RunToolCall[];
  /** This step row holds an attachment the person keeps (D-215). */
  readonly hasAttachment?: boolean;
}

const OPENING_PREFIX = 'opening-';

/**
 * The row of the one line a run may send before its work starts ("On it,
 * reading the repo now"). It is said to the person, so it is a bubble although
 * the run goes on after it. Named after its run because nothing in its
 * structure tells it from step text, and so that a run has at most one.
 */
export function openingMessageId(runId: string): string {
  return `${OPENING_PREFIX}${runId}`;
}

/** Only meaningful for the thread's own bot rows: other ids are not Crewaid's to name. */
export function isOpeningMessageId(messageId: string): boolean {
  return messageId.startsWith(OPENING_PREFIX);
}

/**
 * - `reply`: what the bot ended the request with, a bubble.
 * - `ask`: text the person is asked to decide on, or a run's opening line; a
 *   bubble though the run does not end on it.
 * - `output`: a row kept only for its cards (D-215); its text is step text.
 * - `step`: work, folded behind the request's receipt.
 */
export type MessageDisplay = 'reply' | 'ask' | 'output' | 'step';

export interface RunDisplay {
  readonly replyMessageId: string | null;
  readonly askMessageIds: readonly string[];
  readonly outputMessageIds: readonly string[];
  /** Tool calls whose `failed` is true. */
  readonly failedSteps: number;
  /**
   * The last step that showed the person a question to choose an answer to.
   * Unlike `askMessageIds` it is set when no text sits beside the question, and
   * not set by an approval alone: that has its own prompt and its own answer.
   */
  readonly askedMessageId: string | null;
}

export function decideRunDisplay(rows: readonly RunStep[], status: RunDisplayStatus): RunDisplay {
  // An opening comes before the work, so it is never what the run ended on.
  const steps = rows.filter((row) => !isOpeningMessageId(row.id));
  const replyMessageId = replyOf(steps, status);
  const askMessageIds = rows
    .filter((row) => isOpeningMessageId(row.id) && row.hasText)
    .map((row) => row.id);
  const outputMessageIds: string[] = [];
  let failedSteps = 0;
  let askedMessageId: string | null = null;
  for (const step of steps) {
    if (step.toolCalls.some(showedQuestion)) askedMessageId = step.id;
    const asking = step.toolCalls.filter(asksPerson);
    const outputs = step.toolCalls.filter(
      (call) => isOutputToolCall(call.name, call.failed, call.input) || call.hasAttachment === true,
    );
    if (step.id !== replyMessageId) {
      if (asking.length > 0 && step.hasText) askMessageIds.push(step.id);
      // An approval prompt, card or attachment is shown even when the step is work.
      else if (asking.length > 0 || outputs.length > 0 || step.hasAttachment === true)
        outputMessageIds.push(step.id);
    }
    for (const call of step.toolCalls) {
      if (call.failed) failedSteps += 1;
      if (call.resultMessageId !== null && (asking.includes(call) || outputs.includes(call)))
        outputMessageIds.push(call.resultMessageId);
    }
  }
  return { replyMessageId, askMessageIds, outputMessageIds, failedSteps, askedMessageId };
}

/**
 * A run that finished on its own ends on a step with no tool calls: a turn
 * ceiling always cuts a run on a step that still calls one, and the next run
 * carries the work on. The reply may sit beside a call before an empty final
 * step ("Done — I'll check again tomorrow" beside `schedule_followup`).
 */
function replyOf(steps: readonly RunStep[], status: RunDisplayStatus): string | null {
  if (status !== 'completed') return null;
  const last = steps.at(-1);
  if (last === undefined || last.toolCalls.length > 0) return null;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.hasText === true) return step.id;
  }
  return null;
}

/** The text beside this call is what the person is asked to decide on. */
function asksPerson(call: RunToolCall): boolean {
  return call.approvalRequested || showedQuestion(call);
}

function showedQuestion(call: RunToolCall): boolean {
  if (call.failed || !callAsksPerson(call.name, call.input)) return false;
  // The result is what says the card was shown. A paused run has none yet.
  return call.name !== 'ask_user' || call.resultMessageId !== null;
}

/** Whether a call puts a question to the person: `ask_user`, or a handoff with open decisions. */
export function callAsksPerson(name: string, input: unknown): boolean {
  if (name === 'ask_user') return askUserQuestions(input) !== null;
  return name === 'present_visual' && visualAsksPerson(input);
}

export function messageDisplay(
  messageId: string,
  display: Pick<RunDisplay, 'replyMessageId' | 'askMessageIds' | 'outputMessageIds'>,
): MessageDisplay {
  if (messageId === display.replyMessageId) return 'reply';
  if (display.askMessageIds.includes(messageId)) return 'ask';
  if (display.outputMessageIds.includes(messageId)) return 'output';
  return 'step';
}

/** A `present_visual` handoff that still waits on the person's decision. */
export function visualAsksPerson(input: unknown): boolean {
  const parsed = PresentVisualInputSchema.safeParse(input);
  return (
    parsed.success &&
    parsed.data.blocks.some(
      (block) => block.kind === 'handoff' && (block.waitingOnYou?.length ?? 0) > 0,
    )
  );
}

/**
 * The connected-app actions whose result is something the user keeps or
 * reviews — a draft, a sent email, a created or updated Workspace document.
 * One list, because the card, the receipt and the visibility rule must agree
 * about which actions a transcript keeps in front of the operator.
 */
const USER_OUTPUT_ACTIONS: ReadonlySet<string> = new Set([
  'GMAIL_CREATE_EMAIL_DRAFT',
  'GMAIL_UPDATE_DRAFT',
  'GMAIL_SEND_EMAIL',
  'GMAIL_SEND_DRAFT',
  'GMAIL_REPLY_TO_THREAD',
  'GOOGLEDOCS_CREATE_DOCUMENT',
  'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN',
  'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN',
  'GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT',
  'GOOGLESHEETS_CREATE_GOOGLE_SHEET1',
  'GOOGLESHEETS_BATCH_UPDATE_SPREADSHEET',
  'GOOGLESHEETS_UPDATE_VALUES_BATCH',
  'GOOGLESHEETS_VALUES_UPDATE',
  'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND',
  'GOOGLESLIDES_CREATE_PRESENTATION',
  'GOOGLESLIDES_CREATE_SLIDES_MARKDOWN',
  'GOOGLESLIDES_BATCH_UPDATE_PRESENTATION',
]);

/** Whether this connected-app action produces a user-facing deliverable. */
export function isResourceAction(name: string): boolean {
  if (name === 'preview_email') return true;
  return USER_OUTPUT_ACTIONS.has(name.split('__').at(-1)?.toUpperCase() ?? '');
}

/** Recover the real `<toolkit>__<tool>` when a plugin call arrived via `use_plugin_tool`. */
function unwrapToolName(name: string, input?: unknown): string {
  if (name !== USE_PLUGIN_TOOL) return name;
  const parsed = PluginBridgeCallSchema.safeParse(input);
  return parsed.success ? parsed.data.tool : name;
}

/**
 * Whether a call's card is something the person keeps (D-215), shown even when
 * the bot's work is hidden: email drafts and sends, Workspace documents,
 * visuals and templates. Sandbox file writes and `attach_file` are routine
 * work (the attachment brings its own card).
 *
 * Decided by name alone (unwrapping `use_plugin_tool` inputs when present), so
 * the server and the desktop agree: connected-app actions always resolve to
 * namespaced `<toolkit>__<ACTION>`.
 */
export function isOutputToolCall(name: string, refused: boolean, input?: unknown): boolean {
  const resolved = unwrapToolName(name, input);
  if (resolved === 'read_template' || resolved === 'preview_email') return true;
  // A rejected visual or question is a step the bot recovers from: it is told
  // why and retries or answers in text, so only one that was shown is the
  // person's.
  if (resolved === 'present_visual' || resolved === 'ask_user') return !refused;
  return resolved.indexOf('__') > 0 && isResourceAction(resolved);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Historical runs persisted raw ZodError.message strings (JSON arrays of
 * `{ code, path, message }` issues) when `parseToolInput` threw before
 * formatting. Recognizing them marks those results as failures across
 * display decisions, Desktop receipts, and Telegram delivery.
 */
function isZodIssueArray(value: unknown): boolean {
  let target = value;
  if (typeof target === 'string') {
    if (target.length > 16_000 || !target.trimStart().startsWith('[')) return false;
    try {
      target = JSON.parse(target) as unknown;
    } catch {
      return false;
    }
  }
  if (!Array.isArray(target) || target.length === 0) return false;
  return target.every((item) => {
    const obj = asRecord(item);
    return (
      obj !== undefined &&
      typeof obj['code'] === 'string' &&
      Array.isArray(obj['path']) &&
      typeof obj['message'] === 'string'
    );
  });
}

/**
 * Whether a tool's result reports a failure, from the result alone: the
 * structured error flags, and the explicit failure formats emitted by Crewaid's
 * tool adapters. Stored results may be JSON-encoded objects or strings.
 */
export function toolResultFailed(name: string, output: unknown, input?: unknown): boolean {
  const resolved = unwrapToolName(name, input);
  const value = typeof output === 'string' ? parseStoredValue(output) : output;
  // The card's one success is the fixed acknowledgement. A call cut by Stop or a
  // limit is stored with a result too, and nobody saw that question.
  if (resolved === 'ask_user') return value !== ASK_USER_ACK;
  const object = asRecord(value);
  if (object !== undefined) {
    if (object['isError'] === true || (resolved.includes('__') && object['successful'] === false)) {
      return true;
    }
    if (resolved === 'web_fetch' && Array.isArray(object['pages'])) {
      return object['pages'].every((page) => typeof asRecord(page)?.['error'] === 'string');
    }
    if (resolved === 'local_code_task') {
      const outcome = asRecord(object['outcome']);
      if (outcome?.['status'] === 'refused') return true;
      const inner = asRecord(object['output']);
      const innerText = typeof inner?.['text'] === 'string' ? inner['text'] : undefined;
      if (
        innerText !== undefined &&
        (innerText.startsWith('local_code_task · failed') ||
          innerText.startsWith('local_code_task refused'))
      ) {
        return true;
      }
    }
    return false;
  }
  if (isZodIssueArray(value)) return true;
  if (typeof value !== 'string') return false;
  if (
    /^(?:TOOL_FAILED|TOOL_OUTPUT_UNAVAILABLE|APPROVAL_STALE|APPROVAL_REQUIRED|GRANT_REVOKED|SEAT_UNAVAILABLE|STALE_REFERENCE|ACTION_UNCERTAIN|TOOL_CANCELLED|OUTCOME_UNKNOWN|REFUSED)\b/i.test(
      value,
    ) ||
    value.startsWith(`${resolved} could not be called:`) ||
    (value.startsWith(`${resolved} "`) &&
      /^"[^\n]*" failed:/.test(value.slice(resolved.length + 1))) ||
    value.startsWith('INVALID_ARGUMENTS: ') ||
    value.startsWith('POLICY_DENIED: ') ||
    value.startsWith('POLICY_UNAVAILABLE: ') ||
    value.startsWith(`${name} failed:`) ||
    value.startsWith(`${name} refused:`) ||
    (resolved !== name &&
      (value.startsWith(`${resolved} failed:`) || value.startsWith(`${resolved} refused:`)))
  ) {
    return true;
  }
  if (resolved.startsWith('browser_') && value.startsWith(`${resolved.slice(8)} failed:`)) {
    return true;
  }
  if (
    resolved === 'shell' &&
    (/^exit [1-9]\d*\b/.test(value) ||
      /^shell: the command was still running/.test(value) ||
      /^shell ".*" failed:/.test(value))
  ) {
    return true;
  }
  if (
    resolved === 'code_task' &&
    (value.startsWith('code_task · failed') || value.startsWith('code_task · stalled'))
  ) {
    return true;
  }
  return resolved.includes('__') && value.startsWith('The tool reported an error.\n');
}

/** Large results are page text or files, never an error envelope; leave them as text. */
function parseStoredValue(text: string): unknown {
  if (text.length > 16_000) return text;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('"')) return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
