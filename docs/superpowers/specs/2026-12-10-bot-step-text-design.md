# Bot Step Text Stays Out of the Chat, Faster Switching, and Chat Fixes — Design

## Intent & Why

A bot doing long work writes a line beside almost every action ("Opening the phone-country
dropdown…", "Resuming toward 100 — at 23 confirmed…"). Since D-257 every one of those lines is a
chat bubble. In a long autonomous run the conversation becomes hundreds of step bubbles, and what
the bot actually tells the person (a result, a question, a blocker) is lost among them. The
person who asked for this said they would not miss any of the step lines.

The bot's instructions already forbid play-by-play after one opening line
(`apps/orchestrator/src/agent/agent-instructions.ts`). Some models ignore that, so the fix cannot
rely on the prompt.

## What the person sees

```
You:  Keep applying until 100
  (live)  [mascot] Entering the Customer.io security code… · 1h 12m   ← one bubble, replaces itself
  ▸ Worked for 2h 04m · 2 failed                                       ← after the run, opens on click
Jhon: 28 of 100 submitted. Ashby forms keep blocking automation, so …
```

- While the bot works there is **one** live bubble: the existing typing bubble
  (`WorkingIndicator`), now showing the bot's latest step line in its own words, with the elapsed
  time. It replaces itself; it never adds rows.
- When the request ends, its steps sit behind one receipt row ("Worked for 2h 04m"), and the
  reply is a normal bubble under it.
- Step text never becomes a chat bubble, so nothing already read is ever taken back (the problem
  D-257 fixed stays fixed).

## Goals, Non-Goals, Anti-Goals

### Goals
- Only replies, questions and outputs are chat bubbles. Step text lives in the live bubble during
  the work and in the receipt afterwards.
- One rule for "which text is the reply", in `packages/shared`, used by the desktop transcript,
  the sidebar preview, unread counts and Telegram.
- Old conversations follow the rule too (Jhon's existing thread tidies itself).
- What is hidden is not downloaded: opening a chat reads, decrypts and sends only what is shown.
- When a request ends with nothing said, the person still gets a short answer (see "A request that
  ends without a reply").

### Non-Goals
- A live "goal card" for multi-hour goals (OpenMausBot's goal mode). The live bubble covers it for
  now.
- Reading OpenAI's `phase: commentary | final_answer` label. Possible later as an extra signal; the
  structural rule must work for every provider without it.
- Folding bot-to-bot messages, or changing the queue/steer composer.
- Changing how much the bot narrates (its instructions stay as they are).

### Anti-Goals
- A line the person has read as a chat bubble must never disappear or shrink into a fold.
- Never hide a question to the person, an approval prompt, an output card (D-215), a failure,
  or a Crewaid notice (SYSTEM rows).
- Never decide by formatting (bold, length, keywords). A reply can be bold; a step can be long.
- No change to stored messages: no rewriting, no deleting, no new sealed fields.

## The Rule

Within one **run** (one `runId`):

1. While the run is live, all of its bot text is step text.
2. Once the run has ended, it **finished on its own** when its status is `SUCCEEDED` and its last
   assistant step has **no tool calls** (the model stopped because it was done). A run cut off by
   a turn ceiling always ends on a step that still calls a tool, and continuations carry on in
   the next run (`turn-limits.ts`: "a turn ceiling on its own never ends the work").
3. In a run that finished on its own, the **last non-empty bot text** is the reply. It may sit in
   the final step or in an earlier step beside a tool call ("Done — I'll check again tomorrow"
   + `schedule_followup`, followed by an empty final step).
4. Every other bot text in the run is step text. A run that failed, was cancelled, or was cut by a
   ceiling has no reply; its existing notices still show.
5. Exceptions, always shown as bubbles: text in the same step as a tool approval request, or as
   a handoff that asks the person to decide (`present_visual` handoff with open decisions, see
   `components/visuals/HandoffBlock.tsx`). Hermes and OpenMausBot keep this text for the same
   reason: it is what the person is asked to decide on. SYSTEM notices, USER rows and
   bot-to-bot rows (`fromBotId` of another bot) are untouched.

The rule is a pure function over a run's ordered rows plus its status, living in
`packages/shared` (no new runtime dependencies), so the renderer and the orchestrator cannot
disagree.

**The server decides once and stores the answer.** When a run closes, the orchestrator applies the
rule and writes the result on the run row (`AgentTurn`): the reply's message id (nullable) and
the number of failed steps. These are ids and counts, never content, so at-rest sealing is
untouched. Status, step count, working time and start/end are already on the row. A one-time
backfill applies the rule to old runs; until a run has been backfilled, the server computes it
on read.

## What the Client Downloads

Today `GET /bots/:id/chat` (`owned-chat-hydration.ts`, `prisma-message-store.ts`
`loadForOperator`) reads the last 150 rows of every kind, decrypts them, and sends them all:
step text, every tool call's input and every tool result (page text, command output), which are
usually the largest part. Only provider reasoning is dropped, after it was read and decrypted.
With A1 almost none of that is shown, so it stops being sent.

- **History sends what is shown**: USER rows, replies, SYSTEM notices, the text kept by the
  exceptions above, approval and handoff rows, and output cards (D-215). Each request adds one
  receipt summary built from its run rows (duration, steps, failures, run ids), with no message
  content.
- **The server filters by stored facts, not by content**: author, run, and the run's reply id.
  It never reads or decrypts a step's text or tool result to build a page.
- **Pages count shown items.** "150" means 150 things on screen, not 150 raw rows, which also
  fixes the empty-page problem (a page made only of steps).
- **Steps load when a receipt is opened**: a new owned route returns one request's steps (step
  text plus tool activity, with large tool results cut to a preview and a "show all" fetch,
  as OpenClaw's history projection does). It goes through `@OwnedResource` and the route
  ownership coverage test.
- **"Show thinking and actions" on** keeps today's full download, because that person asked to
  see the work.
- **The live run is unchanged in this work**: the run's event stream still carries its tool
  calls, because approvals and output cards are built from them. A slimmer live stream is a
  later improvement, bounded today by the step ceiling per run.
- **The switching cache** (the next project) then holds only what is shown, so more chats fit in
  the same memory.
- **Output cards move to shared code.** D-215's "is this tool call an output for the person"
  predicate is registered by desktop part renderers today. The server now needs the same answer,
  so the predicate moves to `packages/shared` and the renderers read it from there.

## Live: the Working Bubble

- The streaming step's text renders only in the typing bubble beside the mascot, with the
  elapsed time (`components/WorkingIndicator.tsx`). A new step's text replaces the previous one.
  Before the first text arrives, the bubble keeps today's phase words ("Checking the page").
- When the run finishes on its own, the reply leaves the typing bubble and becomes a normal bot
  bubble with the usual settle-in motion (DESIGN.md, Motion). From the person's side the text only
  ever gets promoted, never removed.
- The header status pill and the typing bubble say the same thing today. The typing bubble is the
  one place for live work; the header pill is the builder's call to keep or drop.

## After the Run: the Receipt

- A request's steps (step text plus tool activity) sit behind one receipt row placed above its
  reply: "Worked for 2h 04m". Consecutive runs of one request (continuations and approval resumes
  keep the trigger, see `uiMessage.ts` `groups`) share one receipt, so Jhon's continuation chain is
  one row, not one per run.
- Failures stay visible on the folded receipt: "Worked for 2h 04m · 2 failed".
- Opening the receipt shows the step lines in order, in the same quiet style as tool activity
  rows (not bubbles), with today's tool rows between them.
- "Show thinking and actions" keeps its meaning: off, the receipt shows only its summary line until
  opened; on, receipts start open and the live step list is visible while the bot works. Either
  way, step text is never a bubble.
- A request that ended without a reply shows its receipt followed by its notice (limit, stop,
  failure).

## Everywhere Else the Rule Applies

- **Sidebar preview** (`apps/orchestrator/src/bots/bots.service.ts` `previews`): quote the last
  reply or person's message, never step text. Today it takes the last non-empty BOT row, which in
  Jhon's case is a step line.
- **Unread count** (`unreadCounts`): counts only runs that produced a reply (it already counts a
  run once, and only BOT rows). A run of pure steps is not "something to read".
- **Telegram** (`telegram-messaging.service.ts`): today every non-empty BOT row is sent as its own
  Telegram message once the run ends, so a long run sends dozens. Send only the reply (and the
  existing "finished" / "work stopped" lines when there is none).
- **Copy and read-aloud** on a reply cover that reply only, not its folded steps.
- **Sidebar, unread and Telegram read the stored reply id** on the run, so none of them has to
  read step rows or filter sealed content.

**Rows vs steps.** A reply that writes on after a tool call is stored as several rows linked by
`metadata.tanstack.continues`, and `chatTranscript.ts` `toRows` merges such rows into one on the
client. The rule works on stored rows (one per step), and the client must never merge a step
row into the reply row, or step text would reappear inside the reply.

## A Request That Ends Without a Reply

When a request stops for good without a reply (continuations refused or used up, see
`ContinuationRefusal` in `turn-limits.ts`), the orchestrator asks the bot once, with tools
disabled, for a 1–3 line summary: what got done and what is left. It is stored as a normal BOT
reply of that request. Not on Stop (the person stopped it themselves), and not when the provider
failed (the retry would fail too). This follows OpenMausBot's room re-ask (`ROOM_SUMMARY_REASK`).

## Switching Between Bots

Today (`chat/threadPreviewCache.ts`, `App.tsx`, `chat/ChatThread.tsx`) the app keeps the last
100 display rows of 8 chats in memory, forgets them after 60 seconds, never saves a chat while
its bot works, and wipes a bot's copy whenever it starts a run or gets a message. Every switch
remounts `ChatThread` (keyed by thread), which builds a new chat client, downloads the history
again and drops the unsent message in the composer. Busy bots, the ones people check most, almost
never show cached content.

The new behaviour (Hermes and OpenMausBot keep each chat in memory; OpenClaw adds disk):

- **One in-memory store per thread, owned above `ChatThread`**: the chat's raw messages (what
  `ChatTranscript.rows()` holds, already only what is shown, thanks to the history change above),
  its older-history cursor, its scroll position and its unsent composer text.
- **No time limit, and saved while the bot works.** New activity marks the copy stale instead of
  deleting it. Eviction is least-recently-opened by weight (about 20 chats or 24 MB, the
  builder's call), and never evicts the chat on screen, a chat whose bot is working, or a chat
  with unsent text.
- **Paint first, then merge.** Opening a chat seeds the new client with the cached messages at
  once, then the history fetch merges by message id (D-256: the engine already finds messages by
  id). Unchanged messages keep their projected rows (`createTranscriptProjection` reuses rows by
  signature, so its cache moves into the store too), so nothing flickers.
- **Cached content cannot act.** Approval buttons and queued sends wait for the live hydrate, as
  they do today (pending approvals arrive with the hydrate, not from the cache).
- **Memory only.** No disk cache: it would write readable messages to disk, against at-rest
  sealing. Cleared on sign-out, account or server change, and credential change (as today).
- **Unsent text survives switching**, kept per bot in the same store (not persisted to disk).
- **Scroll position is remembered per chat** and restored when it is opened, unless there are new
  replies (next section).

## Chat Fixes Folded In

- **"New messages" line.** The bot list response carries the conversation's `lastReadAt` (it is
  stored today, D-131, but not sent). When a chat with unread replies is opened, a "New messages"
  line sits above the first reply newer than it, and the chat opens there instead of at the
  bottom. With no unread replies it opens at the remembered position, else at the bottom. Only
  replies count, matching the unread badge (A1).
- **One live status.** The header's status pill and the typing bubble say the same thing. The
  header pill shows only while the typing bubble is scrolled out of view.
- **The jump-to-latest button stops covering text.** It moves to the right edge of the chat column
  and shows how many replies arrived while the person was scrolled up.
- **Copy copies the reply only**, never the folded steps behind it.

## Constraints

- **D-257 is amended, not reversed.** Its finding stays true: text must not be shown as a
  message and then taken back. A new decision (D-259) records that step text is never shown as a
  message in the first place, and `apps/desktop/test/transcriptReply.oracle.test.ts` is rewritten
  to hold the new rule.
- **D-215 stays**: output cards, approval prompts and failures stay visible with "Show thinking
  and actions" off.
- **`packages/shared`**: zero runtime dependencies besides `zod`; any new exported schema needs a
  valid/invalid fixture pair in `src/schemas.test.ts`.
- **At-rest sealing**: never query `Message.content` with a `where` other than `{ not: '' }`; the
  sidebar and Telegram changes classify rows after reading them, not in SQL text filters.
- **Prisma allowlist and ownership tests** cover any new or changed Prisma call site; the new
  `AgentTurn` columns come with a migration (CI runs `prisma migrate diff --exit-code`) and an
  update to `test/schema-contract.test.ts`.
- **The model's context is unchanged**: the model still reads every step. Only what is sent to
  the person's app changes.
- **i18n**: new strings ("Worked for …", "· N failed") go in
  `apps/desktop/src/renderer/i18n/messages/en.ts` (and its `en/` modules).
- **DESIGN.md** gains the live bubble and receipt behaviour (Motion and Components), in the same
  change.

## Approaches Considered

Research: Hermes Agent, OpenClaw and OpenMausBot all use the same structural rule (text beside an
action is commentary; the run's last text is the answer). None of them can classify text while it
is still streaming either, except where OpenAI's `phase` label exists.

### A1 — Steps never become bubbles *(picked)*
Step text lives only in the live bubble, then in a receipt. This is how OpenClaw's progress
drafts work on Discord and Telegram: one status message edited in place, the answer delivered
separately. Works with every model and needs no cooperation from the bot. It is the only option
that hides the noise without ever taking back a bubble the person has read.

### A2 — Show steps, fold them when the run ends
OpenClaw's own chat app and OpenMausBot's rooms. Familiar, but during a two-hour run the steps pile
up exactly as today, and folding them afterwards is the "messages disappear after being read"
behaviour D-257 removed.

### B — The bot marks its progress explicitly
A separate progress outlet and "plain text is only for the person". None of the three projects
rely on this except through OpenAI's `phase` label, and the recording shows a model already
ignoring the "no play-by-play" instruction.

## Decided With the Person
- Hide every step line; keep only what the bot ends a request with.
- Bold or other formatting is not a signal.
- Approach A1.
- Hidden steps are not downloaded until asked for (the person's proposal): less data from the
  database, over the network and in the client cache.
- The switching cache and the chat fixes ship in the same PR.

## Builder's Calls (marked as such, change freely)
- Keeping or dropping the header status pill.
- Exact receipt wording, icon and placement within DESIGN.md's rules.
- The exact shape of the history response and the steps route, through `packages/shared`
  schemas (each with a valid/invalid fixture pair).
- Measuring the gain: record bytes and rows read per history page before and after on a long
  thread, and put the numbers in the decision entry.
- Whether old runs are backfilled by a migration script or computed on read until touched.
- Cache limits (count and bytes) and where the store lives (a module owned by `App.tsx` beside
  the chat controller, replacing `ThreadPreviewCache`).
- The jump button's exact placement and count style, within DESIGN.md.
- Whether the summary request uses the bot's own model or the utility model (D-245); the bot's
  own model has the context, the utility model is cheaper.
- Telegram for the live work: no live progress message there in this change.
