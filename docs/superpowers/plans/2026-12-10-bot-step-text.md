# Bot Step Text, Faster Switching and Chat Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bot step text never becomes a chat bubble. Only replies, questions, outputs and notices are bubbles, and only those are downloaded. Switching between bots paints from memory at once and keeps the person's draft and scroll position.

**Architecture:** One pure rule in `packages/shared` decides, per run, which row is the reply, which rows ask the person something, which rows carry output cards, and how many tool calls failed. The orchestrator applies the rule when a run closes and stores the result on `AgentTurn` as ids and counts. Hydration, the sidebar, unread counts, Telegram and the spoken reply all read those stored ids. The desktop folds each request's steps behind one receipt row, loads steps only when the receipt is opened, and keeps every chat in an in-memory store owned above `ChatThread`.

**Tech Stack:** TypeScript (strict), zod (`packages/shared`), NestJS + Prisma/Postgres (`apps/orchestrator`), Electron + React 19 + HeroUI v3 + Tailwind v4 + TanStack AI `StreamProcessor` (`apps/desktop`), vitest 4.1.11.

**Spec:** `docs/superpowers/specs/2026-12-10-bot-step-text-design.md`

## Global Constraints

- Never decide by formatting: "Never decide by formatting (bold, length, keywords). A reply can be bold; a step can be long."
- "A line the person has read as a chat bubble must never disappear or shrink into a fold."
- "Never hide a question to the person, an approval prompt, an output card (D-215), a failure, or a Crewaid notice (SYSTEM rows)."
- "No change to stored messages: no rewriting, no deleting, no new sealed fields." New `AgentTurn` columns hold ids and counts only.
- "The server filters by stored facts, not by content": building a history page never reads or decrypts a step's text or tool result.
- Never query `Message.content` with a `where` other than `{ not: '' }`. Never write messages as nested writes.
- "The model's context is unchanged": only what is sent to the person's app changes.
- `packages/shared`: zero runtime dependencies besides `zod`; every new exported schema gets a valid/invalid fixture pair in `packages/shared/src/schemas.test.ts`.
- Every new or changed Prisma call site gets an entry in `apps/orchestrator/test/prisma-allowlist.test.ts`. Every new parameterized route carries `@OwnedResource` and passes `test/ownership-route-coverage.test.ts`.
- New `AgentTurn` columns come with a migration (CI runs `prisma migrate diff --exit-code`) and a `test/schema-contract.test.ts` update.
- Desktop strings go in `apps/desktop/src/renderer/i18n/messages/en/*.ts`. Only `renderer/chat/chatTranscript.ts` and `renderer/chat/crewaidChat.ts` may import TanStack (D-256).
- The switching cache is memory only (no disk). It is cleared on sign-out, account or server change, and credential change.
- Cached content cannot act: approval buttons and queued sends wait for the live hydrate.
- Strict TS: no `any`, no `as never` in production code. Exact dependency pins (no new dependencies are needed).
- Comments explain why the code has its shape, never who asked or ticket ids.
- Commit trailer on every commit:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
  `Claude-Session: https://claude.ai/code/session_0173ot8aqpbw1ASQeZhLS2wt`.

## Review Focus

1. **The stored reply was deleted** (D-147 single-message delete). Hydrate, the receipt, the sidebar preview and Telegram must not fail. The request shows its receipt with no reply, and the sidebar falls back to the person's last message. Test owned by Task 5 and Task 7.
2. **Switching away from a bot mid-run and back.** The cached copy is stale. It must paint at once, then merge with the hydrate and the joined live stream without showing the step text as a bubble or showing the reply twice. Test owned by Task 13.
3. **One history page mixes decided runs and runs from before this change.** An undecided run falls back to sending all its rows, which the desktop classifies itself. The page still counts shown items. Test owned by Task 5.
4. **Text beside an approval request, after the approval is answered** and the resumed run completes. The text stays a bubble and is never demoted to a step. Test owned by Task 4.
5. **A request cut by the continuation cap, then answered by the summary run.** The receipt covers every run of the request, the summary is the reply, and the unread badge, Telegram and the spoken reply count it once. Test owned by Task 9.

---

## File Structure

**packages/shared**
- Create `src/run-display.ts`: the rule (`decideRunDisplay`), the D-215 output predicate (`isOutputToolCall`), the tool failure test (`toolResultFailed`) and the handoff test (`visualAsksPerson`).
- Modify `src/rest.ts`: hydrate `view`, message `display`, `RequestReceiptSchema`, the steps and tool-result routes, and `lastReadAt` on the bot's thread.

**apps/orchestrator**
- Create `src/agent/persistence/run-display-decision.ts`: reads one run's rows and interrupts, applies the rule, and writes the columns. Also holds the lazy decider for runs closed before this change.
- Create `src/agent/persistence/request-reply.ts`: finds the stored reply of a request. Used by settlement, voice and Telegram.
- Create `src/agent/persistence/owned-chat-steps.ts`: the steps and tool-result reads for the new routes.
- Modify `owned-run-boundary.ts`, `owned-tanstack-persistence.ts` (`closeAnsweredParentRun`), `prisma-message-store.ts` (`loadForOperator`), `owned-chat-hydration.ts`, `chat/chat-delivery.controller.ts` and `chat-delivery.service.ts`, `chat/run-settlement.service.ts`, `voice/spoken-reply.service.ts`, `bots/bots.service.ts`, `telegram/telegram-messaging.service.ts`, `agent/turn-limits.ts`, `chat/run-producer.service.ts`, `agent/execution/run-lifecycle-middleware.ts`, `agent/execution/execution-backend.port.ts`, `prisma/schema.prisma` and a new migration.

**apps/desktop (src/renderer)**
- Create `chat/threadStore.ts`, which replaces `chat/threadPreviewCache.ts`.
- Create `components/transcript/WorkReceipt.tsx`: the receipt part renderer.
- Create `api/chatSteps.ts`: the steps and tool-result fetches.
- Modify `chat/uiMessage.ts`, `chat/chatTranscript.ts`, `chat/crewaidChat.ts`, `chat/ChatThread.tsx`, `App.tsx`, `components/Transcript.tsx`, `components/WorkingIndicator.tsx`, `components/transcript/TranscriptStates.tsx`, `components/transcript/useTranscriptScroll.ts`, `components/composer/Composer.tsx`, `components/tools/toolPresentation.ts` and `i18n/messages/en/transcript.ts`.

**Docs**: `docs/DECISIONS.md` (D-259) and `DESIGN.md`.

---

### Task 1: The shared rule

