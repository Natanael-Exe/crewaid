import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Prisma, SandboxState } from '@prisma/client';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  SANDBOX_PROVIDER,
  type SandboxProvider,
  type SandboxWorkspaceObservation,
} from './sandbox.provider.js';
import { attachToComputer } from './attached-computer.js';
import { SANDBOX_LOCK_LEASE_MS, lifecycleLeaseFresh } from './lifecycle-lease.js';

/** Backfill and on-demand repair share the deletion lock order: Bot, then Sandbox. */
@Injectable()
export class SandboxWorkspaceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SandboxWorkspaceService.name);
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Optional() @Inject(TurnEventBus) private readonly events?: TurnEventBus,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env['SANDBOX_RECONCILE_ON_BOOT'] === 'false') return;
    // Migration may span many bots or an unavailable daemon; keep the API usable.
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), 60_000).unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const bots = await this.prisma.bot.findMany({ select: { id: true, userId: true } });
      for (const bot of bots) {
        try {
          await this.ensure(bot.userId, bot.id);
        } catch (error: unknown) {
          this.logger.warn(`Workspace provisioning for ${bot.id} will retry: ${messageOf(error)}`);
        }
      }
    } catch (error: unknown) {
      this.logger.error(`Workspace migration failed: ${messageOf(error)}`);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Make sure this bot has a machine with usable storage.
   *
   * Three jobs, and the order matters: attach the bot to its user's
   * computer — creating that computer and its volume the first time — then
   * move that computer onto this deployment's provider if it was made on
   * another, and only then diagnose its workspace. A bot that joins an
   * existing machine therefore provisions nothing, which is the cost saving
   * D-046 was about.
   *
   * The move comes before the diagnosis because the two read the same
   * evidence differently. A machine missing from the provider that made it
   * is storage that went away, and refusing to paper over that is D-031. A
   * machine missing from a provider that never had it is just a deployment
   * that changed SANDBOX_PROVIDER, which cannot reach the old machine at all,
   * so the computer starts over here. Nothing is copied across and nothing on
   * the old provider is touched; switching back finds that machine again.
   */
  async ensure(userId: string, botId: string): Promise<void> {
    let announced: {
      readonly botIds: readonly string[];
      readonly state: SandboxState;
      readonly widthPx: number;
      readonly heightPx: number;
    } | null = null;
    const problem = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
        await tx.$executeRaw`SELECT 1 FROM "Bot" WHERE id = ${botId} AND "userId" = ${userId} FOR UPDATE`;
        const bot = await tx.bot.findFirst({ where: { id: botId, userId } });
        if (bot === null) throw new NotFoundException('Bot not found');
        // Attach first, so a bot that has never had a machine gets its
        // user's one (creating it if this is the first bot) before anything
        // below asks about that machine's workspace.
        const computerId =
          bot.sandboxId ?? (await attachToComputer(tx, userId, botId, this.provider));
        await tx.$executeRaw`SELECT 1 FROM "Sandbox" WHERE id = ${computerId} FOR UPDATE`;
        let row = await tx.sandbox.findUnique({ where: { id: computerId } });
        const providerId = this.provider.providerId;
        const allocatesOnStart = this.provider.workspaceOnFirstStart === true;
        // What this provider holds for the computer, once asked; reused below.
        let observed: SandboxWorkspaceObservation | undefined;
        if (row !== null && row.provider !== providerId) {
          // A start, or a deletion's fence, still holding its lease owns the
          // row. Once it settles or lapses, the next pass decides.
          if (
            row.state === 'STARTING' &&
            lifecycleLeaseFresh(row, Date.now(), SANDBOX_LOCK_LEASE_MS)
          )
            return null;
          // A never-started computer from before providers were recorded holds
          // nothing anywhere yet, so there is nothing to ask about.
          const neverStarted = row.provider === null && row.workspacePending && allocatesOnStart;
          if (!neverStarted)
            observed = await this.provider.inspectWorkspace({ botId: computerId });
          const from = row.provider;
          const previousState = row.state;
          const move = moveOnto(providerId, computerId, from, observed, allocatesOnStart);
          const moved = await tx.sandbox.update({
            where: { id: computerId },
            data: move.data,
            include: { bots: { select: { id: true } } },
          });
          row = moved;
          if (moved.state !== previousState) {
            announced = {
              botIds: moved.bots.map((tenant) => tenant.id),
              state: moved.state,
              widthPx: moved.widthPx,
              heightPx: moved.heightPx,
            };
          }
          if (move.kind === 'fresh' && !allocatesOnStart) {
            await this.provider.provisionWorkspace({ botId: computerId });
            observed = undefined;
          }
          if (move.kind === 'fresh')
            this.logger.warn(
              `Computer ${computerId} was on ${from ?? 'an unrecorded provider'}; it starts ` +
                `fresh on ${providerId}. Its machine there, if any, was left as it was.`,
            );
          if (move.kind === 'return')
            this.logger.warn(
              `Computer ${computerId} was on ${from ?? 'an unrecorded provider'}; it returns ` +
                `to the storage ${providerId} still has for it.`,
            );
        }
        // A lifecycle holder already owns Docker I/O. Never inspect/mount around it.
        if (row?.workspacePending || row?.pausePending) return null;
        if (row?.state === 'RUNNING') return null;
        if (row?.state === 'STARTING') return null;
        // The provider's `botId` parameter is the workspace key, and under
        // D-046 that key is the COMPUTER's id. `attachToComputer` already
        // created the row and its volume when there was none, so a missing
        // workspace here is a machine whose storage went away underneath it,
        // which is the recoverable diagnosis below rather than a reason to
        // silently make a new empty one.
        const workspace =
          observed ?? (await this.provider.inspectWorkspace({ botId: computerId }));

        let reason: string | null = null;
        if (!workspace.exists)
          reason = 'Workspace missing; storage will not be recreated automatically';
        else if (!workspace.ok) reason = workspace.reason;
        else if (
          row === null ||
          (row.state === 'STOPPED' &&
            row.sessionId === null &&
            row.containerId === null &&
            row.lastStartedAt === null)
        ) {
          try {
            const history = await this.provider.inspectWorkspaceHistory({ botId: computerId });
            if (row === null || history.referenced || history.runtimeCreatedAt !== null)
              reason =
                'Saved workspace has runtime history or unknown provenance; explicit recovery required';
          } catch (error: unknown) {
            reason = `Workspace history could not be verified: ${messageOf(error)}`;
          }
        }
        if (reason === null) return null;
        // Persist the recoverable diagnosis, but never erase session/history evidence.
        const diagnosed = await tx.sandbox.update({
          where: { id: computerId },
          data: { state: 'UNHEALTHY', lastError: reason },
          include: { bots: { select: { id: true } } },
        });
        if (row?.state !== diagnosed.state) {
          announced = {
            botIds: diagnosed.bots.map((tenant) => tenant.id),
            state: diagnosed.state,
            widthPx: diagnosed.widthPx,
            heightPx: diagnosed.heightPx,
          };
        }
        return reason;
      },
      { timeout: 30_000 },
    );
    if (announced !== null && this.events !== undefined) {
      const update: {
        readonly botIds: readonly string[];
        readonly state: SandboxState;
        readonly widthPx: number;
        readonly heightPx: number;
      } = announced;
      for (const tenantId of update.botIds) {
        this.events.emitSandboxState(tenantId, update.state, update.widthPx, update.heightPx);
      }
    }
    if (problem !== null) throw new ServiceUnavailableException(problem);
  }
}

