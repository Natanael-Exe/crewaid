import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Attachment, AttachmentKind } from '@prisma/client';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MIME_TYPES,
  attachmentMimeType,
  WORD_DOCUMENT_MIME,
  type Principal,
} from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { ARTIFACT_STORE, type ArtifactStore } from './artifact-store.js';
import { UNCLAIMED_TTL_MS } from './attachments.config.js';
import { DiskArtifactStore } from './disk-artifact-store.js';
import {
  isTextAttachment,
  readAttachmentText,
  type AttachmentText,
} from './model-attachment-text.js';
import type { PdfReaderSource } from './pdf-page-reader.js';
import { parseStoredReading, pdfReadingKey, readPdf, serializeReading } from './pdf-reading.js';
import { AttachmentReaperService } from './reaper.service.js';

/** TTL fence; expired uploads are reaped, and M8 may move the scheduler. */
export { UNCLAIMED_TTL_MS };

export type ModelAttachment = {
  filename: string;
  mimeType: string;
  /** a voice note's words are the message itself, never its contents. */
  kind: AttachmentKind;
  /** Present only for images sent to a vision-capable model. */
  data?: Uint8Array;
  text?: AttachmentText;
  textExtractionFailed?: boolean;
  /** True when the historical object blob is missing from storage so the turn can degrade gracefully. */
  unavailable?: boolean;
  /** True when only metadata was kept to bound context. */
  omitted?: boolean;
};

/** A conversation file looked up by name for the bot in that conversation. */
export type BotFileRead =
  | {
      readonly kind: 'found';
      readonly id: string;
      readonly filename: string;
      readonly mimeType: string;
      readonly data: Uint8Array;
    }
  | { readonly kind: 'missing'; readonly available: readonly string[] }
  | { readonly kind: 'gone'; readonly filename: string };

/** How many other names a miss offers back, so the bot can retry with the right one. */
const MAX_LISTED_FILENAMES = 10;

/** Maximum user-attached image blobs hydrated per model call (newest kept verbatim). */
export const MAX_HYDRATED_MODEL_IMAGES = 2;
const MAX_HYDRATED_MODEL_TEXT_FILES = 3;

/** A PDF conversion several turns may be waiting on; it stops when the last one leaves. */
type PdfReading = {
  readonly promise: Promise<AttachmentText | null>;
  readonly controller: AbortController;
  activeWaiters: number;
};

/**
 * Attachment storage (: `POST /attachments`, multipart).
 *
 * rows carry a `storageKey` — the object's key in the artifact store
 * (: R2, or ARTIFACT_DIR on a self-hosted server without it). Keys are a
 * per-day prefix plus a random name: a user-supplied filename never becomes a
 * key on its own, so `../../.env` style names cannot address anything. The
 * original filename lives in the DB row only.
 */
@Injectable()
export class AttachmentsService {
  /** Configurable like every §5/§7 budget; 25 MiB covers screenshots and CSVs. */
  static readonly MAX_BYTES = ATTACHMENT_MAX_BYTES;
  private static readonly MAX_CACHED_PDF_TEXTS = 64;

  private readonly logger = new Logger(AttachmentsService.name);
  private readonly pdfTextCache = new Map<string, AttachmentText>();
  /**
   * One conversion per PDF (and vision capability) at a time. Two turns loading
   * the same new PDF together share it, while a caller without vision never
   * blocks a vision-capable turn from reading image pages.
   */
  private readonly pdfReadings = new Map<string, PdfReading>();