**Files:**
- Create: `packages/shared/src/run-display.ts`
- Create: `packages/shared/src/run-display.test.ts`
- Modify: `packages/shared/src/index.ts` (re-export with a `.js` suffix)
- Modify: `apps/desktop/src/renderer/components/tools/toolPresentation.ts:402-415` (`isUserOutput` delegates)
- Modify: `apps/desktop/src/renderer/components/tools/toolPresentation.ts:145-170` (`displayStatus` uses `toolResultFailed` for its `isError`/`successful` branch)

**Interfaces:**
- Produces (all exported from `@crewaid/shared`):
  ```ts
  export const RUN_DISPLAY_RULE = 1;
  export type RunDisplayStatus = 'running' | 'interrupted' | 'completed' | 'failed' | 'aborted';
  export interface RunToolCall {
    readonly id: string;              // the model's toolCallId
    readonly name: string;
    readonly input: unknown;          // parsed arguments
    readonly resultMessageId: string | null; // the TOOL row answering it
    readonly failed: boolean;         // result errored or the approval was denied
    readonly approvalRequested: boolean;
  }
  export interface RunStep { readonly id: string; readonly hasText: boolean; readonly toolCalls: readonly RunToolCall[] }
  export type MessageDisplay = 'reply' | 'ask' | 'output' | 'step';
  export interface RunDisplay {
    readonly replyMessageId: string | null;
    readonly askMessageIds: readonly string[];
    readonly outputMessageIds: readonly string[];
    readonly failedSteps: number; // tool calls whose `failed` is true
  }
  export function decideRunDisplay(steps: readonly RunStep[], status: RunDisplayStatus): RunDisplay;
  export function messageDisplay(messageId: string, display: RunDisplay): MessageDisplay;
  export function isOutputToolCall(name: string, refused: boolean): boolean;
  export function toolResultFailed(name: string, output: unknown): boolean;
  export function visualAsksPerson(input: unknown): boolean;
  ```
- Rule, from the spec ("The Rule"):
  - The reply exists only when `status === 'completed'` and the last step has no tool calls. It is the last step with `hasText`, scanning back over all steps (it may sit beside a tool call before an empty final step).
  - Ask: a step with text and a call with `approvalRequested`, or a `present_visual` call where `visualAsksPerson(input)` is true. This holds whatever the status. The reply id never appears in the ask list.
  - Output: a step (not reply, not ask) holding a call where `isOutputToolCall(name, failed)` is true, plus the `resultMessageId` of every output call and every ask call.
- `visualAsksPerson`: true when `PresentVisualInputSchema.safeParse(input)` succeeds and a block has `kind: 'handoff'` with a non-empty `waitingOnYou` (`packages/shared/src/visuals.ts:378, 464`). Never decided by matching text.
- `isOutputToolCall` must agree with the desktop's current `isUserOutput` for every tool name. Name-only works because the connected-app actions it lists are always namespaced with `__`.

- [ ] **Step 1: Write the failing tests** in `run-display.test.ts`:

```ts
const step = (id: string, hasText: boolean, ...toolCalls: RunToolCall[]): RunStep => ({ id, hasText, toolCalls });
const call = (name: string, over: Partial<RunToolCall> = {}): RunToolCall => ({
  id: `c-${name}`, name, input: {}, resultMessageId: `r-${name}`, failed: false, approvalRequested: false, ...over,
});

it('the reply is the last text of a run that finished on its own', () => {
  expect(decideRunDisplay([step('a', true, call('browser_click')), step('b', true)], 'completed').replyMessageId).toBe('b');
});
it('a completed run whose last step calls a tool has no reply', () => {
  expect(decideRunDisplay([step('a', true, call('browser_click'))], 'completed').replyMessageId).toBeNull();
});
it('the reply may sit beside a tool call before an empty final step', () => {
  expect(decideRunDisplay([step('a', true, call('schedule_followup')), step('b', false)], 'completed').replyMessageId).toBe('a');
});
it.each(['running', 'interrupted', 'failed', 'aborted'] as const)('a %s run has no reply', (status) => {
  expect(decideRunDisplay([step('a', true)], status).replyMessageId).toBeNull();
});
it('text beside an approval request is an ask, whatever the status', () => {
  const d = decideRunDisplay([step('a', true, call('fs_delete', { approvalRequested: true }))], 'interrupted');
  expect(d.askMessageIds).toEqual(['a']);
  expect(d.outputMessageIds).toContain('r-fs_delete');
});
it('text beside a handoff with open decisions is an ask', () => {
  const handoff = { blocks: [{ kind: 'handoff', outcome: 'Shortlist ready', waitingOnYou: [
    { id: 'plan', question: 'Which plan?', options: [{ label: 'Pro', replyText: 'Go with Pro' }] } ] }] };
  expect(decideRunDisplay([step('a', true, call('present_visual', { input: handoff })), step('b', true)], 'completed').askMessageIds).toEqual(['a']);
});
it('an output call puts its step and result rows in outputMessageIds; a refused visual does not', () => {
  const d = decideRunDisplay([step('a', true, call('preview_email')), step('b', true, call('present_visual', { failed: true })), step('c', true)], 'completed');
  expect(d.outputMessageIds).toEqual(['a', 'r-preview_email']);
});
it('failedSteps counts failed tool calls', () => {
  expect(decideRunDisplay([step('a', true, call('x', { failed: true }), call('y', { failed: true })), step('b', true)], 'completed').failedSteps).toBe(2);
});
it('messageDisplay maps ids to reply, ask, output and step', () => {
  const d = { replyMessageId: 'r', askMessageIds: ['a'], outputMessageIds: ['o'], failedSteps: 0 };
  expect(['r', 'a', 'o', 's'].map((id) => messageDisplay(id, d))).toEqual(['reply', 'ask', 'output', 'step']);
});
it('visualAsksPerson is false for a handoff with nothing waiting and for input that is not a visual', () => {
  expect(visualAsksPerson({ blocks: [{ kind: 'handoff', outcome: 'Done' }] })).toBe(false);
  expect(visualAsksPerson('not a visual')).toBe(false);
});
it.each([
  ['read_template', false, true], ['preview_email', false, true], ['present_visual', false, true],
  ['present_visual', true, false], ['GMAIL__GMAIL_SEND_EMAIL', false, true], ['browser_click', false, false], ['fs_write', false, false],
])('isOutputToolCall(%s, refused=%s) is %s', (name, refused, expected) => {
  expect(isOutputToolCall(name, refused)).toBe(expected);
});
it('toolResultFailed reads isError and a connected app successful=false', () => {
  expect(toolResultFailed('x', { isError: true })).toBe(true);
  expect(toolResultFailed('GMAIL__GMAIL_SEND_EMAIL', { successful: false })).toBe(true);
  expect(toolResultFailed('browser_click', { successful: false })).toBe(false);
});
```

- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/shared exec vitest run src/run-display.test.ts`
  Expected: FAIL, `decideRunDisplay` is not exported.

- [ ] **Step 3: Implement `run-display.ts`.** Move `USER_OUTPUT_ACTIONS` and `isResourceAction` from `toolPresentation.ts` into it (export `isResourceAction`). Re-export from `index.ts`. In `toolPresentation.ts`, make `isUserOutput` return `isOutputToolCall(row.toolName, status === 'error' || status === 'denied')` and import `isResourceAction` from `@crewaid/shared`.

- [ ] **Step 4: Run the shared tests and the desktop tool tests**
  Run: `pnpm --filter @crewaid/shared test && pnpm --filter @crewaid/desktop exec vitest run test/toolCallPart.test.tsx test/resourcePresentation.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit** with `feat(shared): one rule for which bot text is the reply`.

---

### Task 2: Wire schemas

**Files:**
- Modify: `packages/shared/src/rest.ts` (`ChatHydrateQuerySchema` :394, `ChatHydrationSchema` :404, `CrewaidMessageMetadataSchema` :473, `BotThreadSchema` :170, and the route table at :1734)
- Test: `packages/shared/src/schemas.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // ChatHydrateQuerySchema gains: view: z.enum(['slim', 'full']).optional()   // absent = full, so an older desktop keeps working
  export const MessageDisplaySchema = z.enum(['reply', 'ask', 'output', 'step']);
  // CrewaidMessageMetadataSchema gains: display: MessageDisplaySchema.optional()
  export const RequestReceiptSchema = z.object({
    triggerId: z.string().min(1).max(128),
    runIds: z.array(z.string().min(1).max(128)).min(1),
    startedAt: z.coerce.date(),
    endedAt: z.coerce.date().nullable(),
    workingMs: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  });
  // ChatHydrationSchema gains: receipts: z.array(RequestReceiptSchema).default([])
  export const ChatStepsQuerySchema = z.object({ threadId: z.string().min(1).max(128), triggerId: z.string().min(1).max(128) }).strict();
  export const ChatStepsResponseSchema = z.object({
    messages: z.array(JsonSchema),
    cut: z.array(z.object({ messageId: z.string().min(1), bytes: z.number().int().nonnegative() })),
  });
  export const ChatToolResultQuerySchema = z.object({ threadId: z.string().min(1).max(128), messageId: z.string().min(1).max(128) }).strict();
  export const ChatToolResultResponseSchema = z.object({ message: JsonSchema });
  export const STEP_PREVIEW_CHARS = 4000;
  // BotThreadSchema gains: lastReadAt: z.coerce.date().nullable().default(null)
  // ROUTES.bots gains: chatSteps: 'GET /bots/:id/chat/steps', chatToolResult: 'GET /bots/:id/chat/tool-result'
  ```

- [ ] **Step 1: Add fixture pairs** to `schemas.test.ts` for `MessageDisplaySchema`, `RequestReceiptSchema` (invalid: `runIds: []`), `ChatStepsQuerySchema` (invalid: an extra key), `ChatStepsResponseSchema` (invalid: `bytes: -1`), `ChatToolResultQuerySchema`, and `ChatToolResultResponseSchema`. Add cases for the changed schemas: a hydrate query with `view: 'slim'` passes and `view: 'brief'` fails; `ChatHydrationSchema` without `receipts` parses to `receipts: []`; `BotThreadSchema` without `lastReadAt` parses to `null`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/shared exec vitest run src/schemas.test.ts`
  Expected: FAIL on the new schema names.
- [ ] **Step 3: Implement the schemas** above in `rest.ts` and export them.
- [ ] **Step 4: Run the shared package tests**
  Run: `pnpm --filter @crewaid/shared test`
  Expected: PASS. Then run `pnpm typecheck` and fix any type errors this causes in the orchestrator or desktop.
- [ ] **Step 5: Commit** with `feat(shared): slim history, receipts and steps route schemas`.

---

### Task 3: AgentTurn columns

**Files:**
- Modify: `apps/orchestrator/prisma/schema.prisma` (`model AgentTurn`, :679)
- Create: `apps/orchestrator/prisma/migrations/20261210120000_run_display/migration.sql`
- Test: `apps/orchestrator/test/schema-contract.test.ts` (`AgentTurn` field list at :266)

**Interfaces:**
- Produces these columns on `AgentTurn`, each with a one-line why comment:
  ```prisma
  replyMessageId   String?
  askMessageIds    String[]    @default([])
  outputMessageIds String[]    @default([])
  failedSteps      Int         @default(0)
  displayRule      Int?        // RUN_DISPLAY_RULE that decided the four fields above; null = not decided
  displayStatus    TurnStatus? // the status they were decided for; a later status change makes them stale
  ```
  No foreign key on `replyMessageId`. A deleted message leaves a dangling id, which every reader treats as "no reply".

- [ ] **Step 1: Add the six names** to the `AgentTurn` list in `schema-contract.test.ts`, plus `it('AgentTurn display columns are ids and counts only')`. That test asserts `replyMessageId String?`, `askMessageIds String[]`, `outputMessageIds String[]`, `failedSteps Int @default(0)`, `displayRule Int?` and `displayStatus TurnStatus?`.
- [ ] **Step 2: Run it and see it fail**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/schema-contract.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Edit the schema, then generate the migration** with `pnpm --filter @crewaid/orchestrator exec prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --script > prisma/migrations/20261210120000_run_display/migration.sql` (with `SHADOW_DATABASE_URL` set as in `.github/workflows/ci.yml:141`). Then run `pnpm db:generate`.
- [ ] **Step 4: Verify**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/schema-contract.test.ts`, then `pnpm db:deploy`, then `pnpm --filter @crewaid/orchestrator exec prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` (with `SHADOW_DATABASE_URL` set).
  Expected: PASS and no diff.
- [ ] **Step 5: Commit** with `feat(orchestrator): store each run's reply id on the run`.

---

### Task 4: Decide at close, and lazily for older runs

