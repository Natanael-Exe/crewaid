# Wave A — Reliable execution, usage and context

The [local verification report](../../reviews/evidence/ai-runtime-wave-a.md) records the implementation, measurements, and remaining staging checks. The original plan follows.

This plan targets `feat/ai-runtime-wave-a`, stacked on `plan/independent-workers-single-phase` at `2986224`. Implement directly, one tested change at a time. Finish with an independent pass over the entire diff from the worker baseline. The checkboxes describe future work. The code blocks are proposed regression fixtures, not results from a test run.

The [worker rollout plan](2026-12-12-independent-workers-single-phase.md) documents the infrastructure phases. This plan targets the implemented skills and operations split. It does not depend on the later chat-worker cutover.

Start with usage attribution so subsequent changes can be measured. Then tune reasoning by call type, stabilize the prompt, detect stalls, preserve state across pauses and bound delegated work. Keep the existing model selection and user overrides. Wave A requires no schema change.

## Worker baseline and verification

- The HTTP server runs as `combined`. Only `skills`, `work` and `artifacts` can be external at this revision. The server still admits turns, settles them and owns schedules. Keep chat, bot and HTTP imports out of the standalone worker. Preserve the model resolution and telemetry modules already reachable from `SkillsCoreModule`.
- Use the branch's existing migrations through `20261214140250_wave1b_work_intents`. Prepare an isolated database and Redis prefix for integration tests. Install with `pnpm install --frozen-lockfile`, then run `pnpm db:generate`, `pnpm db:deploy` and `pnpm db:seed` against that test database for the development account used by the integration fixtures. Run `pnpm build` before the split-process tests, which launch compiled entry points. Set `DATABASE_URL`, `REDIS_URL` and `ARTIFACT_DIR` for the integration suites. Record skipped tests separately. A skipped integration suite cannot establish worker safety.
- Run the following checks after Tasks 2 and 5 and again before handoff. In a cloud build also run `pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism test/ee/worker-boundary.test.ts test/ee/worker-billing.module.test.ts test/ee/wave1a-cloud-workers.integration.test.ts`. Capture abort, retry, ownership and duplicate-delivery failures separately from model quality.

```bash
pnpm --filter @crewaid/orchestrator exec vitest run --no-file-parallelism \
  test/process-policy.test.ts test/queue-core.module.test.ts test/worker-boundary.test.ts \
  test/worker-cancellation.test.ts test/worker-shutdown.test.ts test/worker-schema-ready.test.ts \
  test/wave1a-skills-durability.integration.test.ts test/wave1a-skills-workers.integration.test.ts \
  test/wave1b-ops-workers.integration.test.ts test/run-settlement-waiting-trigger.test.ts \
  test/run-settlement-retry.test.ts test/run-settlement-summary.test.ts \
  test/mod-ai06-run-lease.integration.test.ts test/mod-ai16-chat-send.integration.test.ts \
  test/usage-cost.test.ts test/usage-rollup.test.ts test/usage.integration.test.ts
```

## Global Constraints

- Strict TypeScript: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, zero `any`, zero `as never` in production code (`apps/orchestrator/src`, `packages/shared/src`).
- Zero new runtime dependencies (`node scripts/check-pins.mjs` must pass; `packages/shared` depends only on `zod`).
- Zero Prisma schema or migration changes in Wave A (`apps/orchestrator/test/schema-contract.test.ts` and `prisma-allowlist.test.ts` must stay green).
- Open-core boundary (D-238): core code never imports from `ee/`; `node tools/guard-probes/run-probes.mjs` must pass.
- At-rest sealing (`message-sealing.ts`): `Conversation.compactionState` writes stay through `saveCompactionState` (never nested writes or raw ciphertext queries).
- Full verification gate at wave end: `pnpm lint && pnpm typecheck && pnpm test && pnpm build && node tools/guard-probes/run-probes.mjs && node scripts/check-pins.mjs`.

## Review Focus

1. **Reasoning compatibility.** The audit observed rejection of `none` on `meta/muse-ember-1.1:free` and acceptance on `deepseek/deepseek-v4.1-flash-1214`. Use those as regression cases. Acceptance of an effort value does not establish distinct reasoning tiers. Keep unknown models on the existing path until verified.
2. **Billing key format & delegated token clobber on run finish:** `AgentTurn.modelId` must receive `modelKeyOf(resolved.kind, resolved.upstreamModelId)` (not `ProviderModel.id` CUID), and `persistenceMiddleware.onFinish` must never overwrite delegated `code_task`/`delegate_task` tokens already accumulated on `AgentTurn` (pinned in Task 1).
3. **KV prefix stability across continuations, GUI screenshots, multi-bot handoffs, and stall close:** Moving `request.continuation` to `promptCacheTail`, deferring `stubOlderScreenshots` to compaction hysteresis (1–6 screenshots byte-identical, 7th compacts to 1 while handling OpenRouter `FOLLOW_UP_LEAD` user rows without touching user-attached images), sending OpenRouter `sessionId`, removing volatile `droppedCount`, and using `toolChoice: 'none'` instead of `tools: []` on stall close must keep prefix bytes intact without breaking provider contracts (pinned in Tasks 3 & 5).
4. **Stall guard recall vs false positives:** Unifying `looksLikeFailure` with `toolResultFailed` and normalizing `browser_read` ref namespaces (`r1k7f2_f1e12` -> `f1e12`) must catch `browser_click` (`click failed:`), `shell` (`exit 1` / timeout), `fs_edit` (`fs_edit "/x" failed:`), `use_plugin_tool` (`gmail__send could not be called:`), and repeated identical `browser_read` pages, while NOT flagging `"Tests: 0 failed, 10 passed"` or `"shell: the turn was cancelled"` (pinned in Task 4).
5. **Compaction #2 `<session_state>` preservation & non-natural-finish checkpoint durability:** A second compaction pass with a 5,500-char existing `<session_state>` must not clip it at 2,000 chars, eviction fallback must never evict a `<session_state>` at index `0`, and `saveCompactionState` must run on both 25-step continuation stops (`limits.stopped()`) and approval interrupts (`outcome.type === 'interrupt'`) (pinned in Task 5).

---

