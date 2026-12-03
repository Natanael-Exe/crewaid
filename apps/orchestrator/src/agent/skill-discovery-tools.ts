import { NativeToolInputs } from '@crewaid/shared';

import { tool } from './tool-contract.js';
import { OBSERVING_BUILTIN } from './tool-registry.js';
import type { RegisteredTool, ToolContext } from './tool-registry.js';

/**
 * `list_skills` and `read_skill` — how a bot finds the skills it can run.
 *
 * `run_skill` takes a NAME, and until these two existed nothing told the
 * model which names there were: an approved skill was runnable and
 * undiscoverable, so a bot re-derived by hand the procedure it had saved the
 * week before. A list in the system prompt would answer the same question,
 * but it would change the cached prefix every time a skill was approved;
 * a tool answers it on demand and leaves the prefix alone (D-244).
 *
 * The catalog is the run gate's own reachability — this bot's newest APPROVED
 * version of each name, then the global ones it does not override — so a
 * listed skill is exactly a skill `run_skill` will accept, and a sibling's or
 * a draft never appears.
 *
 * Both are reads: no approval, nothing on the computer.
 */

export interface SkillCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly version: number;
  readonly paramsSchema: unknown;
}

export interface SkillCatalogDetail extends SkillCatalogEntry {
  readonly steps: unknown;
  readonly script: string;
}

export interface SkillCatalogPort {
  listForBot(userId: string, botId: string): Promise<readonly SkillCatalogEntry[]>;
  readForBot(userId: string, botId: string, name: string): Promise<SkillCatalogDetail | null>;
}

/** A tool result is persisted verbatim; a whole module is not a tool result. */
const MAX_SCRIPT_CHARS = 24_000;

function failure(action: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `${action} failed: ${detail}`;
}

export function skillDiscoveryTools(deps: { catalog: SkillCatalogPort }): RegisteredTool[] {
  return [
    {
      name: 'list_skills',
      behavior: OBSERVING_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'List the approved skills you can run with run_skill: each one’s name, what it ' +
            'does, its version and the JSON Schema of its params. Check here before working ' +
            'out a procedure by hand — a saved skill is faster and already reviewed.',
          inputSchema: NativeToolInputs.list_skills,
          execute: async () => {
            try {
              const skills = await deps.catalog.listForBot(context.userId, context.botId);
              return {
                skills: skills.map((skill) => ({
                  name: skill.name,
                  description: skill.description,
                  version: skill.version,
                  paramsSchema: skill.paramsSchema,
                })),
              };
            } catch (error) {
              return failure('list_skills', error);
            }
          },
        }),
    },
    {
      name: 'read_skill',
      behavior: OBSERVING_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Read one approved skill by name: its params schema, its steps and its script. ' +
            'If nextScriptOffset is present, read again with that value as scriptOffset. ' +
            'Read the full script before repairing it with revise_skill. Restart if the version changes between reads.',
          inputSchema: NativeToolInputs.read_skill,
          execute: async (input: { name: string; scriptOffset?: number | undefined }) => {
            try {
              const skill = await deps.catalog.readForBot(
                context.userId,
                context.botId,
                input.name,
              );
              if (skill === null) {
                return (
                  `read_skill: no approved skill named "${input.name}" is available to this ` +
                  'bot; list_skills names the ones that are.'
                );
              }
              const offset = input.scriptOffset ?? 0;
              let end = Math.min(offset + MAX_SCRIPT_CHARS, skill.script.length);
              const boundary = skill.script.charCodeAt(end);
              if (boundary >= 0xdc00 && boundary <= 0xdfff) end -= 1;
              return {
                name: skill.name,
                description: skill.description,
                version: skill.version,
                paramsSchema: skill.paramsSchema,
                steps: skill.steps,
                script: skill.script.slice(offset, end),
                ...(end < skill.script.length
                  ? { scriptTruncated: true, nextScriptOffset: end }
                  : {}),
              };
            } catch (error) {
              return failure('read_skill', error);
            }
          },
        }),
    },
  ];
}
