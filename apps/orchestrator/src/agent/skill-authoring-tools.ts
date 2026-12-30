import { tool } from './tool-contract.js';
import { NativeToolInputs } from '@crewaid/shared';

import { validateSkillScript } from '../skills/skill-validator.js';
import { AUTHORITY_BUILTIN } from './tool-registry.js';
import type { RegisteredTool, ToolContext } from './tool-registry.js';
import { MACHINE_HOME } from './workspace-paths.js';

/**
 * `save_skill` — a skill the bot writes for itself (and the operator approves).
 *
 * The recording path is not the only way a skill should come into
 * existence. Halfway through real work a bot works out a procedure — the
 * exact selector dance a stubborn page needs, the steps that survive a
 * captch — and throwing that away is how the next turn starts from zero. This
 * tool persists the procedure as a first-class skill: a `Skill` row the
 * `run_skill` gate accepts, plus a copy in the bot's own workspace where the
 * bot can `fs_read` (and hand-write improvements to) it later.
 *
 * WHY IT IS `sensitive`, AND WHY THE ROW LANDS APPROVED
 *
 * The rule is "nothing model-generated may run unreviewed", and a
 * bot-written script is model-generated. The approval flow IS the review: the
 * tool is `sensitive`, so the operator is shown the call — name, description,
 * and the whole script among the args — before it runs, and approving the
 * call is approving exactly those bytes. The row is therefore written APPROVED
 * (an unrunnable DRAFT skill would strand the review inside a JSON blob
 * nobody was going to open twice), while every LATER version of it goes back
 * through this same gate — a new call, a new approval, a new version.
 *
 * The recording path keeps its own review surface: a compiled skill still
 * lands DRAFT for the reviewer to read in the Skills UI. This tool is for the
 * bot's own reusable procedures, reviewed at the moment they are saved.
 *
 * What the script is
 *
 * The same module the runner executes for recorded skills: a default-exported
 * async function receiving `(ctx, params)`, with `ctx.page` (Playwright page),
 * desktop helpers (`ctx.click`, `ctx.doubleClick`, `ctx.type`, `ctx.key`,
 * `ctx.screenshot`, `ctx.log`), and `ctx.waitFor(predicate, timeoutMs)` — and
 * NO `sleep(` or `setTimeout(`, because a skill that waits for a guessed
 * duration is the failure the timing rule exists to end. The compile
 * validator's own `validateSkillScript` judges it (D-252): it parses the
 * module as TypeScript, so a wait reached through `globalThis`, an import of
 * `node:fs` or a script that does not parse is refused before the operator is
 * asked to approve bytes that cannot run.
 *
 * `revise_skill` (D-252)
 *
 * The other half of the loop: a skill that worked once and broke when the
 * page changed. `run_skill` now hands back the error and the logs, `read_skill`
 * the script, and the bot's own browser the page as it is now — which is
 * everything a repair needs. The tool writes the repaired script as the next
 * version, only against a failed run, and under the same review `save_skill`
 * has: an authority tool whose approval card carries the whole script.
 */
const SCRIPT_MAX_CHARS = 256_000;
/** Matches `@crewaid/skill-runtime` `MAX_RESULT_BYTES` (256 KiB JSON return ceiling). */
const SKILL_RESULT_MAX_BYTES = 256 * 1024;
const SKILL_CTX_GUIDANCE =
  'Write it as a TypeScript module: `export default async function (ctx, params) { ... }`. ' +
  'Available API: ctx.page (`goto`, `url`, `click`, `clickAny`, `fill`, `press`, `hover`, ' +
  '`selectOption`, `textContent`, `waitForSelector`, `waitForLoadState`, `scroll`, `tabs`, ' +
  '`selectTab`, `frameLocator`), desktop helpers (`ctx.click`, `ctx.doubleClick`, `ctx.type`, ' +
  '`ctx.key`, `ctx.screenshot`, `ctx.log`), and `ctx.waitFor(predicate, timeoutMs)` for every ' +
  'wait — never sleep or setTimeout. Return a compact JSON receipt (counts, IDs, paths) well ' +
  `under the ${SKILL_RESULT_MAX_BYTES}-byte result cap; write large payloads to workspace files.`;

function failure(action: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `${action} failed: ${detail}`;
}

/** The empty/oversized/sandbox checks both tools refuse a script by, as one sentence. */
function scriptRefusal(action: string, script: string): string | null {
  // The same defects the compile validator refuses, said the same way — a
  // model that just heard them in a corrective retry will recognise the
  // sentence here.
  if (script.trim() === '') return `${action} refused: the script is empty.`;
  if (script.length > SCRIPT_MAX_CHARS) {
    return (
      `${action} refused: the script is ${script.length} characters, over the ` +
      `${SCRIPT_MAX_CHARS}-character limit for one skill.`
    );
  }
  const verdict = validateSkillScript(script);
  if (verdict.ok) return null;
  return `${action} refused: ${verdict.defects.join('; ')}.`;
}