/**
 * What becomes of a computer recorded on another provider, or on none.
 *
 * - `stamp`: its machine is already here (a row from before providers were
 *   recorded), or it never had one anywhere. Only the record changes.
 * - `return`: this provider still has its storage from an earlier stint. The
 *   other provider's session, ports and errors go; the storage's start history
 *   stays, and the session id is the computer's own so the next start resumes
 *   or restores that storage rather than refusing it as unknown provenance.
 * - `fresh`: nothing here. It starts over exactly like a computer just
 *   created, including no start history, so reconciliation does not read the
 *   other provider's starts as a runtime that went missing here.
 */
function moveOnto(
  providerId: string,
  computerId: string,
  from: string | null,
  observed: SandboxWorkspaceObservation | undefined,
  allocatesOnStart: boolean,
): { kind: 'stamp' | 'return' | 'fresh'; data: Prisma.SandboxUpdateInput } {
  if (observed === undefined || (observed.exists && from === null))
    return { kind: 'stamp', data: { provider: providerId } };
  const settled = {
    provider: providerId,
    state: 'STOPPED',
    // The old provider's pause can no longer be confirmed from here.
    pausePending: false,
    containerId: null,
    vncPort: null,
    cdpPort: null,
    bridgePort: null,
    lastError: null,
    keepRunningUntil: null,
  } satisfies Prisma.SandboxUpdateInput;
  if (observed.exists)
    return {
      kind: 'return',
      data: { ...settled, workspacePending: false, sessionId: computerId },
    };
  return {
    kind: 'fresh',
    data: {
      ...settled,
      workspacePending: allocatesOnStart,
      sessionId: null,
      lastStartedAt: null,
      lastActiveAt: null,
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
