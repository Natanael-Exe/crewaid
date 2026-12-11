import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { WORD_DOCUMENT_MIME } from '@crewaid/shared';

import { AttachmentsService } from '../attachments/attachments.service.js';
import type { StagedPrepAttachment } from '../interbot/prep-policy.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { recordFileDeliverable, type DeliverableFiling } from '../work/file-deliverable.js';
import { extractSearchText } from '../work/search-text.js';
import { TurnEventBus } from './turn-event.bus.js';

/**
 * `attach_file`'s side of the attachment contract.
 *
 * `AttachmentsService.store` is shaped for REST multipart upload: it takes
 * what multer produced, and it leaves `messageId` null because D-019 says an
 * upload happens BEFORE the message that claims it exists. A tool is the
 * other way round — the reply it belongs to is already open — so this claims
 * the draft in the same breath. Without that the file would land unclaimed
 * and the reaper would eventually delete a file the bot told the operator it
 * had attached.
 *
 * The mime type is inferred from the extension because a sandbox path carries
 * no `Content-Type`. Unknown extensions are left to `store`'s own allowlist
 * to refuse by name rather than being guessed into something permitted —
 * §7.3 makes the sandbox the untrusted side, and a tool that could rename its
 * way past the allowlist would be the hole.
 */
export const MIME_BY_EXTENSION: ReadonlyMap<string, string> = new Map<string, string>([
  ['.txt', 'text/plain'],
  ['.log', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.csv', 'text/csv'],
  ['.json', 'application/json'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.zip', 'application/zip'],
  ['.docx', WORD_DOCUMENT_MIME],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
]);

/**
 * How old a reservation this service just made may be when it removes it
 * after a failed filing. Generous: the row is milliseconds old, and the
 * bound only exists because `removeUnclaimed` refuses rows past a TTL.
 */
const RESERVATION_CLEANUP_MS = 60 * 60 * 1000;

@Injectable()
export class AgentAttachmentService {
  constructor(
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    // @Global LoggingModule — injectable here without a module import.
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
  ) {}

  async storeFromBot(input: {
    userId: string;
    messageId: string;
    toolCallId?: string | undefined;
    filename: string;
    bytes: Buffer;
    /**
     * Where the file came from and what it is about, which makes it a
     * FILE deliverable. Absent only for a caller that predates Work.
     */
    filing?: DeliverableFiling;
  }): Promise<{
    id: string;
    filename: string;
    sizeBytes: number;
    deliverableId: string | null;
    version: number;
    supersededDeliverableId: string | null;
    reused: boolean;
  }> {
    const extension = extname(input.filename).toLowerCase();
    const mimetype = MIME_BY_EXTENSION.get(extension);
    if (mimetype === undefined) {
      throw new Error(
        `${input.filename} has no attachable type (${extension === '' ? 'no extension' : extension})`,
      );
    }

    const stored = await this.attachments.store(
      { userId: input.userId },
      {
        originalname: input.filename,
        mimetype,
        size: input.bytes.length,
        buffer: input.bytes,
      },
    );

    // WORK §8: the claim and the deliverable commit together or
    // not at all. A file a bot attached is therefore never missing from the
    // Deliverables index; and a filing that is refused (a foreign task, a
    // task and goal that disagree) leaves no chip on the reply either — the
    // tool reports the failure and the sandbox file is still there to retry.
    let recorded: {
      deliverableId: string;
      attachmentId: string;
      taskId: string | null;
      version: number;
      supersededDeliverableId: string | null;
    } | null = null;
    if (input.filing === undefined) {
      await this.attachments.claimForMessage(input.userId, stored.id, input.messageId);
    } else {
      const { filing } = input;
      try {
        recorded = await this.prisma.$transaction(async (tx) => {
          const claimed = await tx.attachment.updateMany({
            where: { id: stored.id, ownerId: input.userId, messageId: null },
            data: { messageId: input.messageId },
          });
          if (claimed.count !== 1) {
            throw new NotFoundException('Unknown, foreign, or already-attached attachment id');
          }
          const recorded = await recordFileDeliverable(tx, {
            userId: input.userId,
            attachmentId: stored.id,
            replyId: input.messageId,
            title: stored.filename,
            filing,
            searchText: extractSearchText(stored.filename, input.bytes),
            fingerprint: createHash('sha256').update(input.bytes).digest('hex'),
          });
          if (recorded.attachmentId !== stored.id) {
            await tx.attachment.update({
              where: { id: stored.id, ownerId: input.userId, messageId: input.messageId },
              data: { messageId: null },
            });
          }
          return recorded;
        });
      } catch (error) {
        // The unclaimed reservation goes now; the reaper is the fallback if
        // this cleanup itself fails.
        await this.attachments
          .removeUnclaimed(input.userId, stored.id, RESERVATION_CLEANUP_MS)
          .catch(() => undefined);
        throw error;
      }
    }

    const attachmentId = recorded?.attachmentId ?? stored.id;
    if (attachmentId !== stored.id) {
      await this.attachments
        .removeUnclaimed(input.userId, stored.id, RESERVATION_CLEANUP_MS)
        .catch(() => undefined);
    }

    // The claim is announced the moment it lands, not at the next history
    // fetch. A bot says "I've attached the recording" while it is still
    // writing the sentence, and the card has to be there when the sentence is
    // read — `message.created` for the draft went out with an empty list by
    // construction, so this frame is the only live delivery a claim has.
    // Observational: an announcement that cannot be built must never fail the
    // tool call that produced the file.
    try {
      const claimed =
        attachmentId === stored.id
          ? await this.prisma.attachment.findUnique({
              where: { id: stored.id },
              select: {
                id: true,
                messageId: true,
                filename: true,
                mimeType: true,
                sizeBytes: true,
                storageKey: true,
              },
            })
          : null;
      const owner = await this.prisma.message.findUnique({
        where: { id: input.messageId },
        select: { conversation: { select: { botId: true } } },
      });
      if (claimed !== null && claimed.messageId === input.messageId && owner !== null) {
        this.events.emitMessageAttachments(
          owner.conversation.botId,
          input.messageId,
          [claimed],
          input.toolCallId,
        );
      }
    } catch (error) {
      // Logged, never thrown — see above.
      this.logger.error('attachment.claim.announce.failed', {
        attachmentId: stored.id,
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    if (recorded !== null) {
      try {
        this.events.emitWorkChanged(input.userId, 'deliverable.changed', {
          deliverableId: recorded.deliverableId,
        });
        if (recorded.taskId !== null) {
          this.events.emitWorkChanged(input.userId, 'task.changed', { taskId: recorded.taskId });
        }
      } catch (error) {
        this.logger.error('deliverable.announce.failed', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      id: attachmentId,
      filename: stored.filename,
      sizeBytes: stored.sizeBytes,
      deliverableId: recorded?.deliverableId ?? null,
      version: recorded?.version ?? 1,
      supersededDeliverableId: recorded?.supersededDeliverableId ?? null,
      reused: attachmentId !== stored.id,
    };
  }

  /**
   * Phase 1 of proactive background prep staging: stores bytes as an unclaimed
   * attachment (`messageId: null`) without creating any `Deliverable` row or
   * emitting live transcript/Work events yet.
   */
  async stageFromBot(input: {
    userId: string;
    filename: string;
    bytes: Buffer;
    sourcePath?: string | undefined;
    summary?: string | undefined;
  }): Promise<StagedPrepAttachment> {
    const extension = extname(input.filename).toLowerCase();
    const mimetype = MIME_BY_EXTENSION.get(extension);
    if (mimetype === undefined) {
      throw new Error(
        `${input.filename} has no attachable type (${extension === '' ? 'no extension' : extension})`,
      );
    }

    const stored = await this.attachments.store(
      { userId: input.userId },
      {
        originalname: input.filename,
        mimetype,
        size: input.bytes.length,
        buffer: input.bytes,
      },
    );

    return {
      attachmentId: stored.id,
      filename: stored.filename,
      sizeBytes: stored.sizeBytes,
      ...(input.sourcePath !== undefined && { sourcePath: input.sourcePath }),
      ...(input.summary !== undefined && { summary: input.summary }),
      searchText: extractSearchText(stored.filename, input.bytes),
      fingerprint: createHash('sha256').update(input.bytes).digest('hex'),
    };
  }

  /**
   * Phase 2 of proactive background prep staging: claims all staged blobs onto
   * the Main Bot's committed reply message and files `Deliverable` rows
   * crediting `publisherBotId` inside one transaction.
   */
  async commitStagedToReply(input: {
    userId: string;
    replyId: string;
    triggerMessageId: string;
    publisherBotId: string;
    goalId?: string | undefined;
    staged: readonly StagedPrepAttachment[];
  }): Promise<{ readonly deliverableIds: readonly string[]; readonly attachmentIds: readonly string[] }> {
    if (input.staged.length === 0) {
      return { deliverableIds: [], attachmentIds: [] };
    }

    const { deliverableIds, attachmentIds, claimedIds, supersededTaskIds } =
      await this.prisma.$transaction(async (tx) => {
        const delivIds: string[] = [];
        const attIds: string[] = [];
        const newlyClaimed: string[] = [];
        const taskIds: string[] = [];

        for (const item of input.staged) {
          const claimed = await tx.attachment.updateMany({
            where: { id: item.attachmentId, ownerId: input.userId, messageId: null },
            data: { messageId: input.replyId },
          });
          if (claimed.count !== 1) {
            throw new NotFoundException('Unknown, foreign, or already-attached staged attachment');
          }
          const recorded = await recordFileDeliverable(tx, {
            userId: input.userId,
            attachmentId: item.attachmentId,
            replyId: input.replyId,
            title: item.filename,
            filing: {
              triggerMessageId: input.triggerMessageId,
              publisherBotId: input.publisherBotId,
              ...(input.goalId !== undefined && { goalId: input.goalId }),
              ...(item.sourcePath !== undefined && { sourcePath: item.sourcePath }),
              ...(item.summary !== undefined && { summary: item.summary }),
            },
            searchText: item.searchText,
            fingerprint: item.fingerprint,
          });
          if (recorded.attachmentId !== item.attachmentId) {
            await tx.attachment.update({
              where: { id: item.attachmentId, ownerId: input.userId, messageId: input.replyId },
              data: { messageId: null },
            });
          } else {
            newlyClaimed.push(item.attachmentId);
          }
          delivIds.push(recorded.deliverableId);
          attIds.push(recorded.attachmentId);
          if (recorded.taskId !== null) taskIds.push(recorded.taskId);
        }

        return {
          deliverableIds: delivIds,
          attachmentIds: attIds,
          claimedIds: newlyClaimed,
          supersededTaskIds: taskIds,
        };
      });

    for (const item of input.staged) {
      if (!claimedIds.includes(item.attachmentId)) {
        await this.attachments
          .removeUnclaimed(input.userId, item.attachmentId, RESERVATION_CLEANUP_MS)
          .catch(() => undefined);
      }
    }

    if (claimedIds.length > 0) {
      try {
        const rows = await this.prisma.attachment.findMany({
          where: { id: { in: claimedIds }, ownerId: input.userId, messageId: input.replyId },
          select: {
            id: true,
            messageId: true,
            filename: true,
            mimeType: true,
            sizeBytes: true,
            storageKey: true,
          },
        });
        const owner = await this.prisma.message.findFirst({
          where: { id: input.replyId, conversation: { bot: { userId: input.userId } } },
          select: { conversation: { select: { botId: true } } },
        });
        if (rows.length > 0 && owner !== null) {
          this.events.emitMessageAttachments(owner.conversation.botId, input.replyId, rows);
        }
      } catch (error) {
        this.logger.error('attachment.staged.announce.failed', {
          replyId: input.replyId,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      for (const deliverableId of deliverableIds) {
        this.events.emitWorkChanged(input.userId, 'deliverable.changed', { deliverableId });
      }
      for (const taskId of new Set(supersededTaskIds)) {
        this.events.emitWorkChanged(input.userId, 'task.changed', { taskId });
      }
    } catch (error) {
      this.logger.error('deliverable.staged.announce.failed', {
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    return { deliverableIds, attachmentIds };
  }

  /** Deletes staged unclaimed attachments after an aborted or empty background prep run. */
  async discardStaged(userId: string, staged: readonly StagedPrepAttachment[]): Promise<void> {
    for (const item of staged) {
      await this.attachments
        .removeUnclaimed(userId, item.attachmentId, RESERVATION_CLEANUP_MS)
        .catch(() => undefined);
    }
  }
}