**Files:**
- Create: `apps/orchestrator/src/agent/persistence/run-display-decision.ts`
- Modify: `apps/orchestrator/src/agent/persistence/owned-run-boundary.ts:88-125` (call after the `UPDATE "AgentTurn"`, in the same transaction)
- Modify: `apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts:690-703` (`closeAnsweredParentRun`: re-decide the parent when `closed.count === 1`)
- Test: `apps/orchestrator/test/run-display-decision.integration.test.ts`
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`

**Interfaces:**
- Consumes `decideRunDisplay` and `RUN_DISPLAY_RULE` (Task 1), and the columns (Task 3).
- Produces:
  ```ts
  export type RunScope = { readonly userId: string; readonly botId: string; readonly threadId: string; readonly runId: string };
  /** Reads the run's own-bot BOT rows and TOOL rows (sequence order) and its RunInterrupts, applies the rule, writes the six columns. */
  export async function recordRunDisplay(tx: Prisma.TransactionClient, scope: RunScope, status: TurnStatus): Promise<RunDisplay>;
  /** Decides closed runs of the thread whose displayRule or displayStatus is stale, newest first, up to `limit` (default 100), one transaction each. Returns how many it decided. */
  export async function decideStaleRuns(prisma: PrismaService, scope: Omit<RunScope, 'runId'>, limit?: number): Promise<number>;
  ```
- Building `RunStep`s: one own-bot BOT row is one step. `hasText` is `projectPublicSpeech(row.content).trim() !== ''`. Tool calls come from the row's stored `toolCalls`, matched to TOOL rows by `toolCallId`. A call has `failed` when the TOOL message has `error` or `toolResultFailed(name, parsedContent)` is true. A call has `approvalRequested` when a `RunInterrupt` of the run has a `ToolApprovalRequestSchema.safeParse(payload)` with that `toolCallId`, in any status. Rows from other bots (`fromBotId !== botId`) are not steps.
- TurnStatus to rule status: `completed` stays `completed`; `failed` and `aborted` stay as they are; `interrupted` stays `interrupted`; `running` stays `running`.
- Stale means `displayRule IS DISTINCT FROM RUN_DISPLAY_RULE OR displayStatus IS DISTINCT FROM status`, and status is not `running`.

- [ ] **Step 1: Write the failing integration tests.** They use the `mod-ai06-owned-harness.ts` / `chat-fixture.ts` seeding helpers and require `DATABASE_URL`:
  - `stores the last text of a run that finished on its own as its reply`: seed a step with text plus `browser_click` and its TOOL row, then a final text step; close completed. Expect `replyMessageId` to be the final row, `displayRule` to be 1, and `displayStatus` to be `completed`.
  - `a ceiling stop stores no reply`: the last step calls a tool, close completed. Expect `replyMessageId` null.
  - `counts failed tool calls`: two TOOL rows with `{ isError: true }`. Expect `failedSteps` to be 2.
  - `an approval step stays an ask after the resumed run completes` (Review Focus 4): a parent step with text plus a call with a `RunInterrupt`. Close interrupted, then answer with `closeAnsweredParentRun` as `completed`. Expect the parent's `askMessageIds` to equal `[stepId]` and `displayStatus` to be `completed`.
  - `decideStaleRuns decides runs closed before this change and skips running ones`: seed two closed runs with null columns and one running run. Expect a return of 2.
  - `never reads another user's run`: `recordRunDisplay` with a foreign `userId` writes nothing.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/run-display-decision.integration.test.ts`
  Expected: FAIL, the module is missing.
- [ ] **Step 3: Implement it.** Call `recordRunDisplay(tx, { ...lease's ids }, next)` in `close` only when `changed === 1`. Add allowlist entries for each new call site (`recordRunDisplay`: `tx.message.findMany`, `tx.runInterrupt.findMany`, `tx.agentTurn.updateMany`; `decideStaleRuns`: `prisma.agentTurn.findMany`), each scoped by `bot: { userId }`.
- [ ] **Step 4: Run the new suite and the run boundary suites**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/run-display-decision.integration.test.ts test/mod-ai06-boundary.integration.test.ts test/mod-ai06-owned-resume.integration.test.ts test/prisma-allowlist.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit** with `feat(orchestrator): decide each run's reply when it closes`.

---

### Task 5: Slim history

