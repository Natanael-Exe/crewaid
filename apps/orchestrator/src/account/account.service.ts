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
import { MODEL_REF_DEFAULT, RESET_ITEMS, type ResetItem } from '@crewaid/shared';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { AttachmentReaperService } from '../attachments/reaper.service.js';
import { ChatSendService } from '../chat/chat-send.service.js';
import { ConnectorWsHost } from '../connectors/connector-ws.host.js';
import { ComposioService } from '../integrations/composio/composio.service.js';
import { lockMemoryDistillation } from '../memory/memory.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { USER_PREFERENCES_SELECT } from '../providers/user-preferences.js';
import { effectiveTimezone, initialNextDueAt } from '../proactive/proactive-schedule.js';
import { ROUTINE_SCHEDULER, type RoutineScheduler } from '../routines/routine.queue.js';
import { SandboxRetentionService } from '../sandbox/sandbox-retention.service.js';
import { TelegramAccountsService } from '../telegram/telegram-accounts.service.js';
import { recordBotDeparture } from '../work/bot-departure.js';
import { BILLING_ACCOUNT_CLEANUP, type BillingAccountCleanup } from './account-cleanup.port.js';

type DepartingBots = {
  readonly bots: readonly { readonly id: string; readonly name: string }[];
  readonly routineIds: readonly string[];
  readonly computers: boolean;
};

type WorkspaceCleanup = DepartingBots & {
  readonly items: ReadonlySet<ResetItem>;
  readonly telegram: Awaited<ReturnType<TelegramAccountsService['removeAccountLinks']>> | null;
};

