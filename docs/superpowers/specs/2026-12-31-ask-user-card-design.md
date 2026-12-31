# Question card: let a bot ask, and let the person answer with a click

**Status:** approved on 2026-12-31 with approach 1, asking ends the turn. Plan: `docs/superpowers/plans/2026-12-31-ask-user-card.md`.

## Intent and why

When a bot needs a decision, the person should be able to answer by choosing, not by typing. Today that works in one place only: the "Waiting on you" section of a handoff card. A bot that needs an answer anywhere else writes the question as prose, and the person types a reply.

## What exists today

| | What the person can do |
| --- | --- |
| Approval card (`ApprovalPrompt.tsx`) | Approve or decline one tool call. It pauses the run. |
| Handoff card, "Waiting on you" (`HandoffBlock.tsx`) | Choose one option per question. It does not pause anything: the turn has ended, and the choice is an ordinary message. |
| Welcome replies (`Welcome.tsx`) | Fixed onboarding choices. |

What the handoff card cannot do:

- choose several options for one question;
- write a different answer on the card;
- appear without a wrap-up around it (`outcome` is required);
- be answered with buttons in Telegram. `formatVisualSummary` prints the question there but not its options.

A separate fix, `fix/handoff-one-click-reply`, makes a one-question handoff card send on click. A handoff card with several questions still fills the composer, because any reply marks all of its questions as answered. This design replaces that last case.

## Goals

- A bot can ask 1 to 4 questions in one card, each single choice or multiple choice.
- One single-choice question is answered with one click.
- The person can always write their own answer or skip.
- Handoff questions and standalone questions look and behave the same.
- A question can be answered from Telegram.

## Non-goals

- Input requested by a plugin (MCP elicitation). It stays refused with `PLUGIN_INPUT_UNSUPPORTED`.
- Forms: dates, numbers, file pickers.
- Answering a card by voice during a call.

## Anti-goals

- An answer must never count as approval to run a tool. Tool approvals keep their own card and their own rules.
- Bots must not start asking about things they can reasonably decide. The current rule stays: act on the most reasonable reading, and ask first only if a wrong guess is costly to undo.

## Approaches

### 1. `ask_user` tool that ends the turn (chosen)

The bot calls `ask_user`. The card appears, and the run finishes. The answer is sent as the person's message and starts the next turn, exactly as handoff choices do now.

- **For:** it reuses a path that already works. Nothing is parked, so nothing can expire or be lost in a restart. An unanswered question costs nothing. The question is stored in the message and the answer is a message, so both are already encrypted at rest.
- **Against:** the bot continues in a new turn. It has the full conversation, but a live step checklist (`update_plan`) starts again.

### 2. `ask_user` tool that pauses the run

A second interrupt, `crewaid.user-question`, next to `crewaid.tool-approval`. The run parks and resumes with a structured answer.

- **For:** the bot carries on in the same turn with its checklist and step budget.
- **Against:** the code for parking and resuming assumes that every pause is an approval: resume admission, `proposal-store.ts`, `GET /bots/:id/approvals`, the `AWAITING_APPROVAL` status, and Telegram's approval batch. `RunInterrupt` payloads are not encrypted at rest, so that would need adding. A routine that asks a question would stay parked with nobody watching.

### 3. A `question` block inside `present_visual`

No new tool, only another kind of block.

- **For:** the smallest change.
- **Against:** nothing makes the bot stop after asking, so it can ask and then carry on without the answer. It also hides the ability inside a tool whose description already covers nine block kinds.

**Why 1.** An earlier recommendation in conversation was approach 2. It was made before the handoff card's options had been noticed. That card shows that a choice sent as a message is enough, and approach 2 would add a second kind of paused run to get a small gain.

## Design

### The tool

`ask_user({ questions })`, with 1 to 4 questions:

| Field | Rule |
| --- | --- |
| `question` | 1–300 characters |
| `multiple` | optional, default `false` |
| `options` | 2–6, each `{ label (≤100), description? (≤200), recommended? }` |

- It reads as an observing tool, like `present_visual`, so it never triggers an approval.
- A successful call ends the run after that step. The loop currently stops only when the model makes no tool call or reaches its ceiling (`loop-strategy.ts`), so this is a new stop condition.
- If the same step also contains a call that needs approval, the approval is settled first and the run then ends.
- "Other" and "Skip" are added by the app. The bot does not list them.