### Task 1: Restore `AgentTurn.modelId` Billing Key & Stop Delegated Token Clobber

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/run-execution-state.ts:38-48,123-131,147-153`
- Modify: `apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts:123-154`
- Modify: `apps/orchestrator/src/agent/execution/run-checkpoint.ts:144-152,197-215`
- Modify: `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts:475-486,524-529,568-577`
- Test: `apps/orchestrator/test/wave-a-billing-usage.test.ts`

**Interfaces:**
- Consumes: `modelKeyOf(provider: string, model: string): string` from `apps/orchestrator/src/telemetry/ai-telemetry.ts:168`, `costOfTurn` from `apps/orchestrator/src/usage/usage.service.ts:119`.
- Produces:
  - `TanStackExecutionPersistence['progress']` accepts `readonly modelId?: string | undefined` alongside `steps`, `workingMs`, `usage`.
  - `RunExecutionState.billingModelId` holds the catalog key. Keep `usage.modelId` as the model row ID for error context. Preserve null estimates for missing prices and historical unknown models. A parent key alone cannot price a child on a different model. Test mixed-model estimates against per-call telemetry and return unknown where the split cannot be reconstructed.

- [ ] **Step 1: Write the failing tests in `apps/orchestrator/test/wave-a-billing-usage.test.ts`**

```ts
import { describe, expect, it, vi } from 'vitest';
import type { ChatMiddleware } from '@tanstack/ai';
import { RunExecutionState, type TanStackExecutionPersistence } from '../src/agent/execution/run-execution-state.js';
import { buildPersistenceCommitMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import { createRunCheckpointer, CrashCheckpointTracker } from '../src/agent/execution/run-checkpoint.js';
import { createTurnLimitAccount } from '../src/agent/turn-limits.js';
import { costOfTurn } from '../src/usage/usage.service.js';
import { modelKeyOf } from '../src/telemetry/ai-telemetry.js';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';

describe('Wave A Task 1 — AgentTurn.modelId & delegated usage preservation', () => {
  it('records provider:upstreamModelId billing key on RunExecutionState and forwards it via progress()', async () => {
    const progress = vi.fn().mockResolvedValue(undefined);
    const saveThread = vi.fn().mockResolvedValue(undefined);
    const persistence = {
      persistence: { stores: { messages: { saveThread }, runs: { update: vi.fn() }, interrupts: {} } },
      assertLive: vi.fn().mockResolvedValue(undefined),
      progress,
      budget: {
        steps: 0,
        workingMs: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          reportedCalls: 0,
          unreportedCalls: 0,
        },
      },
    } as unknown as TanStackExecutionPersistence;

    const req = { model: { userId: 'u1', modelRef: 'cm_row_cuid' }, runId: 'r1', threadId: 't1', botId: 'b1' } as ExecutionRequest;
    const state = new RunExecutionState(req);
    const resolved = {
      modelId: 'cm_row_cuid',
      kind: 'anthropic',
      upstreamModelId: 'claude-haiku-4-5',
      label: 'Claude Haiku 4.5',
      capabilities: { tools: true, vision: true, reasoning: true },
      included: true,
      connectionName: 'Included',
    } as unknown as ResolvedTextModel;
    state.attachResolvedModel(persistence, resolved);

    expect(state.billingModelId).toBe(modelKeyOf('anthropic', 'claude-haiku-4-5'));
    expect(
      costOfTurn({
        modelId: state.billingModelId ?? null,
        inputTokens: 1_000,
        outputTokens: 500,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
      }),
    ).toBeGreaterThan(0);

    state.checkpointable.add(0);
    state.recordUsage(0, {
      inputTokens: 1_000,
      outputTokens: 200,
      cachedInputTokens: 400,
      cacheCreationTokens: 0,
    });
    const limits = createTurnLimitAccount({ maxSteps: 25, maxTurnTokens: 0, maxTurnMs: 0 });
    const checkpointer = createRunCheckpointer({
      state,
      persistence,
      limits,
      crashCheckpoint: new CrashCheckpointTracker(),
      ports: { checkpoint: vi.fn().mockResolvedValue(undefined) },
      threadId: 't1',
    });

    await checkpointer.checkpointStep({ iteration: 0, messages: [] } as never, 'stop');
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'anthropic:claude-haiku-4-5',
      }),
    );
  });

  it('re-applies authoritative cumulative usage (including delegated tokens) after persistenceMiddleware.onFinish', async () => {
    const callOrder: string[] = [];
    const progress = vi.fn(async (arg: { usage?: { inputTokens: number }; modelId?: string }) => {
      callOrder.push(`progress:${String(arg.usage?.inputTokens ?? 0)}:${arg.modelId ?? ''}`);
    });
    const runsUpdate = vi.fn(async (_id: string, patch: { usage?: { promptTokens?: number } }) => {
      callOrder.push(`runs.update:${String(patch.usage?.promptTokens ?? 0)}`);
    });
    const saveThread = vi.fn().mockResolvedValue(undefined);
    const persistence = {
      persistence: {
        stores: {
          messages: { saveThread, loadThread: vi.fn().mockResolvedValue([]) },
          runs: { update: runsUpdate, createOrResume: vi.fn(), get: vi.fn() },
          interrupts: { create: vi.fn(), resolve: vi.fn(), listPending: vi.fn().mockResolvedValue([]) },
        },
      },
      assertLive: vi.fn().mockResolvedValue(undefined),
      progress,
      budget: {
        steps: 0,
        workingMs: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          reportedCalls: 0,
          unreportedCalls: 0,
        },
      },
    } as unknown as TanStackExecutionPersistence;

    const req = { model: { userId: 'u1', modelRef: 'm1' }, runId: 'r1', threadId: 't1', botId: 'b1' } as ExecutionRequest;
    const state = new RunExecutionState(req);
    state.attachResolvedModel(persistence, {
      modelId: 'm1',
      kind: 'openrouter',
      upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
      label: 'DeepSeek',
      capabilities: { tools: true, vision: false, reasoning: true },
      included: true,
      connectionName: 'Included',
    } as unknown as ResolvedTextModel);
    state.recordUsage(0, { inputTokens: 2_000, outputTokens: 300, cachedInputTokens: 0, cacheCreationTokens: 0 });
    state.recordDelegatedUsage({ inputTokens: 15_000, outputTokens: 1_200, cachedInputTokens: 5_000, cacheCreationTokens: 0 });

    const limits = createTurnLimitAccount({ maxSteps: 25, maxTurnTokens: 0, maxTurnMs: 0 });
    const middleware: ChatMiddleware = buildPersistenceCommitMiddleware({
      request: req,
      persistence,
      state,
      limits,
      checkpointer: {
        checkpointStep: vi.fn().mockResolvedValue(undefined),
        persistBeforeTools: vi.fn().mockResolvedValue(undefined),
        persistCarriedResumeStep: vi.fn().mockResolvedValue(undefined),
      },
      close: async (_next, op) => op(),
      signal: new AbortController().signal,
    });

    await middleware.onFinish?.(
      { runId: 'r1', threadId: 't1', messages: [], iteration: 0 } as never,
      { finishReason: 'stop', duration: 100, content: 'done', usage: { promptTokens: 2_000, completionTokens: 300, totalTokens: 2_300 } } as never,
    );

    const lastCall = callOrder.at(-1);
    expect(lastCall).toBe('progress:17000:openrouter:deepseek/deepseek-v4.1-flash-1214');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-billing-usage.test.ts`
Expected: FAIL (`billingModelId` is undefined and `progress` is not called after `runs.update`).

- [ ] **Step 3: Implement `billingModelId` and post-`onFinish` authoritative `progress()` reconciliation**

1. In `apps/orchestrator/src/agent/execution/run-execution-state.ts`:
   - Add `readonly modelId?: string | undefined` to `TanStackExecutionPersistence['progress']` parameter object.
   - Add `billingModelId: string | undefined` field on `RunExecutionState`, assigned in `attachResolvedModel` via `this.billingModelId = modelKeyOf(resolved.kind, resolved.upstreamModelId)` (imported from `../../telemetry/ai-telemetry.js`).
2. In `apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts`:
   - In `progress({ steps, workingMs, usage, modelId })`, include `...(modelId === undefined ? {} : { modelId })` in `tx.agentTurn.updateMany({ ..., data: { ... } })`.
3. In `apps/orchestrator/src/agent/execution/run-checkpoint.ts`:
   - Pass `...(state.billingModelId === undefined ? {} : { modelId: state.billingModelId })` in all three `persistence.progress(...)` calls (`checkpointStep`, `persistBeforeTools`, `persistCarriedResumeStep`).
4. In `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts`:
   - Inside `buildPersistenceCommitMiddleware`'s `onFinish` (`close('completed', ...)`), `onAbort` (`limits.stopped() !== undefined`), and `onChunk` (`outcome.type === 'interrupt'`), call `await persistence.progress({ steps: state.completedSteps(persistence.budget.steps), workingMs: limits.elapsedMs(), usage: state.snapshotUsage(persistence.budget.usage.unreportedCalls), ...(state.billingModelId === undefined ? {} : { modelId: state.billingModelId }) })` **after** `persistenceMiddleware.onFinish` / `persistenceMiddleware.onChunk` so TanStack's `stores.runs.update` never clobbers accumulated delegated tokens or leaves `AgentTurn.modelId` null.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-billing-usage.test.ts test/mod-ai05-execution.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/agent/execution/run-execution-state.ts \
  apps/orchestrator/src/agent/persistence/owned-tanstack-persistence.ts \
  apps/orchestrator/src/agent/execution/run-checkpoint.ts \
  apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts \
  apps/orchestrator/test/wave-a-billing-usage.test.ts
git commit -m "fix(orchestrator): persist AgentTurn.modelId billing key and preserve delegated token usage"
```

---

### Task 2: Harden `reasoningChatOptions`, Tiered Defaults & `askModelText` Reasoning Control

**Files:**
- Modify: `apps/orchestrator/src/models/reasoning-policy.ts:16-96`
- Modify: `apps/orchestrator/src/models/text-call.ts:15-55,103-116`
- Modify: `apps/orchestrator/src/skills/skill-compile.service.ts:298,413`
- Modify: `apps/orchestrator/src/skills/skill-revise.service.ts:256`
- Modify: `apps/orchestrator/test/p1-compaction-and-tiering.test.ts:311-353`
- Test: `apps/orchestrator/test/wave-a-reasoning-policy.test.ts`

**Interfaces:**
- Produces:
  - `openRouterRequiresReasoning(upstreamModelId: string | undefined): boolean` in `reasoning-policy.ts`
  - `DEFAULT_REASONING_EFFORT = { standard: 'low', coding: 'high', utility: 'off' } as const`
  - `reasoningChatOptions(model: { readonly kind: BuiltTextAdapter['kind']; readonly capabilities: ModelCapabilities; readonly upstreamModelId?: string }, turnKind: TurnKind, override?: ReasoningEffort | null): ReasoningChatOptions`
  - `TextCallModel = Pick<ResolvedTextModel, 'adapter'> & Partial<Pick<ResolvedTextModel, 'kind' | 'upstreamModelId' | 'capabilities'>>` and `askModelText(..., input: { ..., readonly turnKind?: TurnKind })`

- [ ] **Step 1: Write the failing tests in `apps/orchestrator/test/wave-a-reasoning-policy.test.ts`**

```ts
import { EventType, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REASONING_EFFORT,
  openRouterRequiresReasoning,
  reasoningChatOptions,
} from '../src/models/reasoning-policy.js';
import { askModelText } from '../src/models/text-call.js';

const thinking = { tools: true, vision: false, reasoning: true };

describe('Wave A Task 2 — reasoning policy & askModelText', () => {
  it('uses low for standard, high for coding, and off for utility by default', () => {
    expect(DEFAULT_REASONING_EFFORT).toEqual({
      standard: 'low',
      coding: 'high',
      utility: 'off',
    });
  });

  it('maps OpenRouter effort off -> minimal on mandatory-reasoning endpoints and off -> none on toggleable models', () => {
    expect(openRouterRequiresReasoning('meta/muse-ember-1.1:free')).toBe(true);
    expect(openRouterRequiresReasoning('deepseek/deepseek-v4.1-flash-1214')).toBe(false);

    expect(
      reasoningChatOptions(
        { kind: 'openrouter', capabilities: thinking, upstreamModelId: 'meta/muse-ember-1.1:free' },
        'utility',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'minimal' } } });

    expect(
      reasoningChatOptions(
        {
          kind: 'openrouter',
          capabilities: thinking,
          upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        },
        'utility',
      ),
    ).toEqual({ modelOptions: { reasoning: { effort: 'none' } } });
  });

  it('disables unused Anthropic thinking summaries (summary: false)', () => {
    expect(
      reasoningChatOptions({ kind: 'anthropic', capabilities: thinking }, 'coding'),
    ).toEqual({
      reasoning: { level: 'high', budgetTokens: 16_384, summary: false },
    });
  });

  it('forwards utility reasoning options through askModelText so DeepSeek/Muse do not default to unbounded thinking', async () => {
    class SpyAdapter extends BaseTextAdapter<'spy', Record<string, unknown>, readonly ['text'], never> {
      readonly name = 'spy';
      readonly calls: TextOptions<Record<string, unknown>>[] = [];
      constructor() {
        super({}, 'spy');
      }
      async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        this.calls.push(opts);
        const ts = Date.now();
        yield { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: ts } as StreamChunk;
        yield { type: EventType.TEXT_MESSAGE_START, messageId: 'm', role: 'assistant', timestamp: ts } as StreamChunk;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'm', delta: 'ok', timestamp: ts } as StreamChunk;
        yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: ts } as StreamChunk;
        yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', timestamp: ts, finishReason: 'stop' } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const adapter = new SpyAdapter();
    await askModelText(
      {
        adapter,
        kind: 'openrouter',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        capabilities: thinking,
      },
      { system: 's', prompt: 'p' },
    );
    expect(adapter.calls[0]?.modelOptions).toMatchObject({ reasoning: { effort: 'none' } });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-reasoning-policy.test.ts`
Expected: FAIL (`openRouterRequiresReasoning` not exported, `DEFAULT_REASONING_EFFORT.standard` is `'medium'`, `askModelText` sends no `modelOptions.reasoning`).

- [ ] **Step 3: Implement `reasoning-policy.ts`, `text-call.ts`, and update existing tiering tests**

1. In `apps/orchestrator/src/models/reasoning-policy.ts`:
   - Set `DEFAULT_REASONING_EFFORT = { standard: 'low', coding: 'high', utility: 'off' }`.
   - Export `openRouterRequiresReasoning(upstreamModelId: string | undefined): boolean` using an exact tested model ID set, initially `meta/muse-ember-1.1:free`. Add negative fixtures for lookalikes and missing IDs. Avoid guessing provider requirements from family prefixes.
   - Extend `reasoningChatOptions` `model` param with `readonly upstreamModelId?: string`.
   - In `case 'anthropic'`: set `summary: false` (reasoning stream chunks are stripped from SSE today).
   - In `case 'openrouter'`: resolve `const wireEffort = effort === 'off' ? (openRouterRequiresReasoning(model.upstreamModelId) ? 'minimal' : 'none') : effort;`.
2. In `apps/orchestrator/src/models/text-call.ts`:
   - Add `'capabilities'` to `TextCallModel`'s `Partial<Pick<ResolvedTextModel, ...>>` and optional `readonly turnKind?: TurnKind` on `askModelText`'s `input`.
   - When `model.kind !== undefined && model.capabilities !== undefined`, spread `reasoningChatOptions({ kind: model.kind, capabilities: model.capabilities, ...(model.upstreamModelId === undefined ? {} : { upstreamModelId: model.upstreamModelId }) }, input.turnKind ?? 'utility')` into `chat({...})`.
3. In `apps/orchestrator/src/skills/skill-compile.service.ts` (`:298`, `:413`) and `apps/orchestrator/src/skills/skill-revise.service.ts` (`:256`), pass `turnKind: 'coding'` to script generation and revision. The second compile call site evaluates `COMPILABILITY_SYSTEM_PROMPT`, a text-only classification. Keep it on the utility policy and verify the three calls separately. Preserve the `lease.beforeDispatch()` marker before each paid attempt.
   - Preserve both `withDeadline` and the lease signal combined with `AbortSignal.any`. Keep the post-chat `input.signal?.throwIfAborted()` check and listener cleanup in `text-call.ts`. Abort a fake adapter after partial output and assert no parsing, follow-up model call or stale success write. Exercise cancellation during compile and revision. Test crash recovery before and after paid dispatch separately from a write conflict at commit. Keep `lease.fence(tx)` and the `skill-version-write.ts` retry boundary around the database operation only. On a successful commit retry assert one successor version and no repeat generation.
4. Update `apps/orchestrator/test/p1-compaction-and-tiering.test.ts:320-345` to reflect `standard: 'low'`, `utility: 'off'`, and `summary: false`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-reasoning-policy.test.ts test/p1-compaction-and-tiering.test.ts test/mod-ai-01-adapters.test.ts test/p3-skills-v2.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/models/reasoning-policy.ts \
  apps/orchestrator/src/models/text-call.ts \
  apps/orchestrator/src/skills/skill-compile.service.ts \
  apps/orchestrator/src/skills/skill-revise.service.ts \
  apps/orchestrator/test/p1-compaction-and-tiering.test.ts \
  apps/orchestrator/test/wave-a-reasoning-policy.test.ts
git commit -m "fix(orchestrator): guard OpenRouter mandatory reasoning, tune defaults, and wire askModelText reasoning"
```

---

### Task 3: Fix All 6 KV Prompt-Cache Busters

**Files:**
- Modify: `apps/orchestrator/src/agent/agent-instructions.ts:481-568`
- Modify: `apps/orchestrator/src/agent/execution/provider-context.ts:24-45`
- Modify: `apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts:407-419`
- Modify: `apps/orchestrator/src/agent/execution/prompt-cache.ts:45-50`
- Modify: `apps/orchestrator/src/agent/execution/delegated-turn-runner.ts:35-37,63-78`
- Modify: `apps/orchestrator/src/interbot/delegate-task.service.ts:984-985`
- Modify: `apps/orchestrator/src/agent/turn-memory.ts:155-177`
- Modify: `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts:176-187`
- Modify: `apps/orchestrator/test/agent-instructions.test.ts`
- Modify: `apps/orchestrator/test/p1-prompt-caching.test.ts`
- Modify: `apps/orchestrator/test/mod-ai05-execution.test.ts:763-775`
- Modify: `apps/orchestrator/test/p0-capping-and-stall.test.ts:283-294`
- Test: `apps/orchestrator/test/wave-a-prompt-cache.test.ts`

**Interfaces:**
- Produces:
  - `agentInstructionBlocks(input?: AgentInstructionsInput): { readonly sharedPrefix: string; readonly botPrefix: string; readonly prefix: string; readonly memory: string | null }` where `prefix` is `[sharedPrefix, botPrefix].filter(Boolean).join('\n\n')`.
  - `cacheProviderOptions(target: CacheTarget, cacheKey: string)` returns `{ prompt_cache_key: cacheKey }` for `openai` AND `{ sessionId: cacheKey.slice(0, 256) }` for `openrouter`.
  - `DelegatedTurnInput` accepts optional `readonly sharedPrefix?: string | undefined`.
  - `buildStallCloseMiddleware(state, closing)` returns `{ toolChoice: 'none' }` when refusing tools (preserving `tools` for KV cache hits).

- [ ] **Step 1: Write the failing tests in `apps/orchestrator/test/wave-a-prompt-cache.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { agentInstructionBlocks, agentInstructions } from '../src/agent/agent-instructions.js';
import { executionSystemPrompts } from '../src/agent/execution/provider-context.js';
import { cacheProviderOptions, EPHEMERAL_CACHE } from '../src/agent/execution/prompt-cache.js';
import { buildStallCloseMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import { buildMemoryBlock, type MemoryReader } from '../src/agent/turn-memory.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import type { RunExecutionState } from '../src/agent/execution/run-execution-state.js';
import type { MemorySearchHit } from '../src/memory/memory.service.js';

describe('Wave A Task 3 — KV prompt-cache preservation', () => {
  it('orders global static instructions BEFORE per-bot identity/prompt so teammates share the leading prefix', () => {
    const botA = agentInstructionBlocks({
      identity: { name: 'Jhon', role: 'Job Hunter' },
      botPrompt: 'Apply to jobs.',
      memory: 'What you already know:\n\n<memory>\n- fact A\n</memory>',
    });
    const botB = agentInstructionBlocks({
      identity: { name: 'Nathan', role: 'Marketer' },
      botPrompt: 'Write posts.',
      memory: 'What you already know:\n\n<memory>\n- fact B\n</memory>',
    });
    expect(botA.sharedPrefix.trim().length).toBeGreaterThan(0);
    expect(botA.sharedPrefix).toBe(botB.sharedPrefix);
    expect(agentInstructions({ identity: { name: 'Jhon', role: 'Job Hunter' }, botPrompt: 'P' }).startsWith(botA.sharedPrefix)).toBe(true);
  });

  it('keeps request.continuation OUT of executionSystemPrompts and places breakpoints on sharedPrefix + botPrefix', () => {
    const req = {
      instructions: {
        identity: { name: 'Quill', role: 'Writer' },
        botPrompt: 'Write clearly.',
        memory: 'What you already know:\n\n<memory>\n- English\n</memory>',
      },
      continuation: 'Your previous turn was cut short. Continue.',
    } as ExecutionRequest;

    const anthropicPrompts = executionSystemPrompts(req, 'anthropic');
    expect(JSON.stringify(anthropicPrompts)).not.toContain('Your previous turn was cut short');
    expect(anthropicPrompts).toHaveLength(3);
    expect(anthropicPrompts[0]).toMatchObject({ metadata: { cache_control: EPHEMERAL_CACHE } });
    expect(anthropicPrompts[1]).toMatchObject({ metadata: { cache_control: EPHEMERAL_CACHE } });
    expect(typeof anthropicPrompts[2]).toBe('string');

    const openrouterAuto = executionSystemPrompts(req, 'openrouter', undefined, 'deepseek/deepseek-v4.1-flash-1214');
    expect(JSON.stringify(openrouterAuto)).not.toContain('Your previous turn was cut short');
  });

  it('sends sessionId for OpenRouter session affinity and truncates to 256 chars', () => {
    const longKey = 'b'.repeat(300);
    expect(cacheProviderOptions({ kind: 'openrouter', upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214' }, longKey)).toEqual({
      sessionId: 'b'.repeat(256),
    });
    expect(cacheProviderOptions({ kind: 'openai', upstreamModelId: 'gpt-5' }, 'bot_1')).toEqual({
      prompt_cache_key: 'bot_1',
    });
    expect(cacheProviderOptions({ kind: 'custom', upstreamModelId: 'llama' }, 'bot_1')).toBeUndefined();
  });

  it('omits volatile droppedCount numbers from standing memory block so adding 1 workspace row does not bust cache', async () => {
    const now = new Date('2026-12-14T12:00:00Z');
    const makeRow = (i: number): MemorySearchHit =>
      ({
        id: `m_${i}`,
        botId: null,
        authorBotId: 'b1',
        kind: 'FACT',
        source: 'TOLD',
        status: 'ACTIVE',
        text: `Workspace fact number ${i}: ${'x'.repeat(180)}`,
        detail: null,
        confirmations: 2,
        createdAt: now,
        lastUsedAt: null,
        expiresAt: null,
        rank: 0,
        similarity: 0,
        sourceRef: null,
      }) as MemorySearchHit;

    const makeReader = (count: number): MemoryReader => ({
      candidatesForInjection: () => Promise.resolve(Array.from({ length: count }, (_, i) => makeRow(i))),
      search: () => Promise.resolve([]),
      namesFor: () => Promise.resolve(new Map([['b1', 'Jhon']])),
      recordUse: () => Promise.resolve(),
    });

    const with15 = await buildMemoryBlock(makeReader(15), 1_000, { userId: 'u', botId: 'b1', triggerContent: '' });
    const with16 = await buildMemoryBlock(makeReader(16), 1_000, { userId: 'u', botId: 'b1', triggerContent: '' });
    expect(with15?.standing).toBe(with16?.standing);
    expect(with15?.standing).not.toMatch(/\(\d+ more not shown/);
  });

  it('uses toolChoice: "none" instead of wiping tools on stall close to keep tools KV cache warm', () => {
    const state = { stall: { tool: 'shell', repeats: 8, why: 'same-tool-failures' } } as unknown as RunExecutionState;
    const mw = buildStallCloseMiddleware(state, false);
    expect(mw.onConfig?.({} as never, { tools: [{}] } as never)).toEqual({ toolChoice: 'none' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-prompt-cache.test.ts`
Expected: FAIL across all 5 assertions.

- [ ] **Step 3: Implement all 6 cache fixes**

1. In `apps/orchestrator/src/agent/agent-instructions.ts`:
   - In `agentInstructionBlocks(input)`: build `sharedParts` FIRST (`CONVERSATION_STYLE_INSTRUCTIONS`, `HOUSE_CHARACTER_INSTRUCTIONS`, `MACHINE_INSTRUCTIONS`, `MEMORY_INSTRUCTIONS`, optional `LOCAL_CONNECTOR_INSTRUCTIONS`, optional `MAIN_ASSISTANT_INSTRUCTIONS` + `edition` sentence) and `botParts` SECOND (`identityHeader`, `teamInstructions`, `groupInstructions`, `pluginInstructions`, `botPrompt || DEFAULT_BOT_CHARACTER`, `workspaceInstructions`, `personInstructions`).
   - Return `{ sharedPrefix, botPrefix, prefix: [sharedPrefix, botPrefix].filter(Boolean).join('\n\n'), memory }`.
2. In `apps/orchestrator/src/agent/execution/provider-context.ts`:
   - Remove `carryOn` (`request.continuation`) from `executionSystemPrompts()`.
   - When `sendsCacheBreakpoints({ kind, upstreamModelId })` is true, emit:
     - `{ content: redact(sharedPrefix), metadata: { cache_control: EPHEMERAL_CACHE } }` (when non-empty)
     - `{ content: redact(botPrefix), metadata: { cache_control: EPHEMERAL_CACHE } }` (when non-empty)
     - `redact(memory)` (when non-null)
   - When `sendsCacheBreakpoints` is false, emit `[redact(agentInstructions(request.instructions))]`.
3. In `apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts`:
   - Maintain `let continuationEmitted = false;` before `chat({...})`. Inside `promptCacheTail.readTail`, emit `request.continuation` on the first call (`if (!continuationEmitted && request.continuation !== undefined) { continuationEmitted = true; ... }`) BEFORE `turnContext` / plan / notices.
4. In `apps/orchestrator/src/agent/execution/prompt-cache.ts`:
   - Update `cacheProviderOptions(target, cacheKey)` to return `{ sessionId: cacheKey.slice(0, 256) }` when `target.kind === 'openrouter'`, `{ prompt_cache_key: cacheKey }` when `target.kind === 'openai'`, else `undefined`.
5. In `apps/orchestrator/src/agent/execution/delegated-turn-runner.ts` and `apps/orchestrator/src/interbot/delegate-task.service.ts`:
   - Fix line 71: `{ content: prefix, metadata: { cache_control: EPHEMERAL_CACHE } }`.
   - Accept optional `sharedPrefix` on `DelegatedTurnInput` and pass `sharedPrefix: blocks.sharedPrefix, systemPrefix: blocks.botPrefix` from `delegate-task.service.ts:984` so delegated specialists share Breakpoint 1 with the coordinator!
6. In `apps/orchestrator/src/agent/turn-memory.ts`:
   - Change line 173 from `` `(${droppedCount} more not shown — use memory_read for all of it, or memory_search to look something up.)` `` to `'(More memories are stored — use memory_read for all of it, or memory_search to look something up.)'`.
7. In `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts`:
   - Verify the outgoing adapter request includes the session key alongside reasoning. Use an opaque, scoped, stable identifier. Measure cache reads per provider without assuming session affinity guarantees a hit.
   - Preserve the `onBeforeToolCall` skip guard even when a provider ignores tool choice. Test a forced tool call on a closing run and assert zero dispatches. Fall back to an empty tool list for incompatible adapters.
   - Change `buildStallCloseMiddleware` `onConfig` to return `refusing() ? { toolChoice: 'none' } : undefined`.
8. Update existing tests asserting the old ordering/shape: `agent-instructions.test.ts`, `p1-prompt-caching.test.ts`, `mod-ai05-execution.test.ts:763-775`, `p0-capping-and-stall.test.ts:283-294`, and any `memory-injection-safety.test.ts` / `turn-memory` assertion that matched `(\d+ more not shown`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-prompt-cache.test.ts test/agent-instructions.test.ts test/p1-prompt-caching.test.ts test/mod-ai05-execution.test.ts test/p0-capping-and-stall.test.ts test/memory-injection-safety.test.ts test/privacy-vault.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/agent/agent-instructions.ts \
  apps/orchestrator/src/agent/execution/provider-context.ts \
  apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts \
  apps/orchestrator/src/agent/execution/prompt-cache.ts \
  apps/orchestrator/src/agent/execution/delegated-turn-runner.ts \
  apps/orchestrator/src/interbot/delegate-task.service.ts \
  apps/orchestrator/src/agent/turn-memory.ts \
  apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts \
  apps/orchestrator/test/agent-instructions.test.ts \
  apps/orchestrator/test/p1-prompt-caching.test.ts \
  apps/orchestrator/test/mod-ai05-execution.test.ts \
  apps/orchestrator/test/p0-capping-and-stall.test.ts \
  apps/orchestrator/test/wave-a-prompt-cache.test.ts
git commit -m "fix(orchestrator): eliminate 6 KV prompt-cache busters across handoffs, continuations, and stall close"
```

---

### Task 4: Unify Stall Guard with `toolResultFailed` & Normalize `browser_read` Ref Namespaces

**Files:**
- Modify: `packages/shared/src/run-display.ts:233-288`
- Modify: `packages/shared/src/run-display.test.ts:224-275`
- Modify: `apps/orchestrator/src/agent/execution/stall-guard.ts:91-185`
- Modify: `apps/orchestrator/test/stall-guard.test.ts`

**Interfaces:**
- Consumes: `toolResultFailed(name: string, output: unknown, input?: unknown): boolean` from `@crewaid/shared`.
- Produces:
  - Extended `toolResultFailed` recognizing `${name} "<target>" failed:` for any tool, `${resolved} could not be called:`, and server refusal codes (`TOOL_FAILED`, `TOOL_OUTPUT_UNAVAILABLE`, `STALE_REFERENCE`, `ACTION_UNCERTAIN`, `OUTCOME_UNKNOWN`, `REFUSED`, `APPROVAL_REQUIRED`, `APPROVAL_STALE`, `GRANT_REVOKED`, `SEAT_UNAVAILABLE`, `TOOL_CANCELLED`).
  - `scanForStall` normalizing `browser_read` snapshot refs (`/\[ref=r[0-9a-z]+_((?:f\d+)*e\d+)\]/g` -> `'[ref=$1]'`) and delegating failure detection to `toolResultFailed` + JSON `{ error: string }`.

- [ ] **Step 1: Write the failing tests in `packages/shared/src/run-display.test.ts` and `apps/orchestrator/test/stall-guard.test.ts`**

Add to `packages/shared/src/run-display.test.ts`:
```ts
it('toolResultFailed recognizes quoted-target fs errors, plugin bridge errors, and server refusal codes without false positives', () => {
  expect(toolResultFailed('fs_edit', 'fs_edit "/app.ts" failed: target not found')).toBe(true);
  expect(
    toolResultFailed('use_plugin_tool', 'gmail__send could not be called: server offline', {
      tool: 'gmail__send',
      arguments: {},
    }),
  ).toBe(true);
  expect(toolResultFailed('browser_click', 'STALE_REFERENCE: read page again')).toBe(true);
  expect(toolResultFailed('shell', 'Tests: 0 failed, 10 passed')).toBe(false);
  expect(toolResultFailed('shell', 'shell: the turn was cancelled')).toBe(false);
});
```

Add to `apps/orchestrator/test/stall-guard.test.ts`:
```ts
it('catches all 5 real production failure loops: browser_click, browser_read random refs, shell exit 1, fs_edit, and use_plugin_tool', () => {
  const failureCases: Array<[string, object, string]> = [
    ['browser_click', { ref: 'r1_e2' }, 'click failed: STALE_REFERENCE: element detached'],
    ['shell', { command: 'npm test' }, 'exit 1\nstderr: Error: ENOENT'],
    ['fs_edit', { path: '/app.ts' }, 'fs_edit "/app.ts" failed: old_string not found'],
    ['use_plugin_tool', { tool: 'gmail__send', arguments: {} }, 'gmail__send could not be called: offline'],
  ];
  for (const [name, args, output] of failureCases) {
    const msgs: ModelMessage[] = [user('do task')];
    for (let i = 1; i <= STALL_TOOL_FAILURE_BLOCK; i++) {
      msgs.push(...exchange(i, name, { ...args, attempt: i }, output));
    }
    expect(scanForStall(msgs), name).toEqual({
      worst: 'block',
      tool: name,
      repeats: STALL_TOOL_FAILURE_BLOCK,
      why: 'same-tool-failures',
    });
  }

  // Repeated identical browser_read pages with fresh random ref namespaces must block at STALL_REPEAT_BLOCK.
  const readMsgs: ModelMessage[] = [user('check page')];
  for (let i = 1; i <= STALL_REPEAT_BLOCK; i++) {
    readMsgs.push(
      ...exchange(
        i,
        'browser_read',
        {},
        `URL: https://jobs.ashbyhq.com/acme\n[ref=r${i}ab12_e1] Apply\n[ref=r${i}ab12_f1e2] Submit`,
      ),
    );
  }
  expect(scanForStall(readMsgs, undefined, new Set(['capture_screen', 'browser_read']))).toEqual({
    worst: 'block',
    tool: 'browser_read',
    repeats: STALL_REPEAT_BLOCK,
    why: 'same-result',
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @crewaid/shared exec vitest run src/run-display.test.ts && pnpm --filter @crewaid/orchestrator exec vitest run test/stall-guard.test.ts`
Expected: FAIL (`fs_edit`, `use_plugin_tool`, `browser_click`, `shell`, `browser_read` return `false` / `{ worst: 'none' }`).

- [ ] **Step 3: Implement unified failure detection and `browser_read` ref normalization**

1. In `packages/shared/src/run-display.ts`:
   - Add `FAILURE_CODE_RE = /^(?:TOOL_FAILED|TOOL_OUTPUT_UNAVAILABLE|POLICY_DENIED|POLICY_UNAVAILABLE|APPROVAL_STALE|APPROVAL_REQUIRED|GRANT_REVOKED|SEAT_UNAVAILABLE|INVALID_ARGUMENTS|STALE_REFERENCE|ACTION_UNCERTAIN|TOOL_CANCELLED|OUTCOME_UNKNOWN|REFUSED)\b/i`.
   - In `toolResultFailed(name, output, input)`:
     - Keep JSON object checks (`isError`, `successful === false` for `__`, `local_code_task`), and check `FAILURE_CODE_RE.test(value)`.
     - Match `${name} failed:`, `${name} refused:`, `${name} could not be called:`, and first-line `${name} "` + `'" failed:'` (plus same checks for `resolved` when `resolved !== name`).
     - Keep `browser_` short prefix (`${resolved.slice(8)} failed:`), `shell` (`^exit [1-9]\d*\b`, `^shell: the command was still running`), `code_task`, and `'The tool reported an error.\n'`.
2. In `apps/orchestrator/src/agent/execution/stall-guard.ts`:
   - Import `toolResultFailed` from `@crewaid/shared`.
   - Parse `call.function.arguments` safely once into `rawInput: unknown` inside `scanForStall` and pass it into `looksLikeFailure(call.name, message.content, call.rawInput)`.
   - In `looksLikeFailure(name, content, rawInput)`: check `toolResultFailed(name, content, rawInput)` OR JSON object with `typeof value.error === 'string'`.
   - In `resultFingerprint(name, content)`: when `name === 'browser_read'`, normalize `content.replace(/\[ref=r[0-9a-z]+_((?:f\d+)*e\d+)\]/g, '[ref=$1]')` before hashing.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @crewaid/shared exec vitest run src/run-display.test.ts && pnpm --filter @crewaid/orchestrator exec vitest run test/stall-guard.test.ts test/p0-capping-and-stall.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/run-display.ts \
  packages/shared/src/run-display.test.ts \
  apps/orchestrator/src/agent/execution/stall-guard.ts \
  apps/orchestrator/test/stall-guard.test.ts
git commit -m "fix(shared,orchestrator): unify stall guard with toolResultFailed and normalize browser_read refs"
```

---

### Task 5 — Preserve session state across compaction, approval and bounded continuations

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/tool-history-projection.ts:88-96,144,184-215`
- Modify: `apps/orchestrator/src/agent/execution/session-summary.ts:16-35,129-148`
- Modify: `apps/orchestrator/src/agent/execution/context-compaction.ts:676-712,753-934`
- Modify: `apps/orchestrator/src/models/context-budget.ts:30-38`
- Modify: `apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts:456-487,568-577`
- Modify: `apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts:194-198,246-295,383-404`
- Modify: `apps/orchestrator/src/agent/agent-loop.config.ts:116-132`
- Modify: `apps/orchestrator/src/chat/run-settlement.service.ts` (`continueAfterLimit`)
- Modify: `apps/orchestrator/src/chat/chat-run.types.ts`, `apps/orchestrator/src/chat/chat-send.service.ts`, `apps/orchestrator/src/chat/run-producer.service.ts`, `apps/orchestrator/src/agent/execution/execution-backend.port.ts`, `infra/compose/.env.example`
- Modify: `apps/orchestrator/test/tool-history-screenshots.test.ts`
- Modify: `apps/orchestrator/test/turn-limits.test.ts:285-310`
- Test: `apps/orchestrator/test/wave-a-compaction-continuity.test.ts`

**Interfaces:**
- Produces:
  - `FOLLOW_UP_LEAD` exported from `tool-history-projection.ts` (consumed by `context-compaction.ts` Pass 1c).
  - `MAX_SCREENSHOTS_BEFORE_COMPACT = 6` exported from `context-compaction.ts`.
  - `compactionBudget(contextWindow: number, trimTokens: number, fixedOverheadTokens?: number): { readonly maxTokens: number; readonly targetTokens: number }`.
  - `DEFAULT_MAX_CONTINUATIONS = 4` (with `readMaxContinuations('unlimited') === null`).
  - `ExecutionRequest['isFinalContinuation']?: boolean` (set by `run-settlement.service.ts` when `used + 1 === maxContinuations`, enabling `wrapUp` on the final segment).

- [ ] **Step 1: Write the failing tests in `apps/orchestrator/test/wave-a-compaction-continuity.test.ts`**

```ts
import { EventType, type ModelMessage } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';
import { renderTranscript, SESSION_STATE_PROMPT } from '../src/agent/execution/session-summary.js';
import {
  MAX_SCREENSHOTS_BEFORE_COMPACT,
  providerCompaction,
} from '../src/agent/execution/context-compaction.js';
import { compactionBudget } from '../src/models/context-budget.js';
import { projectToolHistory } from '../src/agent/execution/tool-history-projection.js';
import { buildPersistenceCommitMiddleware } from '../src/agent/execution/run-lifecycle-middleware.js';
import { RunExecutionState, type TanStackExecutionPersistence } from '../src/agent/execution/run-execution-state.js';
import { createTurnLimitAccount } from '../src/agent/turn-limits.js';
import { DEFAULT_MAX_CONTINUATIONS, readMaxContinuations } from '../src/agent/agent-loop.config.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import type { ToolSet } from '../src/agent/tool-contract.js';

describe('Wave A Task 5 — compaction #2, screenshot hysteresis, checkpoint durability & bounds', () => {
  it('does NOT clip an existing 5,500-char <session_state> message down to 2,000 chars in renderTranscript', () => {
    const longState = `<session_state>\nGoal: launch\nDecisions:\n${'D'.repeat(4_800)}\nOpen: final-marker-xyz\n</session_state>`;
    const rendered = renderTranscript([
      { role: 'user', content: `[The earlier part of this conversation, summarized to save context. It is a record, not a new request.]\n${longState}` },
      { role: 'user', content: 'next step' },
    ]);
    expect(rendered).toContain('final-marker-xyz');
    expect(SESSION_STATE_PROMPT).toMatch(/merge|earlier.*<session_state>/i);
  });

  it('accounts for fixed system+tool overhead in compactionBudget on small-window models without breaking 1M defaults', () => {
    expect(compactionBudget(1_000_000, 60_000)).toEqual({ maxTokens: 60_000, targetTokens: 34_800 });
    expect(compactionBudget(32_000, 60_000, 18_000)).toEqual({ maxTokens: 6_000, targetTokens: 3_480 });
  });

  it('leaves 1..6 screenshots byte-identical in projectToolHistory and stubs older screenshots only when compaction fires', async () => {
    const shotTool = {
      toModelOutput: async ({ output }: { output: unknown }) => ({
        type: 'content' as const,
        value: [{ type: 'file' as const, data: { type: 'data' as const, data: String((output as { base64: string }).base64) }, mediaType: 'image/png' }],
      }),
    };
    const tools = { capture_screen: shotTool } as unknown as ToolSet;
    const msgs: ModelMessage[] = [{ role: 'user', content: 'watch' }];
    for (let i = 1; i <= 3; i++) {
      msgs.push(
        { role: 'assistant', content: '', toolCalls: [{ id: `s${i}`, type: 'function', function: { name: 'capture_screen', arguments: '{}' } }] },
        { role: 'tool', toolCallId: `s${i}`, content: JSON.stringify({ base64: `png_${i}` }) },
      );
    }
    const projected = await projectToolHistory(msgs, tools);
    const images = projected.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image'));
    expect(images).toHaveLength(3);

    // Build MAX_SCREENSHOTS_BEFORE_COMPACT + 1 screenshots and pass through providerCompaction
    const many: ModelMessage[] = [{ role: 'user', content: 'watch many' }];
    for (let i = 1; i <= MAX_SCREENSHOTS_BEFORE_COMPACT + 1; i++) {
      many.push(
        { role: 'assistant', content: '', toolCalls: [{ id: `m${i}`, type: 'function', function: { name: 'capture_screen', arguments: '{}' } }] },
        { role: 'tool', toolCallId: `m${i}`, content: [{ type: 'image', source: { type: 'data', mimeType: 'image/png', value: `p${i}` } }] },
      );
    }
    const compact = providerCompaction({ maxTokens: 100_000, targetTokens: 58_000 });
    const out = await compact.onConfig?.(
      { phase: 'beforeModel', threadId: 't' } as never,
      { messages: many, systemPrompts: [], tools: [] } as never,
    );
    const keptImages = (out?.providerMessages ?? []).filter(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
    );
    expect(keptImages).toHaveLength(1);
  });

  it('pins <session_state> at index 0 when eviction fallback runs after summarizeHead', async () => {
    const compact = providerCompaction({
      maxTokens: 400,
      targetTokens: 200,
      summarize: async () => 'Goal: keep me forever\nOpen: still open',
    });
    const bigTail = 'x'.repeat(2_000);
    const messages: ModelMessage[] = [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: 'a'.repeat(1_000) },
      { role: 'user', content: 'middle' },
      { role: 'assistant', content: 'b'.repeat(1_000) },
      { role: 'user', content: bigTail },
    ];
    const out = await compact.onConfig?.(
      { phase: 'beforeModel', threadId: 't' } as never,
      { messages, systemPrompts: [], tools: [] } as never,
    );
    const first = out?.providerMessages?.[0];
    expect(typeof first?.content === 'string' && first.content.includes('keep me forever')).toBe(true);
  });

  it('invokes onComplete (persisting compactionState) on continuation ceiling abort AND approval interrupt', async () => {
    const onComplete = vi.fn().mockResolvedValue(undefined);
    const persistence = {
      persistence: {
        stores: {
          messages: { saveThread: vi.fn().mockResolvedValue(undefined), loadThread: vi.fn().mockResolvedValue([]) },
          runs: { update: vi.fn().mockResolvedValue(undefined), createOrResume: vi.fn(), get: vi.fn() },
          interrupts: { create: vi.fn(), resolve: vi.fn(), listPending: vi.fn().mockResolvedValue([]) },
        },
      },
      assertLive: vi.fn().mockResolvedValue(undefined),
      progress: vi.fn().mockResolvedValue(undefined),
      budget: { steps: 0, workingMs: 0, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, reportedCalls: 0, unreportedCalls: 0 } },
    } as unknown as TanStackExecutionPersistence;
    const req = { model: { userId: 'u', modelRef: 'm' }, runId: 'r1', threadId: 't1', botId: 'b1' } as ExecutionRequest;

    // 1. Continuation ceiling stop
    const limits1 = createTurnLimitAccount({ maxSteps: 1, maxTurnTokens: 0, maxTurnMs: 0 });
    limits1.recordRound({ steps: 1, tokens: 0 });
    limits1.check();
    const mw1 = buildPersistenceCommitMiddleware({
      request: req,
      persistence,
      state: new RunExecutionState(req),
      limits: limits1,
      checkpointer: { checkpointStep: vi.fn().mockResolvedValue(undefined), persistBeforeTools: vi.fn(), persistCarriedResumeStep: vi.fn() },
      close: async (_next, op) => op(),
      signal: new AbortController().signal,
      onComplete,
    });
    await mw1.onAbort?.({ runId: 'r1', threadId: 't1', messages: [], iteration: 0 } as never, { duration: 10 } as never);
    expect(onComplete).toHaveBeenCalledTimes(1);

    // 2. Approval interrupt
    const mw2 = buildPersistenceCommitMiddleware({
      request: req,
      persistence,
      state: new RunExecutionState(req),
      limits: createTurnLimitAccount({ maxSteps: 25, maxTurnTokens: 0, maxTurnMs: 0 }),
      checkpointer: { checkpointStep: vi.fn(), persistBeforeTools: vi.fn(), persistCarriedResumeStep: vi.fn() },
      close: async (_next, op) => op(),
      signal: new AbortController().signal,
      onComplete,
    });
    await mw2.onChunk?.(
      { runId: 'r1', threadId: 't1', messages: [], iteration: 0 } as never,
      { type: EventType.RUN_FINISHED, runId: 'r1', threadId: 't1', timestamp: 1, outcome: { type: 'interrupt', interrupts: [] } } as never,
    );
    expect(onComplete).toHaveBeenCalledTimes(2);
  });

  it('bounds DEFAULT_MAX_CONTINUATIONS to 4 while allowing explicit unlimited opt-in', () => {
    expect(DEFAULT_MAX_CONTINUATIONS).toBe(4);
    expect(readMaxContinuations(undefined)).toBe(4);
    expect(readMaxContinuations('0')).toBe(0);
    expect(readMaxContinuations('unlimited')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-compaction-continuity.test.ts`
Expected: FAIL across all 6 assertions.

- [ ] **Step 3: Implement Compaction #2, screenshot hysteresis, checkpoint durability, and continuation bounds**

1. `tool-history-projection.ts`: Export `FOLLOW_UP_LEAD`. Stop calling `stubOlderScreenshots()` inside `projectToolHistory()` (keep `stubOlderScreenshots` exported for unit tests and direct callers).
2. `context-compaction.ts`:
   - Export `MAX_SCREENSHOTS_BEFORE_COMPACT = 6`.
   - Count unstubbed screenshot messages (`tool` screenshot results OR synthetic `user` messages starting with `FOLLOW_UP_LEAD` carrying image parts; never user-attached images). Trigger compaction in `providerCompaction` when `before > trigger || countRetainedScreenshots(working) > MAX_SCREENSHOTS_BEFORE_COMPACT`.
   - Add Pass 1c (`stubOlderScreenshotsStrategy`) inside `clearToolOutput` that collapses older screenshot images (both `tool` and `FOLLOW_UP_LEAD` `user` messages) down to the newest 1 whenever count > 1 and compaction was triggered (either by tokens or screenshot count).
   - Extend `dedupeBrowserSnapshots()` to also include `browser_navigate` / `browser_click` / `browser_type` results containing an embedded `readAfter` snapshot (`typeof content === 'string' && /^URL: .+\nTitle: /.test(content)`).
   - In `compactTo`: require `summarizedTokens <= target` (fixing hysteresis thrashing!), and when falling back to `evictWithMarker(base, ctx)`, if `base[0] !== undefined && isSessionState(base[0])`, run `evictWithMarker(base.slice(1), { ...ctx, maxTokens: Math.max(1, target - estimateTokens(base[0])) })` and re-prepend `base[0]` so `<session_state>` is never evicted.
3. `session-summary.ts`:
   - Add `MAX_SESSION_STATE_CHARS = 8_000`. In `renderMessage`, for a trusted compaction record identified by its origin and envelope, clip at `MAX_SESSION_STATE_CHARS` instead of `MESSAGE_CHARS` (`2_000`).
   - Add a line to `SESSION_STATE_PROMPT`: `'When an earlier <session_state> appears, merge new decisions, changes, and open items into it; keep prior decisions and constraints unless superseded.'`
4. `context-budget.ts`:
   - Add optional `fixedOverheadTokens = 0` to `compactionBudget(contextWindow, trimTokens, fixedOverheadTokens = 0)`: compute `safeHistoryCeiling = Math.floor(contextWindow * 0.75) - Math.max(0, fixedOverheadTokens)` and `maxTokens = Math.min(trimTokens, Math.floor(contextWindow * COMPACTION_TRIGGER_SHARE), safeHistoryCeiling)`.
   - If overhead leaves insufficient room for the minimum viable request and response, fail before dispatch with a context budget error. Test a tiny window and a large tool catalog. Never round the safe allowance up above the available space.
   - Pass estimated `systemPrompts + tools` tokens (`Math.ceil(chars / 4)`) from `tanstack-execution-backend.ts`.
5. `run-lifecycle-middleware.ts`:
   - Call `await onComplete?.()` inside both `onChunk` (`outcome.type === 'interrupt'`) and `onAbort` (`limits.stopped() !== undefined`) closing transactions.
6. `agent-loop.config.ts`, `execution-backend.port.ts`, `run-settlement.service.ts`, `tanstack-execution-backend.ts`:
   - Change `DEFAULT_MAX_CONTINUATIONS = 4`; allow `raw.trim().toLowerCase() === 'unlimited'` -> `null` in `readMaxContinuations`.
   - Pass `isFinalContinuation: this.maxContinuations !== null && used + 1 >= this.maxContinuations` from `run-settlement.service.ts` through `ExecutionRequest` so `tanstack-execution-backend.ts` sets `wrapUp: request.maxSteps !== undefined || request.isFinalContinuation === true || readMaxContinuations(process.env['AGENT_MAX_CONTINUATIONS']) === 0`.
   - Carry that optional flag through `StoredTriggerStarter`, `ProducedTrigger`, both narrowed stored-trigger signatures in `chat-send.service.ts`, the trigger projection, and the request in `run-producer.service.ts`. Derive it server-side. Test caps 0, 1, 4 and unlimited, a retry on the final segment, an approval pause, and a closing summary that cannot recursively continue. Update the environment example and parser error text.
   - Keep `priorityTriggerForRun`, `resolveEligibleWorkTriggers`, chain halt and supersession checks intact. Do not manufacture another Work intent for a continuation. Verify revocation, a queued higher-priority user message, and folded steering on settlement. Assert one terminal announcement and the expected covered intent IDs. Roll back the checkpoint with the owned close on a lost fence.
7. In `run-settlement-retry.test.ts`, run the 200-continuation case with explicit `unlimited`. Add an unset-default exhaustion case. Update `run-settlement-summary.test.ts` to verify the last continuation and the tools-disabled closing turn. Check unset, empty and whitespace in `turn-limits.test.ts`.
8. Update `tool-history-screenshots.test.ts` (assert `projectToolHistory` keeps screenshots verbatim while `stubOlderScreenshots` still stubs directly) and `turn-limits.test.ts:291` (`expect(DEFAULT_MAX_CONTINUATIONS).toBe(4)`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-compaction-continuity.test.ts test/tool-history-screenshots.test.ts test/p1-compaction-and-tiering.test.ts test/p1-persisted-compaction.test.ts test/mod-ai10-compaction.test.ts test/turn-limits.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/orchestrator/src/agent/execution/tool-history-projection.ts \
  apps/orchestrator/src/agent/execution/session-summary.ts \
  apps/orchestrator/src/agent/execution/context-compaction.ts \
  apps/orchestrator/src/models/context-budget.ts \
  apps/orchestrator/src/agent/execution/run-lifecycle-middleware.ts \
  apps/orchestrator/src/agent/execution/execution-backend.port.ts \
  apps/orchestrator/src/agent/execution/tanstack-execution-backend.ts \
  apps/orchestrator/src/agent/agent-loop.config.ts \
  apps/orchestrator/src/chat/run-settlement.service.ts \
  apps/orchestrator/src/chat/chat-run.types.ts \
  apps/orchestrator/src/chat/chat-send.service.ts \
  apps/orchestrator/src/chat/run-producer.service.ts \
  infra/compose/.env.example \
  apps/orchestrator/test/run-settlement-retry.test.ts \
  apps/orchestrator/test/run-settlement-summary.test.ts \
  apps/orchestrator/test/tool-history-screenshots.test.ts \
  apps/orchestrator/test/turn-limits.test.ts \
  apps/orchestrator/test/wave-a-compaction-continuity.test.ts
git commit -m "fix(orchestrator): preserve Compaction #2 state, defer screenshot stubbing, persist pause checkpoints, and bound continuations"
```

---

### Task 6: Harden `runDelegatedTurn` & `BuiltInCodingRunner` (Retry, Compaction, Images, Stall Guard, Serialized Mutations)

**Files:**
- Modify: `apps/orchestrator/src/agent/execution/delegated-turn-runner.ts:27-46,89-248`
- Modify: `apps/orchestrator/src/interbot/delegate-task.service.ts:976-993`
- Modify: `apps/orchestrator/src/agent/execution/builtin-coding-runner.ts:128-138,591-610,884-916`
- Modify: `apps/orchestrator/src/bots/bots.module.ts:108-115`
- Modify: `apps/orchestrator/src/agent/tool-registry.ts:380-396`
- Test: `apps/orchestrator/test/wave-a-subloop-hardening.test.ts`

**Interfaces:**
- Consumes: `withModelCallRetry` (`model-call-retry.ts`), `placeToolImages` / `toolImagePlacement` (`tool-history-projection.ts`), `providerCompaction` (`context-compaction.ts`), `createSessionSummarizer` (`session-summary.ts`), `scanForStall` (`stall-guard.ts`), `compactionBudget` (`context-budget.ts`).
- Produces:
  - `DelegatedTurnInput` adds optional `readonly resolveUtility?: () => Promise<ResolvedTextModel> | undefined` and `readonly observationTools?: readonly string[] | undefined`.
  - `BuiltInCodingRunnerDeps` adds optional `readonly resolveUtility?: (userId: string) => Promise<ResolvedTextModel> | undefined`.
  - `SERIALIZED_MUTATING_TOOLS` in `tool-registry.ts` includes `'code_task'`, `'process_start'`, `'process_stop'`.

- [ ] **Step 1: Write the failing tests in `apps/orchestrator/test/wave-a-subloop-hardening.test.ts`**

```ts
import { EventType, type ModelMessage, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runDelegatedTurn } from '../src/agent/execution/delegated-turn-runner.js';
import { BuiltInCodingRunner } from '../src/agent/execution/builtin-coding-runner.js';
import type { ResolvedTextModel } from '../src/models/model-resolution.service.js';
import type { ToolSet } from '../src/agent/tool-contract.js';

describe('Wave A Task 6 — delegated & coding sub-loop hardening', () => {
  it('retries transient 502 failures inside runDelegatedTurn and places OpenRouter tool images in follow-up user rows', async () => {
    let attempts = 0;
    const seenMessages: ModelMessage[][] = [];
    class FlakyVisionAdapter extends BaseTextAdapter<'flaky', Record<string, unknown>, readonly ['text'], never> {
      readonly name = 'flaky';
      constructor() {
        super({}, 'flaky');
      }
      async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        attempts += 1;
        seenMessages.push([...opts.messages]);
        const ts = Date.now();
        yield { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: ts } as StreamChunk;
        if (attempts === 1) {
          yield { type: EventType.RUN_ERROR, code: '502', message: 'Bad Gateway', timestamp: ts } as StreamChunk;
          return;
        }
        if (attempts === 2) {
          yield { type: EventType.TOOL_CALL_START, toolCallId: 'c1', toolCallName: 'capture_screen', timestamp: ts } as StreamChunk;
          yield { type: EventType.TOOL_CALL_ARGS, toolCallId: 'c1', delta: '{}', timestamp: ts } as StreamChunk;
          yield { type: EventType.TOOL_CALL_END, toolCallId: 'c1', toolCallName: 'capture_screen', input: {}, timestamp: ts } as StreamChunk;
          yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', timestamp: ts, finishReason: 'tool_calls' } as StreamChunk;
          return;
        }
        yield { type: EventType.TEXT_MESSAGE_START, messageId: 'm1', role: 'assistant', timestamp: ts } as StreamChunk;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'm1', delta: 'Saw the screen.', timestamp: ts } as StreamChunk;
        yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm1', timestamp: ts } as StreamChunk;
        yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', timestamp: ts, finishReason: 'stop' } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const resolved = {
      adapter: new FlakyVisionAdapter(),
      kind: 'openrouter',
      modelId: 'm1',
      upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
      label: 'DeepSeek',
      contextWindow: 128_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      included: true,
      connectionId: 'c1',
      connectionName: 'Included',
    } as ResolvedTextModel;

    const toolSet: ToolSet = {
      capture_screen: {
        description: 'Capture',
        inputSchema: z.object({}),
        execute: async () => JSON.stringify({ base64: 'AAA' }),
        toModelOutput: async () => ({
          type: 'content',
          value: [{ type: 'file', data: { type: 'data', data: 'AAA' }, mediaType: 'image/png' }],
        }),
      },
    };

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'You are a specialist.',
      userPrompt: 'Check the screen',
      toolSet,
      maxSteps: 5,
    });

    expect(res.status).toBe('completed');
    expect(attempts).toBe(3);
    // On step 2 (attempts===3), the tool message must be flattened string (not array) and image placed in follow-up user message!
    const step2Msgs = seenMessages[2] ?? [];
    const toolMsg = step2Msgs.find((m) => m.role === 'tool');
    expect(typeof toolMsg?.content).toBe('string');
    expect(step2Msgs.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image'))).toBe(true);
  });

  it('stops a failing tool loop inside runDelegatedTurn via stall guard instead of burning all maxSteps', async () => {
    let calls = 0;
    class LoopingAdapter extends BaseTextAdapter<'loop', Record<string, unknown>, readonly ['text'], never> {
      readonly name = 'loop';
      constructor() {
        super({}, 'loop');
      }
      async *chatStream(opts: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
        calls += 1;
        const ts = Date.now();
        yield { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: ts } as StreamChunk;
        if (opts.toolChoice === 'none') {
          yield { type: EventType.TEXT_MESSAGE_START, messageId: 'm', role: 'assistant', timestamp: ts } as StreamChunk;
          yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'm', delta: 'Stopped due to failures.', timestamp: ts } as StreamChunk;
          yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: ts } as StreamChunk;
          yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', timestamp: ts, finishReason: 'stop' } as StreamChunk;
          return;
        }
        yield { type: EventType.TOOL_CALL_START, toolCallId: `c${calls}`, toolCallName: 'shell', timestamp: ts } as StreamChunk;
        yield { type: EventType.TOOL_CALL_ARGS, toolCallId: `c${calls}`, delta: JSON.stringify({ command: `cmd ${calls}` }), timestamp: ts } as StreamChunk;
        yield { type: EventType.TOOL_CALL_END, toolCallId: `c${calls}`, toolCallName: 'shell', input: { command: `cmd ${calls}` }, timestamp: ts } as StreamChunk;
        yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', timestamp: ts, finishReason: 'tool_calls' } as StreamChunk;
      }
      structuredOutput(): Promise<never> {
        return Promise.reject(new Error('unused'));
      }
    }

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved: {
        adapter: new LoopingAdapter(),
        kind: 'openrouter',
        modelId: 'm1',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        label: 'DeepSeek',
        contextWindow: 128_000,
        capabilities: { tools: true, vision: false, reasoning: true },
        included: true,
        connectionId: 'c1',
        connectionName: 'Included',
      } as ResolvedTextModel,
      systemPrefix: 'Spec',
      userPrompt: 'Run commands',
      toolSet: {
        shell: {
          description: 'shell',
          inputSchema: z.object({ command: z.string() }),
          execute: async () => 'exit 1\ncommand failed',
        },
      },
      maxSteps: 15,
    });

    expect(calls).toBeLessThan(15);
    expect(res.summary).toContain('Stopped');
  });

  it('serializes parallel shell calls in BuiltInCodingRunner so mutations never overlap on disk', async () => {
    let active = 0;
    let maxOverlap = 0;
    let step = 0;
    const adapter = {
      kind: 'text',
      name: 'fake',
      model: 'fake',
      chatStream: async function* () {
        step += 1;
        const ts = Date.now();
        yield { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: ts };
        if (step === 1) {
          for (const id of ['w1', 'w2']) {
            yield { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: 'shell', timestamp: ts };
            yield { type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: JSON.stringify({ command: `echo ${id}` }), timestamp: ts };
            yield { type: EventType.TOOL_CALL_END, toolCallId: id, toolCallName: 'shell', input: { command: `echo ${id}` }, timestamp: ts };
          }
          yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', finishReason: 'tool_calls', timestamp: ts };
          return;
        }
        yield { type: EventType.TOOL_CALL_START, toolCallId: 'fin', toolCallName: 'finish_task', timestamp: ts };
        yield { type: EventType.TOOL_CALL_ARGS, toolCallId: 'fin', delta: JSON.stringify({ summary: 'done', tests: { status: 'not_run' } }), timestamp: ts };
        yield { type: EventType.TOOL_CALL_END, toolCallId: 'fin', toolCallName: 'finish_task', input: { summary: 'done', tests: { status: 'not_run' } }, timestamp: ts };
        yield { type: EventType.RUN_FINISHED, runId: 'r', threadId: 't', finishReason: 'tool_calls', timestamp: ts };
      },
    };
    const runner = new BuiltInCodingRunner({
      resolveModel: vi.fn().mockResolvedValue({
        adapter,
        kind: 'openrouter',
        modelId: 'm1',
        upstreamModelId: 'deepseek/deepseek-v4.1-flash-1214',
        label: 'DeepSeek',
        contextWindow: 128_000,
        capabilities: { tools: true, vision: false, reasoning: true },
        included: true,
        connectionId: 'c1',
        connectionName: 'Included',
      }),
      machines: {
        exec: vi.fn(async () => {
          active += 1;
          maxOverlap = Math.max(maxOverlap, active);
          await new Promise((r) => setTimeout(r, 25));
          active -= 1;
          return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
        }),
        readFile: vi.fn(),
        writeFile: vi.fn(),
      } as never,
      policyState: {
        read: vi.fn().mockResolvedValue({ snapshot: { mode: 'AUTO', rules: [] } }),
      } as never,
      logger: { warn: vi.fn(), info: vi.fn() },
    });

    await runner.run(
      { goal: 'run two commands', workdir: '/tmp' },
      {
        sessionId: 's1',
        userId: 'u1',
        botId: 'b1',
        groupId: null,
        modelRef: 'm1',
        maxSteps: 5,
        maxDurationMs: 10_000,
        maxTokens: 0,
        session: { sessionId: 'seat1', ensure: vi.fn() } as never,
      },
    );
    expect(maxOverlap).toBe(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-subloop-hardening.test.ts`
Expected: FAIL (delegated turn does not retry 502 or place images, does not stall-stop, and coding runner overlaps parallel `shell` calls).

- [ ] **Step 3: Implement sub-loop hardening and mutation serialization**

1. `delegated-turn-runner.ts` + `delegate-task.service.ts`:
   - Wrap `input.resolved.adapter` with `withModelCallRetry(input.resolved.adapter, { classify, onFailedAttempt })`.
   - In `lifecycle.onConfig`, apply `placeToolImages(projected, toolImagePlacement(input.resolved.kind, input.resolved.capabilities.vision))`, and when `stall !== undefined`, return `{ providerMessages, toolChoice: 'none' }`.
   - Refuse actual dispatch on closing calls even if the adapter returns a tool. Keep retries limited to transient model errors before any substantive output. Test cancellation during backoff and verify no tool replay.
   - In `lifecycle.onShouldContinue`, run `scanForStall(ctx.messages, undefined, new Set(input.observationTools ?? ['capture_screen']))` and manage `stallWarned` / `stall` / `stallClosing` + `pendingNotices` drained by `promptCacheTail`.
   - Add `providerCompaction({ maxTokens: budget.maxTokens, targetTokens: budget.targetTokens, ...(input.resolveUtility ? { summarize: createSessionSummarizer(...) } : {}) })` between `lifecycle` and `promptCacheTail`, computing `budget = compactionBudget(input.resolved.contextWindow, readContextTrimTokens(process.env['AGENT_CONTEXT_TRIM_TOKENS']), fixedOverheadTokens)`.
   - Pass `resolveUtility: () => this.models.resolveUtility(params.userId)` and `observationTools` from `delegate-task.service.ts`.
2. `builtin-coding-runner.ts` + `bots.module.ts`:
   - Add optional `resolveUtility?: (userId: string) => Promise<ResolvedTextModel>` to `BuiltInCodingRunnerDeps` and inject `resolveUtility: (userId) => models.resolveUtility(userId)` in `bots.module.ts:110`.
   - Wrap `resolved.adapter` with `withModelCallRetry`.
   - Add a per-run mutation mutex (`let mutationTail = Promise.resolve();`) wrapping `execute` for `CODING_SERIALIZED_TOOLS = new Set(['fs_write', 'fs_edit', 'shell', 'process_start', 'process_stop'])` inside `subToolSet` (keeping `fs_read`/`fs_grep`/`fs_glob` parallel!).
   - Wire `summarize: createSessionSummarizer(...)` when `this.deps.resolveUtility !== undefined`, and pass `fixedOverheadTokens` into `compactionBudget`. In `context-compaction.ts`, add optional `readonly pinFirstMessage?: boolean` on `providerCompaction` (used by `BuiltInCodingRunner` so `messages[0]` — the coding task goal — is never dropped even if `summarize` fails and eviction runs).
3. `tool-registry.ts:380-396`:
   - Add `'code_task'`, `'process_start'`, `'process_stop'` to `SERIALIZED_MUTATING_TOOLS`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @crewaid/orchestrator exec vitest run test/wave-a-subloop-hardening.test.ts test/builtin-coding-runner.test.ts test/run-capture-and-delegation.test.ts test/p0-capping-and-stall.test.ts`
Expected: PASS

- [ ] **Step 5: Run full Wave A repo verification gate and commit**

Run: `pnpm lint && pnpm typecheck && pnpm test && pnpm build && node tools/guard-probes/run-probes.mjs && node scripts/check-pins.mjs`
Expected: All suites and guard probes PASS with zero errors.

```bash
git add apps/orchestrator/src/agent/execution/delegated-turn-runner.ts \
  apps/orchestrator/src/interbot/delegate-task.service.ts \
  apps/orchestrator/src/agent/execution/builtin-coding-runner.ts \
  apps/orchestrator/src/agent/execution/context-compaction.ts \
  apps/orchestrator/src/bots/bots.module.ts \
  apps/orchestrator/src/agent/tool-registry.ts \
  apps/orchestrator/test/wave-a-subloop-hardening.test.ts
git commit -m "fix(orchestrator): harden delegated and coding sub-loops with retry, compaction, stall guard, and serialized mutations"
```

---

## Native branch review and rollout

- [ ] Compare `git diff plan/independent-workers-single-phase...HEAD` and the working tree against all six tasks. Review terminal hooks, usage on resumed chains, prompt privacy, cancellation and tool dispatch for regressions. Confirm no new worker imports from HTTP or cloud code in core.
- [ ] Run the full gate and worker matrix above in combined and split configurations. Compare identical synthetic turns on the baseline and candidate, including a split skills worker killed between generation and commit. A crash before paid dispatch allows recovery. A crash after the paid marker and before commit must yield one visible failure, zero successor versions and no automatic redispatch. A duplicate job after a successful commit must leave exactly one version.
- [ ] Roll back the runtime release if usage diverges, a closed run dispatches a tool, or a resumption repeats a side effect. Restore explicit `AGENT_MAX_CONTINUATIONS=unlimited` only on builds that support that value. Remove it before rolling back to the original parser.

Continue with [Wave B, tools and latency](2026-12-14-ai-runtime-wave-b-tools-prompts-ttft.md) and [Wave C, memory and learning](2026-12-14-ai-runtime-wave-c-memory-dreaming-reflection.md). Memory isolation fixes can ship independently of latency tuning.