const NO_DEPARTING_BOTS: DepartingBots = { bots: [], routineIds: [], computers: false };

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

  /** Erases only the chosen parts of the workspace; the account and its sign-in stay. */
  async reset(userId: string, email: string, items: readonly ResetItem[]): Promise<void> {
    const chosen: ReadonlySet<ResetItem> = new Set(items);
    const cleanup = await this.prisma.$transaction(
      async (tx) => {
        // Before the account row: a memory pass takes this lock first too, and
        // then share-locks the account for the memories it writes.
        if (chosen.has('memories')) await lockMemoryDistillation(tx, userId);
        await this.lockConfirmedAccount(tx, userId, email);
        const departing = chosen.has('bots')
          ? await this.prepareBots(tx, userId)
          : NO_DEPARTING_BOTS;
        const telegram = chosen.has('telegram')
          ? await this.telegram.removeAccountLinks(tx, userId)
          : null;
        if (chosen.has('bots')) {
          await this.billing?.prepareAccountReset(tx, userId);
          await this.eraseBots(tx, userId, departing, { keepWork: !chosen.has('work') });
        }
        if (chosen.has('memories')) await this.eraseMemories(tx, userId);
        if (chosen.has('work')) await this.eraseWork(tx, userId);
        if (chosen.has('models')) await this.eraseModels(tx, userId);
        if (chosen.has('plugins')) await this.erasePlugins(tx, userId);
        if (chosen.has('localConnectors')) await this.eraseLocalConnectors(tx, userId);
        return { ...departing, items: chosen, telegram };
      },
      { timeout: ERASURE_TIMEOUT_MS },
    );
    this.runExternalCleanup(userId, cleanup, { notifyBotsDeleted: true });
  }

  async remove(userId: string, email: string): Promise<void> {
    const { workspace, billingCleanup } = await this.prisma.$transaction(
      async (tx) => {
        const account = await this.lockConfirmedAccount(tx, userId, email);
        const departing = await this.prepareBots(tx, userId);
        const telegram = await this.telegram.removeAccountLinks(tx, userId);
        // Provider models can be referenced by three settings aliases with RESTRICT FKs.
        await tx.userSettings.deleteMany({ where: { userId } });
        await this.prepareIdentityCleanup(tx, userId, account);
        const billing = await this.billing?.prepareAccountDeletion(tx, userId);
        // Postgres cascades Session, Account, and all remaining user-owned rows atomically.
        await tx.user.delete({ where: { id: userId } });
        const items: ReadonlySet<ResetItem> = new Set(RESET_ITEMS);
        return {
          workspace: { ...departing, items, telegram },
          billingCleanup: billing?.hasRemoteCleanup === true,
        };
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

  private async prepareBots(tx: Prisma.TransactionClient, userId: string): Promise<DepartingBots> {
    // Block inserts that reference these bots until both the skills and their bots are gone.
    const bots = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT "id", "name" FROM "Bot" WHERE "userId" = ${userId} ORDER BY "id" FOR UPDATE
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

    // Deleting a bot takes its skills with it. Named here for the skills whose
    // bot is already gone, which only their recording still ties to this account.
    await tx.skill.deleteMany({
      where: {
        OR: [{ bot: { userId } }, { botId: null, sourceRecording: { bot: { userId } } }],
      },
    });
    return {
      bots,
      routineIds: routines.map(({ id }) => id),
      computers: computers.length > 0,
    };
  }

  private runExternalCleanup(
    userId: string,
    cleanup: WorkspaceCleanup,
    options: { readonly notifyBotsDeleted: boolean },
  ): void {
    const { items } = cleanup;
    if (items.has('bots')) {
      const botIds = cleanup.bots.map(({ id }) => id);
      // Also stops a kept local folder's coding task for one of these bots.
      this.chat.abortUserRuns(userId, botIds);
      if (options.notifyBotsDeleted) {
        for (const botId of botIds) {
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
    }
    // The connector client treats this close as permanent, so a kept local
    // folder must not be kicked: it would never reconnect.
    if (items.has('localConnectors')) this.connectors.kickUser(userId);
    if (cleanup.telegram !== null) {
      void this.telegram.retireAccountLinks(cleanup.telegram).catch((error: unknown) => {
        this.logger.warn(`Telegram retirement after account erasure failed: ${String(error)}`);
      });
    }
    // Attachment and RecordingEvent delete triggers already queued deleted keys in ArtifactDeletion.
    if (items.has('bots') || items.has('work')) void this.artifacts.drainQueuedDeletions();
    if (items.has('bots') || items.has('memories')) {
      try {
        this.events.emitProactiveUpdated(userId, { reason: 'settings' });
      } catch {
        /* Best-effort notification for other open desktop windows. */
      }
    }
    if (cleanup.computers) void this.sandboxes.purgeQueued();
    // The ComposioConnection delete trigger queued the remote account and session.
    if (items.has('plugins')) void this.composio.sweepAccountCleanup();
  }

  private async eraseBots(
    tx: Prisma.TransactionClient,
    userId: string,
    departing: DepartingBots,
    options: { readonly keepWork: boolean },
  ): Promise<void> {
    // Kept tasks lose these bots as assignees; record it while their names can be read.
    if (options.keepWork) {
      for (const bot of departing.bots) await recordBotDeparture(tx, userId, bot);
    }
    // Chat files cascade with their messages. An upload no message has claimed,
    // and a file held only by a bot's deliverable, have no message to go with.
    await tx.attachment.deleteMany({
      where: {
        ownerId: userId,
        messageId: null,
        OR: [{ deliverable: { is: null } }, { deliverable: { is: { botId: { not: null } } } }],
      },
    });
    await tx.bot.deleteMany({ where: { userId } });
    await tx.botGroup.deleteMany({ where: { userId } });
    await tx.sandbox.deleteMany({ where: { userId } });
    await tx.userOnboarding.deleteMany({ where: { userId } });
    await tx.templateInstallation.deleteMany({ where: { userId } });
    await tx.workflowChainState.deleteMany({ where: { userId } });
    await tx.boardEntry.deleteMany({ where: { userId } });
    await tx.boardRevision.deleteMany({ where: { userId } });
    await tx.initiative.deleteMany({ where: { userId } });
    const preferences = await tx.userSettings.findFirst({
      where: { userId },
      select: USER_PREFERENCES_SELECT,
    });
    await tx.proactiveSettings.updateMany({
      where: { userId },
      data: {
        mutedBotIds: [],
        consecutiveIgnored: 0,
        pausedByBackoffAt: null,
        lastEvaluatedAt: null,
        lastDeliveredAt: null,
        nextDueAt: initialNextDueAt(userId, new Date(), effectiveTimezone(preferences)),
      },
    });
  }

  private async eraseMemories(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.memory.deleteMany({ where: { userId } });
    await tx.memoryTombstone.deleteMany({ where: { userId } });
    await tx.initiative.deleteMany({ where: { userId, status: 'DISMISSED_ANGLE' } });
    await tx.initiative.updateMany({
      where: { userId, feedbackNote: { not: null } },
      data: { feedbackNote: null },
    });
    // Kept chats still hold what those memories came from, and the forget
    // records that blocked relearning it just went. Marking each chat as read
    // to its end is what stops the next memory pass, or one already waiting on
    // its model, from writing it all back.
    await tx.$executeRaw`
      INSERT INTO "MemoryDistillation"
        ("botId", "throughMessageId", "throughCreatedAt", "throughSequence")
      SELECT b."id", newest."id", newest."createdAt", newest."sequence"
      FROM "Bot" b
      JOIN "Conversation" c ON c."botId" = b."id"
      CROSS JOIN LATERAL (
        SELECT m."id", m."createdAt", m."sequence"
        FROM "Message" m
        WHERE m."conversationId" = c."id"
        ORDER BY m."sequence" DESC
        LIMIT 1
      ) newest
      WHERE b."userId" = ${userId}
      ON CONFLICT ("botId") DO UPDATE SET
        "throughMessageId" = EXCLUDED."throughMessageId",
        "throughCreatedAt" = EXCLUDED."throughCreatedAt",
        "throughSequence" = EXCLUDED."throughSequence"
    `;
  }

  private async eraseWork(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    // A deliverable's own file has no message to cascade from; deleting the
    // file takes its deliverable with it.
    await tx.attachment.deleteMany({
      where: { ownerId: userId, messageId: null, deliverable: { isNot: null } },
    });
    await tx.deliverable.deleteMany({ where: { userId } });
    await tx.task.deleteMany({ where: { userId } });
    await tx.taskSeries.deleteMany({ where: { userId } });
    await tx.goal.deleteMany({ where: { userId } });
    await tx.project.deleteMany({ where: { userId } });
  }

  /**
   * Only connections the person added. The included models are Crewaid's to
   * provision, and the plan provisions them again anyway.
   */
  private async eraseModels(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const models = await tx.providerModel.findMany({
      where: { connection: { userId, kind: { not: 'CREWAID' } } },
      select: { id: true },
    });
    const ids = models.map(({ id }) => id);
    // `Bot.modelId` is a string, not a foreign key, so nothing else stops a kept
    // bot from naming a model that is gone; the alias asks for a new default.
    await tx.bot.updateMany({
      where: { userId, modelId: { in: ids } },
      data: { modelId: MODEL_REF_DEFAULT },
    });
    await tx.bot.updateMany({
      where: { userId, codingModelId: { in: ids } },
      data: { codingModelId: null },
    });
    // The settings aliases are RESTRICT foreign keys; language and timezone stay.
    await tx.userSettings.updateMany({
      where: { userId, defaultModelId: { in: ids } },
      data: { defaultModelId: null },
    });
    await tx.userSettings.updateMany({
      where: { userId, codingModelId: { in: ids } },
      data: { codingModelId: null },
    });
    await tx.userSettings.updateMany({
      where: { userId, utilityModelId: { in: ids } },
      data: { utilityModelId: null },
    });
    // The decision layer keeps its own OpenRouter key here, outside any connection.
    await tx.userSettings.updateMany({
      where: { userId },
      data: {
        decisionModel: null,
        decisionApiKeyCiphertext: null,
        decisionApiKeyVersion: null,
        decisionApiKeySetAt: null,
      },
    });
    await tx.providerConnection.deleteMany({ where: { userId, kind: { not: 'CREWAID' } } });
  }

  private async erasePlugins(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.mcpServer.deleteMany({ where: { userId } });
  }

  private async eraseLocalConnectors(tx: Prisma.TransactionClient, userId: string): Promise<void> {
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