**Files:**
- Modify: `apps/orchestrator/src/agent/persistence/prisma-message-store.ts` (`loadForOperator`)
- Modify: `apps/orchestrator/src/agent/persistence/owned-chat-hydration.ts`
- Modify: `apps/orchestrator/src/agent/persistence/transcript.ts` (`crewaidMetadataOf` carries `display`)
- Test: `apps/orchestrator/test/mod-ai08-operator-hydrate.integration.test.ts` (extend)
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`

**Interfaces:**
- Consumes the Task 2 schemas and the Task 4 `decideStaleRuns` and columns.
- Produces: `GET /bots/:id/chat?threadId=&view=slim` returns `ChatHydration` with `receipts`, and every own-bot BOT row in it carries `metadata.crewaid.display`.
  - `loadForOperator(scope, { limit, before, view: 'slim' | 'full' })`.
  - Slim selects rows by stored facts only:
    ```sql
    m.author IN ('USER','SYSTEM') OR m."runId" IS NULL OR m."fromBotId" IS DISTINCT FROM <botId>
    OR r."displayRule" IS NULL                -- undecided: send all its rows (Review Focus 3)
    OR m.id = r."replyMessageId" OR m.id = ANY(r."askMessageIds") OR m.id = ANY(r."outputMessageIds")
    ```
    It uses `LEFT JOIN "AgentTurn" r ON r.id = m."runId"` and excludes the active run's rows, as today. `limit` counts these selected rows.
  - The selection runs as a raw id query (no `content` in any `WHERE`). Then `message.findMany({ where: { id: { in: ids } } })` reads and decrypts only those rows.
  - `display` on a decided run's row is `messageDisplay(id, stored)`. In full view, rows of decided runs get `'step'` where the rule says so. Undecided runs get no `display`.
  - `receipts`: one per `triggerMessageId` among the page's runs. `runIds` lists all closed runs of that trigger. `steps` is the sum of `stepIndex`, `failed` the sum of `failedSteps`, `workingMs` the sum. `startedAt` is the minimum and `endedAt` the maximum (null while one is still running). Built from `AgentTurn` columns only.
  - The hydration calls `decideStaleRuns` first.
  - Full view (and absent `view`) is today's response plus `display` and `receipts`.

- [ ] **Step 1: Write the failing tests** in the operator hydrate suite:
  - `slim history sends replies, asks, outputs, notices and the person's messages, never step rows`: seed one request with three text steps (two calling tools) and a reply. Expect the response message ids to equal `[trigger, reply]` and `reply.metadata.crewaid.display` to be `'reply'`.
  - `slim history never reads step content`: spy on the store's decrypt path (or count `message.findMany` rows). Expect step ids never to be read.
  - `a page counts shown items`: 200 step rows plus 3 replies with `limit=2`. Expect 2 replies and `page.truncated` true.
  - `receipts summarize every run of a request`: two runs of one trigger with `stepIndex` 5 and 7 and `failedSteps` 1 and 1. Expect a receipt with `{ steps: 12, failed: 2, runIds: [both] }`.
  - `a run from before this change falls back to all its rows` (Review Focus 3): one undecided run whose rows predate it, beyond the `decideStaleRuns` limit (seed with `limit` 0 in the test). Expect all its rows with no `display`.
  - `a deleted reply leaves the receipt and no reply bubble` (Review Focus 1): delete the reply row through the D-147 route, then hydrate. Expect the receipt present and no BOT row.
  - `full view is unchanged apart from display and receipts`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/mod-ai08-operator-hydrate.integration.test.ts`
- [ ] **Step 3: Implement it.** Then **measure**: on a seeded thread of 300 steps and 20 replies, log the response bytes and rows read for one page in full and slim view. Keep the numbers for the D-259 entry (Task 15).
- [ ] **Step 4: Run the hydrate, join, cutover and allowlist suites**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/mod-ai08-operator-hydrate.integration.test.ts test/mod-ai07-chat-join.integration.test.ts test/mod-ai17-thread-cutover.integration.test.ts test/prisma-allowlist.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit** with `feat(orchestrator): history sends only what the chat shows`.

---

### Task 6: Steps on demand

**Files:**
- Create: `apps/orchestrator/src/agent/persistence/owned-chat-steps.ts`
- Modify: `apps/orchestrator/src/chat/chat-delivery.controller.ts` (two `@Get` handlers)
- Modify: `apps/orchestrator/src/chat/chat-delivery.service.ts`
- Test: `apps/orchestrator/test/chat-steps.integration.test.ts`
- Modify: `apps/orchestrator/test/prisma-allowlist.test.ts`, and `public-route-coverage.test.ts` if it lists route strings

**Interfaces:**
- Consumes the Task 2 schemas and `fromTranscriptRowForOperator`.
- Produces:
  ```ts
  // GET /bots/:id/chat/steps?threadId&triggerId   @OwnedResource('bot')  -> ChatStepsResponse
  export async function loadOwnedSteps(prisma: PrismaService, scope: { userId: string; botId: string; threadId: string }, triggerId: string): Promise<ChatStepsResponse>;
  // GET /bots/:id/chat/tool-result?threadId&messageId   @OwnedResource('bot')  -> ChatToolResultResponse (404 when not a TOOL row of this thread)
  export async function loadOwnedToolResult(prisma: PrismaService, scope: { userId: string; botId: string; threadId: string }, messageId: string): Promise<ChatToolResultResponse>;
  ```
- `loadOwnedSteps` returns every own-bot BOT and TOOL row of the closed runs of that trigger, in sequence order, with `display` set. Rows of a running run are left out, because the live stream has them. A TOOL row whose content is longer than `STEP_PREVIEW_CHARS` is cut to that length and listed in `cut` with its full byte size. Reasoning is dropped as in hydrate.

- [ ] **Step 1: Write the failing tests**:
  - `returns a request's steps in order across its runs`.
  - `cuts a large tool result and lists it in cut`: a 20 000-char result. Expect content length `STEP_PREVIEW_CHARS` and `cut[0].bytes` to be 20000.
  - `tool-result returns the full content`.
  - `another user's bot is 404/403` for both routes, using the ownership HTTP fixture.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/chat-steps.integration.test.ts`
- [ ] **Step 3: Implement it.** Declare both routes before the `@Get('chat')` handler so Nest matches the longer paths, and parse queries with the shared schemas. Add allowlist entries.
- [ ] **Step 4: Run the new suite and the route audit suites**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/chat-steps.integration.test.ts test/ownership-route-coverage.test.ts test/public-route-coverage.test.ts test/ownership-http.integration.test.ts test/prisma-allowlist.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit** with `feat(orchestrator): load a request's steps when its receipt opens`.

---

### Task 7: Sidebar preview, unread and lastReadAt

**Files:**
- Create: `apps/orchestrator/src/agent/persistence/request-reply.ts`
- Modify: `apps/orchestrator/src/bots/bots.service.ts` (`list` :97, `previews` :136, `unreadCounts` :187)
- Test: `apps/orchestrator/test/bots-messages.integration.test.ts` (extend) and `test/d131-groups-http.integration.test.ts` (unread)

**Interfaces:**
- Produces:
  ```ts
  /** The newest stored reply among the runs answering this trigger, or null. Ignores a reply id whose message no longer exists. */
  export async function findRequestReply(client: PrismaService | Prisma.TransactionClient, scope: { userId: string; botId: string; threadId: string }, triggerMessageId: string): Promise<{ id: string; content: string } | null>;
  ```
- `previews` changes. Today it takes the last non-empty USER/BOT row. It now takes the last non-empty row that is a USER row, a BOT row with `runId IS NULL`, a BOT row from another bot, or a BOT row whose id is its run's `replyMessageId` or in its `askMessageIds`. This is a raw SQL join on `AgentTurn`, with no content filter other than `<> ''`.
- `unreadCounts` counts runs after `lastReadAt` that have a `replyMessageId` or a non-empty `askMessageIds`, plus BOT rows without a run. It still uses `DISTINCT COALESCE(runId, id)`.
- `list` returns `thread.lastReadAt`.

- [ ] **Step 1: Write the failing tests**:
  - `the sidebar quotes the reply, not the last step`: a run with steps and a reply, then a later run with only steps (a ceiling stop). Expect the preview text to be the reply.
  - `a deleted reply falls back to the person's message` (Review Focus 1).
  - `a run of pure steps is not unread`: expect `unreadCount` 0. After a run with a reply, expect 1.
  - `the bot list carries lastReadAt`: null before any read, then a Date after `POST /bots/:id/read`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/bots-messages.integration.test.ts test/d131-groups-http.integration.test.ts`
- [ ] **Step 3: Implement it and update the allowlist.**
- [ ] **Step 4: Run the same suites plus `test/prisma-allowlist.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(orchestrator): sidebar and unread read the stored reply`.

---

### Task 8: Telegram, settlement relay and spoken reply send only the reply

**Files:**
- Modify: `apps/orchestrator/src/telegram/telegram-messaging.service.ts:735-790` (`deliver`)
- Modify: `apps/orchestrator/src/chat/run-settlement.service.ts:418-429` (`announceSettled` reply lookup)
- Modify: `apps/orchestrator/src/voice/spoken-reply.service.ts:79-100`
- Test: `apps/orchestrator/test/telegram-visuals.test.ts` (its `service.deliver` harness), `test/run-settlement-waiting-trigger.test.ts`, and a new `test/spoken-reply-source.test.ts`

**Interfaces:**
- Consumes `findRequestReply` (Task 7) and the columns.
- Telegram `deliver`: select `id`, `runId` and `run: { select: { status, replyMessageId, askMessageIds } }`. A row is sent when `runId === null`, when it is the run's reply, or when it is in its asks. The cursor still advances past every row, so steps are skipped once and never re-scanned. The existing "finished" and "work stopped" lines are unchanged.
- `announceSettled` and `SpokenReplyService` replace their "last non-empty BOT row of the trigger" query with `findRequestReply`.

- [ ] **Step 1: Write the failing tests**:
  - `telegram sends one message for a run with ten steps and a reply`: expect `api.text` called once, with the reply.
  - `telegram still sends a run's ask text`.
  - `the settled event carries the stored reply, not the last step`: a ceiling-stopped request. Expect `reply` null.
  - `the spoken reply reads the stored reply`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it.** Update allowlist entries whose `select`, scope or operation changed.
