import { isCanonicalGitHub } from '../integrations/github-git/descriptors.js';
import { draftPullRequests } from '../integrations/github-git/defaults.js';
import { GitHubGitService } from '../integrations/github-git/github-git.service.js';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { BotPlugin, PluginAccess } from '@crewaid/shared';

import type { RegisteredTool, ToolRefusal } from '../agent/tool-registry.js';
import {
  NO_PLUGIN_TOOLS,
  type BotPluginTools,
  type TurnPluginSource,
  type UnavailableServer,
} from '../agent/turn-plugins.js';
import { enabledPluginWhere, toPluginAccess } from './plugin-access.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { McpServersService } from './mcp-servers.service.js';
import {
  bindMcpTools,
  toMcpInputSchema,
  type McpToolCaller,
  type McpToolServer,
} from './mcp-tool-binding.js';

// Enabling a server has no tool-count limit. Search keeps its schemas off the
// initial request, even for large catalogues.
@Injectable()
export class BotPluginsService implements TurnPluginSource {
  private readonly logger = new Logger(BotPluginsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(McpServersService) private readonly servers: McpServersService,
    @Inject(GitHubGitService) private readonly git?: GitHubGitService,
  ) {}

  /**
   * `GET /bots/:id/plugins`.
   *
   * Every server this user has INSTALLED, each saying whether this bot has it
   * enabled — not only the enabled ones. `BotPluginSchema` carries an
   * `enabled` field, and a listing of enabled servers only would make that
   * field constant, which is a field nobody needs. The modal's question is
   * "which of my plugins does this bot use", and both halves of the answer
   * have to be in one list for it to be answerable without a second request.
   */
  async list(userId: string, botId: string): Promise<BotPlugin[]> {
    await this.findOwnedBot(userId, botId);
    const rows = await this.prisma.mcpServer.findMany({
      where: { userId },
      // Install order, the order the operator built the list in — the same
      // ordering `GET /mcp/servers` uses, so the two lists line up.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        accessMode: true,
        slug: true,
        name: true,
        _count: { select: { tools: true } },
        bots: { where: { botId }, select: { enabled: true } },
      },
    });
    return rows.map((row) => ({
      serverId: row.id,
      slug: row.slug,
      name: row.name,
      enabled:
        row.accessMode === 'ALL' ? row.bots[0]?.enabled !== false : row.bots[0]?.enabled === true,
      toolCount: row._count.tools,
    }));
  }

  /**
   * `PUT /bots/:id/plugins` — replaces the set.
   *
   * Replace rather than patch, because that is what REST body says
   * (`{serverIds}`) and because it is the shape a modal with checkboxes
   * produces: the operator submits the state they want, not a diff nobody
   * computed.
   *
   * Everything is checked before anything is written. A foreign or absent
   * server id 404s ( non-leaking shape — the same answer for both), so a
   * rejected submission leaves the bot exactly as it was rather than
   * half-applied.
   */
  async replace(userId: string, botId: string, serverIds: readonly string[]): Promise<BotPlugin[]> {
    await this.findOwnedBot(userId, botId);
    // Duplicates in the body are the same request said twice, not a second
    // plugin — and left in, they would fail `createMany` on the composite key.
    const wanted = [...new Set(serverIds)];

    const rows =
      wanted.length === 0
        ? []
        : await this.prisma.mcpServer.findMany({
            where: { userId, id: { in: wanted } },
            select: { id: true },
          });
    if (rows.length !== wanted.length) {
      const found = new Set(rows.map((row) => row.id));
      const missing = wanted.filter((id) => !found.has(id));
      throw new NotFoundException(
        `no installed plugin with ${missing.length === 1 ? 'id' : 'ids'} ${missing
          .map((id) => `"${id}"`)
          .join(', ')}`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.bot.update({
        where: { id: botId, userId },
        data: { pluginGrantRevision: { increment: 1 } },
      });
      const installations = await tx.mcpServer.findMany({
        where: { userId },
        orderBy: { id: 'asc' },
        select: { id: true },
      });
      for (const installation of installations) {
        // The server lock serializes this per-bot edit with the access editor.
        const current = await tx.mcpServer.update({
          where: { id: installation.id, userId },
          data: { accessRevision: { increment: 1 } },
          select: { accessMode: true, composioConnection: { select: { removing: true } } },
        });
        const enabled = wanted.includes(installation.id);
        if (enabled && current.composioConnection?.removing)
          throw new NotFoundException('Plugin access was removed.');
        await tx.botMcpServer.deleteMany({
          where: { serverId: installation.id, botId, bot: { userId } },
        });
        if (
          (current.accessMode === 'ALL' && !enabled) ||
          (current.accessMode === 'SELECTED' && enabled)
        ) {
          await tx.botMcpServer.createMany({
            data: [{ botId, serverId: installation.id, enabled }],
          });
        }
      }
    });

    return this.list(userId, botId);
  }

  /** Replace the installation's mode and overrides atomically. */
  async setAccess(userId: string, serverId: string, access: PluginAccess): Promise<PluginAccess> {
    const ids = [...new Set(access.mode === 'ALL' ? access.excludedBotIds : access.selectedBotIds)];
    return this.prisma.$transaction(async (tx) => {
      const server = await tx.mcpServer.findFirst({
        where: { id: serverId, userId },
        select: { id: true, composioConnection: { select: { removing: true } } },
      });
      if (server === null || server.composioConnection?.removing)
        throw new NotFoundException('No installed plugin with that id.');
      const bots = await tx.bot.findMany({
        where: { userId, id: { in: ids } },
        select: { id: true },
      });
      if (bots.length !== ids.length)
        throw new NotFoundException('One or more bots are unavailable.');
      // The owner-scoped update locks this installation before replacing grants.
      const changed = await tx.mcpServer.updateMany({
        where: { id: serverId, userId, composioConnection: { isNot: { removing: true } } },
        data: { accessMode: access.mode, accessRevision: { increment: 1 } },
      });
      if (changed.count !== 1) throw new NotFoundException('Plugin access was removed.');
      await tx.botMcpServer.deleteMany({ where: { serverId, server: { userId } } });
      await tx.botMcpServer.createMany({
        data: ids.map((botId) => ({ botId, serverId, enabled: access.mode === 'SELECTED' })),
      });
      return toPluginAccess({
        accessMode: access.mode,
        bots: ids.map((botId) => ({ botId, enabled: access.mode === 'SELECTED' })),
      });
    });
  }

  /**
   * `TurnPluginSource` — what this bot's plugins contribute to one turn.
   *
   * Reads the CACHE, never the network: a turn must not wait on eight servers
   * answering `tools/list` before the model sees its first token, and §6/M6's
   * `McpTool` cache exists so it does not have to. `POST /mcp/servers/:id/refresh-tools`
   * is what fills the cache, and connecting a server runs it.
   */
  async toolsForBot(userId: string, botId: string): Promise<BotPluginTools> {
    const owned = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: { id: true },
    });
    if (owned === null) return NO_PLUGIN_TOOLS;
    // Every ENABLED server, connected or not. The status filter is applied in
    // memory rather than in the query because both halves of the answer are
    // needed: §6/M6 asks for the tools of the ones that work AND a note naming
    // the ones that do not, and a query that excluded the second kind would
    // make the note impossible to write without a second round trip.
    const rows = await this.prisma.mcpServer.findMany({
      where: { userId, ...enabledPluginWhere(botId) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        backend: true,
        url: true,
        authType: true,
        isPrivate: true,
        tools: {
          orderBy: [{ name: 'asc' }],
          select: {
            name: true,
            description: true,
            inputSchema: true,
            readOnly: true,
            source: true,
          },
        },
      },
    });

    const tools: RegisteredTool[] = [];
    const refusals: ToolRefusal[] = [];
    const unavailable: UnavailableServer[] = [];
    const active: BotPluginTools['servers'][number][] = [];
    const pool = this.servers.createTurnPool();
    const call: McpToolCaller = (request) =>
      this.servers.callTool(
        userId,
        request.serverId,
        request.toolName,
        request.args,
        // The ceiling, as the tool's own descriptor published it
        //. Passed rather than re-read, so the number the registry
        // advertises is the number the socket is held to.
        request.timeoutMs,
        request.abortSignal,
        undefined,
        pool,
      );

    for (const row of rows) {
      if (row.status !== 'CONNECTED') {
        // A server that is not connected "stays out of tool sets until
        // reconnected". Offering its cached tools would put names in the
        // model's list that can only fail, and spend budget doing it.
        unavailable.push({
          serverId: row.id,
          name: row.name,
          reason: BotPluginsService.reasonForStatus(row.status),
        });
        continue;
      }
      const start = tools.length;
      const server: McpToolServer = { id: row.id, name: row.name, slug: row.slug };
      const cached = row.tools.map((entry) => ({
        name: entry.name,
        source: entry.source,
        description: entry.description,
        inputSchema: toMcpInputSchema(entry.inputSchema),
        // The verdict, carried from the row the listing wrote. It is
        // what decides whether this tool asks before it runs.
        readOnly: entry.readOnly,
      }));
      const bindings = bindMcpTools(server, cached, call);
      for (const [index, binding] of bindings.entries()) {
        if (!binding.ok) {
          refusals.push({
            name: `${row.slug}__${binding.toolName}`,
            reason: `"${row.name}" offers a tool this build cannot name: ${binding.reason}`,
          });
          continue;
        }
        const source = cached[index];
        if (source === undefined) continue;
        const extended =
          source.source === 'CREWAID_GIT' ||
          (isCanonicalGitHub(row) &&
            ['fork_repository', 'create_pull_request'].includes(source.name))
            ? this.git
              ? this.git.bind(binding.tool, userId, botId, row.id, source.name)
              : (() => {
                  throw new Error('Git workspace service is unavailable.');
                })()
            : binding.tool;
        tools.push(
          isCanonicalGitHub(row) && source.name === 'create_pull_request'
            ? draftPullRequests(extended)
            : extended,
        );
      }
      const toolCount = tools.length - start;
      if (toolCount > 0) active.push({ serverId: row.id, name: row.name, toolCount });
    }

    if (refusals.length > 0) {
      this.logger.warn(
        `bot ${botId}: ${String(refusals.length)} plugin tool(s) not offered this turn`,
      );
    }
    return {
      tools,
      lazyNames: new Set(tools.map((tool) => tool.name)),
      refusals,
      unavailable,
      servers: active,
      dispose: () => pool.closeAll(),
    };
  }

  /**
   * Why a server took no part, in one clause a person can act on.
   *
   * Written from the STATUS rather than from `lastError`, which holds the
   * server's own words: a note in a transcript is read by somebody who was not
   * debugging anything, and "ECONNREFUSED 10.0.0.4:443" tells them nothing
   * they can do. The reason it needs to carry is which of three situations
   * this is, because each has a different next action.
   */
  private static reasonForStatus(status: string): string {
    switch (status) {
      case 'ERROR':
        return 'stopped responding';
      case 'NEEDS_REAUTH':
        return 'needs to be reconnected';
      case 'CONNECTING':
        return 'is still being connected';
      default:
        return 'has not been connected yet';
    }
  }

  /**
   * The same 404 for a bot that is absent and one that is somebody else's.
   * Scoped by `userId`, which is what makes this route safe without
   * an `@OwnedResource` marker — there is no `bot` kind for the guard.
   */
  private async findOwnedBot(userId: string, botId: string): Promise<void> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: { id: true },
    });
    if (bot === null) throw new NotFoundException('Bot not found');
  }
}