### The card

One single-choice question. A click sends:

```
┌────────────────────────────────────────────────┐
│ WAITING ON YOU                                 │
│ Which draft goes first?                        │
│  ( Draft 1 · Recommended )  Opens with a real  │
│                             admission          │
│  ( Draft 2 )  ( Draft 3 )  ( Draft 4 )         │
│  Other…                                  Skip  │
└────────────────────────────────────────────────┘
```

A multiple-choice question, or several questions. The person picks, then sends:

```
┌────────────────────────────────────────────────┐
│ WAITING ON YOU                                 │
│ Where should I post it?      Choose any number │
│  [x] LinkedIn   [x] X   [ ] Reddit   Other…    │
│                                                │
│ When?                                          │
│  (•) Today   ( ) Tomorrow            Other…    │
│                                                │
│                              Skip   [ Send ]   │
└────────────────────────────────────────────────┘
```

- **Send** is available once every question has an answer.
- **Other** opens a text field for that question.
- **Skip** sends "Use your best judgment." as the person's message.
- Radios and checkboxes are the HeroUI components, so keyboard and screen-reader behavior comes with them. The accent is `--needs-you`, which `DESIGN.md` reserves for approvals and questions.
- After any reply, including a typed one, the card closes and shows "Answered", as handoff questions do now. A new topic closes it too, and it then shows "Closed".

The handoff card's "Waiting on you" section and its copy in the right rail use the same component. The "Select an option to draft" path is removed.

### The answer

A plain message, built by one shared function in `packages/shared` so desktop and Telegram send the same words:

- one question: `Draft 3`, or `LinkedIn, X`;
- several questions: one line each, `Where should I post it? LinkedIn, X`.

Handoff options keep their `replyText`, which is sent as written. When it differs from the label, the option shows it on hover and focus, because the person no longer sees it in the composer first.

If the bot is working, the answer joins the message queue, where it also waits for any approval the run pauses on. If a tool is waiting for approval, sending would decline that tool, so the card asks the person to settle the approval first.

### Who can ask, and when

| Turn | Behavior |
| --- | --- |
| Chat with the person | `ask_user` is offered. |
| Bot still owes a teammate an answer | Not offered. The final response goes to the teammate, so the bot puts its question there. |
| Coordinator woken by a teammate's result | Offered. This turn speaks to the person. |
| Routine or proactive run | Offered, but the instructions say to go with the best guess and state it, and to ask only when the work cannot continue. |

`trigger.hopCount` cannot tell the second row from the third, because both turns are started by a teammate's message. The test is the one `BotResultRelayService.owedRequests` already applies when it decides where a final answer goes.

### Finding unanswered questions

The sidebar's "Needs you" badge counts only `AWAITING_APPROVAL` bots. A bot with an open question is idle, so it needs its own signal: the bot list reports an open question when the newest run asked one and no message from the person follows. Messages the app writes as the person (a follow-up, a webhook, an accepted proposal) do not count. The badge then counts both.

### Telegram

- One single-choice question: a button per option. A tap sends the answer.
- One multiple-choice question: buttons that toggle a check mark, and a Send button.
- Several questions: the questions and options as text, answered by typing.
- Handoff questions get the same treatment, which also fixes their missing options.
- A tap on a question that was already answered says so and sends nothing.

## Testing

- **Shared:** valid and invalid fixtures for each schema, and the answer text for one, several, multiple-choice and "Other" answers.
- **Orchestrator:** the run ends after `ask_user`; it is withheld while the bot owes a teammate an answer and offered to a coordinator reading a result; a step that mixes it with an approval; the open-question signal clears after any reply.
- **Desktop:** the card in each form, the answered state, and one end-to-end test for one-click, multiple-choice and "Other" answers.
- **Telegram:** single tap, toggle and send, and a tap on an old question.

## Calls made here, open to correction

1. "Other" and "Skip" are always present.
2. Send requires an answer to every question; Skip covers the whole card.
3. Limits of 4 questions and 6 options.
4. Several questions in Telegram are answered by typing.
5. Desktop and Telegram ship together.

## Left to the builder

The database query behind the open-question signal, the encoding of Telegram's 64-byte button data, component file layout, and copy for the tool description and instructions. The change needs a new entry in `docs/DECISIONS.md`.
