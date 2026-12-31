# Question Card Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A bot can ask 1 to 4 questions on a card, and the person answers by choosing, in the desktop app or in Telegram.

**Architecture:** A new observing tool, `ask_user`, shows the card and ends the run. The answer is an ordinary message that starts the next turn, as handoff choices are today. One shared module turns `ask_user` calls and handoff decisions into the same `Question` shape, so the desktop card, the right rail, Telegram and the answer text all use one definition. The run stores the id of the message that asked, and every "is a question open?" reader uses that id.

**Tech Stack:** TypeScript, Zod, NestJS, Prisma/Postgres, `@tanstack/ai`, React 19, HeroUI v3, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-31-ask-user-card-design.md`

## Global Constraints

- 1–4 questions; `question` 1–300 characters; 2–6 options; `label` ≤100; `description` ≤200; `multiple` defaults to `false`.
- The app adds "Other" and "Skip". Skip sends exactly `Use your best judgment.`
- An answer never counts as approval to run a tool.
- Accent is `--needs-you` (`text-needs-you`, `border-needs-you/25`, `bg-needs-you/5`). Follow `DESIGN.md`.
- No new dependencies, no `any`, no `as never`. English strings go in `apps/desktop/src/renderer/i18n/messages/en/`.
- Comments say why the code has its shape. They never cite tickets or who asked.
- Message content and parts are encrypted at rest. No SQL may read them; use ids, sequence and status.
- MCP elicitation, forms and answering a card by voice are out of scope.

## Review Focus

1. **Double click or double tap** on an option sends one answer (Tasks 6, 8, 9).
2. **The question was already answered elsewhere** (typed, second window, Telegram): the card closes, and a late tap sends nothing (Tasks 7, 8).
3. **A tool approval is pending while a question is open:** choosing an option sends nothing, so the tool is not declined by accident (Tasks 6, 8).
4. **A question with no text beside it** still shows, counts as unread, is spoken for a voice request, and reaches Telegram without a "finished" message (Tasks 5, 8).
5. **A question on the step that reaches the step limit** stops the run and is not followed by an automatic continuation (Task 3).

## Where this plan refines the spec

| Spec | Plan | Why |
| --- | --- | --- |
| Stop condition in `loop-strategy.ts` | In `onShouldContinue`, before the limit check | Otherwise a question on the last allowed step is recorded as a limit stop, and settlement continues past it |
| Open question = "the newest run asked one" | An asking message with no later reply from the person and no new topic | This is the rule the card already uses, so badge and card cannot disagree |
| Routine or proactive run: offered | Offered to routines, withheld from proactive *delivery* | That run may only call the tools in `DELIVERY_TOOLS` |
| Telegram buttons: options only | Also a Skip button | Skip is "always present"; "Other" is typing a reply |
| Not covered | Two options with the same label are refused | The answer could not tell them apart |

## Files

| File | Responsibility |
| --- | --- |
| `packages/shared/src/questions.ts` (new) | Schema, `Question` shape, answer text, plain-text listing |
| `packages/shared/src/run-display.ts` | Which step asked the person |
| `apps/orchestrator/src/agent/ask-user-tool.ts` (new) | The tool, and `endedOnQuestion` |
| `apps/orchestrator/src/interbot/owed-requests.ts` (new) | The "still owes a teammate" query, moved out of the relay |
| `apps/orchestrator/src/agent/persistence/open-questions.ts` (new) | Every open-question read |
| `apps/orchestrator/src/telegram/telegram-questions.ts` (new) | Button layout and callback data, no I/O |
| `apps/desktop/src/renderer/components/questions/questionDraft.ts` (new) | Selection state, no React |
| `apps/desktop/src/renderer/components/questions/QuestionCard.tsx` (new) | The card |
| `apps/desktop/src/renderer/state/answerRoute.ts` (new) | Send, queue, block or ignore |

## Before Task 1

- [ ] Rebase `feat/ask-user-card` onto `main` once `fix/handoff-one-click-reply` has merged. If it has not, rebase onto that branch: Task 6 edits the same code.
- [ ] `pnpm install && pnpm db:generate && pnpm build`
- [ ] Create two separate databases, so tests never touch development data: run `docker compose -f infra/compose/docker-compose.yml exec postgres createdb -U crewaid <name>` for `crewaid_ask_user` and `crewaid_ask_user_shadow`. Point `DATABASE_URL` at the first and `SHADOW_DATABASE_URL` at the second, set `ARTIFACT_DIR` to a new temporary directory, and run `pnpm db:deploy`.

After any change in `packages/shared`, run `pnpm --filter @crewaid/shared build` before testing another package.

---

### Task 1: Shared question model

**Files:**
- Create: `packages/shared/src/questions.ts`, `packages/shared/src/questions.test.ts`
- Modify: `packages/shared/src/index.ts`, `packages/shared/src/native-tools.ts`, `packages/shared/src/tool-markup.ts` (add `ask_user` to `NATIVE_TOOL_NAMES`), `packages/shared/src/visuals.ts` (`formatVisualSummary`; the `replyText` comment)
- Test: also `packages/shared/src/schemas.test.ts`, `packages/shared/test-fixtures/native-tools.json`, `packages/shared/src/visuals.test.ts`

**Interfaces — Produces:**

```ts
export const ASK_USER_ACK = 'Question shown. The answer arrives as the next message.';
export const SKIP_REPLY = 'Use your best judgment.';
export const AskUserInputSchema; // { questions: [{ question, multiple?, options: [{ label, description?, recommended? }] }] }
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
  readonly recommendation?: string; // handoff only
  readonly consequence?: string; // handoff only
}
export interface QuestionAnswer { readonly selected: readonly number[]; readonly other?: string }
export function askUserQuestions(input: unknown): readonly Question[] | null;
export function handoffQuestions(block: VisualHandoffBlock): readonly Question[];
export function answerText(questions: readonly Question[], answers: readonly QuestionAnswer[]): string;
export function formatQuestions(questions: readonly Question[]): string;
```

`NativeToolInputs.ask_user` is `AskUserInputSchema`.

- [ ] **Step 1: Write the failing tests** in `questions.test.ts`

```ts
const drafts = { question: 'Which draft goes first?', multiple: false, options: [{ label: 'Draft 1', recommended: true, description: 'Opens with a real admission' }, { label: 'Draft 3' }] };
const places = { question: 'Where should I post it?', multiple: true, options: [{ label: 'LinkedIn' }, { label: 'X' }, { label: 'Reddit' }] };

