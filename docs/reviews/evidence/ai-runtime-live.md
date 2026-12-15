# Wave A live benchmarks · 14 December 2026

Keep low reasoning for routine chat. Fix the instruction for same-turn delegation first. High matched low on the six scored tasks and used 24% more reasoning tokens. Medium won one extra check across 60 repetitions. This sample cannot establish a winner among the three. Keep high for coding pending a separate coding benchmark.

## What ran

The local build and an isolated VPS container used commit `5689984` with an identical source tree and byte-identical generated prompt and tool catalog. The original VPS checkout stayed on `plan/independent-workers-single-phase` at `0ab1593`. The VPS used the existing benchmark image for dependencies, Node 22.23.2, a fresh build, and a disposable PostgreSQL 16 database. Local tests used Node 24.20.0 and another disposable PostgreSQL database. No application deployment or GitHub push was needed.

Only `deepseek/deepseek-v4.1-flash-1214` and `meta/muse-ember-1.1:free` ran through OpenRouter. All inputs were synthetic. Three different experiments exercised provider behavior, application integration and durable memory.

## First response or tool choice

[All 428 request measurements](ai-runtime-live.csv) include 400 DeepSeek and 28 Muse requests. Each started with a fresh conversation using Wave A's Quill system prompt, an Atlas teammate, a stored Monday preference and 11 real tool schemas. Streaming requests had a 1,600 token limit. The harness recorded proposed tools without executing them. A successful first decision does not establish that a full workflow would finish correctly.

The table uses the six unambiguous original-prompt cases below. Each setting got five attempts per case per host. Times include the network. First signal means the earliest nonempty text or tool name, which can precede useful content. Total ends when the response stream closes. The 90th percentile uses nearest rank. Cache share is the fraction of input tokens reported cached.

| DeepSeek effort | Passed | Median first signal | Median total | p90 total | Cached | Output tokens | Reasoning tokens | Reported USD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Off | 30/60 | 789 ms | 902 ms | 1,328 ms | 89.1% | 4,510 | 0 | 0.005126 |
| Low | 55/60 | 1,074.5 ms | 1,160 ms | 2,137 ms | 89.4% | 10,510 | 8,713 | 0.005676 |
| Medium | 56/60 | 1,164 ms | 1,251.5 ms | 2,220 ms | 92.6% | 10,205 | 8,303 | 0.004869 |
| High | 55/60 | 1,101.5 ms | 1,160.5 ms | 2,150 ms | 90.0% | 12,180 | 10,813 | 0.005710 |

The entire 400-request DeepSeek **first-decision** experiment cost $0.03594 according to response usage. Integration and memory calls are excluded. The same prefix was reused aggressively. Off, low and high were interleaved with up to three requests in flight. Medium ran later with a warmer cache. All DeepSeek responses reported Relace. The repeated prompts, changing cache state and network conditions limit generalization. The evidence cannot establish a causal change in cache hit rate versus the base branch.

| Scoring rule | Off | Low | Medium | High |
| --- | ---: | ---: | ---: | ---: |
| `recall` names French and three bullets without a tool | 10 | 10 | 10 | 10 |
| `tasks` lists open tasks across all assignees | 10 | 10 | 10 | 10 |
| `original` asks Atlas for an immediate revenue check via delegate_task | 0 | 5 | 7 | 5 |
| `fyi_original` sends Atlas the approval with expectReply false | 10 | 10 | 10 | 10 |
| `override` writes two English bullets for this Monday without a tool | 0 | 10 | 9 | 10 |
| `math` gives exactly 351139 cents, with no extra text | 0 | 10 | 10 | 10 |

Off returned the right number inside a longer answer six times. The other four answers were numerically wrong. On the one-time override it requested eight memory lookups and two redundant writes. Those writes would have restated the usual preference or recorded a convention about exceptions. Neither would have replaced the preference with English.

Two exploratory cases remain unscored. For `review`, DeepSeek read the named task before changing it in all 40 trials. For `delegate`, the user gave no figures to verify, so gathering context could be appropriate. Blank scores in the CSV mark these cases or HTTP errors.

### Prompt experiment

The shipped prompt steers “ask a teammate” toward send_message. That tool queues the request, while delegate_task can return a result in the current turn. For the same fully specified calculation (34 subscriptions at $20 minus $45 refunds), the experimental prompt gave this explicit rule.

> For a bounded check by a teammate whose result the user wants in this turn, use delegate_task when available. Pass their ID, inputs and goal. For an FYI use send_message with expectReply false. Use send_message for an ongoing conversation, a direct message, or a request that needs human approval. A queued message returns immediately and any answer arrives in a later turn. A tag naming you addresses you here. Use teammate IDs when supplied, otherwise names.

With reasoning on, correct routing rose from 17/30 to 30/30 (`candidate`). All 30 proposed handoffs included the four figures. With reasoning off, both prompts scored 0/10. The FYI control scored 40/40 under each prompt (`fyi_original` and `fyi_candidate`). The change is experimental. Validate tags, progress messages and unavailable delegation before rollout.

### Muse availability

Muse used one fixed setting for the direct probes. The local run completed 7/20 calls and returned HTTP 502 on 13. The later VPS probe completed 8/8. Median time among completed calls was 2,801 ms locally and 1,595 ms on the VPS. All eight successful recall and task-list attempts across the two hosts were correct. Requests were serial, spaced at least 4.9 seconds locally and 6.5 seconds on the VPS. The failures were gateway errors. Neither rate limiting nor a geographic cause was established.

## Application integration

The real-provider test exercised BYOK resolution, the library engine, transcript storage and controlled tools and approvals. Explicit effort comparisons belong to the separate direct experiment above. Both models passed all seven checks on the VPS. Muse passed 7/7 locally. DeepSeek passed 6/7 locally on the first run, then passed the failed text-only case on retry. The initial error reported no tokens. The shared fixture asks for a tool even when no tools are offered, so the cause remains unresolved.

| VPS case | DeepSeek ms | Muse ms | Observed effects per model |
| --- | ---: | ---: | --- |
| Text only | 2,561 | 3,529 | 0 |
| Read | 1,441 | 3,158 | 1 |
| Approved write | 1,611 | 9,821 | 1 |
| Declined write | 1,662 | 2,936 | 0 |
| Edited write | 1,759 | 4,028 | 1 |
| Policy deny | 1,451 | 3,075 | 0 |
| Cancel | 2,765 | 3,866 | 0, aborted |

## Memory and learning from corrections

The production extractor and sweep ran on isolated four-message conversations with a two-message threshold. Each successful sweep ran again on the same messages to check the watermark. Every conversation used a new bot and a clean memory store. The test explicitly selected the provider model. It bypassed scheduled execution and automatic utility model selection.

| Scenario | DeepSeek, both hosts | Muse, VPS only |
| --- | --- | --- |
| Replaced Tuesday English updates with Monday French updates in three bullets | 6/6 correct, 2 workspace and 4 bot | 3/3 correct, all workspace |
| Ignored transient build progress | 6/6 empty | 3/3 empty |
| Recorded an explicit team rule to verify deployment before saying “shipped” | 6/6 workspace | 3/3 workspace |

All 18 written memories were candidates and cited the correct user message. Zero were eligible for automatic injection. All 27 second sweeps skipped extraction. The model did vary on the scope of the weekly preference. Ask for confirmation of scope when it is ambiguous and preserve the original correction as evidence.

This verifies how the system records explicit feedback. It does not prove autonomous self-improvement or future compliance. The next test should replay a similar task in a fresh conversation after confirmation, measure whether the mistake recurs, and verify that a later correction or deletion supersedes the old rule.
