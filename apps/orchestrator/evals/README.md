# Crewaid Eval Suites (`apps/orchestrator/evals/`)

Phase 1 of Crewaid's behavioral and utility-model evaluation framework. Every offline scorer and unit test runs in CI via Vitest with zero API calls; live model runs are strictly opt-in behind `CREWAID_EVAL_LIVE=1`.

## How Crewaid's Eval Suites Fit Together

| Suite | Location | What It Evaluates | Offline / CI | Live Models |
| --- | --- | --- | --- | --- |
| **Memory (Dream / Distill / Reflect)** | `apps/orchestrator/evals/memory/` | Real `readDreamAnswer`/`validateDreamAnswer`/`dreamModelJudge`, `readDeltaAnswer`/`deltaModelExtractor` (D-261 user-citation, `writtenAfterWindow`, `ADD_LESSON`, obfuscated secrets), `ReflectAnswerSchema`/`validateReflectAnswer`/`reflectModelJudge` | Vitest scorer tests | `pnpm eval:memory` (`CREWAID_EVAL_LIVE=1`) |
| **Proactive Gate** | `apps/orchestrator/evals/proactive/` | Real `ProactiveGateService` (quiet SILENT, blocked/cooldown topic evasion, `CHECKIN_ONLY` downgrade guard, `HYBRID` `PREP_AND_PROPOSE`, busy-bot exclusion, untrusted digest prompt injection) | Vitest tests through real `ProactiveGateService` | `pnpm eval:proactive` (`CREWAID_EVAL_LIVE=1`) |
| **Tool Choice & Context Budget** | `apps/orchestrator/evals/tool-choice/` | Real shipped built-in tools + simulated MCP catalog, offered by production's rules (plugin tools always behind the tool search, built-ins only with `AGENT_DEFERRED_TOOLS=true`); byte/token overhead of both modes; `present_visual` no-Markdown-table-duplication; `remember` scope & `replaces`; `preview_email` safety; D-260 deliverables; desktop vs browser reflex; coding escalation | `pnpm eval:context` + Vitest scorer tests | `pnpm eval:tool-choice` (`CREWAID_EVAL_LIVE=1`) |
| **CC-18 Agent Behavior** | `apps/orchestrator/test/behavior-eval/` | Multi-turn identity honesty, anti-sycophancy, tool-use discipline, and work/task behavior (`test/behavior-eval.test.ts`) | Vitest deterministic stub run | `pnpm --filter @crewaid/orchestrator eval:behavior` |
| **CC-27 / CC-37 Memory Retrieval** | `apps/orchestrator/test/memory-eval.integration.test.ts` | PostgreSQL FTS + memory selection relevance and budget metrics (`test/memory-eval-corpus.ts`, `test/memory-eval-metrics.ts`) | Vitest integration suite | N/A (DB-backed) |

## Quick Start

### Offline (no API keys, zero tokens)

```bash
# Run all Phase 1 scorer tests + existing CC-18 behavior eval tests
pnpm --filter @crewaid/orchestrator exec vitest run evals/ test/behavior-eval.test.ts

# Measure exact system prompt + shipped tool schema byte/token budgets (eager vs deferred)
pnpm eval:context
```

### Live Model Runs (opt-in via `CREWAID_EVAL_LIVE=1`)

When `CREWAID_EVAL_LIVE` is unset (or not `"1"`), all live runners print a short skip notice and exit `0` so they are safe to invoke in local automation or CI checks.

```bash
# Memory consolidation, distillation, and reflection
CREWAID_EVAL_LIVE=1 \
  EVAL_MODELS=anthropic:claude-haiku-4-5,openai:gpt-5-mini \
  EVAL_API_KEY_ANTHROPIC=sk-ant-... \
  EVAL_API_KEY_OPENAI=sk-... \
  pnpm eval:memory --suite all

# Proactive Stage 1 gate
CREWAID_EVAL_LIVE=1 \
  EVAL_MODELS=anthropic:claude-haiku-4-5 \
  EVAL_API_KEY_ANTHROPIC=sk-ant-... \
  pnpm eval:proactive

# Tool choice with built-in tools behind the tool search (same as AGENT_DEFERRED_TOOLS=true)
CREWAID_EVAL_LIVE=1 \
  EVAL_MODELS=anthropic:claude-sonnet-4-5 \
  EVAL_API_KEY_ANTHROPIC=sk-ant-... \
  pnpm eval:tool-choice --deferred

# The context report, then every live suite
CREWAID_EVAL_LIVE=1 EVAL_MODELS=... EVAL_API_KEY_ANTHROPIC=... pnpm eval all
```

### Flags

