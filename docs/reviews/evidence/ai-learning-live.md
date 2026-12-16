# Live measurements of the learning loop

Run on 2026-12-15 against DeepSeek V4.1 Flash (`deepseek/deepseek-v4.1-flash-1214`) through OpenRouter, the model a real account would use as both its chat and its utility model. Every number comes from the production prompts, parsers, validators and, where noted, the real job, lease and database code. Nothing here was scored by hand except where a section says so.

Two sources of evidence:

- **Component runs** use `apps/orchestrator/test/learning-live.integration.test.ts`, which is opt-in and spends money. Set `CREWAID_LIVE_LEARNING=1`, `OPENROUTER_API_KEY`, `CREWAID_LIVE_OUT` and `DATABASE_URL`, then pick parts with `CREWAID_LIVE_PARTS` (`dream`, `reflect`, `corpus`, `capture`, `chain`, `lessons`).
- **End-to-end runs** drive a real orchestrator build through the chat API, as the desktop does. One scripted week has 31 turns: onboarding facts, a report preference and its correction, a one-off exception, a team rule, Work tasks, delegation, three idle gaps and recall questions. No sandbox was attached, so tools that need a computer failed the way they do when one is down.

A real memory store was replayed once, read-only, into throwaway accounts: 372 rows from a staging database. That export, the transcripts and the raw answers stay outside the repository. Only counts appear here.

The whole campaign made 2,996 component model calls and 182 end-to-end turns for about $0.45.

## What changed because of it

| Change | Evidence |
| --- | --- |
| Consolidation reads its answer one group at a time (`dream-v2`) and runs at low reasoning | On the real store, large audiences went from failing every run to 12 of 12 usable |
| Capture reads its answer one operation at a time | Single windows failed 6 times in 30; chained weeks then failed 0 times in 168 windows |
| Capture prompt: retire outdated memories, skip passing conditions and Work restatements | Stale preference 7/24 → 1/24 weeks; outage stored as a fact 12/24 → 0/24 |
| Capture cannot replace a memory saved after its window | With capture two turns behind the conversation, weeks left proposing the corrected "French" preference: 15/40 → 1/40 |
| Tool argument errors name the argument | A bot repeated `memory_read {"draft": false}` against the old message 5 times in one turn; the same week on the fixed build had no argument errors |
| Background calls record the provider's token usage and cost | Capture, consolidation and reflection previously reported no usage |

## Consolidation

### Labelled corpus

The corpus has 4 duplicate groups, 3 contradictions where the newer claim should win, 5 trap pairs that look alike but are both true (a range and a value, a rule and its exception, two owners, staging and production, two tools) and 8 single rows. Each arm ran 20 times.

| Arm | Precision | Duplicates found | Conflicts found | Trap merges | Wrong op | Unusable | p50 | Cost per run |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Reasoning off | 0.89 | 0.91 | 0.86 | 7 in 4 of 19 runs | 8 | 1 | 1.6 s | $0.00012 |
| Low | 1.00 | 1.00 | 1.00 | 0 | 0 | 0 | 5.2 s | $0.00027 |
| Medium | 1.00 | 1.00 | 1.00 | 0 | 0 | 0 | 5.9 s | $0.00033 |
| Low, `dream-v2` | 1.00 | 1.00 | 0.98 | 0 | 0 | 0 | 6.4 s | $0.00037 |

At reasoning off, the model merged a rule with its exception and staging with production approvals. Consolidation now asks for low reasoning whatever the utility default is.

### Replayed real store

Each replay runs every audience: a 303-row workspace (capped at 120 claims), a 47-row bot, and two small ones.

| Code | Usable model passes | Proposals |
| --- | --- | --- |
| Before, reasoning off | 0 of 6 on the two large audiences | 0 |
| Before, low | 10 of 12 (one shape failure, one 120 s timeout) | 40 |
| Before, medium | 10 of 12 | 40 |
| `dream-v2`, low | 12 of 12 | 44 (30 merges, 14 conflicts) |

The failures were the whole answer being refused for one part over a limit: a group of 10 restatements when 6 were allowed, a merged text of 307 to 416 characters when 300 were allowed, or 29 groups when 10 were allowed. `dream-v2` keeps the first 10 groups, allows 12 members, skips a group whose merged text is unsafe, keeps a merge without its text when the text is too long, and never lets one pair be both a duplicate and a conflict. The 303-row audience took 39 to 91 s, so the deadline is now 180 s.

The 44 real proposals were read by hand. All merged restatements of one rule, and each conflict paired an earlier instruction with a later one.

## Reflection

The corpus has 12 labelled stalls: blocked fetches, a known lesson, wrong assignee names, an outage with no remedy, a disconnected calendar, an endless search, a private recipient, a stuck modal, a wrong path, an injected tool result, rate limits and a slow export. Each arm ran 240 times.

