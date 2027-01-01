import { trackWorkerTask } from '../common/worker-context.js';
import { Inject, Injectable, HttpException, Optional } from '@nestjs/common';
import type { InitiativeKind, TelegramConnection } from '@prisma/client';
import {
  PresentVisualInputSchema,
  RUN_DISPLAY_RULE,
  formatQuestions,
  formatVisualSummary,
  isOpeningMessageId,
  resolveVisualForRender,
  toolResultFailed,
  type ProactiveRespondAction,
  type Question,
} from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { ChatSendService } from '../chat/chat-send.service.js';
import { MessagesService } from '../messages/messages.service.js';
import { TurnControlService } from '../agent/turn-control.service.js';
import { isQuestionOpen, questionsIn } from '../agent/persistence/open-questions.js';
import { decideStaleRuns } from '../agent/persistence/run-display-decision.js';
import { TranscriptBodySchema } from '../agent/persistence/transcript.js';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { VoiceService, VOICE_MAX_BYTES } from '../voice/voice.service.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { PolicyProposalSchema } from '../agent/policy/proposal-store.js';
import { ProactiveService } from '../proactive/proactive.service.js';
import { TelegramAccountsService } from './telegram-accounts.service.js';
import { TelegramBotsService } from './telegram-bots.service.js';
import { TelegramApiError, type TelegramApi } from './telegram-api.js';
import {
  CONTROL_COMMANDS,
  crewCommands,
  isControlCommand,
  telegramMenu,
  type CrewCommand,
} from './telegram-commands.js';
import {
  parseQuestionTap,
  questionButtons,
  tapText,
  toggledButtons,
  type QuestionTap,
} from './telegram-questions.js';
import {
  TELEGRAM_MANAGER,
  commandArguments,
  privateSender,
  telegramCommand,
  type TelegramButton,
  type TelegramIncoming,
  type TelegramJob,
  type TelegramMessage,
} from './telegram.protocol.js';
import { telegramDigest } from './telegram.config.js';
import {
  cursorOrDefault,
  cursorsToJson,
  deliverySince,
  parseBotCursors,
  updateBotCursor,
  type BotCursorMap,
} from './telegram-cursors.js';

const AWAITING_DECISION =
  'This conversation is waiting for a decision. Use /approvals, then send your message again.';
const QUESTION_CLOSED = 'This question was already answered or closed.';
const APPROVAL_FIRST = 'Decide the pending approval first. Use /approvals.';
const CONTROLS = CONTROL_COMMANDS.map((entry) => `/${entry.command} — ${entry.description}`).join(
  '\n',
);
const SEND_CODE =
  'Send the 8-character code shown in Crewaid → Settings → Channels to connect this bot.';
const CONFIRM_IN_APP =
  'Almost done. Confirm the connection in Crewaid → Settings → Channels to finish.';
const WRONG_CODE =
  'That code isn’t right or has expired. Check Crewaid → Settings → Channels and send it again.';
const LOCKED_OUT = 'Too many wrong codes. Start again from Crewaid → Settings → Channels.';
const FROM_MANAGER =
  'I create Crewaid bots. To make yours, open Crewaid → Settings → Channels → Connect Telegram.';

const PROACTIVE_ACTION_BY_CODE: Readonly<Record<string, ProactiveRespondAction>> = {
  a: 'accept',
  s: 'skip',
  d: 'dismiss_angle',
};

function buildProactiveReplyButtons(
  initiativeId: string | null | undefined,
  openInitiatives: ReadonlyMap<string, InitiativeKind>,
  switchButtons: TelegramButton[][] | undefined,
): TelegramButton[][] | undefined {
  if (!initiativeId) return switchButtons;
  const kind = openInitiatives.get(initiativeId);
  if (kind === undefined) return switchButtons;

  const candidateRow: TelegramButton[] =
    kind === 'CHECK_IN'
      ? [
          { text: 'Not now', callback_data: `p:s:${initiativeId}` },
          { text: 'Skip angle', callback_data: `p:d:${initiativeId}` },
        ]
      : [
          { text: 'Green-light', callback_data: `p:a:${initiativeId}` },
          { text: 'Not now', callback_data: `p:s:${initiativeId}` },
          { text: 'Skip angle', callback_data: `p:d:${initiativeId}` },
        ];
  const validRow = candidateRow.filter(
    (button) => Buffer.byteLength(button.callback_data, 'utf8') <= 64,
  );
  if (validRow.length === 0) return switchButtons;
  return switchButtons === undefined ? [validRow] : [validRow, ...switchButtons];
}