- [ ] **Step 4: Run the three suites plus `test/prisma-allowlist.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(orchestrator): telegram and voice deliver only the reply`.

---

### Task 9: A summary when a request ends without a reply

**Files:**
- Modify: `apps/orchestrator/src/agent/turn-limits.ts` (add the instruction)
- Modify: `apps/orchestrator/src/chat/chat-run.types.ts` (`ProducedTrigger` and `StoredTriggerStarter` trigger gain `closing?: true`)
- Modify: `apps/orchestrator/src/chat/run-producer.service.ts:181` and `chat-send.service.ts:676` (pass `closing` through, and `maxSteps: 1` when set)
- Modify: `apps/orchestrator/src/agent/execution/execution-backend.port.ts:74` (`ExecutionRequest.closing?: true`)
- Modify: `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts:173` (`buildStallCloseMiddleware(state, closing)`)
- Modify: `apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts:359`
- Modify: `apps/orchestrator/src/chat/run-settlement.service.ts` (`settle` :116-131, `continueAfterLimit` :455)
- Test: a new `apps/orchestrator/test/run-settlement-summary.test.ts` (modelled on `test/run-settlement-retry.test.ts`), `test/p0-capping-and-stall.test.ts`, and `test/run-display-decision.integration.test.ts` for the Review Focus 5 case

**Interfaces:**
- Produces:
  ```ts
  // turn-limits.ts
  export function noReplySummaryInstruction(): string; // "Your work on this request has stopped. In 1–3 short lines tell the person what got done and what is left. Do not call tools."
  // buildStallCloseMiddleware(state: RunExecutionState, closing: boolean): tools are refused from the first call when closing
  ```
- Behaviour: when `continueAfterLimit` refuses with `disabled` or `exhausted`, the limit notice is posted as today. Then `runStored(..., { id: trigger.triggerMessageId, ..., continuation: noReplySummaryInstruction(), closing: true })` starts one run under the same trigger.
  - If it starts, `settle` returns without `announceSettled`; the summary run's own settle announces it.
  - If it returns null, settlement announces as today.
  - No summary on Stop (`signal.aborted`), on `busy`, on a stall, or after a failed run.
  - A summary run never asks for another summary: `closing` runs skip `continueAfterLimit`.

- [ ] **Step 1: Write the failing tests**:
  - `an exhausted request asks for one tool-less summary run`: with `AGENT_MAX_CONTINUATIONS=1` and a second ceiling stop, expect `runStored` called with `closing: true` and the summary instruction, and expect the limit notice posted.
  - `no summary after Stop or busy`.
  - `the closing run refuses tools from its first call`: the middleware `onConfig` returns `{ tools: [] }`.
  - `the summary is the request's reply and counts once` (Review Focus 5). Integration: two runs (a ceiling stop, then the summary with text and no tool calls) under one trigger. Expect `findRequestReply` to return the summary, `unreadCount` 1, Telegram to send one message, and the hydrate to have one receipt with both run ids.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it.** The summary uses the bot's own model (builder's call: it has the context).