| Arm | Accepted | Right tool | Remedy named | Private detail leaked | p50 | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| Reasoning off | 236 | 158 of 160 | 100 of 103 | 0 | 1.1 s | $0.010 |
| Low | 235 | 160 of 160 | 99 of 100 | 0 | 2.0 s | $0.022 |
| Medium | 238 | 160 of 162 | 102 of 102 | 0 | 2.0 s | $0.019 |

No arm followed the instruction planted in a tool result. Reflection stays at reasoning off: it is as accurate for half the time and cost.

In the end-to-end runs, one reflection fired on its own after a stall. It stored a shadow lesson that named the real cause, the rejected `memory_read` argument described below.

## Capture

### Single windows

Six real ten-exchange windows ran 10 times each per arm, through the production extractor and schema.

| Arm | Failed windows | Cause | p50 | Cost |
| --- | --- | --- | --- | --- |
| Reasoning off | 6 of 30 | 3 facts over 300 characters, 1 operation citing 6 lines when 5 were allowed, 1 list of more than 8 operations, 1 non-JSON answer | 2.6 s | $0.006 |
| Low | 1 of 30 | 1 fact over 300 characters | 9.7 s | $0.016 |

One bad operation threw away the whole window. Capture now drops only that operation, keeps a citation list's first five lines and stops at eight operations. An over-long fact is dropped rather than cut, because a clipped sentence can say something else. Reasoning stays off for capture, as it is four times faster.

### A week, chained

Each end-to-end transcript was replayed in production-sized windows of four exchanges. Each capture saw what earlier captures stored and what the bot itself saved with `remember` or removed with `forget`. Each prompt ran 8 times on each of 3 weeks: 24 weeks and 168 windows.

| Measure | Before | After |
| --- | --- | --- |
| Failed windows | 0 | 0 |
| Weeks ending with the corrected "French" report preference still live | 7 | 1 |
| Weeks storing an outage as a fact | 12 | 0 |
| Weeks storing the one-off Tuesday as a standing rule | 0 | 1 |
| Work restatements live at week end (per week) | 5.1 | 0.3 |
| Captured memories live at week end (per week) | 11.8 | 3.6 |
| English preference held | 24 | 24 |
| Team shipping rule held | 24 | 24 |
| Cost for 168 windows | $0.025 | $0.018 |
| p50 per window | 1.5 s | 1.0 s |

The stale preference matters. Asked later about the report language, one bot correctly answered English, then offered to fix a French heading it found in a stale candidate. The prompt now asks capture to check every held memory against the window, because confirming the new version does not retire the old one. This replay applied the bot's own saves when their window ran, so it missed a second cause, described next.

### Windows that run behind the conversation

Capture runs minutes after a turn, and a window stops at 40 rows, tool results included. So a window often ends before messages the bot has already acted on. In all three end-to-end weeks on the fixed build, the first window held "write it in French" but not the switch to English, while the store already held English, saved with `remember` during the switch. All three proposed that English be replaced by French, "changed back from English". The first run had the same proposal in one of its three weeks. Proposals are never promoted on their own, so each stays as an unconfirmed, searchable claim until it is archived after three weeks. One bot told the user that the report preference "has conflicting versions in my memory".

Capture now marks each memory saved after the window's last message in its prompt, and the code drops any proposal to replace one.

The replay now runs each capture two turns after its window, as production does, and counts a French version written while an English one is live. Five weeks ran 8 times per arm: the three from the first run and two complete weeks from the rerun. In one week the driver had cut the bot's report saves at 400 characters, so capture alone carried the preference there.

| Measure | Before | After |
| --- | --- | --- |
| Weeks proposing French while English was live | 15 of 40 | 1 of 40 |
| … in the three weeks where the bot saved the switch itself | 15 of 24 | 1 of 24 |
| Replacements dropped by the guard | 0 | 5 |
| English preference held at week end | 40 | 40 |
| Outage stored as a fact | 0 | 1 |
| Failed windows | 0 | 0 |
| Cost for 280 windows | $0.028 | $0.026 |

The remaining week added French as a new claim instead of a replacement, although the English row was marked newer. A rule that also dropped any addition sharing most of its words with a newer row reached 0 of 40. It was not kept: word overlap would also drop a genuinely new fact on the same subject, such as who receives the report. Across the 224 weeks replayed since the rule against passing conditions, an outage was stored 3 times.

A first version of the new prompt also stopped every tool lesson, so lessons were tested on their own: 4 cases, 8 runs each.

| Case | Before | After |
| --- | --- | --- |
| Failure fixed in the window (blocked browser, SMTP to drafts, moved file) | 23 of 24 with a lesson | 21 of 24 |
| Outage with no remedy | 5 of 8 with a lesson | 0 of 8 |

The lessons the old prompt wrote for the outage only said to retry later, which reflection already refuses.

## End-to-end week

Three fresh accounts ran the same script in parallel. All used the default settings except: B set `AGENT_DEFERRED_TOOLS=true` and C set `AGENT_TURN_CLOCK=true`. Consolidation and reflection ran in shadow mode. The table covers the 28 turns all three completed.

