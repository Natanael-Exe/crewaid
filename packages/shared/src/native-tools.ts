import { z } from 'zod';
import { TaskStatusSchema } from './work.js';
import { MEMORY_FACT_MAX_CHARS, TemplateInstallBodySchema } from './templates.js';
import { JsonSchema, JsonSchemaObjectSchema } from './primitives.js';
import { PresentVisualInputSchema } from './visuals.js';
import { AskUserInputSchema } from './questions.js';

const id = z.string();

/**
 * The bot's own words on an approval card. The person answering may never
 * have read a command, so this is the line they decide on; the command itself
 * sits behind a "Technical details" disclosure.
 */
const APPROVAL_REASON = z
  .string()
  .max(400)
  .optional()
  .describe(
    'One plain sentence, written for a non-technical teammate who may need to approve this: ' +
      'what it does and why, plus any files it will change or delete. ' +
      'No commands, paths, ports or jargon — e.g. "Start a preview of the landing page so I can check it."',
  );
// Keep the calendar regex out of the four repeated provider schemas.
const calendar = z.iso.date();
const workDate = z.string().refine((value) => calendar.safeParse(value).success, 'Use YYYY-MM-DD.');
// Tool dispatch preserves the exact arguments that were reviewed. Accept
// legacy lowercase callers but advertise the canonical spellings to the model.
const taskStatus = z
  .string()
  .refine((value) => TaskStatusSchema.safeParse(value.trim().toUpperCase()).success)
  .meta({ enum: [...TaskStatusSchema.options] });
const listStatus = z
  .string()
  .refine((value) => ['open', 'any'].includes(value.trim()) || taskStatus.safeParse(value).success)
  .meta({ enum: [...TaskStatusSchema.options, 'open', 'any'] });
const KIND = z.enum(['preference', 'convention', 'fact', 'decision', 'task_state', 'resource']);
const SCOPE = z.enum(['workspace', 'group', 'mine']);
const MAX_CONTENT_CHARS = 8000;
const CAPTURE_AFTER = z
  .boolean()
  .describe('Wait ~400ms and return a fresh full-screen capture after the action. Default false.')
  .optional();
const profileFields = {
  name: z.string().min(1).max(64).describe('The teammate’s display name, e.g. "Quill".'),
  role: z
    .string()
    .min(1)
    .max(128)
    .describe('What this bot is on the team, e.g. "Outbound Writer".'),
  systemPrompt: z
    .string()
    .describe('The character brief: who this bot is, what it is good at, how it should behave.'),
  modelId: z
    .string()
    .optional()
    .describe('Which model to run, e.g. "anthropic:claude-sonnet-4". Omit for the default.'),
  avatarColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional()
    .describe('Hex colour for the avatar, e.g. "#7c3aed".'),
} as const;

