import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  API_PREFIX,
  JsonSchemaObjectSchema,
  MCP_COMPOSIO_VERIFY_PATH,
  type McpDirectoryEntry,
} from '@crewaid/shared';
import { PrismaService } from '../../prisma/prisma.service.js';
import { nextOutboxRetryAt, OutboxSweeper } from '../../common/outbox-sweeper.js';
import { TurnEventBus } from '../../agent/turn-event.bus.js';
import { pluginArgumentValidator } from '../../agent/policy/validate-arguments.js';
import type { CallToolResult } from '../../mcp/mcp-connection.js';
import type { McpOAuthCallbackOutcome } from '../../mcp/mcp-oauth.js';
import type { McpToolDescriptor } from '../../mcp/mcp-tools.js';
import { curationFor, composioConfiguration } from './catalog.js';
import {
  ComposioSdk,
  ComposioFailure,
  composioHttpStatus,
  safeComposioFailure,
  type CatalogToolkit,
  type ComposioPort,
} from './sdk.js';

const CONNECT_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const CATALOG_TTL_MS = 10 * 60_000;
/** Cache verified active account checks for 60s per (userId, serverId, revision) (D-247). */
const VERIFY_ACTIVE_TTL_MS = 60_000;
/** Move a repeatedly failing Composio server to ERROR after 3 consecutive failures. */
const COMPOSIO_STRIKE_LIMIT = 3;
/**
 * The failures that say the app itself is broken. A rate limit passes on its
 * own, and one step's parallel calls meet it together, so counting it would
 * take an app out for a burst. A configuration failure is the deployment's
 * Composio key, which no refresh of the user's app can fix.
 */
const STRIKING_FAILURES: ReadonlySet<ComposioFailure['kind']> = new Set([
  'SERVICE',
  'INVALID_RESULT',
]);