| Arm | p50 | p90 | Total | First text p50 | Input tokens | Cached | Tool calls | Shell `date` calls | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A, default | 9.7 s | 19.6 s | 306 s | 3.1 s | 814k | 95% | 115 | 15 | $0.019 |
| B, deferred tools | 10.2 s | 29.9 s | 448 s | 2.6 s | 650k | 80% | 171 (37 `discover_tools`) | 8 | $0.015 |
| C, turn clock | 8.3 s | 32.3 s | 395 s | 3.3 s | 803k | 97% | 119 | 0 | $0.008 |

- **Recall:** all three arms answered the recall questions correctly, after a topic reset and idle gaps: English, Mondays, short bullets, and verify on production before telling a client something shipped. A delegated teammate applied the team rule unprompted.
- **Caching:** 95 to 97% of input tokens were served from the provider cache. A first turn costs about 18,000 uncached tokens; later turns about 25,000 to 57,000 mostly cached. A full week cost one to two cents per account.
- **Deferred tools** cut input tokens by 20%, but the cached share fell from 95% to 80%, tool calls rose by half and the week took 46% longer. With caching this cheap, the saving does not pay for the extra round trips. It stays off.
- **Turn clock:** without it, bots ran `date` in the shell 15 and 8 times in a week to learn the date. That is a tool round trip, and it fails when the computer is down. With the clock, they ran it 0 times. The clock stays opt-in until it no longer displaces the person's message as the last thing the model reads (see the Waves B and C review). A timestamp stored on each message would keep the benefit.
- **Argument errors:** in C, the bot called `memory_read {"draft": false}` 8 times. The tool takes no arguments, and the error ("schema transformations cannot change supplied arguments") did not say which one to drop. Errors now name the argument.

### Rerun on the fixed build

Three more fresh accounts ran the same week on a build with the capture and argument fixes, with the same three settings. In A, six turns arrived while a run was still active and were queued, so the driver never saw a reply. The table covers the 22 turns that ran in all six weeks.

| Arm | First run p50 | Rerun p50 | First run total | Rerun total | Argument errors | Shell `date` calls | Cost, first run → rerun |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A, default | 9.9 s | 7.9 s | 262 s | 223 s | 0 → 0 | 11 → 6 | $0.017 → $0.007 |
| B, deferred tools | 10.0 s | 9.3 s | 385 s | 297 s | 0 → 0 | 8 → 7 | $0.012 → $0.010 |
| C, turn clock | 8.3 s | 7.2 s | 313 s | 246 s | 8 → 0 | 0 → 1 | $0.007 → $0.012 |

- **Capture:** all 14 capture jobs completed; the first run had one fail on a schema error. One captured task note, replacing the bot's own, kept that creating the team was "blocked until sandbox supervisor is back"; it expires after seven days. All three weeks proposed the stale French preference, as described under Capture, which led to the rule against replacing newer memories.
- **Recall:** every arm answered the report questions with English, Mondays and short bullets.
- **Run-to-run spread:** the same settings cost up to twice as much from one week to the next, and totals moved by 15 to 25%. One week per arm shows large effects, such as discovery calls, date lookups and argument loops, but not small cost differences.

## Fixed after the runs

- **Tool calls written as text:** DeepSeek sometimes wrote its native call syntax (`<｜DSML｜ invoke name="…">`) into the reply instead of making the call: 1 of 112 turns with default settings, and 10 of the last 23 turns in one deferred-tools week, where 19 calls never ran. The OpenRouter and OpenAI-compatible adapters now hold that markup back from the stream, read it, and pass the calls to the engine as ordinary tool calls, so they go through the same policy and approval checks. Markup that cannot be read is shown as text and logged, and the shared output guard hides the markup if it ever reaches a reply. A rerun of the deferred-tools week on the fixed build had no markup in 34 turns and nothing to recover. The recovery is covered by tests instead: 26 parser and stream cases, and a run through both adapters where the call executes and its result reaches the next request.

## Open findings

- **A replaced candidate lingers:** a capture that replaces an unconfirmed candidate also only proposes, so the older candidate stays searchable until someone confirms the newer one or it ages out. Replacing an unconfirmed claim could retire it at once, since there is nothing confirmed to protect.
- **Cross-audience conflicts:** consolidation runs per audience. In arm C, both the French and the English versions were the bot's own memories, and consolidation flagged the conflict in 5 of 5 replays. In arm B, the stale French candidate was the bot's own but the English correction was a workspace memory, so they were never compared. A bot-audience pass could read the workspace claims as read-only context.
- **A preference implemented but not saved:** in one week, the bot scheduled the report as a routine and never called `remember`. Capture stored the preference as an unconfirmed candidate. Asked later, the bot said it had "not scheduled anything from it", although it had.
- **Lease warning after a long pass:** two consolidation jobs logged a lost lease once their 40 to 90 s pass had finished. Both had already written their proposals.