  // Explicit token: vitest/esbuild does not emit design:paramtypes, so
  // type-based DI resolution silently fails in the integration suite.
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AttachmentReaperService) private readonly reaper: AttachmentReaperService,
    // Optional so a suite constructing the service directly keeps the disk
    // store it was written against; the module always provides one.
    @Optional()
    @Inject(ARTIFACT_STORE)
    private readonly artifacts: ArtifactStore = new DiskArtifactStore(),
  ) {}

  async store(
    owner: Pick<Principal, 'userId'>,
    file: {
      originalname?: string;
      mimetype?: string;
      size?: number;
      buffer?: Buffer;
    },
    /** a voice note, and how long it lasts when that is known. */
    options: { readonly kind?: AttachmentKind; readonly durationMs?: number | null } = {},
  ): Promise<Attachment> {
    if (file.buffer === undefined || file.buffer.length === 0) {
      throw new BadRequestException('Empty upload');
    }
    const buffer = file.buffer;
    if (buffer.length > AttachmentsService.MAX_BYTES) {
      throw new PayloadTooLargeException(
        `Attachment exceeds ${AttachmentsService.MAX_BYTES} bytes`,
      );
    }

    const mimeType = attachmentMimeType(file.mimetype, file.originalname);
    if (!ATTACHMENT_MIME_TYPES.has(mimeType)) {
      throw new UnsupportedMediaTypeException('This file type is not supported');
    }

    if (
      mimeType === WORD_DOCUMENT_MIME &&
      (path.extname(file.originalname ?? '').toLowerCase() !== '.docx' ||
        buffer.length < 4 ||
        buffer.readUInt32LE(0) !== 0x04034b50)
    ) {
      throw new BadRequestException('Expected a .docx ZIP package');
    }

    // Judge capacity against live data — reap expired
    // unclaimed uploads first, then refuse (507) if the cumulative quota or
    // the disk-pressure floor is breached. Claimed and unexpired files are
    // never evicted to make room; reaping is the only thing that frees space.
    await this.reaper.reapIfStale();
    const day = new Date().toISOString().slice(0, 10);
    const filename = sanitizeFilename(file.originalname);
    // Random storage name — the user filename never becomes a path segment.
    const storageKey = path.posix.join(day, `${randomUUID()}-${filename}`);

    const stored = await this.reaper.reserveUploadCapacity(owner.userId, buffer.length, (tx) =>
      tx.attachment.create({
        data: {
          // Unclaimed until a message send references it.
          messageId: null,
          // Ownership from creation, not from claiming.
          ownerId: owner.userId,
          filename,
          mimeType,
          sizeBytes: buffer.length,
          storageKey,
          kind: options.kind ?? 'FILE',
          durationMs: options.durationMs ?? null,
        },
      }),
    );

    try {
      await this.artifacts.put(storageKey, buffer, mimeType);
      return stored;
    } catch (error) {
      // The id is not exposed until this method returns, so a failed write's
      // fresh reservation cannot legitimately have been claimed. Keep the
      // delete fenced anyway so future call paths cannot turn that assumption
      // into a claimed row whose bytes are removed here.
      await this.prisma.attachment
        .deleteMany({ where: { id: stored.id, ownerId: owner.userId, messageId: null } })
        .catch((cleanupError: unknown) => {
          this.logger.error(
            `could not release failed upload reservation ${stored.id}: ${String(cleanupError)}`,
          );
        });
      await this.artifacts.delete(storageKey).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Bind an unclaimed upload to a message (the `attach_file`).
   *
   * The D-021 filter is the same one `MessagesService` applies when a USER
   * message claims its uploads, and for the same reason: the row must be
   * UNCLAIMED and owned by THIS principal. Without both, a bot could bind
   * somebody else's upload to its own reply and hand the operator a download
   * link to a file they never uploaded — the IDOR chain D-021 exists to
   * break, arriving through a tool instead of a request.
   *
   * `updateMany` rather than `update`: the filter IS the fence, and a
   * zero-count means the row did not match it rather than that it vanished.
   */
  async claimForMessage(userId: string, attachmentId: string, messageId: string): Promise<void> {
    const claimed = await this.prisma.attachment.updateMany({
      where: { id: attachmentId, ownerId: userId, messageId: null, deliverable: null },
      data: { messageId },
    });
    if (claimed.count !== 1) {
      throw new NotFoundException('Unknown, foreign, or already-attached attachment id');
    }
  }

  /**
   * `GET /attachments/:id/download` — opens the stored object or 404s.
   *
   * The two ownership arms, matching the two lifecycle states:
   *  - CLAIMED rows resolve through message → conversation → bot → userId
   *    (the message lifecycle owns them once bound).
   *  - UNCLAIMED rows resolve by ownerId directly — the uploader may fetch
   *    their own file back before claiming it. A foreign unclaimed row is a
   *    404 that does not leak existence.
   */
  async openForDownload(
    userId: string,
    attachmentId: string,
  ): Promise<{ attachment: Attachment; stream: Readable }> {
    const attachment = await this.findReadable(userId, attachmentId);
    const stream = await this.artifacts.open(attachment.storageKey);
    if (stream === null) throw this.vanished(attachment);
    return { attachment, stream };
  }

  /** The row a caller may read, after both D-021 arms and the D-020 expiry fence. */
  private async findReadable(userId: string, attachmentId: string): Promise<Attachment> {
    const attachment = await this.prisma.attachment.findFirst({
      where: {
        id: attachmentId,
        OR: [
          // D-021 arm 2: uploader ownership authorizes only while unclaimed.
          { ownerId: userId, messageId: null },
          // D-021 arm 1: after claim, the message lifecycle owns access.
          { message: { conversation: { bot: { userId } } } },
        ],
      },
      include: { deliverable: { select: { id: true } } },
    });
    if (attachment === null) {
      throw new NotFoundException('Attachment not found');
    }

    // Expiry is a READ fence too. Check after ownership resolution so
    // foreign callers still receive the non-leaking 404, and before the store
    // is asked for anything so expired bytes are never touched. Claimed rows
    // belong to the message lifecycle and are not subject to the unclaimed
    // TTL, and neither is a file a deliverable holds after its message was
    // deleted.
    if (
      attachment.messageId === null &&
      attachment.deliverable === null &&
      Date.now() - attachment.createdAt.getTime() > UNCLAIMED_TTL_MS
    ) {
      throw expiredAttachment();
    }
    return attachment;
  }

  /**
   * A row whose bytes are gone is a server fault, not a 404: the row says the
   * file exists. Loud in the log, a plain 500 to the client.
   */
  private vanished(attachment: Pick<Attachment, 'id' | 'storageKey'>): Error {
    this.logger.error(
      `attachment ${attachment.id} has no stored object at ${attachment.storageKey}`,
    );
    return new InternalServerErrorException();
  }

  /**
   * The newest file with this name in this owner's conversation with this bot,
   * with its bytes, for `copy_file_to_computer`.
   *
   * Scoped exactly as the model's own attachment reads are: claimed rows in a
   * conversation of this bot, owned by this user. An unclaimed upload never
   * matches (it belongs to no conversation yet), and neither does a voice note,
   * whose words are the message rather than a file.
   */
  async readForBot(userId: string, botId: string, filename: string): Promise<BotFileRead> {
    const row = await this.prisma.attachment.findFirst({
      where: {
        filename,
        kind: { not: 'VOICE_NOTE' },
        message: { conversation: { botId, bot: { userId } } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, filename: true, mimeType: true, storageKey: true },
    });
    if (row === null) {
      const rows = await this.prisma.attachment.findMany({
        where: {
          kind: { not: 'VOICE_NOTE' },
          message: { conversation: { botId, bot: { userId } } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
        select: { filename: true },
      });
      const available = [...new Set(rows.map((other) => other.filename))];
      return { kind: 'missing', available: available.slice(0, MAX_LISTED_FILENAMES) };
    }
    const data = await this.artifacts.get(row.storageKey);
    if (data === null) {
      this.logger.warn(`attachment ${row.id} missing at ${row.storageKey}; cannot copy it`);
      return { kind: 'gone', filename: row.filename };
    }
    return { kind: 'found', id: row.id, filename: row.filename, mimeType: row.mimeType, data };
  }

  /** Read only files claimed by this message in this owner's bot conversation. */
  async forModel(
    userId: string,
    botId: string,
    messageId: string,
    includeImages: boolean,
  ): Promise<ModelAttachment[]> {
    const rows = await this.prisma.attachment.findMany({
      where: { messageId, message: { conversation: { botId, bot: { userId } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, filename: true, mimeType: true, kind: true },
    });

    return Promise.all(
      rows.map(async (row) => {
        if (isTextAttachment(row.mimeType)) {
          const attachment = await this.findReadable(userId, row.id);
          return this.loadTextForModel(userId, attachment);
        }
        if (!includeImages || !row.mimeType.startsWith('image/')) {
          return { filename: row.filename, mimeType: row.mimeType, kind: row.kind };
        }
        // Reuse the download path's ownership and expiry fences before loading
        // bytes. The upload limit already bounds each image to 25 MiB.
        const attachment = await this.findReadable(userId, row.id);
        const data = await this.artifacts.get(attachment.storageKey);
        if (data === null) {
          this.logger.warn(
            `historical attachment ${attachment.id} missing at ${attachment.storageKey}; degrading to unavailable stub`,
          );
          return {
            filename: row.filename,
            mimeType: row.mimeType,
            kind: row.kind,
            unavailable: true,
          };
        }
        return { filename: row.filename, mimeType: row.mimeType, kind: row.kind, data };
      }),
    );
  }

  /**
   * Batched model attachment loader: fetches metadata for all `messageIds` in ONE
   * ownership-scoped query. Only the newest images and text-bearing files
   * are loaded so long threads keep a bounded attachment footprint.
   */
  async forModelBatch(
    userId: string,
    botId: string,
    messageIds: readonly string[],
    options: {
      readonly includeImages: boolean;
      readonly maxImages?: number;
      /** Reads PDF pages that have no text layer; without it they are named as unread. */
      readonly pdfReader?: PdfReaderSource;
      readonly signal?: AbortSignal;
    },
  ): Promise<ReadonlyMap<string, readonly ModelAttachment[]>> {
    const out = new Map<string, ModelAttachment[]>(messageIds.map((id) => [id, []]));
    if (messageIds.length === 0) return out;
    const rows = await this.prisma.attachment.findMany({
      where: {
        messageId: { in: [...messageIds] },
        message: { conversation: { botId, bot: { userId } } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        messageId: true,
        filename: true,
        mimeType: true,
        kind: true,
        storageKey: true,
      },
    });
    if (rows.length === 0) return out;

    // Order rows chronologically by the caller's message order, then by attachment order.
    const order = new Map(messageIds.map((id, index) => [id, index]));
    const sorted = [...rows].sort((a, b) => {
      const aPos = order.get(a.messageId ?? '') ?? 0;
      const bPos = order.get(b.messageId ?? '') ?? 0;
      return aPos - bPos;
    });

    const maxImages = options.maxImages ?? MAX_HYDRATED_MODEL_IMAGES;
    const hydrateIds = new Set<string>();
    if (options.includeImages && maxImages > 0) {
      for (let i = sorted.length - 1; i >= 0 && hydrateIds.size < maxImages; i -= 1) {
        const row = sorted[i];
        if (row !== undefined && row.mimeType.startsWith('image/')) {
          hydrateIds.add(row.id);
        }
      }
    }
    const textIds = new Set(
      sorted
        .filter((row) => isTextAttachment(row.mimeType))
        .slice(-MAX_HYDRATED_MODEL_TEXT_FILES)
        .map((row) => row.id),
    );

    const hydrated = await Promise.all(
      sorted.map(async (row): Promise<{ messageId: string; item: ModelAttachment }> => {
        const messageId = row.messageId ?? '';
        if (isTextAttachment(row.mimeType)) {
          const item = textIds.has(row.id)
            ? await this.loadTextForModel(userId, row, options.pdfReader, options.signal)
            : { filename: row.filename, mimeType: row.mimeType, kind: row.kind, omitted: true };
          return { messageId, item };
        }
        if (!row.mimeType.startsWith('image/') || !options.includeImages) {
          return {
            messageId,
            item: { filename: row.filename, mimeType: row.mimeType, kind: row.kind },
          };
        }
        if (!hydrateIds.has(row.id)) {
          return {
            messageId,
            item: { filename: row.filename, mimeType: row.mimeType, kind: row.kind, omitted: true },
          };
        }
        const data = await this.artifacts.get(row.storageKey);
        if (data === null) {
          this.logger.warn(
            `historical attachment ${row.id} missing at ${row.storageKey}; degrading to unavailable stub`,
          );
          return {
            messageId,
            item: {
              filename: row.filename,
              mimeType: row.mimeType,
              kind: row.kind,
              unavailable: true,
            },
          };
        }
        return {
          messageId,
          item: { filename: row.filename, mimeType: row.mimeType, kind: row.kind, data },
        };
      }),
    );

    for (const { messageId, item } of hydrated) {
      const list = out.get(messageId);
      if (list !== undefined) list.push(item);
    }
    return out;
  }

  private async loadTextForModel(
    userId: string,
    row: Pick<Attachment, 'id' | 'filename' | 'mimeType' | 'kind' | 'storageKey'>,
    pdfReader?: PdfReaderSource,
    signal?: AbortSignal,
  ): Promise<ModelAttachment> {
    const item: ModelAttachment = {
      filename: row.filename,
      mimeType: row.mimeType,
      kind: row.kind,
    };
    try {
      if (row.mimeType === 'application/pdf') {
        const cached = this.readCachedPdfText(row.storageKey);
        if (cached !== undefined) return { ...item, text: cached };
        const text = await this.readPdfOnce(userId, row.id, row.storageKey, pdfReader, signal);
        return text === null ? { ...item, unavailable: true } : { ...item, text };
      }
      const stream = await this.artifacts.open(row.storageKey);
      return stream === null
        ? { ...item, unavailable: true }
        : { ...item, text: await readAttachmentText(stream) };
    } catch (error: unknown) {
      const detail = errorReason(error);
      this.logger.warn(`Could not extract text from attachment ${row.id}: ${detail}`);
      return { ...item, textExtractionFailed: true };
    }
  }

  private async readPdfOnce(
    userId: string,
    attachmentId: string,
    storageKey: string,
    pdfReader: PdfReaderSource | undefined,
    signal: AbortSignal | undefined,
  ): Promise<AttachmentText | null> {
    // Nobody is waiting, and a conversion started here would reject unobserved.
    if (signal?.aborted) throw new Error('PDF read aborted');
    const key = `${storageKey}:${pdfReader === undefined ? 'text' : 'vision'}`;
    const entry =
      this.pdfReadings.get(key) ??
      this.startPdfReading(key, (stop) =>
        this.convertPdf(userId, attachmentId, storageKey, pdfReader, stop),
      );
    entry.activeWaiters += 1;
    let onAbort: (() => void) | undefined;
    try {
      if (signal === undefined) return await entry.promise;
      return await Promise.race([
        entry.promise,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error('PDF read aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      entry.activeWaiters -= 1;
      if (entry.activeWaiters === 0 && this.pdfReadings.get(key) === entry) {
        // Forgotten before it stops, so a turn sent right after a cancelled one
        // starts its own read instead of joining this one's failure.
        this.pdfReadings.delete(key);
        entry.controller.abort(new Error('PDF read aborted'));
      }
    }
  }

  private startPdfReading(
    key: string,
    convert: (signal: AbortSignal) => Promise<AttachmentText | null>,
  ): PdfReading {
    const controller = new AbortController();
    const entry: PdfReading = {
      controller,
      activeWaiters: 0,
      promise: convert(controller.signal).finally(() => {
        if (this.pdfReadings.get(key) === entry) this.pdfReadings.delete(key);
      }),
    };
    this.pdfReadings.set(key, entry);
    return entry;
  }

  /**
   * The PDF's kept reading when there is a current one; otherwise converts it
   * and keeps the result when it is complete. A reading that failed a page is
   * still returned for this turn, but neither kept nor cached, so the next turn
   * retries the pages it missed.
   */
  private async convertPdf(
    userId: string,
    attachmentId: string,
    storageKey: string,
    pdfReader: PdfReaderSource | undefined,
    signal: AbortSignal,
  ): Promise<AttachmentText | null> {
    const kept = await this.artifacts.get(pdfReadingKey(storageKey)).catch((error: unknown) => {
      this.logger.warn(`could not read the saved reading for ${storageKey}: ${errorReason(error)}`);
      return null;
    });
    const stored = kept === null ? null : parseStoredReading(kept);
    if (stored !== null) {
      this.cachePdfText(storageKey, stored);
      return stored;
    }
    const data = await this.artifacts.get(storageKey);
    if (data === null) return null;
    const { text, complete } = await readPdf(data, pdfReader, {
      signal,
      onError: (detail) => this.logger.warn(`attachment ${attachmentId} ${detail}`),
    });
    if (complete && !signal.aborted) {
      // Confirm the row still exists before writing a sidecar so deleting a
      // bot or message mid-conversion never leaves an orphaned .reading.json.
      const stillPresent = await this.prisma.attachment.findFirst({
        where: { id: attachmentId, ownerId: userId },
        select: { id: true },
      });
      if (stillPresent !== null) {
        this.cachePdfText(storageKey, text);
        try {
          await this.artifacts.put(
            pdfReadingKey(storageKey),
            serializeReading(text),
            'application/json',
          );
        } catch (error: unknown) {
          this.logger.warn(`could not save the reading for ${storageKey}: ${errorReason(error)}`);
        }
      }
    }
    return text;
  }

  private readCachedPdfText(storageKey: string): AttachmentText | undefined {
    const cached = this.pdfTextCache.get(storageKey);
    if (cached === undefined) return undefined;
    // Refresh recency so frequently referenced PDFs stay hot across follow-up turns.
    this.pdfTextCache.delete(storageKey);
    this.pdfTextCache.set(storageKey, cached);
    return cached;
  }

  private cachePdfText(storageKey: string, text: AttachmentText): void {
    this.pdfTextCache.delete(storageKey);
    this.pdfTextCache.set(storageKey, text);
    if (this.pdfTextCache.size > AttachmentsService.MAX_CACHED_PDF_TEXTS) {
      const oldest = this.pdfTextCache.keys().next().value;
      if (oldest !== undefined) this.pdfTextCache.delete(oldest);
    }
  }

  /**
   * J3 / D-020 addendum: `DELETE /attachments/:id` — the manual fallback for
   * the UNCLAIMED case only. Claimed rows belong to the message lifecycle
   * (cascade via conversation delete), so they answer 409, never delete.
   * Also removes the stored object.
   */
  async removeUnclaimed(userId: string, attachmentId: string, ttlMs: number): Promise<void> {
    // createdAt is selected explicitly: Prisma 7's default payload omits it
    // (verified against the generated field list), and the J3 TTL fence
    // needs it.
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, ownerId: userId },
      select: {
        id: true,
        messageId: true,
        storageKey: true,
        createdAt: true,
        deliverable: { select: { id: true } },
      },
    });
    if (attachment === null) {
      // Foreign or unknown — same non-leaking 404 as every other route.
      throw new NotFoundException('Attachment not found');
    }
    if (attachment.messageId !== null || attachment.deliverable !== null) {
      // J3 fence: claimed rows are not deletable through this route, and a
      // file a deliverable holds is claimed by it.
      throw claimedAttachment();
    }
    // J3 fence (ratified interim): unclaimed rows older than the TTL answer
    // 410 Gone — they are scheduled for the M8 reaper, not user-recoverable
    // forever, and the 410 is semantically honest about that.
    if (Date.now() - attachment.createdAt.getTime() > ttlMs) {
      throw expiredAttachment();
    }

    const cutoff = new Date(Date.now() - ttlMs);
    const deletion = await this.prisma.attachment.deleteMany({
      where: {
        id: attachment.id,
        ownerId: userId,
        messageId: null,
        deliverable: null,
        createdAt: { gte: cutoff },
      },
    });
    if (deletion.count === 0) {
      // The row changed after the pre-check. Reclassify through the same
      // owner-scoped view: foreign/deleted stays 404, a concurrent claim is
      // 409, and a row that crossed the TTL boundary is 410. Never issue an
      // id-only delete to avoid a TOCTOU race across ownership/claim state.
      const current = await this.prisma.attachment.findFirst({
        where: { id: attachment.id, ownerId: userId },
        select: { messageId: true, createdAt: true, deliverable: { select: { id: true } } },
      });
      if (current === null) {
        throw new NotFoundException('Attachment not found');
      }
      if (current.messageId !== null || current.deliverable !== null) {
        throw claimedAttachment();
      }
      if (Date.now() - current.createdAt.getTime() > ttlMs) {
        throw expiredAttachment();
      }
      throw new ConflictException('Attachment changed concurrently; retry the request');
    }

    await this.removeStoredFiles([attachment.storageKey]);
  }

  /**
   * Removes the stored bytes of rows already deleted — the attachments of a
   * deleted bot's conversation, which went with it through the foreign keys
   * (PRD-WORK §8: deleting a bot deletes its deliverables and their files).
   *
   * Best effort by design: it runs after the deleting transaction commits, so
   * a failed attempt leaves its deletion record for the reaper.
   */
  async removeStoredFiles(storageKeys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of storageKeys) {
      try {
        await this.artifacts.delete(key);
        await this.artifacts.delete(pdfReadingKey(key));
        this.pdfTextCache.delete(key);
        await this.prisma.artifactDeletion.deleteMany({ where: { storageKey: key } });
        removed += 1;
      } catch (error: unknown) {
        this.logger.warn(`could not remove attachment object ${key}: ${String(error)}`);
      }
    }
    return removed;
  }
}

function claimedAttachment(): ConflictException {
  return new ConflictException('Attachment is claimed by a message and cannot be deleted');
}

function expiredAttachment(): GoneException {
  return new GoneException('Unclaimed attachment expired; it will be reaped by the server');
}

/**
 * D-019 upload lifecycle: uploads are unclaimed (`messageId: null`) until a
 * POST /bots/:id/messages with `attachmentIds` claims them (MessagesService
 * re-parents them in the send transaction). Expired unclaimed uploads are
 * physically reaped by `AttachmentReaperService`.
 */
function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.trim() !== ''
  ) {
    return error.message;
  }
  return String(error);
}

function sanitizeFilename(name: string | undefined): string {
  const base = path
    .basename(name ?? 'attachment')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(-128);
  if (base.length === 0) return 'attachment';
  const ext = path.extname(base);
  const stem = ext.length > 0 ? base.slice(0, -ext.length) : base;
  if (!/[A-Za-z0-9]/.test(stem)) {
    return ext.length > 0 && /[A-Za-z0-9]/.test(ext) ? `attachment${ext}` : 'attachment';
  }
  return base;
}
