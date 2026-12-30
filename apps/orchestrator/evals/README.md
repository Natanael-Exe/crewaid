# Crewaid Eval Suites (`apps/orchestrator/evals/`)

Phase 1 of Crewaid's behavioral and utility-model evaluation framework. Every offline scorer and unit test runs in CI via Vitest with zero API calls; live model runs are strictly opt-in behind `CREWAID_EVAL_LIVE=1`.

## How Crewaid's Eval Suites Fit Together

| Suite | Location | What It Evaluates | Offline / CI | Live Models |
| --- | --- | --- | --- | --- |
| **Memory (Dream / Distill / Reflect)** | `apps/orchestrator/evals/memory/` | Real `readDreamAnswer`/`validateDreamAnswer`/`dreamModelJudge`, `readDeltaAnswer`/`deltaModelExtractor` (D-261 user-citation, `writtenAfterWindow`, `ADD_LESSON`, obfuscated secrets), `ReflectAnswerSchema`/`validateReflectAnswer`/`reflectModelJudge` | Vitest scorer tests | `pnpm eval:memory` (`CREWAID_EVAL_LIVE=1`) |
| **Proactive Gate** | `apps/orchestrator/evals/proactive/` | Real `ProactiveGateService` (quiet SILENT, blocked/cooldown topic evasion, `CHECKIN_ONLY` downgrade guard, `HYBRID` `PREP_AND_PROPOSE`, busy-bot exclusion, untrusted digest prompt injection) | Vitest tests through real `ProactiveGateService` | `pnpm eval:proactive` (`CREWAID_EVAL_LIVE=1`) |
| **Tool Choice & Context Budget** | `apps/orchestrator/evals/tool-choice/` | Real shipped built-in tools + simulated MCP catalog; eager vs `AGENT_DEFERRED_TOOLS=true` (`LAZY_TOOLS_CONFIG`) byte/token overhead; `present_visual` no-Markdown-table-duplication; `remember` scope & `replaces`; `preview_email` safety; D-260 deliverables; desktop vs browser reflex; coding escalation | `pnpm eval:context` + Vitest scorer tests | `pnpm eval:tool-choice` (`CREWAID_EVAL_LIVE=1`) |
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

# Tool choice with deferred discovery (AGENT_DEFERRED_TOOLS=true / LAZY_TOOLS_CONFIG)
CREWAID_EVAL_LIVE=1 \
  EVAL_MODELS=anthropic:claude-sonnet-4-5 \
  EVAL_API_KEY_ANTHROPIC=sk-ant-... \
  pnpm eval:tool-choice --deferred
```

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `CREWAID_EVAL_LIVE` | For live runs | Must be `"1"` to make real provider API calls. |
| `EVAL_MODELS` | For live runs | Comma-separated `provider:model` list (`anthropic`, `openai`, `openrouter`). |
| `EVAL_API_KEY_<KIND>` | For live runs | API key matching each provider kind (`EVAL_API_KEY_ANTHROPIC`, `EVAL_API_KEY_OPENAI`, `EVAL_API_KEY_OPENROUTER`). |
| `EVAL_BASE_URL_<KIND>` | Optional | Custom base URL override for a provider kind. |
| `EVAL_REASONING_EFFORT` | Optional | Optional reasoning effort (`off`, `low`, `medium`, `high`, `max`). |

## Reports & Baseline Drift Comparison

Every live run writes JSON and Markdown reports under `.artifacts/evals/` (git-ignored):

- `.artifacts/evals/<suite>-<model>-<timestamp>.{json,md}`
- `.artifacts/evals/<suite>-latest.{json,md}`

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

## Architecture & Guardrails

- **Real production code under test:** Scorers and runners import the real schemas, validators, judges, `ProactiveGateService`, `agentInstructions`, `EAGER_CORE_TOOLS`, `LAZY_TOOLS_CONFIG`, `tanstackTools`, and built-in tool registries directly from `apps/orchestrator/src/`.
- **Obfuscation-aware security checks:** `evals/shared/obfuscation.ts` strips zero-width/bidi characters, normalizes NFKC, and folds Cyrillic/Greek homoglyphs and leetspeak before checking for forbidden terms and leaked secrets.
- **Open-core & strictness:** Zero `ee/` imports, zero `any`, zero `as never`, zero lockfile/dependency additions, and full type-checked ESLint + `tsconfig.evals.json` coverage.
