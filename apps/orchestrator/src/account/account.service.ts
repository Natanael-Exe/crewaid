import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { AttachmentReaperService } from '../attachments/reaper.service.js';
import { ChatSendService } from '../chat/chat-send.service.js';
import { ConnectorWsHost } from '../connectors/connector-ws.host.js';
import { ComposioService } from '../integrations/composio/composio.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ROUTINE_SCHEDULER, type RoutineScheduler } from '../routines/routine.queue.js';
import { SandboxRetentionService } from '../sandbox/sandbox-retention.service.js';
import { TelegramAccountsService } from '../telegram/telegram-accounts.service.js';
import { BILLING_ACCOUNT_CLEANUP, type BillingAccountCleanup } from './account-cleanup.port.js';

type WorkspaceCleanup = {
  readonly botIds: readonly string[];
  readonly routineIds: readonly string[];
  readonly telegram: Awaited<ReturnType<TelegramAccountsService['removeAccountLinks']>>;
  readonly computers: boolean;
};

const ERASURE_TIMEOUT_MS = 20_000;

@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AttachmentReaperService) private readonly artifacts: AttachmentReaperService,
    @Inject(SandboxRetentionService) private readonly sandboxes: SandboxRetentionService,
    @Inject(TelegramAccountsService) private readonly telegram: TelegramAccountsService,
    @Inject(ComposioService) private readonly composio: ComposioService,
    @Inject(ChatSendService) private readonly chat: ChatSendService,
    @Inject(ConnectorWsHost) private readonly connectors: ConnectorWsHost,
    @Inject(ROUTINE_SCHEDULER) private readonly routines: RoutineScheduler,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Optional() @Inject(BILLING_ACCOUNT_CLEANUP) private readonly billing?: BillingAccountCleanup,
  ) {}

  async reset(userId: string, email: string): Promise<void> {
    const cleanup = await this.prisma.$transaction(
      async (tx) => {
        await this.lockConfirmedAccount(tx, userId, email);
        const workspace = await this.prepareWorkspaceCleanup(tx, userId);
        await this.billing?.prepareAccountReset(tx, userId);
        await this.resetWorkspace(tx, userId);
        return workspace;
      },
      { timeout: ERASURE_TIMEOUT_MS },
    );
    this.runExternalCleanup(userId, cleanup, { notifyBotsDeleted: true });
  }

  async remove(userId: string, email: string): Promise<void> {
    const { workspace, billingCleanup } = await this.prisma.$transaction(
      async (tx) => {
        const account = await this.lockConfirmedAccount(tx, userId, email);
        const workspace = await this.prepareWorkspaceCleanup(tx, userId);
        await this.prepareIdentityCleanup(tx, userId, account);
        const billing = await this.billing?.prepareAccountDeletion(tx, userId);
        // Postgres cascades Session, Account, and all remaining user-owned rows atomically.
        await tx.user.delete({ where: { id: userId } });
        return { workspace, billingCleanup: billing?.hasRemoteCleanup === true };
      },
      { timeout: ERASURE_TIMEOUT_MS },
    );
    this.runExternalCleanup(userId, workspace, { notifyBotsDeleted: false });
    if (billingCleanup) void this.billing?.sweep();
  }

  private async lockConfirmedAccount(tx: Prisma.TransactionClient, userId: string, email: string) {
    const [account] = await tx.$queryRaw<{ email: string }[]>`
      SELECT "email" FROM "User" WHERE "id" = ${userId} FOR UPDATE
    `;
    if (!account) throw new UnauthorizedException();
    if (account.email.toLowerCase() !== email.toLowerCase()) {
      throw new BadRequestException('The confirmation email must match the signed-in account.');
    }
    return account;
  }

  private async prepareWorkspaceCleanup(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<WorkspaceCleanup> {
    // Block inserts that reference these bots until both the skills and their bots are gone.
    const bots = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Bot" WHERE "userId" = ${userId} ORDER BY "id" FOR UPDATE
    `;

    const computers = await tx.$queryRaw<{ id: string; state: string; provider: string | null }[]>`
      SELECT "id", "state", "provider" FROM "Sandbox" WHERE "userId" = ${userId} ORDER BY "id" FOR UPDATE
    `;
    if (computers.some(({ state }) => state === 'STARTING')) {
      throw new ConflictException('A computer is changing state. Wait a moment and try again.');
    }
    if (computers.length > 0) {
      await tx.sandboxDeletion.createMany({
        data: computers.map(({ id, provider }) => ({ sandboxId: id, provider })),
        skipDuplicates: true,
      });
    }

    const routines = await tx.routine.findMany({
      where: { bot: { userId } },
      select: { id: true },
    });
    const telegram = await this.telegram.removeAccountLinks(tx, userId);

    // Bot deletion alone would detach these skills and make them globally visible.
    await tx.skill.deleteMany({
      where: {
        OR: [{ bot: { userId } }, { botId: null, sourceRecording: { bot: { userId } } }],
      },
    });
    // Provider models can be referenced by three settings aliases with RESTRICT FKs.
    await tx.userSettings.deleteMany({ where: { userId } });
    return {
      botIds: bots.map(({ id }) => id),
      routineIds: routines.map(({ id }) => id),
      telegram,
      computers: computers.length > 0,
    };
  }

  private runExternalCleanup(
    userId: string,
    cleanup: WorkspaceCleanup,
    options: { readonly notifyBotsDeleted: boolean },
  ): void {
    this.chat.abortUserRuns(userId, cleanup.botIds);
    this.connectors.kickUser(userId);
    if (options.notifyBotsDeleted) {
      for (const botId of cleanup.botIds) {
        try {
          this.events.emitBotsChanged(userId, botId, 'deleted');
        } catch {
          /* Best-effort notification for other open desktop windows. */
        }
      }
    }
    for (const routineId of cleanup.routineIds) {
      void this.routines.unschedule(routineId).catch((error: unknown) => {
        this.logger.warn(`Routine unschedule after account erasure failed: ${String(error)}`);
      });
    }
    void this.telegram.retireAccountLinks(cleanup.telegram).catch((error: unknown) => {
      this.logger.warn(`Telegram retirement after account erasure failed: ${String(error)}`);
    });
    // Attachment and RecordingEvent delete triggers already queued deleted keys in ArtifactDeletion.
    void this.artifacts.drainQueuedDeletions();
    if (cleanup.computers) void this.sandboxes.purgeQueued();
    void this.composio.sweepAccountCleanup();
  }

  private async resetWorkspace(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.bot.deleteMany({ where: { userId } });
    await tx.botGroup.deleteMany({ where: { userId } });
    await tx.sandbox.deleteMany({ where: { userId } });
    await tx.attachment.deleteMany({ where: { ownerId: userId } });
    await tx.mcpServer.deleteMany({ where: { userId } });
    await tx.providerConnection.deleteMany({ where: { userId } });
    await tx.memory.deleteMany({ where: { userId } });
    await tx.memoryTombstone.deleteMany({ where: { userId } });
    await tx.deliverable.deleteMany({ where: { userId } });
    await tx.task.deleteMany({ where: { userId } });
    await tx.taskSeries.deleteMany({ where: { userId } });
    await tx.goal.deleteMany({ where: { userId } });
    await tx.project.deleteMany({ where: { userId } });
    await tx.templateInstallation.deleteMany({ where: { userId } });
    await tx.userOnboarding.deleteMany({ where: { userId } });
    await tx.workflowChainState.deleteMany({ where: { userId } });
    await tx.boardEntry.deleteMany({ where: { userId } });
    await tx.boardRevision.deleteMany({ where: { userId } });
    await tx.localConnector.deleteMany({ where: { userId } });
  }

  private async prepareIdentityCleanup(
    tx: Prisma.TransactionClient,
    userId: string,
    account: { email: string },
  ): Promise<void> {
    await tx.verification.deleteMany({
      where: {
        OR: [
          { identifier: account.email },
          {
            identifier: { startsWith: 'magic-link:' },
            value: { contains: `"email":${JSON.stringify(account.email)}` },
          },
          {
            identifier: { startsWith: 'electron:' },
            value: { contains: `"userId":${JSON.stringify(userId)}` },
          },
        ],
      },
    });
  }
}
