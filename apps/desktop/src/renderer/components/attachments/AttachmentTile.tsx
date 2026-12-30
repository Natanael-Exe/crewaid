import { Spinner } from '@heroui/react';
import { IconDownload } from '@tabler/icons-react';
import { useState } from 'react';
import { formatFileSize } from '../../i18n/fileSize';
import { useT } from '../../i18n/i18n';
import { IconButtonTooltip } from '../ui';
import type { MessageAttachment } from './AttachmentCard';
import { artifactIdentity } from './artifactIdentity';
import { fileMark } from './artifactMarks';
import { previewKindOf } from './previewKind';
import { useAttachmentDownload } from './useAttachmentDownload';
import { useAttachmentImageUrl } from './useAttachmentImageUrl';

/**
 * One file of several, at a fixed size so a tall screenshot takes no more room
 * than a document. An image that is loading, or never arrives, keeps the
 * name-and-icon face instead of leaving a blank square.
 */
export function AttachmentTile({
  attachment,
  onOpen,
  front,
}: {
  readonly attachment: MessageAttachment;
  /** Null when the file has no preview. */
  readonly onOpen: (() => void) | null;
  /** Set on the face of a collapsed stack, where a click opens the set. */
  readonly front?: { readonly label: string; readonly onExpand: () => void } | undefined;
}) {
  const t = useT();
  const { busy, failure, permanent, download } = useAttachmentDownload(attachment);
  const isImage = previewKindOf(attachment) === 'image';
  const loadedUrl = useAttachmentImageUrl(attachment.id, isImage);
  const [undecodable, setUndecodable] = useState(false);
  const imageUrl = undecodable ? null : loadedUrl;
  const identity = artifactIdentity(attachment);
  const mark = fileMark(attachment);
  const sizeLabel = formatFileSize(attachment.sizeBytes);

  const open = front?.onExpand ?? onOpen;
  const openLabel =
    front?.label ??
    t(isImage ? 'attachments.showFullSize' : 'attachments.previewNamed', {
      name: attachment.filename,
    });

  const face =
    imageUrl === null ? (
      <span className="flex size-full flex-col justify-between p-3 text-start">
        <span className={mark === undefined ? 'crewaid-file-icon' : 'crewaid-file-mark'}>
          {mark === undefined ? (
            <identity.Icon aria-hidden className="size-5" stroke={1.6} />
          ) : (
            <img src={mark} alt="" aria-hidden className="size-7 object-contain" />
          )}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="line-clamp-2 break-all text-caption font-medium leading-4">
            {attachment.filename}
          </span>
          <span className="truncate text-micro leading-4 text-muted">{identity.label}</span>
          <span className="text-micro leading-4 tabular-nums text-muted">{sizeLabel}</span>
        </span>
      </span>
    ) : (
      <img
        src={imageUrl}
        alt=""
        onError={() => setUndecodable(true)}
        className="size-full object-cover object-top"
      />
    );

  return (
    <div
      className="flex w-[148px] flex-col gap-1"
      data-attachment-card={attachment.id}
      data-image-attachment={imageUrl === null ? undefined : true}
    >
      <div
        role="group"
        aria-label={t('attachments.label', { name: attachment.filename })}
        className={`group/media relative size-[148px] overflow-hidden rounded-[18px] ${
          imageUrl === null ? 'crewaid-file-attachment' : 'crewaid-attachment-thumb'
        }`}
      >
        {open === null ? (
          face
        ) : (
          <button
            type="button"
            onClick={open}
            aria-label={openLabel}
            // The stack's own toggle is the keyboard's way in; a second stop
            // that does the same thing is noise.
            tabIndex={front === undefined ? undefined : -1}
            className="block size-full cursor-[var(--cursor-interactive,pointer)] rounded-[18px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
          >
            {face}
          </button>
        )}
        <span
          aria-hidden
          className="crewaid-image-attachment-ring pointer-events-none absolute inset-0 rounded-[18px]"
        />

        {imageUrl === null || front !== undefined ? null : (
          <span
            aria-hidden
            className="crewaid-image-attachment-caption pointer-events-none absolute inset-x-0 bottom-0 truncate px-3 pt-6 pb-2 text-micro font-medium text-white opacity-0 group-hover/media:opacity-100 group-focus-within/media:opacity-100"
          >
            {attachment.filename}
          </span>
        )}

        {front !== undefined ? null : permanent ? (
          <span className="absolute end-3 top-3 text-micro text-warning">
            {t('attachments.unavailable')}
          </span>
        ) : (
          <div
            className={`absolute end-2 top-2 ${
              imageUrl === null || busy || failure !== null
                ? ''
                : 'opacity-0 group-hover/media:opacity-100 group-focus-within/media:opacity-100'
            }`}
          >
            <IconButtonTooltip
              label={t(
                failure === null ? 'attachments.downloadNamed' : 'attachments.retryDownloadNamed',
                { name: attachment.filename },
              )}
              tooltip={t(
                busy
                  ? 'attachments.downloading'
                  : failure === null
                    ? 'attachments.download'
                    : 'attachments.retryDownload',
              )}
              placement="top"
              aria-disabled={busy}
              aria-busy={busy}
              onPress={() => void download()}
              className={`size-8 min-w-8 rounded-full p-0 ${
                imageUrl === null ? 'text-muted hover:text-foreground' : 'crewaid-media-overlay-btn'
              }`}
            >
              {busy ? (
                <Spinner size="sm" color="current" aria-hidden className="size-3.5" />
              ) : (
                <IconDownload aria-hidden className="size-4" stroke={1.8} />
              )}
            </IconButtonTooltip>
          </div>
        )}
      </div>
      {failure === null ? null : (
        <p role="alert" className="px-1 text-caption text-danger">
          {failure.message}
        </p>
      )}
    </div>
  );
}