@Injectable()
export class ComposioService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ComposioService.name);
  private readonly config = composioConfiguration();
  private port: ComposioPort | undefined;
  private readonly cleanupSweeper = new OutboxSweeper(() => this.drainDeletions());
  private readonly polls = new Map<string, Promise<void>>();
  /** The vendor catalog, served stale when a listing fails. */
  private catalog: { entries: CatalogToolkit[]; fetchedAt: number } | null = null;
  private readonly verifiedActive = new Map<
    string,
    { readonly revision: number; readonly verifiedAt: number }
  >();
  private readonly strikes = new Map<string, number>();
  /** Whether a browser has come through the verifier, or the operator was told none does. */
  private verifierSettled = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
  ) {}

  onModuleInit(): void {
    if (this.config.apiKey) {
      this.cleanupSweeper.start();
    }
  }

  onModuleDestroy(): void {
    this.cleanupSweeper.stop();
  }

  sweepAccountCleanup(): Promise<void> {
    if (!this.config.apiKey && this.port === undefined) return Promise.resolve();
    return this.cleanupSweeper.trigger();
  }

  private async drainDeletions(): Promise<void> {
    if (!this.config.apiKey && this.port === undefined) return;
    try {
      const due = await this.prisma.composioDeletion.findMany({
        where: { retryAt: { lte: new Date() } },
        orderBy: [{ kind: 'desc' }, { retryAt: 'asc' }],
        take: 100,
      });
      for (const { kind, remoteId, attempts } of due) {
        try {
          const sdk = this.sdk();
          const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
          await this.deleteRemote(() =>
            kind === 'SESSION'
              ? sdk.deleteSession(remoteId, signal)
              : sdk.deleteAccount(remoteId, signal),
          );
          await this.prisma.composioDeletion.deleteMany({ where: { kind, remoteId } });
        } catch (error: unknown) {
          const status = composioHttpStatus(error);
          const permanent = status === 400 || status === 404 || status === 410;
          const nextRetry = permanent ? null : nextOutboxRetryAt(attempts);
          if (nextRetry === null) {
            this.logger.error(
              `Abandoning Composio cleanup for ${kind}:${remoteId} after ${attempts + 1} attempts: ${String(error)}`,
            );
            await this.prisma.composioDeletion.deleteMany({ where: { kind, remoteId } });
          } else {
            this.logger.warn(`Composio account cleanup will retry: ${String(error)}`);
            await this.prisma.composioDeletion.updateMany({
              where: { kind, remoteId },
              data: { retryAt: nextRetry, attempts: { increment: 1 } },
            });
          }
        }
      }
    } catch (error: unknown) {
      this.logger.warn(`Composio account cleanup failed: ${String(error)}`);
    }
  }

  setPortForTests(port: ComposioPort): void {
    this.port = port;
    this.catalog = null;
    this.verifiedActive.clear();
    this.strikes.clear();
  }

  private clearServerCache(userId: string, serverId: string): void {
    this.verifiedActive.delete(`${userId}:${serverId}`);
    this.strikes.delete(serverId);
  }

  async directory(): Promise<McpDirectoryEntry[]> {
    if (!this.config.apiKey) return [];
    if (this.catalog === null || Date.now() - this.catalog.fetchedAt >= CATALOG_TTL_MS) {
      try {
        const entries = await this.sdk().toolkits(AbortSignal.timeout(REQUEST_TIMEOUT_MS));
        this.catalog = { entries, fetchedAt: Date.now() };
      } catch {
        // A vendor hiccup serves the stale catalog, or an empty Composio
        // section — the directory endpoint must not fail because a third
        // party did. The next poll or reload tries again.
        if (this.catalog === null) return [];
      }
    }
    return this.catalog.entries.map((entry) => ({
      name: entry.name,
      slug: entry.slug,
      category: entry.category,
      iconUrl: entry.logo,
      authType: 'OAUTH2' as const,
      backend: 'COMPOSIO' as const,
    }));
  }

  /**
   * The install draft for a toolkit slug, provisioning its auth config here
   * rather than reading one from the environment. `undefined` means
   * "not this seam's slug" — the caller falls through to the curated entries.
   */
  async installation(slug: string) {
    if (!this.config.apiKey) return undefined;
    try {
      const known = this.catalog?.entries.find((item) => item.slug === slug);
      const entry =
        known ?? (await this.sdk().toolkit(slug, AbortSignal.timeout(REQUEST_TIMEOUT_MS)));
      if (entry === null) return undefined;
      const authConfigId = await this.sdk().ensureAuthConfig(
        entry.slug,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
      return {
        name: entry.name,
        slug: entry.slug,
        category: entry.category,
        iconUrl: entry.logo,
        backend: 'COMPOSIO' as const,
        transport: null,
        url: null,
        isPrivate: false,
        authType: 'OAUTH2' as const,
        composioConnection: { create: { toolkit: entry.slug, authConfigId } },
      };
    } catch (error: unknown) {
      throw new BadGatewayException(safeComposioFailure(error).message);
    }
  }

  async connect(userId: string, serverId: string): Promise<{ authorizeUrl: string }> {
    this.clearServerCache(userId, serverId);
    const server = await this.owned(userId, serverId);
    const connection = server.composioConnection;
    if (connection === null || connection.removing)
      throw new ConflictException(
        'This app is unavailable. Check the server configuration or finish uninstalling it.',
      );
    // Reserve the generation before leaving the database. A late link or poll
    // cannot overwrite a newer attempt, including an uninstall in another worker.
    const revision = connection.revision + 1;
    await this.mutate(
      userId,
      serverId,
      connection.revision,
      {
        revision,
        pendingAccountId: null,
        pendingExpiresAt: new Date(Date.now() + CONNECT_TTL_MS),
        sessionId: null,
        cleanupAccounts: [
          ...connection.cleanupAccounts,
          ...(connection.pendingAccountId ? [connection.pendingAccountId] : []),
        ],
        cleanupSessions: [
          ...connection.cleanupSessions,
          ...(connection.sessionId ? [connection.sessionId] : []),
        ],
      },
      { status: 'CONNECTING', lastError: null },
    );
    let link: { id: string; redirectUrl: string };
    try {
      link = await this.sdk().link(
        userId,
        connection.authConfigId,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
    } catch (error: unknown) {
      await this.mutate(
        userId,
        serverId,
        revision,
        { pendingExpiresAt: null, revision: revision + 1 },
        { status: 'ERROR', lastError: safeComposioFailure(error).message },
      ).catch(() => undefined);
      throw new BadGatewayException(safeComposioFailure(error).message);
    }
    try {
      await this.mutate(userId, serverId, revision, { pendingAccountId: link.id }, {});
    } catch (error: unknown) {
      // The generation lost: revoke the newly minted link instead of publishing it.
      await this.sdk()
        .deleteAccount(link.id, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
        .catch(() => undefined);
      throw error;
    }
    this.events.emitMcpStatus(userId, serverId, 'CONNECTING', 0);
    return { authorizeUrl: link.redirectUrl };
  }

  /**
   * Tells Composio that the person who came back from the consent screen is
   * `userId`, which is what lets a held connection complete.
   *
   * Without this step the link alone decides whose app gets connected: sent to
   * somebody else, their approval would put their account in the sender's hands.
   */
  async confirm(userId: string, sessionUri: string): Promise<McpOAuthCallbackOutcome> {
    // Nobody without an attempt open can be the one Composio is waiting for, and
    // this route has no request budget of its own to protect the project's key.
    const waiting = await this.prisma.mcpServer.findMany({
      where: {
        userId,
        backend: 'COMPOSIO',
        composioConnection: {
          removing: false,
          pendingAccountId: { not: null },
          pendingExpiresAt: { gt: new Date() },
        },
      },
      select: { id: true, composioConnection: { select: { pendingAccountId: true } } },
    });
    if (waiting.length === 0) return { ok: false, code: 'unknown-state' };
    this.verifierSettled = true;

    let accountId: string;
    try {
      accountId = await this.sdk().completeAuth(
        userId,
        sessionUri,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
    } catch (error: unknown) {
      const status = composioHttpStatus(error);
      if (status === 400) return { ok: false, code: 'other-account' };
      if (status === 404) return { ok: false, code: 'expired' };
      return { ok: false, code: 'exchange-failed', detail: safeComposioFailure(error).message };
    }
    const target = waiting.find((row) => row.composioConnection?.pendingAccountId === accountId);
    if (target === undefined) return { ok: false, code: 'unknown-state' };

    // A poll already under way may have read the account before it was completed.
    await this.polls.get(userId);
    await this.poll(userId);
    const server = await this.prisma.mcpServer.findFirst({
      where: { id: target.id, userId },
      select: { name: true, status: true, lastError: true, _count: { select: { tools: true } } },
    });
    if (server === null) return { ok: false, code: 'unknown-state' };
    if (server.status === 'CONNECTED')
      return { ok: true, serverName: server.name, toolCount: server._count.tools };
    return {
      ok: false,
      code: 'tools-failed',
      ...(server.lastError === null ? {} : { detail: server.lastError }),
    };
  }

  /**
   * Composio checks who finished a connection only when its project names this
   * server's verifier URL, and its API has no way to read that setting. An
   * account that became active with no browser ever coming through the verifier
   * is the one sign that it is unset.
   */
  private suspectNoVerifier(): void {
    const origin = process.env['BETTER_AUTH_URL']?.replace(/\/+$/, '');
    // Composio accepts only a public HTTPS verifier, so elsewhere there is nothing to set.
    if (this.verifierSettled || origin === undefined || !origin.startsWith('https://')) return;
    this.verifierSettled = true;
    this.logger.warn(
      'A Composio app connected without this server checking who approved it, so a Connect link ' +
        'sent to somebody else can connect their account. In the Composio dashboard, set the ' +
        `callback identity verifier URL of this project to ${origin}${API_PREFIX}${MCP_COMPOSIO_VERIFY_PATH}`,
    );
  }

  /** Authenticated Plugins polling also recovers a browser trip after a restart. */
  poll(userId: string): Promise<void> {
    const pending = this.polls.get(userId);
    if (pending !== undefined) return pending;
    const request = this.pollOnce(userId).finally(() => this.polls.delete(userId));
    this.polls.set(userId, request);
    return request;
  }

  private async pollOnce(userId: string) {
    const servers = await this.prisma.mcpServer.findMany({
      where: { userId, backend: 'COMPOSIO' },
      include: { composioConnection: true },
    });
    for (const server of servers) {
      const connection = server.composioConnection;
      if (connection === null || connection.removing) continue;
      try {
        if (connection.pendingExpiresAt !== null) {
          if (connection.pendingExpiresAt.getTime() <= Date.now()) {
            await this.rejectPending(
              userId,
              server.id,
              connection.revision,
              'The connection link expired. Start Connect again.',
            );
          } else if (connection.pendingAccountId !== null) {
            const account = await this.sdk().account(
              userId,
              connection.toolkit,
              connection.authConfigId,
              connection.pendingAccountId,
              AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            );
            if (
              account === null ||
              account.toolkit !== connection.toolkit ||
              account.authConfigId !== connection.authConfigId ||
              account.disabled
            )
              await this.rejectPending(
                userId,
                server.id,
                connection.revision,
                'The account does not match this app and owner. Start Connect again.',
              );
            else if (account.status === 'ACTIVE') {
              this.suspectNoVerifier();
              await this.mutate(
                userId,
                server.id,
                connection.revision,
                {
                  accountId: account.id,
                  pendingAccountId: null,
                  pendingExpiresAt: null,
                  revision: connection.revision + 1,
                  cleanupAccounts: [
                    ...connection.cleanupAccounts,
                    ...(connection.accountId && connection.accountId !== account.id
                      ? [connection.accountId]
                      : []),
                  ],
                },
                { status: 'CONNECTING', lastError: null },
              );
              await this.refresh(userId, server.id);
            } else if (['FAILED', 'EXPIRED', 'INACTIVE', 'REVOKED'].includes(account.status))
              await this.rejectPending(
                userId,
                server.id,
                connection.revision,
                'The connection was cancelled or rejected. Start Connect again.',
              );
          }
        } else if (server.status === 'CONNECTING' && connection.accountId !== null) {
          await this.refresh(userId, server.id);
        } else if (server.status === 'CONNECTED' && connection.accountId !== null) {
          await this.verifyActive(userId, server.id, AbortSignal.timeout(REQUEST_TIMEOUT_MS), true);
        }
        await this.cleanup(userId, server.id);
      } catch (error: unknown) {
        if (error instanceof ConflictException || error instanceof NotFoundException) continue;
        // A temporary polling outage must not consume the pending link or remove grants.
        await this.prisma.mcpServer.updateMany({
          where: { id: server.id, userId },
          data: {
            lastError:
              error instanceof BadGatewayException
                ? error.message
                : safeComposioFailure(error).message,
          },
        });
      }
    }
  }

  async refresh(userId: string, serverId: string): Promise<void> {
    this.clearServerCache(userId, serverId);
    let expectedRevision = (await this.owned(userId, serverId)).composioConnection?.revision;
    try {
      const server = await this.verifyActive(userId, serverId);
      const connection = server.composioConnection;
      if (connection === null || connection.accountId === null)
        throw new ConflictException('Connect this app first.');
      const curation = curationFor(connection.toolkit);
      let sessionId = connection.sessionId;
      let revision = connection.revision;
      expectedRevision = revision;
      if (sessionId === null) {
        sessionId = await this.sdk().createSession(
          userId,
          connection.toolkit,
          curation,
          connection.authConfigId,
          connection.accountId,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        );
        try {
          await this.mutate(userId, serverId, revision, { sessionId, revision: revision + 1 }, {});
          revision += 1;
          expectedRevision = revision;
        } catch (error: unknown) {
          await this.sdk()
            .deleteSession(sessionId, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
            .catch(() => undefined);
          throw error;
        }
      }
      // The port classifies each descriptor itself: an overlay's reviewed
      // reads, else the vendor's readOnlyHint tag, else external-action policy.
      const descriptors = await this.sdk().tools(
        sessionId,
        curation,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
      if (
        curation !== undefined &&
        (descriptors.length !== curation.enabledTools.length ||
          new Set(descriptors.map((tool) => tool.name)).size !== curation.enabledTools.length ||
          descriptors.some((tool) => !curation.enabledTools.includes(tool.name)))
      )
        throw new ComposioFailure('SCOPE');
      await this.mutate(
        userId,
        serverId,
        revision,
        {},
        { status: 'CONNECTED', lastError: null },
        curation === undefined
          ? descriptors
          : descriptors.map((tool) => ({
              ...tool,
              readOnlyHint: curation.readTools.includes(tool.name),
            })),
      );
      this.events.emitMcpStatus(userId, serverId, 'CONNECTED', descriptors.length);
    } catch (error: unknown) {
      if (error instanceof ConflictException || error instanceof NotFoundException) throw error;
      const failure = safeComposioFailure(error);
      if (expectedRevision !== undefined)
        await this.prisma.mcpServer.updateMany({
          where: {
            id: serverId,
            userId,
            ...(['SCOPE', 'CONFIGURATION'].includes(failure.kind)
              ? {}
              : { status: { not: 'CONNECTING' as const } }),
            composioConnection: { revision: expectedRevision, removing: false },
          },
          data: {
            status: failure.kind === 'SCOPE' ? 'NEEDS_REAUTH' : 'ERROR',
            lastError: failure.message,
          },
        });
      throw new BadGatewayException(failure.message);
    }
  }

  async call(
    userId: string,
    serverId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    let expectedRevision: number | undefined;
    try {
      signal.throwIfAborted();
      const server = await this.verifyActive(userId, serverId, signal);
      const connection = server.composioConnection;
      if (
        server.status !== 'CONNECTED' ||
        connection === null ||
        connection.accountId === null ||
        connection.sessionId === null
      )
        throw new ConflictException('Connect or refresh this app in Plugins before using it.');
      expectedRevision = connection.revision;
      // The cached row IS the gate: a tool is callable only if this
      // connection's refresh vouched for it, under the schema cached with it.
      const cached = await this.prisma.mcpTool.findFirst({
        where: { serverId, name, server: { userId, status: 'CONNECTED' } },
      });
      if (cached === null) throw new ConflictException('Refresh this app before using its tools.');
      const validation = await pluginArgumentValidator(cached.inputSchema)(args);
      if (!validation.ok)
        throw new ConflictException('Arguments do not match the app tool schema.');
      const current = await this.owned(userId, serverId);
      if (
        current.status !== 'CONNECTED' ||
        current.composioConnection?.revision !== connection.revision
      )
        throw new ConflictException('The app connection changed. Start a new tool call.');
      signal.throwIfAborted();
      const result = await this.sdk().execute(
        connection.sessionId,
        connection.accountId,
        name,
        args,
        signal,
      );
      this.strikes.delete(serverId);
      return {
        content: [{ type: 'text', text: JSON.stringify(result.data) }],
        ...(result.failed && { isError: true }),
      };
    } catch (error: unknown) {
      if (error instanceof ConflictException || error instanceof NotFoundException) throw error;
      const failure = safeComposioFailure(error, signal);
      if (failure.kind === 'SCOPE' && expectedRevision !== undefined) {
        await this.invalidate(userId, serverId, failure.message, expectedRevision);
      } else if (!signal.aborted && STRIKING_FAILURES.has(failure.kind)) {
        await this.recordCallStrike(userId, serverId, failure.message);
      }
      throw failure;
    }
  }

  private async recordCallStrike(userId: string, serverId: string, detail: string): Promise<void> {
    const count = (this.strikes.get(serverId) ?? 0) + 1;
    this.strikes.set(serverId, count);
    if (count < COMPOSIO_STRIKE_LIMIT) return;
    this.strikes.delete(serverId);
    this.verifiedActive.delete(`${userId}:${serverId}`);
    const message = `App failed ${String(count)} calls in a row — ${detail}`;
    await this.prisma.mcpServer
      .updateMany({
        where: { id: serverId, userId, backend: 'COMPOSIO' },
        data: { status: 'ERROR', lastError: message },
      })
      .catch(() => undefined);
    this.events.emitMcpStatus(userId, serverId, 'ERROR', 0, message);
  }

  async remove(userId: string, serverId: string): Promise<void> {
    this.clearServerCache(userId, serverId);
    const server = await this.owned(userId, serverId);
    const connection = server.composioConnection;
    if (connection === null) throw new ConflictException('The app connection is missing.');
    await this.mutate(
      userId,
      serverId,
      connection.revision,
      {
        removing: true,
        revision: connection.revision + 1,
        accountId: null,
        pendingAccountId: null,
        pendingExpiresAt: null,
        sessionId: null,
        cleanupAccounts: [
          ...connection.cleanupAccounts,
          ...[connection.accountId, connection.pendingAccountId].filter(
            (id): id is string => id !== null,
          ),
        ],
        cleanupSessions: [
          ...connection.cleanupSessions,
          ...(connection.sessionId ? [connection.sessionId] : []),
        ],
      },
      {
        accessMode: 'SELECTED',
        accessRevision: { increment: 1 },
        status: 'DISCONNECTED',
        lastError: null,
      },
      [],
    );
    try {
      await this.cleanup(userId, serverId);
      await this.prisma.mcpServer.deleteMany({
        where: {
          id: serverId,
          userId,
          composioConnection: {
            removing: true,
            cleanupAccounts: { isEmpty: true },
            cleanupSessions: { isEmpty: true },
          },
        },
      });
    } catch {
      const message =
        'Local app access was removed, but remote cleanup failed. Retry Uninstall to revoke the remaining connection.';
      await this.prisma.mcpServer.updateMany({
        where: { id: serverId, userId },
        data: { lastError: message },
      });
      throw new BadGatewayException(message);
    }
  }

  private async cleanup(userId: string, serverId: string) {
    const server = await this.owned(userId, serverId);
    const connection = server.composioConnection;
    if (connection === null) return;
    for (const id of new Set(connection.cleanupSessions)) {
      await this.deleteRemote(() =>
        this.sdk().deleteSession(id, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
      );
      const latest = await this.owned(userId, serverId);
      await this.mutate(
        userId,
        serverId,
        connection.revision,
        {
          cleanupSessions:
            latest.composioConnection?.cleanupSessions.filter((item) => item !== id) ?? [],
        },
        {},
      );
    }
    // Re-read lists after each mutation so a retry never resurrects completed cleanup.
    for (const id of new Set(connection.cleanupAccounts)) {
      await this.deleteRemote(() =>
        this.sdk().deleteAccount(id, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
      );
      const latest = await this.owned(userId, serverId);
      await this.mutate(
        userId,
        serverId,
        connection.revision,
        {
          cleanupAccounts:
            latest.composioConnection?.cleanupAccounts.filter((item) => item !== id) ?? [],
        },
        {},
      );
    }
  }

  private async deleteRemote(remove: () => Promise<void>) {
    try {
      await remove();
    } catch (error: unknown) {
      if (composioHttpStatus(error) === 404) return;
      throw safeComposioFailure(error);
    }
  }

  private async rejectPending(userId: string, serverId: string, revision: number, message: string) {
    const server = await this.owned(userId, serverId);
    const connection = server.composioConnection;
    if (connection === null) return;
    await this.mutate(
      userId,
      serverId,
      revision,
      {
        revision: revision + 1,
        pendingAccountId: null,
        pendingExpiresAt: null,
        cleanupAccounts: [
          ...connection.cleanupAccounts,
          ...(connection.pendingAccountId ? [connection.pendingAccountId] : []),
        ],
      },
      { status: connection.accountId ? 'NEEDS_REAUTH' : 'DISCONNECTED', lastError: message },
    );
  }

  private async verifyActive(
    userId: string,
    serverId: string,
    signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    skipCache = false,
  ) {
    const server = await this.owned(userId, serverId);
    const connection = server.composioConnection;
    if (
      connection === null ||
      connection.removing ||
      connection.pendingExpiresAt !== null ||
      connection.accountId === null
    )
      throw new ConflictException('Connect this app in Plugins before using it.');
    const cacheKey = `${userId}:${serverId}`;
    const cached = this.verifiedActive.get(cacheKey);
    if (
      !skipCache &&
      cached !== undefined &&
      cached.revision === connection.revision &&
      Date.now() - cached.verifiedAt < VERIFY_ACTIVE_TTL_MS
    ) {
      return server;
    }
    // The auth config is the row's own, provisioned at install: the
    // account must still be ACTIVE under it, not disabled, and owned.
    const account = await this.sdk().account(
      userId,
      connection.toolkit,
      connection.authConfigId,
      connection.accountId,
      signal,
    );
    if (
      account === null ||
      account.status !== 'ACTIVE' ||
      account.disabled ||
      account.toolkit !== connection.toolkit ||
      account.authConfigId !== connection.authConfigId
    ) {
      await this.invalidate(
        userId,
        serverId,
        'The app grant is missing or revoked. Reconnect it in Plugins.',
        connection.revision,
      );
      throw new ConflictException('The app grant is missing or revoked. Reconnect it in Plugins.');
    }
    this.verifiedActive.set(cacheKey, {
      revision: connection.revision,
      verifiedAt: Date.now(),
    });
    return server;
  }

  private async invalidate(userId: string, serverId: string, message: string, revision: number) {
    this.clearServerCache(userId, serverId);
    const server = await this.owned(userId, serverId);
    const connection = server.composioConnection;
    if (connection === null || connection.revision !== revision)
      throw new ConflictException('The app connection changed. Start a new tool call.');
    await this.mutate(
      userId,
      serverId,
      revision,
      { revision: revision + 1 },
      { status: 'NEEDS_REAUTH', lastError: message },
    );
    this.events.emitMcpStatus(userId, serverId, 'NEEDS_REAUTH', 0);
  }

  private async mutate(
    userId: string,
    serverId: string,
    revision: number,
    data: Prisma.ComposioConnectionUpdateManyMutationInput,
    serverData: Prisma.McpServerUpdateManyMutationInput,
    tools?: readonly McpToolDescriptor[],
  ) {
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.composioConnection.updateMany({
        where: { serverId, revision, server: { userId } },
        data,
      });
      if (changed.count !== 1)
        throw new ConflictException('The app connection changed. Start this action again.');
      await tx.mcpServer.updateMany({ where: { id: serverId, userId }, data: serverData });
      if (data.removing === true)
        await tx.botMcpServer.deleteMany({ where: { serverId, server: { userId } } });
      if (tools !== undefined) {
        await tx.mcpTool.deleteMany({ where: { serverId, server: { userId } } });
        if (tools.length > 0)
          await tx.mcpTool.createMany({
            data: tools.map((tool) => ({
              serverId,
              name: tool.name,
              description: tool.description,
              inputSchema: JsonSchemaObjectSchema.parse(tool.inputSchema),
              readOnly: tool.readOnlyHint === true,
            })),
          });
      }
    });
  }

  private owned(userId: string, serverId: string) {
    return this.prisma.mcpServer
      .findFirst({
        where: { id: serverId, userId, backend: 'COMPOSIO' },
        include: { composioConnection: true },
      })
      .then((server) => {
        if (server === null) throw new NotFoundException('App not found.');
        return server;
      });
  }

  private sdk(): ComposioPort {
    if (this.port === undefined) {
      if (!this.config.apiKey)
        throw new ConflictException('Composio is not configured on this server.');
      this.port = new ComposioSdk(this.config.apiKey);
    }
    return this.port;
  }
}