it('answers one question with the label alone', () => {
  expect(answerText([drafts], [{ selected: [1] }])).toBe('Draft 3');
  expect(answerText([places], [{ selected: [1, 0] }])).toBe('LinkedIn, X'); // option order, not click order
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
it('sends a handoff option as its reply text', () => {
  const q = { question: 'Ship?', multiple: false, options: [{ label: 'Yes', replyText: 'Ship it today.' }] };
  expect(answerText([q], [{ selected: [0] }])).toBe('Ship it today.');
});
it('refuses two options with the same label', () => {
  const twice = { questions: [{ question: 'Which?', options: [{ label: 'Draft' }, { label: ' draft ' }] }] };
  expect(AskUserInputSchema.safeParse(twice).success).toBe(false);
  expect(askUserQuestions(twice)).toBeNull();
});
it('lists questions with their options as plain text', () => {
  expect(formatQuestions([drafts])).toBe(
    'Which draft goes first?\n• Draft 1 (recommended) — Opens with a real admission\n• Draft 3',
  );
  expect(formatQuestions([places])).toContain('Where should I post it? (choose any number)');
});
```

Also test the limits (0 and 5 questions, 1 and 7 options, 301/101/201 characters), and that `handoffQuestions` returns `multiple: false`, the `replyText`, and the recommendation and consequence. In `visuals.test.ts`, assert that `formatVisualSummary` of a handoff lists each option label below its question. Add the fixture pairs to `schemas.test.ts` and `native-tools.json`.

- [ ] **Step 2:** Run `pnpm --filter @crewaid/shared exec vitest run`. Expected: FAIL, `questions.js` not found.
- [ ] **Step 3:** Implement the module. Trim strings before measuring them and compare labels trimmed and lower-cased. Join questions in `formatQuestions` with a blank line. `formatVisualSummary` keeps its Recommendation and Impact lines and adds the options after them.
- [ ] **Step 4:** Run the same command, then `pnpm --filter @crewaid/shared lint`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(shared): add the question model and answer text`

---

### Task 2: The `ask_user` tool

**Files:**
- Create: `apps/orchestrator/src/agent/ask-user-tool.ts`, `apps/orchestrator/test/ask-user-tool.test.ts`
- Modify: `apps/orchestrator/src/bots/bots.module.ts` (beside `planTools()`), `agent/tool-vocabulary.ts`, `agent/turn-assembly.ts` (`EAGER_CORE_TOOLS`), `agent/agent-instructions.ts`, `interbot/delegate-task.service.ts` (`EXCLUDED_DELEGATED_TOOLS`)
- Test: update `browser-tools.test.ts`, `prompt-policy-alignment.test.ts`, `tool-vocabulary.test.ts`, `agent-instructions.test.ts`

**Interfaces:**
- Consumes: `ASK_USER_ACK`, `NativeToolInputs.ask_user`
- Produces: `askUserTools(): RegisteredTool[]`

Follow `plan-tool.ts`: `behavior: OBSERVING_BUILTIN`, and `execute` returns `ASK_USER_ACK`.

- [ ] **Step 1: Write the failing tests:** the tool returns `ASK_USER_ACK` for valid input; it needs no approval in `ASK` mode; it is registered and eager; a delegated run is not offered it; the instruction bullet appears only when the tool is available.
- [ ] **Step 2:** Run `pnpm --filter @crewaid/orchestrator exec vitest run test/ask-user-tool.test.ts test/browser-tools.test.ts test/prompt-policy-alignment.test.ts test/tool-vocabulary.test.ts test/agent-instructions.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement with this copy.
  - Tool description: `Ask the person 1–4 questions they answer by choosing options on a card. Use it when you need a decision that is theirs to make, or when a wrong guess is costly to undo. It ends your turn, and the answer arrives as their next message, so finish other work first. The card already offers "Other" and "Skip"; do not list them. An answer never approves a tool.`
  - Instruction bullet: `- When you need a decision before you can continue, call ask_user instead of writing the choices as prose, with one short sentence before it that says why you are asking. Decide small things yourself. In a routine, go with your best guess and say what you assumed; ask only if the work cannot continue. Do not repeat a handoff's questions with ask_user.`
  - Vocabulary: alias `ask`, label `Ask you a question`, summary `Shows a question in chat that you answer by choosing an option.`
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(agent): add the ask_user tool`

---

### Task 3: End the run after a question

**Files:**
- Modify: `apps/orchestrator/src/agent/ask-user-tool.ts`, `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts` (`onShouldContinue`)
- Test: `apps/orchestrator/test/ask-user-tool.test.ts`, `apps/orchestrator/test/mod-ai05-execution.test.ts`

**Interfaces — Produces:** `endedOnQuestion(messages: readonly ModelMessage[]): boolean`. True when the last assistant message has an `ask_user` call whose tool message content is `ASK_USER_ACK`, and no user message follows it.

- [ ] **Step 1: Write the failing tests.** Unit: true for an acknowledged call, also beside other calls in the same step; false for a refused call (`INVALID_ARGUMENTS…`), for a call with no result, and once a user message follows. Execution, scripted as in "gives a stalled model one closing call":

```ts
it.each([20, 1])('ends the run on the step that asked (maxSteps %i)', async (maxSteps) => {
  // The adapter calls ask_user on every step, so only the stop rule can end the run.
  const result = await h.start({ maxSteps });
  expect(result.status).toBe('completed');
  expect(result.stoppedBy).toBeUndefined();
  expect(modelCalls).toBe(1);
});
it('lets the model retry a question that was refused', async () => {
  // First call has one option, second call is valid.
  expect(modelCalls).toBe(2);
});
it('settles an approval in the same step first, then ends', async () => {
  // Step 1 calls fixture_action (needs approval) and ask_user.
  expect(parked.status).toBe('interrupted');
  expect(resumed.status).toBe('completed');
  expect(modelCalls).toBe(1);
});
```

- [ ] **Step 2:** Run `pnpm --filter @crewaid/orchestrator exec vitest run test/ask-user-tool.test.ts test/mod-ai05-execution.test.ts`. Expected: FAIL, with more than one model call.
- [ ] **Step 3:** In `onShouldContinue`, directly after `checkpointer.checkpointStep(...)`, return `false` when `endedOnQuestion(ctx.messages)`. It must come before the stall scan and `limits.check()`; say why in a comment.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(agent): end the run once it has asked the person`

---

### Task 4: Withhold the tool while a teammate is waiting

**Files:**
- Create: `apps/orchestrator/src/interbot/owed-requests.ts`
- Modify: `apps/orchestrator/src/interbot/bot-result-relay.service.ts`, `apps/orchestrator/src/chat/run-producer.service.ts` (where `toolSet` is chosen)
- Test: `apps/orchestrator/test/bot-result-relay.integration.test.ts`, `apps/orchestrator/test/proactive-delivery-producer.test.ts`, `apps/orchestrator/test/prisma-allowlist.test.ts` (move the three `owedRequests` entries)

**Interfaces — Produces:**

```ts
export async function owedRequests(
  prisma: PrismaService,
  scope: { readonly userId: string; readonly chainId: string; readonly botId: string },
  inThisRun: ReadonlySet<string>,
): Promise<OwedRequest[]>;
```

Move the query unchanged. It is a plain function because `BotsModule` must not import `InterbotModule`.

- [ ] **Step 1: Write the failing tests.** Relay suite: `owedRequests` returns the request for a teammate asked by a coordinator, and an empty list for that coordinator when the result wakes it. Producer suite: `ask_user` is in the offered tools when `chainId` is null or nothing is owed, and absent when a request is owed and in a proactive delivery.
- [ ] **Step 2:** Run `pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/bot-result-relay.integration.test.ts test/proactive-delivery-producer.test.ts test/prisma-allowlist.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Move the function. In `produce`, when `trigger.chainId !== null`, call it with `new Set([trigger.triggerMessageId])` and drop `ask_user` from the tool set if anything is owed. The instruction bullet follows the offered tools, so it needs no separate change.
- [ ] **Step 4:** Run the same command. Expected: PASS, including every existing relay test.
- [ ] **Step 5:** Commit: `feat(agent): keep questions for the person out of teammate replies`

---

### Task 5: Record which message asked, and read it everywhere

**Files:**
- Create: `apps/orchestrator/src/agent/persistence/open-questions.ts`, `apps/orchestrator/prisma/migrations/20261231120000_asked_message/migration.sql`
- Modify: `packages/shared/src/run-display.ts`, `packages/shared/src/rest.ts` (`BotThreadSchema`), `packages/shared/src/ws.ts` (`RunSettledPayloadSchema`), `apps/orchestrator/prisma/schema.prisma`, `agent/persistence/run-display-decision.ts` (both `updateMany` calls), `agent/persistence/request-reply.ts`, `agent/turn-event.bus.ts`, `agent/turn-event-bridge.service.ts`, `chat/run-settlement.service.ts` (`announceSettled`), `bots/bots.service.ts`, `apps/desktop/src/renderer/chat/uiMessage.ts`
- Test: `run-display.test.ts`, `schemas.test.ts`, `run-display-decision.integration.test.ts`, `bots-messages.integration.test.ts`, `schema-contract.test.ts`, `prisma-allowlist.test.ts`, `apps/desktop/test/uiMessage.test.ts`

**Interfaces — Produces:**

```ts
// run-display.ts
export function callAsksPerson(name: string, input: unknown): boolean; // ask_user, or a handoff with open decisions
export interface RunDisplay { /* existing fields */ readonly askedMessageId: string | null }

// open-questions.ts
export function questionsIn(parts: unknown): readonly { readonly toolCallId: string; readonly questions: readonly Question[] }[];
export async function openQuestionBots(prisma: PrismaService, userId: string, botId?: string): Promise<ReadonlySet<string>>;
export async function isQuestionOpen(
  prisma: PrismaService,
  scope: { readonly userId: string; readonly conversationId: string; readonly sequence: number },
): Promise<boolean>;

// rest.ts and ws.ts
BotThreadSchema.openQuestion: boolean // default false
RunSettledPayloadSchema.openQuestion: boolean // default false
```

Rules:
- `askedMessageId` is the last step with a successful question. An approval alone leaves it null. An `ask_user` call with no result has not asked.
- `isOutputToolCall('ask_user', refused)` is `!refused`, so the card shows when step details are hidden.
- `uiMessage.ts` uses `callAsksPerson` instead of its own copy of the rule.
- The column is `askedMessageId String?`. Do not raise `RUN_DISPLAY_RULE`: no stored run contains `ask_user`, and raising it would mark old handoffs as open questions.
- A question is open when no later message in the conversation (by `sequence`) is a `USER` row with null `taskId` and `routineId`, or has `startsTopic`. `openQuestionBots` ignores running and delegated runs.

- [ ] **Step 1: Write the failing tests**

```ts
// run-display.test.ts
it('names the step that asked, with or without text', () => {
  expect(decideRunDisplay([asks({ hasText: true })], 'completed')).toMatchObject({ askedMessageId: 's1', askMessageIds: ['s1'] });
  expect(decideRunDisplay([asks({ hasText: false })], 'completed')).toMatchObject({ askedMessageId: 's1', askMessageIds: [] });
});
it('does not count a refused question or an approval as asking', () => {
  expect(decideRunDisplay([asks({ failed: true })], 'completed').askedMessageId).toBeNull();
  expect(decideRunDisplay([approval({ hasText: true })], 'interrupted').askedMessageId).toBeNull();
});
```

  Integration, in `bots-messages.integration.test.ts`:
  - `thread.openQuestion` is true after an asking run, false after the person replies, still true after a routine's `USER` row, and false after a new topic.
  - It is never true for another user's bot.
  - A question with no text raises `unreadCount` by one.
  - `findRequestReply` for a run that ended on a question returns the step's text followed by `formatQuestions(...)`, and only the questions when there is no text.
  - `run.settled` carries `openQuestion: true` for that run.

- [ ] **Step 2:** Run `pnpm --filter @crewaid/shared exec vitest run` and `pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/run-display-decision.integration.test.ts test/bots-messages.integration.test.ts test/schema-contract.test.ts test/prisma-allowlist.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. `SAID_TO_PERSON` also accepts `m.id = r."askedMessageId"`. `findRequestReply` also selects runs with an `askedMessageId`; a stored reply still wins within one run. Voice replies and calls then speak the question with no further change.
- [ ] **Step 4:** Run the commands from Step 2, `pnpm --filter @crewaid/desktop exec vitest run test/uiMessage.test.ts`, and `pnpm --filter @crewaid/orchestrator exec prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` with `SHADOW_DATABASE_URL` set. Expected: PASS, no drift.
- [ ] **Step 5:** Commit: `feat(chat): record which message asked the person`

---

### Task 6: The desktop card

**Files:**
- Create: `apps/desktop/src/renderer/components/questions/questionDraft.ts`, `.../questions/QuestionCard.tsx`, `apps/desktop/src/renderer/state/answerRoute.ts`, `apps/desktop/test/questionCard.test.tsx`
- Modify: `components/visuals/HandoffBlock.tsx`, `components/visuals/RightRailHandoffSection.tsx`, `components/tools/ToolCallPart.tsx`, `components/tools/toolPresentation.ts`, `components/WorkingIndicator.tsx`, `App.tsx`, `components/composer/composerState.ts`, `components/composer/Composer.tsx`, `i18n/messages/en/visuals.ts`, `i18n/messages/en/tools.ts`
- Test: also `apps/desktop/test/phase3HandoffAndRail.test.tsx`, `apps/desktop/test/toolCallPart.test.tsx`

**Interfaces — Produces:**

```ts
// questionDraft.ts
export interface QuestionDraft { readonly selected: readonly number[]; readonly otherOpen: boolean; readonly other: string }
export function emptyDrafts(questions: readonly Question[]): readonly QuestionDraft[];
export function toggleOption(questions: readonly Question[], drafts: readonly QuestionDraft[], question: number, option: number): readonly QuestionDraft[];
export function toggleOther(questions: readonly Question[], drafts: readonly QuestionDraft[], question: number): readonly QuestionDraft[];
export function writeOther(drafts: readonly QuestionDraft[], question: number, text: string): readonly QuestionDraft[];
export function sendsOnClick(questions: readonly Question[]): boolean; // exactly one question, single choice
export function readyAnswers(drafts: readonly QuestionDraft[]): readonly QuestionAnswer[] | null; // null until all are answered

// QuestionCard.tsx
export interface QuestionActions { readonly onAnswer: (text: string) => void; readonly awaitingApproval: boolean }
export function QuestionCard(props: { questions: readonly Question[]; answered: boolean; actions?: QuestionActions | undefined }): ReactNode;

// answerRoute.ts
export type AnswerRoute = 'send' | 'queue' | 'ignore' | 'blocked';
export function answerRoute(state: {
  readonly awaitingApproval: boolean; readonly sending: boolean; readonly generating: boolean;
  readonly queued: readonly string[]; readonly text: string;
}): AnswerRoute;
```

`HandoffActions` becomes `{ onOpenDeliverable?, questions?: QuestionActions }`. `onSendDecision`, `onReviewDecision` and `decisionReply` are removed.

Behavior the types do not show:
- One single-choice question uses **buttons**, not radios: arrow keys move a radio selection, which would send an answer the person only passed over. Every other form uses `RadioGroup` or `Checkbox`.
- Opening "Other" on a single choice clears the selected option, and choosing an option closes "Other". On a multiple choice both can stand. "Other" always shows a **Send** button; Enter sends too.
- A `replyText` that differs from the label shows in a `Tooltip`, on hover and focus.
- While `awaitingApproval`, options, Skip and Send are disabled and one line explains why.
- The answered state reuses today's "Decisions · Answered" look and the existing `handoffDecisionsResolved` value.

- [ ] **Step 1: Write the failing tests**

```ts
it('routes an answer', () => {
  const idle = { awaitingApproval: false, sending: false, generating: false, queued: [], text: 'Draft 3' };
  expect(answerRoute(idle)).toBe('send');
  expect(answerRoute({ ...idle, generating: true })).toBe('queue');
  expect(answerRoute({ ...idle, queued: ['earlier note'] })).toBe('queue');
  expect(answerRoute({ ...idle, queued: ['Draft 3'] })).toBe('ignore');
  expect(answerRoute({ ...idle, sending: true })).toBe('ignore');
  expect(answerRoute({ ...idle, awaitingApproval: true, generating: true })).toBe('blocked');
});
```

  Drafts: single choice replaces, multiple choice toggles; blank "Other" text is not an answer; `readyAnswers` is null until the last question is answered.
  Markup: one single-choice question renders `data-question-option="0:0"` buttons, Skip and Other, and no Send; a multiple-choice or two-question card renders a disabled Send; `awaitingApproval` disables the options and shows the explanation; `answered` renders no controls. `ToolCallPart` renders the card for a successful `ask_user` and an ordinary line for a refused one. The handoff block and the rail both render `QuestionCard`.

- [ ] **Step 2:** Run `pnpm --filter @crewaid/desktop exec vitest run test/questionCard.test.tsx test/phase3HandoffAndRail.test.tsx test/toolCallPart.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement. In `App.tsx`, `handleSendDecision` becomes a switch over `answerRoute`. Remove `handleReviewDecision`, the composer's `append` seed mode with its test, and `sendHint` and `reviewThenSendHint` from every locale file. New strings:

| Key | English |
| --- | --- |
| `visuals.question.chooseAny` | Choose any number |
| `visuals.question.recommended` | Recommended |
| `visuals.question.other` | Other… |
| `visuals.question.otherLabel` | Write your own answer |
| `visuals.question.skip` | Skip |
| `visuals.question.send` | Send |
| `visuals.question.settleApproval` | Approve or decline the pending action first, then answer here. |
| `tools.title.askUser` | Asked you a question |

- [ ] **Step 4:** Run the Step 2 command, then `pnpm --filter @crewaid/desktop run test`, `typecheck` and `lint`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(desktop): answer a bot's questions on a card`

---

### Task 7: "Needs you" counts open questions

**Files:**
- Modify: `apps/desktop/src/renderer/state/chatReducer.ts`, `state/sidebarSections.ts`, `components/BotSidebar.tsx`, `i18n/messages/en/sidebar.ts`
- Test: `apps/desktop/test/chatReducer.test.ts`, `sidebarSections.test.ts`, `botSidebar.test.tsx`, `phase3HandoffAndRail.test.tsx`

**Interfaces:**
- Consumes: `thread.openQuestion`, `run.settled` with `openQuestion`
- Produces: `SidebarSection.waiting: readonly { readonly row: BotRowView; readonly reason: 'approval' | 'question' }[]`, replacing `approvalBots` and `needsApproval`. A bot with both has the reason `approval`.

- [ ] **Step 1: Write the failing tests.** Reducer: `run.settled` sets `openQuestion` to the value it carries. `message.created` clears it for a `USER` row without `taskId` and `routineId` and for a row with `startsTopic`, and leaves it for a routine's row. A cleared conversation clears it. Sections: one bot with an open question and one awaiting approval give two `waiting` entries with the right reasons.
- [ ] **Step 2:** Run `pnpm --filter @crewaid/desktop exec vitest run test/chatReducer.test.ts test/sidebarSections.test.ts test/botSidebar.test.tsx test/phase3HandoffAndRail.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement. `sidebar.needsYouLabel` becomes `Open chats waiting on you ({count})`, `sidebar.needsYouPopover` becomes `Waiting on you`, and the new `sidebar.needsYouQuestion` is `Asked you a question`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(desktop): count open questions in Needs you`

---

### Task 8: Telegram

**Files:**
- Create: `apps/orchestrator/src/telegram/telegram-questions.ts`, `apps/orchestrator/test/telegram-questions.test.ts`
- Modify: `apps/orchestrator/src/telegram/telegram-messaging.service.ts` (callbacks, `deliver`, the run-outcome loop)
- Test: `telegram-visuals.test.ts`, `telegram.integration.test.ts`, `prisma-allowlist.test.ts`

**Interfaces:**
- Consumes: `questionsIn`, `isQuestionOpen`, `answerText`, `formatQuestions`, `SKIP_REPLY`
- Produces:

```ts
export type QuestionTap =
  | { readonly kind: 'answer'; readonly sequence: number; readonly option: number } // qo:<sequence>:<option>
  | { readonly kind: 'toggle'; readonly sequence: number; readonly mask: number } // qt:<sequence>:<mask after this tap>
  | { readonly kind: 'send'; readonly sequence: number; readonly mask: number } // qs:<sequence>:<mask>
  | { readonly kind: 'skip'; readonly sequence: number }; // qk:<sequence>
export function questionButtons(sequence: number, questions: readonly Question[], mask?: number): TelegramButton[][] | undefined;
export function parseQuestionTap(data: string): QuestionTap | null;
```

Each toggle button carries the selection that results from tapping it, so nothing is stored between taps. The message `sequence` keeps the data far below 64 bytes. `questionButtons` returns `undefined` for more than one question; those are answered by typing. Count the questions of the whole message, so a row holding a handoff question and an `ask_user` question gets no buttons.

- [ ] **Step 1: Write the failing tests.** Unit: single choice gives one row per option plus Skip; multiple choice prefixes chosen options with `✓ ` and adds `Send`, which is left out while nothing is chosen; every `callback_data` parses back to the same tap; malformed data, a negative number or a mask outside the options gives `null`. Integration:
  - An `ask_user` message arrives as its text plus `formatQuestions(...)`, with buttons. A one-question handoff gets buttons too.
  - A question with no text is delivered, and `[Bot] finished.` is not sent.
  - A tap admits one `USER` message with the `answerText`, removes the buttons and answers `Sent`, or `Queued` when admission is `deferred` or `steered`. A second tap, and a tap after a typed reply, admit nothing and answer `This question was already answered or closed.`
  - A toggle only redraws the buttons. Send with two chosen admits `LinkedIn, X`.
  - With an approval pending, a tap admits nothing and answers `Decide the pending approval first. Use /approvals.`
  - A tap on a message in another user's conversation admits nothing.
- [ ] **Step 2:** Run `pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/telegram-questions.test.ts test/telegram-visuals.test.ts test/telegram.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Load the asked message by `sequence`, scoped to the connection's user, and check ownership, then `isQuestionOpen`, then `awaitingApproval`, before admitting. Send through the same `chat.parse` and `chat.admit` path and the same `tg_` id as a typed message, so a retried job cannot send twice. Extend `visualSummariesForMessage` to return `ask_user` questions whose tool row succeeded; it already matches by `toolCallId`. In the run-outcome loop, skip "finished" when the run has an `askedMessageId`.
- [ ] **Step 4:** Run the same command plus `test/prisma-allowlist.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(telegram): answer a bot's questions with buttons`

---

### Task 9: End to end, decision record, full checks

**Files:**
- Create: `apps/desktop/e2e/question-card.spec.ts`
- Modify: `apps/desktop/e2e/agentic-ux-acceptance.spec.ts` (handoff controls), `docs/DECISIONS.md`

- [ ] **Step 1:** Write the end-to-end test with `stubChat.ts`. It covers: one click sends `Draft 3` and the card shows "Answered"; `dblclick` on an option makes exactly one chat request; a multiple-choice answer sends `LinkedIn, X`; "Other" sends the typed text; a two-question card sends both lines; with the bot awaiting approval no request is made; a draft in the composer survives all of it. Save a screenshot of each form, in light and dark.
- [ ] **Step 2:** Run `pnpm --filter @crewaid/desktop exec playwright test e2e/question-card.spec.ts e2e/agentic-ux-acceptance.spec.ts`. Expected: PASS. Look at the screenshots and compare them with the spec's sketches and `DESIGN.md`.
- [ ] **Step 3:** Add `## D-265 — A bot asks with a card, and asking ends its turn (2026-12-31)`; take the next free number if it is used. Record why the turn ends instead of pausing, that an answer never approves a tool, when the tool is withheld, and that an open question is found by message id.
- [ ] **Step 4:** Run `pnpm pre-review` and `node tools/guard-probes/run-probes.mjs`. Expected: both exit 0.
- [ ] **Step 5:** With a real model, ask a bot something ambiguous and costly, then something trivial. Expected: a card for the first and none for the second. If it asks about both, tighten the Task 2 copy.
- [ ] **Step 6:** Commit: `test(desktop): cover the question card end to end` and `docs: record how bots ask questions`
