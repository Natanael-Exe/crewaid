import { describe, expect, it, vi } from 'vitest';
import { NativeToolInputs } from '@crewaid/shared';

import { skillAuthoringTools } from '../src/agent/skill-authoring-tools.js';
import { toolInputJsonSchema } from '../src/agent/tool-contract.js';
import type { ToolContext } from '../src/agent/tool-registry.js';
import { SkillsService } from '../src/skills/skills.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

describe('P0 Commit 5: skill authoring docs, saveBotSkill created flag, and Anthropic $ref schema inlining', () => {
  it('documents real SkillContext API (ctx.page, ctx.waitFor) and never mentions non-existent ctx.browser', () => {
    const entry = skillAuthoringTools({
      skills: {
        saveBotSkill: vi.fn(async () => ({ id: 's1', name: 'x', version: 1, created: true })),
      },
    })[0]!;
    const built = entry.build({
      userId: 'u1',
      botId: 'b1',
    } as unknown as ToolContext);

    expect(built.description).toContain('ctx.page');
    expect(built.description).toContain('ctx.waitFor');
    expect(built.description).not.toContain('ctx.browser');
  });

  it('returns created: true from SkillsService.saveBotSkill when no prior version exists (latest === null)', async () => {
    let existingVersion: number | null = null;
    const prisma = {
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fn({
          bot: { findFirst: async () => ({ id: 'bot_1' }) },
          skill: {
            findFirst: async () =>
              existingVersion === null ? null : { version: existingVersion },
            create: async ({ data }: { data: { name: string; version: number } }) => {
              existingVersion = data.version;
              return { id: `skill_v${data.version}`, name: data.name, version: data.version };
            },
          },
        }),
    } as unknown as PrismaService;

    const service = new SkillsService(prisma);

    const first = await service.saveBotSkill({
      userId: 'user_1',
      botId: 'bot_1',
      name: 'fetch_report',
      description: 'Fetches report',
      script: 'export default async function (ctx) { ctx.log("ok"); }',
      paramsSchema: { type: 'object', properties: {} },
    });
    expect(first).toEqual({
      id: 'skill_v1',
      name: 'fetch_report',
      version: 1,
      created: true,
    });

    const second = await service.saveBotSkill({
      userId: 'user_1',
      botId: 'bot_1',
      name: 'fetch_report',
      description: 'Fetches report v2',
      script: 'export default async function (ctx) { ctx.log("v2"); }',
      paramsSchema: { type: 'object', properties: {} },
    });
    expect(second).toEqual({
      id: 'skill_v2',
      name: 'fetch_report',
      version: 2,
      created: false,
    });
  });

  it('inlines $ref / definitions / $defs in toolInputJsonSchema across every NativeToolInputs schema', () => {
    for (const [name, schema] of Object.entries(NativeToolInputs)) {
      const jsonSchema = toolInputJsonSchema(schema);
      const serialized = JSON.stringify(jsonSchema);
      expect(serialized, `${name} must not contain dangling $ref`).not.toContain('"$ref"');
      expect(jsonSchema, `${name} must not carry top-level definitions`).not.toHaveProperty(
        'definitions',
      );
      expect(jsonSchema, `${name} must not carry top-level $defs`).not.toHaveProperty('$defs');
    }
  });
});