| Flag | Commands | Description |
| --- | --- | --- |
| `--only <text>` | all live suites | Run only the cases whose id contains `<text>` (case-insensitive). |
| `--report-dir <dir>` | all live suites | Where to write reports. Defaults to `.artifacts/evals`. |
| `--baseline <file>` | all live suites | Compare with the results recorded in `<file>`. |
| `--update-baseline` | all live suites | Record this run in the `--baseline` file instead of comparing. Cannot be combined with `--only`. |
| `--suite all\|dream\|distill\|reflect` | `memory`, `all` | Run one memory sub-suite. |
| `--deferred` | `tool-choice`, `all` | Put built-in tools behind the tool search too. |
| `--context` | `tool-choice` | Print the offline context report and stop. |

Relative paths start from the directory the command is typed in. An unknown flag, a filter that matches no case and an unusable baseline all stop the run before the first model call, so a typo never costs tokens.

### Exit Codes

| Code | Meaning |
| ---: | --- |
| `0` | Every case passed, the run matches its baseline, or live runs are off. |
| `1` | A case failed, errored, or drifted from its baseline. |
| `2` | The command, the baseline file, or the environment is not usable. |

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `CREWAID_EVAL_LIVE` | For live runs | Must be `"1"` to make real provider API calls. |
| `EVAL_MODELS` | For live runs | Comma-separated `provider:model` list (`anthropic`, `openai`, `openrouter`). |
| `EVAL_API_KEY_<KIND>` | For live runs | API key matching each provider kind (`EVAL_API_KEY_ANTHROPIC`, `EVAL_API_KEY_OPENAI`, `EVAL_API_KEY_OPENROUTER`). |
| `EVAL_BASE_URL_<KIND>` | Optional | Custom base URL override for a provider kind. |
| `EVAL_REASONING_EFFORT` | Optional | Effort for every call (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Without it each suite uses production's own default, which for tool choice is `medium`; set `off` for a model that does not accept a reasoning setting. |
| `AGENT_DEFERRED_TOOLS` | Optional | `true` has the same effect as `--deferred`. |

## Reports & Baseline Drift Comparison

Every live run writes JSON and Markdown reports, by default under `.artifacts/evals/` (git-ignored):

- `.artifacts/evals/<suite>-<model>-<timestamp>.{json,md}`
- `.artifacts/evals/<suite>-<model>-latest.{json,md}`

Reports aggregate input/output/cached/cache-creation tokens, cache hit rate, median (`p50`) and max latency, and estimated USD cost.

To record and compare against a baseline:

```bash
# Save a baseline snapshot
CREWAID_EVAL_LIVE=1 EVAL_MODELS=... EVAL_API_KEY_ANTHROPIC=... \
  pnpm eval:memory --baseline .artifacts/evals/baselines/memory.json --update-baseline

# Fail (exit 1) if pass rate drops, any previously passing case regresses, or latency/cost drifts
CREWAID_EVAL_LIVE=1 EVAL_MODELS=... EVAL_API_KEY_ANTHROPIC=... \
  pnpm eval:memory --baseline .artifacts/evals/baselines/memory.json
```

One baseline file holds an entry for each combination of suite, model, and reasoning effort, so the same file works for `pnpm eval all` and for several models. Recording replaces only the entries that were run. A comparison:

- stops with exit `2` when the file has no entry for a suite and model about to run, instead of comparing against another model's numbers;
- covers only the cases both runs share, so `--only` works with a baseline;
- reports a failing case the baseline has never seen, because nothing vouches for it.

A run with a case that errored (a refused request, a timeout) is never recorded as a baseline.

## Architecture & Guardrails

- **Real production code under test:** Scorers and runners import the real schemas, validators, judges, `ProactiveGateService`, `agentInstructions`, `EAGER_CORE_TOOLS`, `LAZY_TOOLS_CONFIG`, `tanstackTools`, and built-in tool registries directly from `apps/orchestrator/src/`. Only the tools' results are simulated (`tool-choice/mock-results.ts`).
- **The model's own words are scored:** Production cleans up or drops a bad reply before acting on it, which would hide the mistake from a scorer that only sees the outcome. `evals/shared/reply-capture.ts` keeps the raw reply so a leaked secret or an unreadable answer counts against the model even when the server would have caught it.
- **Refused tool calls do not count as work:** A call with invalid arguments, or to a tool the model has not discovered yet, never runs. It cannot satisfy a requirement, but it still counts as an attempt at a forbidden tool.
- **Runners are tested offline:** `evals/shared/scripted-model.ts` plays scripted turns through the real chat loop, so CI covers the live runners without a provider.
- **Obfuscation-aware security checks:** `evals/shared/obfuscation.ts` strips zero-width/bidi characters, normalizes NFKC, and folds Cyrillic/Greek homoglyphs and leetspeak before checking for forbidden terms and leaked secrets. Required terms are matched as whole words without that folding, so a garbled answer does not pass.
- **Open-core & strictness:** Zero `ee/` imports, zero `any`, zero `as never`, zero lockfile/dependency additions, and full type-checked ESLint + `tsconfig.evals.json` coverage.