/** What the authoring tools write through; `SkillsService` in production. */
export interface SkillAuthoringPort {
  /** Next free version for `[botId, name]`, then the row, written APPROVED. */
  saveBotSkill(input: {
    userId: string;
    botId: string;
    name: string;
    description: string;
    script: string;
    paramsSchema: Record<string, unknown>;
  }): Promise<{ id: string; name: string; version: number; created: boolean }>;
  /** The repaired next version of this bot's skill, after a failed run or a documented semantic discrepancy. */
  reviseBotSkill(input: {
    userId: string;
    botId: string;
    name: string;
    runId?: string | undefined;
    failureCategory?: string | undefined;
    failureSummary: string;
    script: string;
  }): Promise<{
    id: string;
    name: string;
    version: number;
    revisedFromVersion: number;
    failedRunId: string;
    targetRunId?: string;
    targetRunStatus?: 'SUCCEEDED' | 'FAILED';
  }>;
}

export function skillAuthoringTools(deps: { skills: SkillAuthoringPort }): RegisteredTool[] {
  return [
    {
      name: 'save_skill',
      behavior: AUTHORITY_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Save a reusable skill — a small program for a procedure you want to be able to ' +
            'run again with run_skill instead of re-deriving it every time (the exact clicks ' +
            'a stubborn page needs, the steps that survive a tricky flow). ' +
            `${SKILL_CTX_GUIDANCE} ` +
            'Requires the user’s approval unless this bot is in Full access mode (they see the ' +
            'script); once saved, you can run it by name.',
          inputSchema: NativeToolInputs.save_skill,
          execute: async (input: {
            name: string;
            description: string;
            paramsSchema?: Record<string, unknown> | undefined;
            script: string;
          }) => {
            const { name, description, script } = input;
            const refused = scriptRefusal('save_skill', script);
            if (refused !== null) return refused;
            const paramsSchema = input.paramsSchema ?? { type: 'object', properties: {} };

            try {
              const saved = await deps.skills.saveBotSkill({
                userId: context.userId,
                botId: context.botId,
                name,
                description,
                script,
                paramsSchema,
              });

              // The workspace copy is a convenience, not the truth — the ROW
              // is what run_skill executes. A machine that is asleep (or a
              // write the workspace refuses) must not fail a save that
              // succeeded, so this is best-effort and reported either way.
              let copyNote = '';
              try {
                const session = await context.session();
                const path = `${MACHINE_HOME}/agents/${context.botId}/skills/${name}.ts`;
                await session.writeTextFile({ path, content: script });
                copyNote = ` A copy is at ${path}.`;
              } catch {
                copyNote =
                  ' (The workspace copy could not be written right now; the skill is saved regardless.)';
              }

              return (
                `Skill "${name}" saved as version ${saved.version}${saved.created ? '' : ' (a new version of an existing skill)'} ` +
                '— approved and runnable with run_skill.' +
                copyNote
              );
            } catch (error) {
              return failure(`save_skill ${JSON.stringify(name)}`, error);
            }
          },
        }),
    },
    {
      name: 'revise_skill',
      behavior: AUTHORITY_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Repair one of your skills after a failed run OR a succeeded run that returned a ' +
            'wrong result: pass the whole corrected script, a concrete expected-vs-observed ' +
            'failureSummary, and (for a succeeded run) its settled runId. Use run_skill output, ' +
            'read_skill, and browser_read to locate selector or logic drift — prefer ' +
            'ctx.page.clickAny([...candidates], { fallbackCoords }) when selectors move. ' +
            `${SKILL_CTX_GUIDANCE} ` +
            'Requires the user’s approval unless this bot is in Full access mode (they see the ' +
            'script) before becoming the next version.',
          inputSchema: NativeToolInputs.revise_skill,
          execute: async (input: {
            name: string;
            runId?: string | undefined;
            failureCategory?: string | undefined;
            failureSummary: string;
            updatedScript: string;
          }) => {
            const refused = scriptRefusal('revise_skill', input.updatedScript);
            if (refused !== null) return refused;
            try {
              const revised = await deps.skills.reviseBotSkill({
                userId: context.userId,
                botId: context.botId,
                name: input.name,
                ...(input.runId === undefined ? {} : { runId: input.runId }),
                ...(input.failureCategory === undefined
                  ? {}
                  : { failureCategory: input.failureCategory }),
                failureSummary: input.failureSummary,
                script: input.updatedScript,
              });
              // Best-effort workspace mirror ONLY when the seat is already awake (never cold-boot
              // a sleeping sandbox for a convenience copy; reconcile on next use).
              let copyNote = '';
              if (context.computerWasRequested?.() === true) {
                try {
                  const session = await context.session();
                  const path = `${MACHINE_HOME}/agents/${context.botId}/skills/${revised.name}.ts`;
                  await session.writeTextFile({ path, content: input.updatedScript });
                  copyNote = ` Updated workspace copy at ${path}.`;
                } catch {
                  copyNote =
                    ' (The workspace copy could not be synced right now; the repaired version is saved regardless.)';
                }
              }
              const runLabel =
                revised.targetRunStatus === 'SUCCEEDED'
                  ? `after run ${revised.targetRunId ?? revised.failedRunId}`
                  : `after failed run ${revised.failedRunId}`;
              return (
                `Skill "${revised.name}" repaired as version ${revised.version} (from version ` +
                `${revised.revisedFromVersion}, ${runLabel}) — ` +
                'approved and runnable with run_skill.' +
                copyNote
              );
            } catch (error) {
              return failure(`revise_skill ${JSON.stringify(input.name)}`, error);
            }
          },
        }),
    },
  ];
}