@Injectable()
export class TelegramMessagingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TelegramAccountsService) private readonly accounts: TelegramAccountsService,
    @Inject(TelegramBotsService) private readonly bots: TelegramBotsService,
    @Inject(ChatSendService) private readonly chat: ChatSendService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TurnControlService) private readonly controls: TurnControlService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(VoiceService) private readonly voice: VoiceService,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(ProactiveService) private readonly proactive?: ProactiveService,
  ) {}

  /** Each person's bot speaks with its own token, opened only for the send. */
  private client(connection: TelegramConnection): TelegramApi {
    return this.bots.clientForConnection(connection);
  }

  /** `remember` persists prepared media on the job before admission can fail. */
  async handle(
    job: TelegramJob,
    remember?: (incoming: TelegramIncoming) => Promise<void>,
  ): Promise<void> {
    if (job.telegramBotId === TELEGRAM_MANAGER) {
      await this.managerUpdate(job);
      return;
    }
    const sender = privateSender(job.update);
    if (!sender) return;
    // Binding at receipt prevents old jobs from acquiring a new connection's authority.
    const connection =
      job.connectionId === null
        ? null
        : await this.accounts.resolve(
            job.telegramBotId,
            sender.telegramUserId,
            sender.chatId,
            job.connectionId,
          );
    if (!connection) {
      if (job.connectionId === null) await this.pairing(job, sender);
      return;
    }
    const callback = job.update.callback_query;
    if (callback) {
      const api = this.client(connection);
      // Telegram refuses an answer to a tap that waited too long. The tap has
      // been applied by then, so the refusal must not fail the job: a retry
      // would apply it again and still have nobody to answer.
      const answer = (text: string) => this.send(() => api.answer(callback.id, text));
      // Outside the `try`: a server error here must retry the job, as it does
      // for a typed message, and the message id keeps a retry from sending twice.
      const tap = parseQuestionTap(callback.data ?? '');
      if (tap !== null) {
        const id = chatMessageId(connection, job);
        const redraw = async (buttons: TelegramButton[][]) => {
          const shown = callback.message?.message_id;
          if (shown !== undefined)
            await api
              .editMessageReplyMarkup?.(connection.chatId, shown, buttons)
              .catch(() => undefined);
        };
        await answer(await this.answerQuestion(connection, id, tap, redraw));
        return;
      }
      try {
        if (callback.data?.startsWith('b:')) {
          const selected = await this.select(connection, callback.data.slice(2));
          await answer(selected ? 'Crew member selected' : 'That crew member is unavailable');
        } else if (/^[ar]:/.test(callback.data ?? '')) {
          const accepted = await this.answerApproval(connection, callback.data ?? '');
          await answer(
            accepted
              ? 'Decision recorded'
              : 'This approval changed or was already answered. Use /approvals.',
          );
        } else {
          const proactiveMatch = /^p:([asd]):([A-Za-z0-9_-]+)$/.exec(callback.data ?? '');
          if (proactiveMatch !== null) {
            const action = PROACTIVE_ACTION_BY_CODE[proactiveMatch[1] ?? ''];
            const initiativeId = proactiveMatch[2] ?? '';
            if (action === undefined || this.proactive === undefined) {
              await answer('Proactive controls are unavailable.');
            } else {
              const result = await this.proactive.respond(connection.userId, initiativeId, {
                action,
              });
              const replyText = result.idempotent
                ? 'Already handled'
                : action === 'accept'
                  ? 'Green-lit'
                  : action === 'skip'
                    ? 'Skipped'
                    : 'Angle muted';
              await answer(replyText);
              const callbackMsgId = callback.message?.message_id;
              if (callbackMsgId !== undefined && api.editMessageReplyMarkup !== undefined) {
                await api
                  .editMessageReplyMarkup(connection.chatId, callbackMsgId, [])
                  .catch(() => undefined);
              }
            }
          } else {
            await answer('Use /bots or /approvals for current controls.');
          }
        }
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        await answer('This decision could not be applied. Use /approvals for the current state.');
      }
      return;
    }
    const message = job.update.message;
    if (!message) return;
    const command = telegramCommand(message.text);
    if (command === 'start' || command === 'help') {
      await this.help(connection);
      return;
    }
    if (command === 'bots') {
      await this.chooseCrew(connection);
      return;
    }
    if (command === 'unlink') {
      await this.text(
        connection,
        'Telegram is disconnected. You can connect a bot again from Crewaid Settings → Channels.',
      );
      await this.accounts.disconnect(connection.userId, connection.id);
      return;
    }
    // `/emma` selects Emma; `/emma find leads` also sends her the rest.
    let targetBotId = job.targetBotId;
    let body: string | undefined;
    if (command !== undefined && !isControlCommand(command)) {
      const member = (await this.crew(connection)).find((entry) => entry.command === command);
      if (!member) {
        await this.help(connection);
        return;
      }
      body = commandArguments(message.text);
      if (!body) {
        await this.select(connection, member.botId);
        return;
      }
      targetBotId ??= member.botId;
      if (connection.selectedBotId !== targetBotId)
        await this.select(connection, targetBotId, false);
    }
    const bot = await this.selected(
      targetBotId === undefined ? connection : { ...connection, selectedBotId: targetBotId },
    );
    if (!bot?.conversation) {
      await this.text(connection, 'Choose a crew member first with /bots.');
      return;
    }
    if (command === 'status') {
      await this.text(connection, `${bot.name}: ${bot.status.toLowerCase().replaceAll('_', ' ')}.`);
      return;
    }
    if (command === 'stop') {
      this.controls.cancelTurn(connection.userId, bot.id);
      await this.text(connection, `Stop requested for ${bot.name}.`);
      return;
    }
    if (command === 'approvals') {
      const shown = await this.approvals(connection, true);
      if (shown.has(bot.id)) return;
      // Another bot's prompt does not answer for this one: a row with nothing
      // to resume still blocks its chat, so say why Telegram shows nothing.
      if (await this.chat.awaitingApproval(connection.userId, bot.id, bot.conversation.id))
        await this.text(
          connection,
          `${bot.name} is waiting for a decision Telegram can’t show. Open Crewaid to answer it.`,
        );
      else if (shown.size === 0)
        await this.text(connection, `${bot.name} has no pending chat approvals.`);
      return;
    }
    // `/new` starts a topic, as the app's does; `/new plan the launch` also
    // opens it with that message.
    const id = chatMessageId(connection, job);
    if (command === 'new') {
      body = commandArguments(message.text);
      if (!body) {
        await this.messages.startTopic(connection.userId, bot.id, `${id}_new`);
        await this.text(
          connection,
          `New topic with ${bot.name}. Earlier messages stay in Crewaid but are no longer sent to ${bot.name}.`,
        );
        return;
      }
    }

    const existing = await this.prisma.message.findFirst({
      where: {
        id,
        conversation: { bot: { userId: connection.userId } },
      },
      select: { id: true },
    });
    if (existing) return;
    try {
      // Asked before any download or transcription: a refused message would
      // otherwise be paid for again when it is sent a second time.
      if (
        job.incoming === undefined &&
        (await this.chat.awaitingApproval(connection.userId, bot.id, bot.conversation.id))
      ) {
        await this.text(connection, AWAITING_DECISION);
        return;
      }
      const incoming = job.incoming ?? (await this.incoming(connection, message, body));
      if (!incoming) {
        await this.text(connection, 'Send text, a photo, a supported document or a voice note.');
        return;
      }
      if (job.incoming === undefined && incoming.attachmentIds.length > 0)
        await remember?.(incoming);
      if (!(await this.accounts.owned(connection.userId, connection.id))) return;
      // After the duplicate check, so a retried job opens no second topic.
      if (command === 'new') await this.messages.startTopic(connection.userId, bot.id, `${id}_new`);
      const outcome = await this.admit(connection, bot.id, bot.conversation.id, id, incoming);
      if (outcome === 'deferred')
        await this.text(
          connection,
          `${bot.name} is working. Your message is queued for the next reply.`,
        );
      else if (outcome === 'steered')
        await this.text(
          connection,
          `${bot.name} is working — your note will be picked up on the next step.`,
        );
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        await this.text(
          connection,
          error.getStatus() === 409
            ? conflictCopy(error, bot.name)
            : 'The message could not be accepted. Check the file type, voice setup and account allowance in Crewaid.',
        );
        return;
      }
      if (error instanceof TelegramApiError && error.status === 413) {
        await this.text(
          connection,
          'That file is too large. Send files up to 20 MiB and voice notes up to 10 MiB.',
        );
        return;
      }
      throw error;
    }
  }

  /** Hands one message of the person to a bot, the way the app's own composer does. */
  private async admit(
    connection: TelegramConnection,
    botId: string,
    conversationId: string,
    id: string,
    incoming: TelegramIncoming,
  ) {
    const parsed = await this.chat.parse({
      threadId: conversationId,
      runId: `run_${id}`,
      messages: [{ id, role: 'user', content: incoming.text }],
      tools: [],
      context: [],
      state: {},
      forwardedProps: { attachmentIds: incoming.attachmentIds },
    });
    const admitted = await this.chat.admit(connection.userId, botId, parsed);
    if (admitted.kind === 'started') trackWorkerTask(connection.id, this.sendTyping(connection));
    return admitted.kind;
  }

  /**
   * A tap on a question's button; returns what Telegram tells the person. The
   * answer goes to the bot that asked, whoever is selected now.
   */
  private async answerQuestion(
    connection: TelegramConnection,
    id: string,
    tap: QuestionTap,
    redraw: (buttons: TelegramButton[][]) => Promise<void>,
  ): Promise<string> {
    const { userId } = connection;
    const asked = await this.prisma.message.findFirst({
      where: { sequence: tap.sequence, author: 'BOT', conversation: { bot: { userId } } },
      select: {
        id: true,
        parts: true,
        runId: true,
        run: { select: { status: true } },
        conversation: { select: { id: true, bot: { select: { id: true, name: true } } } },
      },
    });
    if (asked === null) return QUESTION_CLOSED;
    const { id: conversationId, bot } = asked.conversation;
    const switchButtons = switchTo(connection, bot) ?? [];
    // Looked for before the question's state, because the stored answer is what
    // closed it: a retried tap was accepted, not late.
    const stored = await this.prisma.message.findFirst({
      where: { id, conversation: { bot: { userId } } },
      select: { id: true },
    });
    if (stored !== null) {
      await redraw(switchButtons);
      return 'Sent';
    }
    // Check the same shown-question rule used when delivering buttons, so a
    // declined approval or failed/aborted question cannot still be answered.
    const { questions } = await this.cardsForMessage(userId, conversationId, asked);
    if (
      questions.length === 0 ||
      !(await isQuestionOpen(this.prisma, { userId, conversationId, sequence: tap.sequence }))
    ) {
      await redraw(switchButtons);
      return QUESTION_CLOSED;
    }
    if (tap.kind === 'toggle') {
      const buttons = toggledButtons(tap.sequence, questions, tap.mask);
      if (buttons === undefined) return QUESTION_CLOSED;
      await redraw([...buttons, ...switchButtons]);
      return '';
    }
    const text = tapText(tap, questions);
    if (text === null) return QUESTION_CLOSED;
    // A message sent now would decline the approval.
    if (await this.chat.awaitingApproval(userId, bot.id, conversationId)) return APPROVAL_FIRST;
    if (!(await this.accounts.owned(userId, connection.id))) return QUESTION_CLOSED;
    let outcome: Awaited<ReturnType<TelegramMessagingService['admit']>>;
    try {
      outcome = await this.admit(connection, bot.id, conversationId, id, {
        text,
        attachmentIds: [],
      });
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
      return error.getStatus() === 409
        ? conflictCopy(error, bot.name)
        : 'The answer could not be accepted. Open Crewaid to answer.';
    }
    await redraw(switchButtons);
    return outcome === 'deferred' || outcome === 'steered' ? 'Queued' : 'Sent';
  }

  /**
   * The bot a chat message goes to, decided once so a retry can't switch it:
   * the selected crew member (also for either form of `/new`), or the one a
   * `/name` command with text names. Undefined when the update is a control
   * command, not a chat message.
   */
  async targetFor(
    connection: TelegramConnection,
    text: string | undefined,
  ): Promise<string | null | undefined> {
    const command = telegramCommand(text);
    if (command === undefined) return connection.selectedBotId;
    if (command === 'new') return connection.selectedBotId;
    if (isControlCommand(command) || !commandArguments(text)) return undefined;
    return (await this.crew(connection)).find((entry) => entry.command === command)?.botId;
  }

  /** After the account's Confirm: the menu, a hello, and who to talk to. */
  async welcome(connection: TelegramConnection): Promise<void> {
    await this.text(connection, 'Connected to Crewaid. Type / to see your crew, or choose below.');
    await this.chooseCrew(connection);
  }

  /**
   * A message to a bot that isn't linked yet. Only the pairing code does
   * anything, and even the right one only asks for the Confirm in Crewaid.
   */
  private async pairing(
    job: TelegramJob,
    sender: NonNullable<ReturnType<typeof privateSender>>,
  ): Promise<void> {
    const pending = await this.bots.pending(job.telegramBotId);
    if (!pending) return;
    if (pending.managed && pending.ownerTelegramUserId !== sender.telegramUserId) return;
    const api = this.bots.clientForPending(pending);
    const reply = (text: string) => this.send(() => api.text(sender.chatId, text));
    const callback = job.update.callback_query;
    if (callback) {
      await this.send(() => api.answer(callback.id, 'Finish connecting in Crewaid first.'));
      return;
    }
    if (!job.codeHash) {
      await reply(pending.claimedAt ? CONFIRM_IN_APP : SEND_CODE);
      return;
    }
    const claim = await this.accounts.claim(
      job.telegramBotId,
      {
        telegramUserId: sender.telegramUserId,
        chatId: sender.chatId,
        displayName: [sender.from.first_name, sender.from.last_name].filter(Boolean).join(' '),
      },
      job.codeHash,
    );
    if (claim.outcome === 'claimed') {
      if (claim.displaced) await this.bots.retire(this.bots.pendingTarget(claim.displaced));
      await reply(CONFIRM_IN_APP);
    } else if (claim.outcome === 'awaiting') await reply(CONFIRM_IN_APP);
    else if (claim.outcome === 'wrong') await reply(WRONG_CODE);
    else if (claim.outcome === 'locked') {
      await reply(LOCKED_OUT);
      await this.bots.removePending(pending);
    }
  }

  private async managerUpdate(job: TelegramJob): Promise<void> {
    if (job.update.managed_bot) {
      await this.bots.onManagedBot(job.update.managed_bot);
      return;
    }
    const sender = privateSender(job.update);
    const manager = this.bots.manager();
    if (sender && manager && job.update.message)
      await this.send(() => manager.text(sender.chatId, FROM_MANAGER));
  }

  private async text(connection: TelegramConnection, text: string): Promise<void> {
    if (await this.accounts.owned(connection.userId, connection.id))
      await this.send(() => this.client(connection).text(connection.chatId, text));
  }

  /**
   * False when Telegram refused this exact request. Resending it fails the same
   * way, so a caller records it as handled; rethrowing would retry it on every
   * scan and hold back everything queued after it.
   */
  private async send(request: () => Promise<void>): Promise<boolean> {
    try {
      await request();
      return true;
    } catch (error) {
      if (!refused(error)) throw error;
      this.logger.warn('telegram.send.refused', { status: error.status });
      return false;
    }
  }

  private selected(connection: TelegramConnection) {
    return this.prisma.bot.findFirst({
      where: { id: connection.selectedBotId ?? '', userId: connection.userId },
      select: { id: true, name: true, status: true, conversation: { select: { id: true } } },
    });
  }

  private async crew(connection: TelegramConnection): Promise<CrewCommand[]> {
    return crewCommands(
      await this.prisma.bot.findMany({
        where: { userId: connection.userId },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, role: true },
      }),
    );
  }

  /** Telegram's `/` menu lists the crew; it is rewritten only when the crew changed. */
  private async syncCommands(
    connection: TelegramConnection,
    crew: readonly CrewCommand[],
  ): Promise<void> {
    const menu = telegramMenu(crew);
    const digest = telegramDigest(JSON.stringify(menu));
    if (digest === connection.commandsDigest) return;
    if (!(await this.accounts.owned(connection.userId, connection.id))) return;
    if (!(await this.send(() => this.client(connection).setCommands(menu)))) return;
    await this.prisma.telegramConnection.updateMany({
      where: { id: connection.id, userId: connection.userId },
      data: { commandsDigest: digest },
    });
  }

  private async help(connection: TelegramConnection): Promise<void> {
    const crew = await this.crew(connection);
    await this.syncCommands(connection, crew);
    const members =
      crew.length === 0
        ? 'Create a crew member in Crewaid first.'
        : crew.map((entry) => `/${entry.command} — ${entry.name}`).join('\n');
    await this.text(
      connection,
      `Type / to pick who to talk to, then send text, a photo, a file or a voice note.\n\n${members}\n\n${CONTROLS}`,
    );
  }

  private async chooseCrew(connection: TelegramConnection): Promise<void> {
    const crew = await this.crew(connection);
    if (!(await this.accounts.owned(connection.userId, connection.id))) return;
    await this.syncCommands(connection, crew);
    if (crew.length === 0) {
      await this.text(connection, 'Create a crew member in Crewaid first, then use /bots.');
      return;
    }
    const api = this.client(connection);
    for (let offset = 0; offset < crew.length; offset += 30)
      await api.text(
        connection.chatId,
        'Who would you like to talk to?',
        crew
          .slice(offset, offset + 30)
          .map((entry) => [{ text: entry.name.slice(0, 60), callback_data: `b:${entry.botId}` }]),
      );
  }

  /** Best-effort typing indicator so Telegram shows live progress while a bot works (D-250). */
  async notifyTyping(userId: string, connectionId: string): Promise<void> {
    const connection = await this.accounts.owned(userId, connectionId);
    if (!connection) return;
    await this.sendTyping(connection);
  }

  private async sendTyping(connection: TelegramConnection): Promise<void> {
    const api = this.client(connection);
    if (typeof api.chatAction !== 'function') return;
    try {
      await api.chatAction(connection.chatId, 'typing');
    } catch {
      // Typing indicators are ephemeral UX hints; never fail or disconnect on transient errors.
    }
  }

  private async select(
    connection: TelegramConnection,
    botId: string,
    announce = true,
  ): Promise<boolean> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId: connection.userId },
      select: { id: true, name: true, conversation: { select: { id: true } } },
    });
    if (!bot?.conversation) return false;
    if (connection.selectedBotId === botId) {
      if (announce) await this.text(connection, `You’re already talking to ${bot.name}.`);
      return true;
    }
    const now = new Date();
    // D-250: preserve existing per-bot cursors across `/bots` switches so
    // switching away and back never wipes unread messages, runs, or approvals.
    let cursors = parseBotCursors(connection);
    let targetCursor = cursors[botId];
    if (targetCursor === undefined) {
      const [lastMessage, lastRun] = await Promise.all([
        this.prisma.message.findFirst({
          where: {
            conversationId: bot.conversation.id,
            conversation: { bot: { userId: connection.userId } },
          },
          orderBy: { sequence: 'desc' },
          select: { sequence: true },
        }),
        this.prisma.agentTurn.findFirst({
          where: { botId, bot: { userId: connection.userId } },
          orderBy: { sequence: 'desc' },
          select: { sequence: true, status: true },
        }),
      ]);
      targetCursor = {
        lastMessageSequence: lastMessage?.sequence ?? 0,
        lastRunSequence: lastRun ? lastRun.sequence - (lastRun.status === 'running' ? 1 : 0) : 0,
        notifiedInterruptIds: [],
        selectedAt: now.toISOString(),
      };
      cursors = { ...cursors, [botId]: targetCursor };
    }
    const updated = await this.prisma.telegramConnection.updateMany({
      where: { id: connection.id, userId: connection.userId },
      data: {
        selectedBotId: botId,
        selectedAt: targetCursor.selectedAt ? new Date(targetCursor.selectedAt) : now,
        lastMessageSequence: targetCursor.lastMessageSequence,
        lastRunSequence: targetCursor.lastRunSequence,
        notifiedInterruptIds: [...targetCursor.notifiedInterruptIds],
        botCursors: cursorsToJson(cursors),
      },
    });
    if (updated.count !== 1) return false;
    if (announce)
      await this.text(
        connection,
        `You’re talking to ${bot.name}. Send a message, photo, file or voice note. Type / to switch.`,
      );
    return true;
  }

  private async incoming(connection: TelegramConnection, message: TelegramMessage, body?: string) {
    let text = body ?? message.text ?? message.caption ?? '';
    const attachmentIds: string[] = [];
    const file = message.voice ?? message.document ?? message.photo?.at(-1);
    if (file) {
      const maxBytes = message.voice ? VOICE_MAX_BYTES : 20 * 1024 * 1024;
      if ((file.file_size ?? 0) > maxBytes) throw new TelegramApiError(413);
      const buffer = await this.client(connection).download(file.file_id, maxBytes);
      if (message.voice) {
        const note = await this.voice.storeNote(connection.userId, {
          buffer,
          originalname: 'telegram-voice.ogg',
          mimetype: file.mime_type ?? 'audio/ogg',
        });
        attachmentIds.push(note.attachment.id);
        text = [text, note.transcript].filter(Boolean).join('\n\n');
      } else {
        const stored = await this.attachments.store(
          { userId: connection.userId },
          {
            buffer,
            size: buffer.length,
            originalname:
              file.file_name ?? (message.photo ? 'telegram-photo.jpg' : 'telegram-file'),
            mimetype: file.mime_type ?? (message.photo ? 'image/jpeg' : 'application/octet-stream'),
          },
        );
        attachmentIds.push(stored.id);
      }
    }
    return text.trim() || attachmentIds.length > 0 ? { text, attachmentIds } : null;
  }

  private pending(userId: string, botId: string) {
    return this.prisma.runInterrupt.findMany({
      where: {
        userId,
        status: 'pending',
        nativeStatus: 'pending',
        nativeInterruptId: { not: null },
        run: { botId, bot: { userId }, status: 'interrupted' },
      },
      orderBy: { sequence: 'asc' },
      select: {
        id: true,
        runId: true,
        conversationId: true,
        nativeInterruptId: true,
        payload: true,
      },
    });
  }

  private async answerApproval(connection: TelegramConnection, data: string): Promise<boolean> {
    const [action, id, digest] = data.split(':');
    if (!id || !digest) return false;
    const row = await this.prisma.runInterrupt.findFirst({
      where: {
        id,
        userId: connection.userId,
        status: 'pending',
        run: { bot: { userId: connection.userId } },
      },
      select: { run: { select: { botId: true } } },
    });
    if (!row) return false;
    const prompt = approvalPrompt(await this.pending(connection.userId, row.run.botId));
    if (!prompt || digest !== prompt.digest || (action === 'a' && !prompt.complete)) return false;
    if (!(await this.accounts.owned(connection.userId, connection.id))) return false;
    await this.chat.admit(
      connection.userId,
      row.run.botId,
      await this.chat.parse({
        threadId: prompt.first.conversationId,
        runId: `tga_${telegramDigest(data).slice(0, 40)}`,
        parentRunId: prompt.first.runId,
        messages: [],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
        resume: prompt.rows.map((interrupt) => ({
          interruptId: interrupt.nativeInterruptId,
          status: 'resolved',
          payload: { approved: action === 'a' },
        })),
      }),
    );
    return true;
  }

  /** Every bot's pending batch; returns the bots that have one. */
  async approvals(connection: TelegramConnection, force = false): Promise<ReadonlySet<string>> {
    const shown = new Set<string>();
    let cursors = parseBotCursors(connection);
    for (const bot of await this.botsForDelivery(connection)) {
      const outcome = await this.deliverBotApprovals(connection, bot, cursors, force);
      cursors = outcome.cursors;
      if (outcome.hasPending) shown.add(bot.id);
    }
    return shown;
  }

  private async deliverBotApprovals(
    connection: TelegramConnection,
    bot: { readonly id: string; readonly name: string },
    cursors: BotCursorMap,
    force: boolean,
  ): Promise<{ readonly cursors: BotCursorMap; readonly hasPending: boolean }> {
    const fallbackSince = connection.botCursorsSince;
    const cursor = cursorOrDefault(cursors, bot.id, fallbackSince);
    const prompt = approvalPrompt(await this.pending(connection.userId, bot.id));
    const ids = prompt?.rows.map((row) => row.id) ?? [];
    if (prompt && (force || ids.some((id) => !cursor.notifiedInterruptIds.includes(id)))) {
      if (!(await this.accounts.owned(connection.userId, connection.id))) {
        return { cursors, hasPending: false };
      }
      const actionButtons: TelegramButton[] = [
        ...(prompt.complete
          ? [
              {
                text: ids.length === 1 ? 'Approve' : 'Approve all',
                callback_data: `a:${prompt.first.id}:${prompt.digest}`,
              },
            ]
          : []),
        {
          text: ids.length === 1 ? 'Reject' : 'Reject all',
          callback_data: `r:${prompt.first.id}:${prompt.digest}`,
        },
      ];
      const rows: TelegramButton[][] = [actionButtons, ...(switchTo(connection, bot) ?? [])];
      await this.send(() =>
        this.client(connection).text(connection.chatId, `[${bot.name}]\n\n${prompt.text}`, rows),
      );
    }
    // Every delivery scan lands here; an unchanged batch is not a write.
    const notified = cursor.notifiedInterruptIds;
    if (ids.length !== notified.length || ids.some((id) => !notified.includes(id))) {
      const nextCursors = updateBotCursor(cursors, bot.id, fallbackSince, {
        notifiedInterruptIds: ids,
      });
      await this.prisma.telegramConnection.updateMany({
        where: { id: connection.id, userId: connection.userId },
        data: {
          botCursors: cursorsToJson(nextCursors),
          ...(connection.selectedBotId === bot.id ? { notifiedInterruptIds: ids } : {}),
        },
      });
      return { cursors: nextCursors, hasPending: prompt !== null };
    }
    return { cursors, hasPending: prompt !== null };
  }

  /**
   * The user's bots with a chat, the selected one first. `onlyBotId` narrows it
   * to the bot an event was about: the other bots have nothing new from it.
   */
  private async botsForDelivery(
    connection: TelegramConnection,
    onlyBotId?: string,
  ): Promise<
    Array<{ id: string; name: string; kind: 'MAIN' | 'STANDARD'; conversation: { id: string } }>
  > {
    const rows = await this.prisma.bot.findMany({
      where: {
        userId: connection.userId,
        ...(onlyBotId === undefined ? {} : { id: onlyBotId }),
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, name: true, kind: true, conversation: { select: { id: true } } },
    });
    const bots = rows.flatMap((row) =>
      row.conversation === null
        ? []
        : [
            {
              id: row.id,
              name: row.name,
              kind: (row as { kind?: 'MAIN' | 'STANDARD' }).kind ?? 'STANDARD',
              conversation: row.conversation,
            },
          ],
    );
    const selected = bots.findIndex((bot) => bot.id === connection.selectedBotId);
    if (selected > 0) bots.unshift(...bots.splice(selected, 1));
    return bots;
  }

  /**
   * Persistent per-bot sequence cursors (D-250) make closed-desktop, multi-bot,
   * and restart delivery equivalent without wiping unread messages on `/bots`
   * switch. A push for one bot's event passes `onlyBotId`; the scan passes none.
   */
  async deliver(userId: string, connectionId: string, onlyBotId?: string): Promise<void> {
    const connection = await this.accounts.owned(userId, connectionId);
    if (!connection) return;
    const bots = await this.botsForDelivery(connection, onlyBotId);
    if (bots.length === 0) return;
    const api = this.client(connection);
    const fallbackSince = connection.botCursorsSince;
    let cursors = parseBotCursors(connection);

    for (const bot of bots) {
      // D-259: decide runs closed by paths that do not decide before scanning,
      // so recovered/aborted step rows are never blasted to Telegram.
      if (typeof this.prisma.$queryRaw === 'function') {
        await decideStaleRuns(this.prisma, {
          userId,
          botId: bot.id,
          threadId: bot.conversation.id,
        });
      }
      const cursor = cursorOrDefault(cursors, bot.id, fallbackSince);
      // A bot this chat has never delivered from starts at the cursor's time,
      // not at sequence 0, which would send its whole history.
      const since = deliverySince(cursor, fallbackSince);
      const isSelected = connection.selectedBotId === bot.id;
      const switchButtons = switchTo(connection, bot);

      // D-259: step text is passed, not sent, so a long run's reply can sit many
      // batches behind its steps. Keep reading while a batch sent nothing.
      let after = cursor.lastMessageSequence;
      const persistMessageCursor = async (sequence: number) => {
        cursors = updateBotCursor(cursors, bot.id, fallbackSince, {
          lastMessageSequence: sequence,
        });
        await this.prisma.telegramConnection.updateMany({
          where: { id: connection.id, userId },
          data: {
            botCursors: cursorsToJson(cursors),
            ...(isSelected ? { lastMessageSequence: sequence } : {}),
          },
        });
      };
      for (let batch = 0; batch < STEP_SKIP_BATCHES; batch++) {
        const messages = await this.prisma.message.findMany({
          where: {
            conversationId: bot.conversation.id,
            sequence: { gt: after },
            ...(after === 0 ? { createdAt: { gte: since } } : {}),
            author: 'BOT',
            fromBotId: bot.id,
            conversation: { bot: { userId } },
          },
          orderBy: { sequence: 'asc' },
          take: 20,
          select: {
            id: true,
            content: true,
            parts: true,
            runId: true,
            sequence: true,
            initiativeId: true,
            run: {
              select: {
                status: true,
                displayRule: true,
                displayStatus: true,
                replyMessageId: true,
                askMessageIds: true,
                outputMessageIds: true,
              },
            },
          },
        });
        const batchInitiativeIds =
          bot.kind === 'MAIN'
            ? [...new Set(messages.flatMap((m) => (m.initiativeId ? [m.initiativeId] : [])))]
            : [];
        const openInitiatives =
          batchInitiativeIds.length === 0
            ? new Map<string, InitiativeKind>()
            : new Map(
                (
                  await this.prisma.initiative.findMany({
                    where: { userId, id: { in: batchInitiativeIds }, status: 'PROPOSED' },
                    select: { id: true, kind: true },
                  })
                ).map((entry) => [entry.id, entry.kind]),
              );
        let sent = false;
        let live = false;
        let pendingSkipSequence: number | undefined;
        for (const message of messages) {
          const openingNow =
            message.run?.status === 'running' &&
            isOpeningMessageId(message.id) &&
            message.content !== '';
          if (message.run?.status === 'running' && !openingNow) {
            live = true;
            break;
          }
          const shown = openingNow ? 'whole' : telegramShows(message);
          const cards =
            shown === 'none'
              ? NO_CARDS
              : await this.cardsForMessage(userId, bot.conversation.id, message);
          const body = [shown === 'whole' ? message.content.trim() : '', ...cards.texts]
            .filter(Boolean)
            .join('\n\n');
          if (body) {
            if (!(await this.accounts.owned(userId, connection.id))) return;
            sent = true;
            const replyButtons = buildProactiveReplyButtons(
              message.initiativeId,
              openInitiatives,
              switchButtons,
            );
            const choices = questionButtons(message.sequence, cards.questions);
            const buttons =
              choices === undefined ? replyButtons : [...choices, ...(replyButtons ?? [])];
            if (
              !(await this.send(() =>
                api.text(connection.chatId, `[${bot.name}]\n\n${body}`, buttons),
              ))
            ) {
              await this.text(
                connection,
                `A reply from ${bot.name} couldn’t be sent to Telegram. Open Crewaid to read it.`,
              );
            }
            after = message.sequence;
            pendingSkipSequence = undefined;
            await persistMessageCursor(message.sequence);
          } else {
            after = message.sequence;
            pendingSkipSequence = message.sequence;
          }
        }
        if (pendingSkipSequence !== undefined) {
          if (!(await this.accounts.owned(userId, connection.id))) return;
          await persistMessageCursor(pendingSkipSequence);
        }
        if (live || sent || messages.length < 20) break;
      }

      // Spoken replies and generated files can attach after text has been delivered.
      // Their receipts must not share the message sequence cursor.
      const files = await this.prisma.attachment.findMany({
        where: {
          ownerId: userId,
          createdAt: { gte: since },
          message: {
            conversationId: bot.conversation.id,
            conversation: { bot: { userId } },
            author: { in: ['BOT', 'TOOL'] },
            fromBotId: bot.id,
            OR: [{ runId: null }, { run: { status: { not: 'running' } } }],
          },
          telegramDeliveries: { none: { connectionId: connection.id } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 20,
        select: { id: true, kind: true },
      });
      for (const file of files) {
        if (!(await this.accounts.owned(userId, connection.id))) return;
        let opened: Awaited<ReturnType<AttachmentsService['openForDownload']>> | undefined;
        try {
          opened = await this.attachments.openForDownload(userId, file.id);
        } catch (error) {
          if (!(error instanceof HttpException) || ![404, 410].includes(error.getStatus()))
            throw error;
          await this.text(connection, 'An attached file is no longer available in Crewaid.');
        }
        if (opened) {
          const chunks: Buffer[] = [];
          let size = 0;
          try {
            for await (const chunk of opened.stream) {
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
              size += bytes.length;
              if (size > AttachmentsService.MAX_BYTES) break;
              chunks.push(bytes);
            }
          } finally {
            opened.stream.destroy();
          }
          const { filename, mimeType } = opened.attachment;
          const bytes = Buffer.concat(chunks);
          const isVoiceNote = file.kind === 'VOICE_NOTE' && typeof api.voice === 'function';
          const sent =
            size <= AttachmentsService.MAX_BYTES &&
            (await this.send(() =>
              isVoiceNote
                ? api.voice!(connection.chatId, bytes, filename, mimeType)
                : api.document(connection.chatId, bytes, filename, mimeType),
            ));
          if (!sent)
            await this.text(
              connection,
              `${filename} couldn’t be sent to Telegram. Open Crewaid to download it.`,
            );
        }
        // A disconnect deletes the connection and its receipts. Never recreate a
        // receipt for work that was revoked while the provider request was in flight.
        if (!(await this.accounts.owned(userId, connection.id))) return;
        await this.prisma.telegramAttachmentDelivery.upsert({
          where: {
            connectionId_attachmentId: { connectionId: connection.id, attachmentId: file.id },
          },
          create: {
            connection: { connect: { id: connection.id, userId } },
            attachment: { connect: { id: file.id, ownerId: userId } },
          },
          update: {},
        });
      }

      const approvalOutcome = await this.deliverBotApprovals(connection, bot, cursors, false);
      cursors = approvalOutcome.cursors;

      const latestCursor = cursorOrDefault(cursors, bot.id, fallbackSince);
      const runs = await this.prisma.agentTurn.findMany({
        where: {
          botId: bot.id,
          bot: { userId },
          sequence: { gt: latestCursor.lastRunSequence },
          ...(latestCursor.lastRunSequence === 0 ? { startedAt: { gte: since } } : {}),
          // A delegation reports to its coordinator, not to the specialist's chat.
          delegatedByRunId: null,
        },
        orderBy: { sequence: 'asc' },
        take: 20,
        select: {
          sequence: true,
          status: true,
          askedMessageId: true,
          resumes: { select: { askedMessageId: true } },
          messages: {
            where: { author: 'BOT', content: { not: '' } },
            take: 1,
            select: { id: true },
          },
        },
      });
      for (const run of runs) {
        if (run.status === 'running') break;
        // A run that ended on a question was not silent. When an approval paused
        // it, the question belongs to the paused run and this one only showed it.
        const asked = (run.askedMessageId ?? run.resumes?.askedMessageId ?? null) !== null;
        if (run.status === 'completed' && run.messages.length === 0 && !asked)
          await this.send(() =>
            api.text(connection.chatId, `[${bot.name}] finished.`, switchButtons),
          );
        if (run.status === 'failed' || run.status === 'aborted')
          await this.send(() =>
            api.text(
              connection.chatId,
              `[${bot.name}] ${run.status === 'failed' ? 'work could not finish. Open Crewaid for details.' : 'work stopped.'}`,
              switchButtons,
            ),
          );
        cursors = updateBotCursor(cursors, bot.id, fallbackSince, {
          lastRunSequence: run.sequence,
        });
        await this.prisma.telegramConnection.updateMany({
          where: { id: connection.id, userId },
          data: {
            botCursors: cursorsToJson(cursors),
            ...(isSelected ? { lastRunSequence: run.sequence } : {}),
          },
        });
      }
    }
  }

  /**
   * The cards of a delivered BOT message as plain text, and the questions they
   * ask. A visual or a question must have a successful TOOL row in the same
   * run, matched strictly by `toolCallId`: the arguments alone would also be
   * present for a call that was cancelled before it ran or that failed, which
   * Desktop shows as an error and Telegram must not show as a card. Matching by
   * id also stops arbitrary tool stdout spoofing one.
   *
   * A question beside an approval is the exception: the run paused before
   * running it, so it has no result until the approval is settled. It is shown
   * while the run is paused, as in the app.
   */
  private async cardsForMessage(
    userId: string,
    conversationId: string,
    message: {
      readonly id: string;
      readonly parts: unknown;
      readonly runId: string | null;
      readonly run: { readonly status: string } | null;
    },
  ): Promise<MessageCards> {
    const parsedBody = TranscriptBodySchema.safeParse(message.parts);
    if (!parsedBody.success || parsedBody.data.role !== 'assistant') return NO_CARDS;
    const asked = questionsIn(message.parts);
    const cards: Array<{ readonly id: string; readonly text: (output?: string) => string | null }> =
      [];
    for (const call of parsedBody.data.toolCalls ?? []) {
      const { id, function: fn } = call;
      if (fn.name === 'ask_user') {
        const questions = asked.find((entry) => entry.toolCallId === id)?.questions;
        if (questions === undefined) continue;
        const paused = message.run?.status === 'interrupted';
        cards.push({
          id,
          text: (output) => {
            const shown = output === undefined ? paused : !toolResultFailed(fn.name, output);
            return shown ? formatQuestions(questions) : null;
          },
        });
        continue;
      }
      if (fn.name !== 'present_visual') continue;
      let rawArgs: unknown;
      try {
        rawArgs = JSON.parse(fn.arguments) as unknown;
      } catch {
        continue;
      }
      const input = PresentVisualInputSchema.safeParse(rawArgs);
      if (!input.success) continue;
      cards.push({
        id,
        text: (output) => {
          if (output === undefined || toolResultFailed(fn.name, output)) return null;
          const payload = resolveVisualForRender(input.data, output);
          return payload === null ? null : formatVisualSummary(payload).trim();
        },
      });
    }
    if (cards.length === 0 || message.runId === null) return NO_CARDS;

    const outputs = new Map<string, string>();
    const toolRows = await this.prisma.message.findMany({
      where: {
        conversationId,
        runId: message.runId,
        author: 'TOOL',
        conversation: { bot: { userId } },
      },
      select: { parts: true },
    });
    for (const row of toolRows) {
      const body = TranscriptBodySchema.safeParse(row.parts);
      if (body.success && body.data.role === 'tool' && body.data.error === undefined) {
        outputs.set(body.data.toolCallId, body.data.content);
      }
    }

    const texts: string[] = [];
    const shown = new Set<string>();
    for (const card of cards) {
      const text = card.text(outputs.get(card.id));
      if (text === null || text === '') continue;
      texts.push(text);
      shown.add(card.id);
    }
    return {
      texts,
      // All or none: a tap reads every question of the stored message, so
      // buttons for only some of them would answer the wrong one.
      questions: asked.every((entry) => shown.has(entry.toolCallId))
        ? asked.flatMap((entry) => entry.questions)
        : [],
    };
  }
}

interface MessageCards {
  readonly texts: readonly string[];
  readonly questions: readonly Question[];
}

const NO_CARDS: MessageCards = { texts: [], questions: [] };

/** The id a Telegram update's message is stored under, so a retried job finds it. */
function chatMessageId(connection: TelegramConnection, job: TelegramJob): string {
  return `tg_${telegramDigest(`${connection.id}:${job.update.update_id}`).slice(0, 40)}`;
}

/** The button that selects a bot the chat is not with now. */
function switchTo(
  connection: TelegramConnection,
  bot: { readonly id: string; readonly name: string },
): TelegramButton[][] | undefined {
  if (connection.selectedBotId === bot.id) return undefined;
  return [[{ text: `Reply to ${bot.name}`.slice(0, 60), callback_data: `b:${bot.id}` }]];
}

/**
 * D-259: steps skipped in a row before delivery stops for this pass. A run
 * cut by its ceiling can leave hundreds of step rows between two replies; 50
 * batches of 20 covers one such run, and the next pass carries on from the
 * cursor.
 */
const STEP_SKIP_BATCHES = 50;

/**
 * D-259: what of a bot row Telegram sends — the reply, an ask, or a row no
 * run wrote, whole; an output card's summary without the step text beside
 * it; nothing of a step. A run with no stored decision is sent whole, as
 * before D-259, so a run closed by a path that does not decide is never lost.
 */
export function telegramShows(message: {
  readonly id: string;
  readonly runId: string | null;
  readonly run: {
    readonly status: string;
    readonly displayRule: number | null;
    readonly displayStatus?: string | null;
    readonly replyMessageId: string | null;
    readonly askMessageIds: readonly string[];
    readonly outputMessageIds: readonly string[];
  } | null;
}): 'whole' | 'visuals' | 'none' {
  const run = message.run;
  if (message.runId === null || run === null) return 'whole';
  // "On it" is sent while the run works (`deliver`); once it ended, it is stale.
  if (isOpeningMessageId(message.id)) return 'none';
  const fresh = run.displayRule === RUN_DISPLAY_RULE && run.displayStatus === run.status;
  if (!fresh) {
    return run.status === 'failed' || run.status === 'aborted' ? 'none' : 'whole';
  }
  if (message.id === run.replyMessageId || run.askMessageIds.includes(message.id)) return 'whole';
  if (run.outputMessageIds.includes(message.id)) return 'visuals';
  return 'none';
}

/** Distinguishes 409 conflict codes cleanly instead of blaming approvals for every 409 (D-250). */
function conflictCopy(error: HttpException, botName: string): string {
  const response = error.getResponse();
  const code =
    typeof response === 'object' && response !== null && 'code' in response
      ? (response as { code?: unknown }).code
      : undefined;
  if (code === 'THREAD_AWAITING_APPROVAL') return AWAITING_DECISION;
  if (code === 'RUN_BUSY') {
    return `${botName} is busy right now. Try again in a moment.`;
  }
  return `${botName} could not accept that right now. Try again in a moment.`;
}

/** A 4xx other than 403 (blocked, which disconnects) and 429 (later) is refused for good. */
function refused(error: unknown): error is TelegramApiError {
  return (
    error instanceof TelegramApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 403 &&
    error.status !== 429
  );
}

/**
 * The oldest run's pending batch. One answer resumes one run, so later runs
 * are shown once this one is settled. A payload Telegram cannot read is still
 * shown, rejectable but not approvable: hiding it would leave the thread
 * refusing messages with nothing to answer.
 */
function approvalPrompt<
  Row extends { id: string; runId: string; conversationId: string; payload: unknown },
>(pending: Row[]) {
  const first = pending[0];
  if (!first) return null;
  const rows = pending.filter((row) => row.runId === first.runId);
  const parsed = rows.map((row) => PolicyProposalSchema.safeParse(row.payload));
  const readable = parsed.every((row) => row.success);
  const details = parsed
    .map((row) =>
      row.success
        ? `${row.data.toolName}\n${JSON.stringify(row.data.args, null, 2)}`
        : 'An action Telegram can’t display',
    )
    .join('\n\n');
  const complete = readable && details.length <= 3400;
  return {
    first,
    rows,
    complete,
    digest: telegramDigest(JSON.stringify(rows)).slice(0, 12),
    text:
      `Approval requested (${rows.length} action${rows.length === 1 ? '' : 's'})\n\n${details.slice(0, 3400)}` +
      (complete
        ? ''
        : '\n\nDetails can’t be shown in full here. Review and approve in Crewaid, or reject below.'),
  };
}