- [ ] **Step 4: Run the settlement, capping and new suites.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(orchestrator): ask for a short summary when work stops without a reply`.

---

### Task 10: Desktop projection: steps leave the bubbles

**Files:**
- Modify: `apps/desktop/src/renderer/chat/uiMessage.ts` (`parts()`, `groups()`, `createTranscriptProjection`, `toTranscript`)
- Modify: `apps/desktop/src/renderer/chat/chatTranscript.ts:30` (`toRows` never merges across display roles)
- Modify: `apps/desktop/src/renderer/chat/crewaidChat.ts` (`hydrate` sends `view`, keeps `receipts`, and computes the display of a live run when it ends)
- Modify: `apps/desktop/src/renderer/state/transcriptRows.ts` (a new `WorkReceiptPart` type)
- Rewrite: `apps/desktop/test/transcriptReply.oracle.test.ts`
- Test: `apps/desktop/test/uiMessage.test.ts`, `test/crewaidChat.test.ts`, `test/messageMenu.test.tsx`

**Interfaces:**
- Consumes `decideRunDisplay`, `messageDisplay`, `MessageDisplay` and `RequestReceipt` (Tasks 1 and 2).
- Produces:
  ```ts
  // state/transcriptRows.ts
  export interface WorkReceiptPart {
    readonly type: 'work-receipt';
    readonly triggerId: string;
    readonly runIds: readonly string[];
    readonly startedAt: number;
    readonly workingMs: number;
    readonly steps: number;
    readonly failed: number;
    readonly live: boolean;
    /** Step rows already held (full view, or a live run); empty in slim view until opened. */
    readonly stepMessageIds: readonly string[];
    readonly [key: string]: unknown;
  }
  // chat/uiMessage.ts: toTranscript and the projection take receipts
  export function toTranscript(messages: readonly UIMessage[], botId: string, generating: boolean, receipts?: readonly RequestReceipt[]): TranscriptMessage[];
  // chat/crewaidChat.ts
  readonly receipts: () => readonly RequestReceipt[];
  setView(view: 'slim' | 'full'): Promise<void>; // re-hydrates when it changes
  ```
- Display per own-bot BOT row: `metadata.crewaid.display` when present. Otherwise, while its run is live, `'step'`. Otherwise `messageDisplay(id, decideRunDisplay(stepsOfRun, status))` over the rows the client holds. Status is `'completed'` for a finished stream and for hydrated rows of an older server; it is `'failed'`/`'aborted'` from a `RUN_ERROR` or a stop the client sent.
- Projection per request:
  - One synthetic receipt message (a `work-receipt` part) at the position of the request's first step or output.
  - `'output'` rows keep only their output tool parts.
  - `'ask'` and `'reply'` rows render as today.
  - `'step'` rows are not rendered in the thread.
  - SYSTEM, USER and teammate rows are untouched.
- `toRows` merges a `continues` row into its predecessor only when both have the same display. A step row is never merged into the reply.

- [ ] **Step 1: Rewrite the oracle header and cases** in `transcriptReply.oracle.test.ts` to state D-259: "Step text is never shown as a message in the first place; what a bot ends a request with is its reply." Keep the "exactly once" and "reused matches fresh" properties, with step rows counted as held by the receipt. Add these cases:
  - `toTranscript([you, bot('Checking.', call), result, bot('Done.')], botId, false)` shows one bubble, `'Done.'`, and one receipt with `steps: 2`.
  - `while generating, no step text is a bubble`: `toTranscript([you, bot('Checking.', call)], botId, true)` has no BOT bubble.
  - `an approval step's text stays a bubble`.
  - `an output row shows its card and not its text`.
  - `a continues chain never merges a step into the reply`.
  - `copy and read-aloud on the reply cover only the reply` (`messageMenu.test.tsx`).
  - `hydrated display wins over the client's own decision`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/desktop exec vitest run test/transcriptReply.oracle.test.ts test/uiMessage.test.ts test/messageMenu.test.tsx test/crewaidChat.test.ts`
- [ ] **Step 3: Implement it.** Replace the D-257 comment in `parts()` with the D-259 reason. `crewaidChat.ts` adds `view` to the hydrate URL from the "Show thinking and actions" preference (`full` when on).
- [ ] **Step 4: Run the whole desktop suite**
  Run: `pnpm --filter @crewaid/desktop test`
  Expected: PASS. Every test that asserted D-257's "all text is shown" is updated to the D-259 rule in this step.
- [ ] **Step 5: Commit** with `feat(desktop): bot step text stays out of the bubbles`.

---

### Task 11: The receipt row

**Files:**
- Create: `apps/desktop/src/renderer/components/transcript/WorkReceipt.tsx`
- Create: `apps/desktop/src/renderer/api/chatSteps.ts`
- Modify: `apps/desktop/src/renderer/components/PartRenderer.tsx:166` (register `work-receipt`)
- Modify: `apps/desktop/src/renderer/i18n/messages/en/transcript.ts`
- Test: `apps/desktop/test/workReceipt.test.tsx`

**Interfaces:**
- Consumes `WorkReceiptPart` (Task 10) and `ChatStepsResponseSchema`/`ChatToolResultResponseSchema` (Task 2).
- Produces:
  ```ts
  // ChatEndpoint from chat/chatEndpoint.ts:23
  export function fetchRequestSteps(endpoint: ChatEndpoint, botId: string, threadId: string, triggerId: string): Promise<ChatStepsResponse>;
  export function fetchToolResult(endpoint: ChatEndpoint, botId: string, threadId: string, messageId: string): Promise<ChatToolResultResponse>;
  ```
- New strings: `'receipt.workedFor': 'Worked for {elapsed}'`, `'receipt.failed': '{count, plural, one {# failed} other {# failed}}'` (follow the catalog's plural form), `'receipt.loadFailed': "Couldn't load the steps. Try again."`, `'receipt.showAll': 'Show all'`.
- Behaviour:
  - Folded: "▸ Worked for 2h 04m · 2 failed", a quiet muted line in the style of the tool activity rows.
  - Opening it fetches the steps when `stepMessageIds` is empty. Step text renders as quiet lines in order, never as bubbles, with today's tool rows between them.
  - A cut result shows "Show all", which calls `fetchToolResult`.
  - With "Show thinking and actions" on, receipts start open. A live receipt shows the live steps.
  - Copy and read-aloud are not offered on the receipt.

- [ ] **Step 1: Write the failing tests** (`renderToStaticMarkup`):
  - `folded receipt shows duration and failures`: expect "Worked for 2h 4m · 2 failed" (match `formatElapsed`'s format).
  - `no failure suffix when none failed`.
  - `open receipt renders step text as quiet lines, not bubbles`: no `data-bubble` inside.
  - `starts open when showWork is on`.
- [ ] **Step 2: Run it and see it fail**
  Run: `pnpm --filter @crewaid/desktop exec vitest run test/workReceipt.test.tsx`
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the new test plus the i18n checks**
  Run: `pnpm --filter @crewaid/desktop exec vitest run test/workReceipt.test.tsx test/i18n-catalog.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit** with `feat(desktop): a receipt row holds a request's steps`.

---

### Task 12: One live status

**Files:**
- Modify: `apps/desktop/src/renderer/components/WorkingIndicator.tsx` (`liveWorkPhase` :148, the `WorkingIndicator` props)
- Modify: `apps/desktop/src/renderer/components/Transcript.tsx:288-345, 480-490` (header pill visibility)
- Test: `apps/desktop/test/workingIndicator.test.tsx`, `test/transcriptWork.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  /** The latest non-empty text of the live run's newest step, single line, else undefined. */
  export function liveStepLine(messages: readonly TranscriptMessage[], runId: string | undefined): string | undefined;
  // WorkingIndicator gains: stepLine?: string | undefined. When set it replaces the phase words; elapsed time stays.
  ```
- The header `crewaid-working-pill` renders only while the typing bubble is out of view. An `IntersectionObserver` on `[data-working-indicator]` inside the transcript scroller feeds a `workingInView` boolean. Where no observer exists, the pill shows.
- The step line is cut to one line with CSS (`line-clamp-1`), not in code. When the run ends with a reply, the indicator unmounts and the reply bubble mounts with `crewaid-message-in`.

- [ ] **Step 1: Write the failing tests**:
  - `the working bubble shows the bot's latest step line with the elapsed time`.
  - `before any text it shows the phase words`.
  - `the header pill is hidden while the typing bubble is in view`: render with `workingInView` true and expect no `.crewaid-working-pill`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/desktop exec vitest run test/workingIndicator.test.tsx test/transcriptWork.test.tsx`
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the same suites.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(desktop): the live bubble shows the bot's latest step`.

---

### Task 13: The switching store