/** Native model arguments, shared without server execution or policy authority. */
export const NativeToolInputs = {
  search_templates: z.object({ query: z.string().max(200).optional() }),
  read_template: z.object({
    templateId: z.string(),
    goal: z
      .string()
      .max(1000)
      .optional()
      .describe('What the crew should help with, drafted from the conversation.'),
    context: z
      .string()
      .max(4000)
      .optional()
      .describe('Business context worth sharing with the crew. Nothing personal.'),
  }),
  install_template: TemplateInstallBodySchema.omit({ idempotencyKey: true }),
  preview_email: z
    .object({
      to: z
        .string()
        .max(1000)
        .describe('Recipients as displayed in the preview; leave empty if undecided.'),
      subject: z.string().max(1000),
      body: z.string().min(1).max(20_000).describe('The full plain-text email to review in chat.'),
      cc: z.array(z.string().max(320)).max(20).optional(),
      bcc: z.array(z.string().max(320)).max(20).optional(),
    })
    .strict(),
  present_visual: PresentVisualInputSchema,
  task_list: z.object({
    assignee: z.string().optional(),
    status: listStatus.optional(),
    projectId: id.optional(),
    goalId: id.optional(),
    seriesId: id.optional(),
    occursFrom: workDate.optional(),
    occursThrough: workDate.optional(),
  }),
  task_read: z.object({ taskId: id }),
  task_create: z.object({
    title: z.string(),
    brief: z.string().optional(),
    projectId: id.optional(),
    goalId: id.optional(),
    parentId: id.optional(),
    assignee: z.string().optional(),
    dueOn: workDate.optional(),
    after: id.optional(),
    repeat: z.string().optional(),
  }),
  task_update: z.object({
    taskId: id,
    status: taskStatus.optional(),
    note: z.string().optional(),
    files: z.array(z.string().min(1).max(512)).max(10).optional(),
    assignee: z.string().nullable().optional(),
    title: z.string().optional(),
    brief: z.string().optional(),
    dueOn: workDate.nullable().optional(),
    projectId: id.nullable().optional(),
    goalId: id.nullable().optional(),
    repeat: z.string().nullable().optional(),
  }),
  project_list: z.object({ status: z.enum(['ACTIVE', 'ARCHIVED']).optional() }),
  project_create: z.object({ name: z.string(), goal: z.string().optional() }),
  goal_list: z.object({
    status: z.enum(['ACTIVE', 'ACHIEVED', 'ABANDONED']).optional(),
    projectId: id.optional(),
  }),
  goal_read: z.object({ goalId: id }),
  goal_update: z.object({
    goalId: id,
    title: z.string().min(1).max(200).optional(),
    outcome: z.string().max(4000).nullable().optional(),
    targetOn: z.string().nullable().optional(),
    status: z.enum(['ACTIVE', 'ACHIEVED', 'ABANDONED']).optional(),
  }),
  send_message: z.object({
    toBot: z
      .string()
      .describe(
        "The other bot's name, e.g. Quill (its id also works; a teammate the user " +
          'tagged as @Quill is the same bot)',
      ),
    content: z
      .string()
      .max(MAX_CONTENT_CHARS)
      .describe(
        'What to say. Include everything that bot needs — it cannot see your ' +
          'work: the task, what it is for, and what done looks like. Say it once ' +
          'and plainly; your caveats about how it might fail are noise to it.',
      ),
    taskId: z.string().nullable().optional().describe('Omit: keep your task; null: none.'),
    routineId: z
      .string()
      .nullable()
      .optional()
      .describe('Omit: keep your routine provenance; null: none.'),
    goalId: z
      .string()
      .nullable()
      .optional()
      .describe('Omit: keep your goal provenance; null: none.'),
    expectReply: z
      .boolean()
      .optional()
      .describe(
        'Set false for FYI notices that belong in context without starting a turn or expecting a reply. Defaults to true.',
      ),
  }),
  delegate_task: z.object({
    taskId: z.string().min(1).max(64).optional(),
    goalId: z.string().min(1).max(64).optional(),
    botId: z
      .string()
      .min(1)
      .describe("The specialist teammate's name or id (e.g. Quill, @Quill, or its id)."),
    goal: z
      .string()
      .min(1)
      .max(MAX_CONTENT_CHARS)
      .describe(
        'Concrete objective, necessary context, and what done looks like for the specialist.',
      ),
    inputs: z
      .record(z.string(), JsonSchema)
      .optional()
      .describe('Optional structured key/value inputs handed to the specialist.'),
    outputFormat: z
      .string()
      .min(1)
      .max(1000)
      .optional()
      .describe('Optional requested output structure for the compressed handoff summary.'),
    maxSteps: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe('Maximum tool steps the specialist may take (default 8, max 20).'),
  }),
  schedule_routine: z.object({
    goalId: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(80).describe('A short name the user will recognise.'),
    cron: z
      .string()
      .describe(
        'Five fields: minute hour day-of-month month day-of-week, e.g. "0 9 * * 1-5" ' +
          'for 09:00 on weekdays, or "30 8 24 9 *" for 08:30 on 24 September.',
      ),
    timezone: z
      .string()
      .optional()
      .describe(
        'IANA zone the cron is read in, e.g. "America/New_York". Defaults to ' +
          "the user's timezone.",
      ),
    prompt: z
      .string()
      .min(1)
      .max(4000)
      .describe('What to do when it runs, written to your future self.'),
    endsOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
      .optional()
      .describe('Optional inclusive end date (YYYY-MM-DD) in the routine timezone.'),
    preCheckPrompt: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        'Optional cheap check evaluated before running the full prompt; skips silently when no action is needed.',
      ),
    silentOnNoAction: z
      .boolean()
      .optional()
      .describe('When true (default), ticks with no action stay silent in chat and Telegram.'),
  }),
  cancel_routine: z.object({
    routine: z.string().min(1).describe('The routine id, or its exact name.'),
  }),
  schedule_followup: z
    .object({
      delaySeconds: z
        .number()
        .int()
        .min(10)
        .max(30 * 24 * 60 * 60)
        .optional()
        .describe('Seconds from now to wake up (10s to 30d). Provide delaySeconds or runAt.'),
      runAt: z
        .string()
        .datetime()
        .optional()
        .describe('ISO-8601 UTC timestamp to wake up at. Provide delaySeconds or runAt.'),
      prompt: z
        .string()
        .min(1)
        .max(4000)
        .describe('Note to your future self describing what to check or do when the timer fires.'),
    })
    .refine(
      (input) => (input.delaySeconds !== undefined) !== (input.runAt !== undefined),
      'provide exactly one of delaySeconds or runAt',
    ),
  cancel_followup: z.object({
    followupId: z.string().min(1).describe('The id returned by schedule_followup.'),
  }),
  board_read: z
    .object({
      restore: z
        .boolean()
        .optional()
        .describe('Set true to explicitly restore your board file from durable managed history.'),
    })
    .describe('Optional restore flag; pass {} for a normal read.'),
  board_add: z.object({
    entry: z.string().describe('The entry to append, e.g. `- [ ] Draft the pricing page copy`'),
  }),
  board_update: z.object({
    find: z.string().describe('The exact text to replace, copied from board_read'),
    replace: z.string().describe('What to put in its place; empty removes it'),
  }),
  save_skill: z.object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/, 'snake_case: lower-case words joined by underscores')
      .describe('The skill’s name, e.g. apply_coupon_code'),
    description: z
      .string()
      .describe('One or two sentences on what the skill does and when to use it.'),
    paramsSchema: JsonSchemaObjectSchema.optional().describe(
      'JSON Schema for the skill’s arguments; omit for a skill that takes none.',
    ),
    script: z.string().describe('The full TypeScript module source.'),
  }),
  revise_skill: z
    .object({
      name: z
        .string()
        .regex(/^[a-z][a-z0-9_]*$/, 'snake_case: lower-case words joined by underscores')
        .describe('The skill to repair, as list_skills names it'),
      runId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe(
          'Settled SkillRun ID of the approved version being repaired. Required when repairing a SUCCEEDED run that returned a wrong result; optional when repairing the latest FAILED run.',
        ),
      failureCategory: z
        .enum([
          'selector_drift',
          'wrong_result',
          'timeout',
          'auth_or_session',
          'runtime_error',
          'other',
        ])
        .optional()
        .describe('Short category for why the run failed or produced an incorrect result.'),
      failureSummary: z
        .string()
        .min(1)
        .max(2000)
        .describe(
          'Concrete expected-vs-observed explanation of what broke and what the repair changes, in one or two sentences.',
        ),
      updatedScript: z.string().describe('The whole repaired TypeScript module source.'),
    })
    .strict(),
  list_skills: z.object({}).strict().describe('No arguments.'),
  read_skill: z
    .object({
      name: z.string().describe('The skill name, as list_skills names it'),
      scriptOffset: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('The nextScriptOffset returned by a previous read of this skill.'),
    })
    .strict(),
  use_identity: z.object({
    identity: z
      .string()
      .describe(
        'The identity name, e.g. "company-google". Letters, digits, underscore and ' +
          'hyphen only. Reuse the exact name a person gave you; a new name creates a ' +
          'new, signed-out profile rather than finding an existing session.',
      ),
  }),
  capture_screen: z.object({}).describe('No arguments.'),
  record_screen_start: z.object({}).describe('No arguments.'),
  record_screen_stop: z.object({}).describe('No arguments.'),
  mouse_move: z.object({
    x: z.number().int().describe('Pixels from the left edge of the screen'),
    y: z.number().int().describe('Pixels from the top edge of the screen'),
  }),
  mouse_click: z.object({
    x: z.number().int().describe('Pixels from the left edge of the screen'),
    y: z.number().int().describe('Pixels from the top edge of the screen'),
    button: z
      .enum(['left', 'middle', 'right', 'double'])
      .describe('Which click. Default left.')
      .optional(),
    captureAfter: CAPTURE_AFTER,
  }),
  mouse_drag: z.object({
    fromX: z.number().int().describe('Starting pixels from the left edge of the screen'),
    fromY: z.number().int().describe('Starting pixels from the top edge of the screen'),
    toX: z.number().int().describe('Ending pixels from the left edge of the screen'),
    toY: z.number().int().describe('Ending pixels from the top edge of the screen'),
    button: z.enum(['left', 'right']).describe('Which button to hold. Default left.').optional(),
    captureAfter: CAPTURE_AFTER,
  }),
  mouse_scroll: z.object({
    direction: z.enum(['up', 'down']).describe('Which way to scroll.'),
    amount: z.number().int().min(1).max(10).describe('Wheel clicks to send. Default 3.').optional(),
    captureAfter: CAPTURE_AFTER,
  }),
  keyboard: z.object({
    text: z.string().describe('Text to type, including newlines as \\n.').optional(),
    keys: z
      .array(z.string())
      .describe(
        'Key combinations to press in order, e.g. ["ctrl+l", "Return"]. ' +
          'Modifiers are spelled out: ctrl, alt, shift, super.',
      )
      .optional(),
    captureAfter: CAPTURE_AFTER,
  }),
  create_bot: z.object({ ...profileFields }),
  edit_bot: z.object({
    botId: z.string().describe('The id of the bot to edit.'),
    name: z.string().min(1).max(64).optional(),
    role: z.string().min(1).max(128).optional(),
    systemPrompt: z.string().optional(),
    modelId: z.string().optional(),
    codingModelId: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Optional ProviderModel id for delegated code_task runs; pass null to inherit the account coding model or bot model.',
      ),
    avatarColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    pinned: z.boolean().optional(),
    hiddenFromSidebar: z.boolean().optional(),
  }),
  delete_bot: z.object({
    botId: z.string().describe('The id of the bot to delete.'),
  }),
  memory_read: z.object({}).describe('No arguments.'),
  remember: z.object({
    // Advertise the bound before generation. The tool checks the trimmed
    // claim and can give a specific retry instruction without altering input.
    fact: z
      .string()
      .meta({ maxLength: MEMORY_FACT_MAX_CHARS })
      .describe(
        `One self-contained fact, at most ${MEMORY_FACT_MAX_CHARS} characters. Split separate claims into separate calls.`,
      ),
    replaces: z
      .string()
      .min(1)
      .optional()
      .describe(
        'For corrections only, the old fact in this same scope, without the bullet or [from NAME] prefix. It stays in place if saving fails.',
      ),
    kind: KIND.describe(
      'What sort of claim this is. `task_state` is where work stands and is replaced as ' +
        'it moves on; `resource` points at where something was read rather than copying it.',
    ),
    scope: SCOPE.describe(
      '`workspace` — true no matter which of your bots is asked, and your name is ' +
        'recorded beside it so your teammates can tell whose work the fact describes. ' +
        '`group` — shared only across bots in your current group. ' +
        '`mine` — true about your own role and work. Choose deliberately; there is no default.',
    ),
    // Resolve the omitted detail before binding a policy proposal.
    detail: z
      .string()
      .default('')
      .describe('For a `decision`, why it was made and what would reopen it.'),
  }),
  memory_search: z.object({
    query: z.string().describe('What to look for, in words. Plain language, not operators.'),
  }),
  forget: z.object({
    fact: z.string().describe('The exact text to remove, copied from memory_read'),
    scope: SCOPE.describe('Choose the scope when a fact appears in more than one.').optional(),
    id: z
      .string()
      .min(1)
      .describe('Optional memory row id to disambiguate duplicate claims.')
      .optional(),
  }),
  run_skill: z
    .object({
      name: z.string().describe('The skill name, e.g. summarize_inbox'),
      params: z
        .record(z.string(), JsonSchema)
        .describe("Arguments matching the skill's parameter schema")
        .optional(),
    })
    .strict(),
  attach_file: z.object({
    path: z.string().describe('Absolute path on the bot computer, e.g. /home/bot/report.pdf'),
    note: z.string().describe('One line describing the file, shown with it').optional(),
    // File it under the user's task or goal. Without them it is
    // filed under whatever this turn's work came from.
    taskId: z.string().optional().describe('Task id to file under.'),
    goalId: z.string().optional().describe('Goal id to file under.'),
  }),
  copy_file_to_computer: z.object({
    filename: z
      .string()
      .min(1)
      .max(255)
      .describe('The file’s name exactly as the conversation shows it, e.g. "deck.pdf".'),
  }),
  screenshot: z.object({}).describe('No arguments.'),
  shell: z.object({
    command: z
      .string()
      .describe('A single shell command line, e.g. `ls -la ~/shared` or `git status`'),
    effect: APPROVAL_REASON,
  }),
  fs_read: z.object({
    path: z.string().describe('An absolute path, or one relative to your own area'),
    startLine: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('1-based starting line number (inclusive). Omit to read from line 1.'),
    endLine: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        '1-based ending line number (inclusive). Omit to read up to the 16k-character cap.',
      ),
  }),
  fs_write: z.object({
    path: z.string().describe('An absolute path, or one relative to your own area'),
    content: z.string().describe('The whole file contents; this replaces what was there'),
  }),
  fs_edit: z.object({
    path: z.string().describe('An absolute path, or one relative to your own area'),
    oldText: z
      .string()
      .min(1)
      .describe('Exact existing text to replace, without line-number prefixes'),
    newText: z.string().describe('Replacement text; empty string deletes oldText'),
    replaceAll: z
      .boolean()
      .optional()
      .describe('Replace every occurrence instead of requiring a single unique match'),
  }),
  fs_grep: z.object({
    pattern: z.string().min(1).describe('Text or regex pattern to search for'),
    path: z.string().optional().describe('File or directory to search (defaults to your own area)'),
    glob: z.string().optional().describe('Optional filename glob filter, e.g. "*.ts"'),
    fixedStrings: z
      .boolean()
      .optional()
      .describe('Treat pattern as a literal string rather than a regular expression'),
    caseSensitive: z
      .boolean()
      .optional()
      .describe('Force case-sensitive matching (defaults to smart-case)'),
    maxMatches: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Maximum total matching lines to return (default 100)'),
  }),
  fs_glob: z.object({
    pattern: z.string().min(1).describe('Filename glob pattern, e.g. "**/*.ts" or "*config*"'),
    path: z.string().optional().describe('Directory to search (defaults to your own area)'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe('Maximum matching file paths to return (default 200)'),
  }),
  process_start: z.object({
    command: z
      .string()
      .min(1)
      .describe('Shell command to start in the background, e.g. "pnpm dev" or "pnpm test"'),
    cwd: z
      .string()
      .optional()
      .describe('Working directory inside the workspace (defaults to your own area)'),
    maxDurationSec: z
      .number()
      .int()
      .min(10)
      .max(3600)
      .optional()
      .describe('Hard lifetime limit in seconds (default 1800, max 3600)'),
    notifyOnExit: z
      .boolean()
      .optional()
      .describe(
        'When true, automatically wake you with the exit code and last 40 lines of output when the process exits.',
      ),
    effect: APPROVAL_REASON,
  }),
  process_output: z.object({
    processId: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Managed process ID from process_start; omit to list your running and recent processes',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Byte offset returned by the previous call to read only new output'),
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(30_000)
      .optional()
      .describe('Wait up to this many ms for new output or process exit (default 5000)'),
  }),
  process_stop: z.object({
    processId: z.string().min(1).describe('Managed process ID to terminate'),
  }),
  code_task: z.object({
    goal: z
      .string()
      .min(1)
      .max(8_000)
      .describe(
        'Concrete coding objective, acceptance criteria, and constraints for the coding worker',
      ),
    cwd: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Target repo or folder inside the workspace (defaults to your own area)'),
    context: z
      .string()
      .min(1)
      .max(4_000)
      .optional()
      .describe('Optional extra context such as key file paths, conventions, or prior findings'),
    verifyCommand: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Optional command to verify changes before reporting back, e.g. "pnpm test"'),
  }),
  list_local_connectors: z.object({}),
  local_code_task: z.object({
    connectorId: z
      .string()
      .min(1)
      .max(64)
      .describe('ID of the user’s online local connector (from list_local_connectors)'),
    goal: z
      .string()
      .min(1)
      .max(8_000)
      .describe(
        'Verbatim coding task objective and acceptance criteria sent to the local harness after human approval',
      ),
    relativeCwd: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Optional subfolder inside the connector’s shared directory (defaults to ".")'),
    harness: z
      .enum(['claude-code', 'codex', 'opencode', 'antigravity', 'custom'])
      .optional()
      .describe('Optional harness override from the connector’s available harnesses'),
    context: z
      .string()
      .min(1)
      .max(4_000)
      .optional()
      .describe('Optional extra context such as key files, conventions, or prior findings'),
    verifyCommand: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Optional command for the local harness to verify changes, e.g. "pnpm test"'),
  }),
  browser_navigate: z.object({
    url: z.string().describe('An absolute http(s) URL, e.g. https://example.com/pricing'),
    readAfter: z
      .boolean()
      .optional()
      .describe('When true, also return a fresh browser_read snapshot after navigation.'),
  }),
  browser_read: z.object({
    selector: z
      .string()
      .max(200)
      .optional()
      .describe(
        'Optional CSS selector, or a reference from the latest snapshot, to read only that part of the page.',
      ),
    startLine: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('1-based starting line for paginating large snapshots.'),
    interactiveOnly: z
      .boolean()
      .optional()
      .describe(
        'When true, return only interactive controls (buttons, links, inputs) and headings.',
      ),
  }),
  browser_click: z.object({
    reference: z
      .string()
      .describe('The exact reference from the latest browser_read [ref=...] annotation'),
    readAfter: z
      .boolean()
      .optional()
      .describe('When true, also return a fresh browser_read snapshot after clicking.'),
  }),
  browser_type: z.object({
    reference: z
      .string()
      .describe('The exact editable reference from the latest browser_read snapshot'),
    text: z.string().describe('The text to type'),
    readAfter: z
      .boolean()
      .optional()
      .describe('When true, also return a fresh browser_read snapshot after typing.'),
  }),
  browser_scroll: z.object({
    direction: z.enum(['up', 'down', 'left', 'right']).describe('Direction to scroll.'),
    amount: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe('Scroll increments (default 5, ~500px).'),
    reference: z
      .string()
      .optional()
      .describe('Optional element reference to scroll over instead of the viewport center.'),
  }),
  browser_press_key: z.object({
    key: z
      .string()
      .min(1)
      .max(64)
      .describe('Playwright key name or shortcut, e.g. "Enter", "Escape", "Tab", "Control+a".'),
    reference: z
      .string()
      .optional()
      .describe('Optional element reference to focus before pressing the key.'),
  }),
  browser_wait: z.object({
    ms: z
      .number()
      .int()
      .min(50)
      .max(15_000)
      .optional()
      .describe('Fixed wait duration in milliseconds (50–15000).'),
    selector: z.string().min(1).max(200).optional().describe('CSS selector to wait until visible.'),
    text: z.string().min(1).max(200).optional().describe('Visible text substring to wait for.'),
  }),
  browser_select: z.object({
    reference: z
      .string()
      .describe('The exact select/combobox reference from the latest browser_read snapshot.'),
    value: z.string().describe('Option value or visible label to select.'),
  }),
  browser_tabs: z.object({
    action: z.enum(['list', 'switch', 'close']).describe('Tab operation to perform.'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('0-based tab index from action="list" (required for switch and close).'),
  }),
  ask_user: AskUserInputSchema,
  update_plan: z.object({
    steps: z
      .array(
        z.object({
          title: z.string().min(1).max(120),
          status: z.enum(['pending', 'in_progress', 'completed', 'blocked']),
        }),
      )
      .min(1)
      .max(12)
      .describe('Ordered live checklist of steps for the current multi-step task.'),
  }),
  web_search: z.object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe('Search query for finding web pages or recent news.'),
    topic: z
      .enum(['general', 'news'])
      .optional()
      .describe('Search topic: "general" for web pages (default) or "news" for recent articles.'),
    depth: z
      .enum(['fast', 'auto', 'deep'])
      .optional()
      .describe('Search depth: "fast" (cached), "auto" (default), or "deep" (thorough).'),
    numResults: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe('Number of results to return (1–10, default 5).'),
    publishedAfter: workDate
      .optional()
      .describe('Only include results published on or after this YYYY-MM-DD date.'),
    publishedBefore: workDate
      .optional()
      .describe('Only include results published on or before this YYYY-MM-DD date.'),
    includeDomains: z
      .array(z.string().min(1).max(200))
      .max(20)
      .optional()
      .describe('Restrict results to these domains or domain paths (up to 20).'),
    excludeDomains: z
      .array(z.string().min(1).max(200))
      .max(20)
      .optional()
      .describe('Exclude results from these domains or domain paths (up to 20).'),
  }),
  web_fetch: z.object({
    urls: z
      .array(z.string().min(1).max(2048))
      .min(1)
      .max(5)
      .describe('One to five http(s) URLs to fetch and read clean text from.'),
    maxCharacters: z
      .number()
      .int()
      .min(500)
      .max(20_000)
      .optional()
      .describe('Maximum characters of extracted text per page (500–20000, default 8000).'),
    fresh: z
      .boolean()
      .optional()
      .describe('When true, force a fresh live crawl instead of cached page contents.'),
  }),
  send_voice_note: z
    .object({
      text: z
        .string()
        .trim()
        .min(1)
        .max(5_000)
        .describe(
          'Spoken message to synthesize into a playable voice note in the bot’s configured voice. Write naturally for the ear — plain prose without markdown, code blocks, or URLs.',
        ),
    })
    .strict(),
} as const;
export type NativeToolName = keyof typeof NativeToolInputs;