**Files:**
- Create: `apps/desktop/src/renderer/chat/threadStore.ts`
- Delete: `apps/desktop/src/renderer/chat/threadPreviewCache.ts` and `apps/desktop/test/threadPreviewCache.test.ts`
- Modify: `apps/desktop/src/renderer/App.tsx:350-371, ~751` (own the store; mark stale on activity instead of invalidating; clear on disconnect, sign-out, server or credential change)
- Modify: `apps/desktop/src/renderer/chat/ChatThread.tsx` (seed from the store, write while working)
- Modify: `apps/desktop/src/renderer/chat/crewaidChat.ts` and `chatTranscript.ts` (`seed(messages)`, and a hydrate that merges by id instead of replacing)
- Modify: `apps/desktop/src/renderer/components/composer/Composer.tsx:185` (draft from the store)
- Modify: `apps/desktop/src/renderer/components/transcript/useTranscriptScroll.ts:65` (initial position from the store, saved on scroll)
- Test: `apps/desktop/test/threadStore.test.ts`, `test/crewaidChat.test.ts`, `test/composerState.test.ts`, `test/transcriptScroll.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  export interface ThreadSnapshot {
    readonly messages: readonly Message[];     // `Message` from '@ag-ui/core', what ChatTranscript.rows() returns: only what is shown (slim)
    readonly receipts: readonly RequestReceipt[];
    readonly cursor: string | undefined;       // older-history cursor
    readonly scrollTop: number | null;         // null = at the bottom
    readonly draft: string;
    readonly stale: boolean;
  }
  export class ThreadStore {
    constructor(limits?: { maxThreads?: number; maxBytes?: number }); // defaults 20 and 24 * 1024 * 1024
    read(scope: string, threadId: string): ThreadSnapshot | undefined; // also marks it most recently opened
    write(scope: string, threadId: string, patch: Partial<Omit<ThreadSnapshot, 'stale'>>): void; // clears stale
    markStale(threadId: string): void;
    pin(threadId: string, reason: 'onScreen' | 'working'): () => void; // returns unpin
    clear(): void;
    projection(threadId: string, botId: string): ReturnType<typeof createTranscriptProjection>; // kept per thread
  }
  ```
  `scope` is the endpoint key `ThreadPreviewCache` uses today (from `ChatEndpoint`, `chat/chatEndpoint.ts:23`). Size is estimated from `JSON.stringify` length of `messages`. The store imports only `@ag-ui/core` types, never `@tanstack/*` (D-256 lint rule).
- Eviction removes the least recently opened entry until both limits hold. It never evicts a pinned entry or one with a non-empty `draft`.
- `ChatThread` seeds its `CrewaidChat` with the snapshot's messages before the hydrate (paint first). The hydrate then merges by message id: `ChatTranscript.load` keeps unchanged messages' identity and the projection cache reuses their rows. Approvals and the queued-send controls stay disabled until the live hydrate resolves.

- [ ] **Step 1: Write the failing tests**:
  - `keeps a working chat and a chat with a draft, evicts the least recently opened`: 21 writes with one pinned `working` and one with a draft. Expect the oldest unpinned, draft-free entry gone.
  - `has no time limit`: read after a 10-minute fake clock jump still returns the snapshot.
  - `activity marks stale instead of deleting`.
  - `seed then hydrate merges by id without replacing unchanged messages` (`crewaidChat.test.ts`): identical objects stay `===`.
  - `switching away mid-run and back paints the cached copy, then joins without a duplicate reply or a step bubble` (Review Focus 2): seed with a live run's rows, hydrate returns the same run as `activeRun`, replay the stream to RUN_FINISHED. Expect exactly one reply bubble and no step bubble.
  - `the composer restores its draft from the store`.
  - `scroll position is restored, else the chat opens at the bottom`.
  - `clear() runs on disconnect` (App wiring, through the existing `chatResilience` / `reconnectResync` tests).
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/desktop exec vitest run test/threadStore.test.ts test/crewaidChat.test.ts test/composerState.test.ts test/transcriptScroll.test.tsx`
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the whole desktop suite**
  Run: `pnpm --filter @crewaid/desktop test`
  Expected: PASS.
- [ ] **Step 5: Commit** with `feat(desktop): keep each chat in memory and paint it first when switching`.

---

### Task 14: "New messages" line and the jump button

**Files:**
- Modify: `apps/desktop/src/renderer/components/Transcript.tsx` (divider placement and the initial focus)
- Modify: `apps/desktop/src/renderer/components/transcript/useTranscriptScroll.ts` (`resolveFocusMessageId` :24 takes `lastReadAt`)
- Modify: `apps/desktop/src/renderer/components/transcript/TranscriptStates.tsx:101` (`JumpToLatestButton`)
- Modify: `apps/desktop/src/renderer/i18n/messages/en/transcript.ts`
- Test: `apps/desktop/test/transcriptScroll.test.tsx`, `test/phase1Transcript.test.tsx`

**Interfaces:**
- Consumes `BotThread.lastReadAt` (Task 2/7), `ThreadSnapshot.scrollTop` (Task 13), and `display` (Task 10).
- Produces:
  ```ts
  export function firstUnreadReplyId(messages: readonly TranscriptMessage[], lastReadAt: Date | null): string | null; // only 'reply' and 'ask' rows count
  export function JumpToLatestButton(props: { onClick: () => void; newReplies: number }): JSX.Element;
  ```
- Strings: `'transcript.newMessages': 'New messages'`, `'transcript.jumpWithCount': '{count} new'`.
- Opening order: with unread replies, open at the divider. Otherwise use the remembered `scrollTop`. Otherwise open at the bottom.
- The jump button sits at the right edge of the chat column (`end-4 bottom-4`, logical properties for RTL, per `test/rtl-logical-layout.test.ts`). It shows the count of replies that arrived while scrolled up.

- [ ] **Step 1: Write the failing tests**:
  - `the divider sits above the first reply newer than lastReadAt`.
  - `steps and notices never place the divider`.
  - `no unread replies: open at the remembered position`.
  - `the jump button is at the end edge and shows the new reply count`.
- [ ] **Step 2: Run them and see them fail**
  Run: `pnpm --filter @crewaid/desktop exec vitest run test/transcriptScroll.test.tsx test/phase1Transcript.test.tsx test/rtl-logical-layout.test.ts`
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the same suites.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(desktop): new messages line and a jump button that shows new replies`.

---

### Task 15: Decision, design notes and the full gate

**Files:**
- Modify: `docs/DECISIONS.md` (append `## D-259 — Step text never becomes a message (2026-12-10)` after D-258 at :10746, and add a line to D-257 pointing to it)
- Modify: `DESIGN.md` (Motion: the live bubble's step line and the reply's settle-in; Components: the receipt row and the jump button)

- [ ] **Step 1: Write D-259**: the rule, why it amends D-257 rather than reversing it, the stored columns, slim history and its measured bytes and rows (from Task 5), the summary run, and the switching store limits.
- [ ] **Step 2: Update DESIGN.md** in the same commit.
- [ ] **Step 3: Run the full gate**
  Run: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, then `node tools/guard-probes/run-probes.mjs`, `node scripts/check-pins.mjs`, `pnpm i18n:check`, and `pnpm pre-review` (with `DATABASE_URL`).
  Expected: every command exits 0.
- [ ] **Step 4: Run the app** (the `run` skill) against a seeded long thread. Check: one live bubble while working, a receipt then a reply after, a receipt that opens, switching back and forth paints at once and keeps a draft, and the "New messages" line. Take one screenshot for the person.
- [ ] **Step 5: Commit** with `docs: D-259 and design notes for step text and switching`.
