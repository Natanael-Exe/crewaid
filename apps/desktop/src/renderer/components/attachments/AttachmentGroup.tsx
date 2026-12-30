import { Button } from '@heroui/react';
import { IconChevronRight, IconChevronUp } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/i18n';
import { EXPAND_EVENT } from '../transcript/useTranscriptScroll';
import { AttachmentCard, type MessageAttachment } from './AttachmentCard';
import { attachmentLayout, previewPosition } from './attachmentLayout';
import { AttachmentPreviewOverlay } from './AttachmentPreviewOverlay';
import { AttachmentTile } from './AttachmentTile';
import { previewKindOf } from './previewKind';

/**
 * A message's files. One keeps its full card and two sit side by side; more
 * fold into a stack, so a handful of screenshots cannot push the conversation
 * off screen, and open in place into a grid.
 */
export function AttachmentGroup({
  attachments,
  align,
  filedTask,
  onOpenTask,
  defaultExpanded = false,
}: {
  readonly attachments: readonly MessageAttachment[];
  /** The author's side of the transcript. */
  readonly align: 'start' | 'end';
  /** The task an attachment's deliverable is filed under, if any. */
  readonly filedTask?:
    ((attachmentId: string) => { taskId: string; title: string } | undefined) | undefined;
  readonly onOpenTask?: ((taskId: string) => void) | undefined;
  readonly defaultExpanded?: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);

  // Stepping between the dialog and the reader swaps one overlay for another,
  // and the second would hand focus back to an element of the first. Return it
  // to the file last read instead, a frame later so it lands after the
  // overlay's own restore.
  const lastPreviewed = useRef<string | null>(null);
  useEffect(() => {
    if (previewingId !== null) {
      lastPreviewed.current = previewingId;
      return undefined;
    }
    const id = lastPreviewed.current;
    if (id === null) return undefined;
    lastPreviewed.current = null;
    const frame = requestAnimationFrame(() => {
      root.current
        ?.querySelector<HTMLElement>(`[data-attachment-card="${CSS.escape(id)}"] button`)
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [previewingId]);

  const setOpen = (open: boolean) => {
    if (open) root.current?.dispatchEvent(new Event(EXPAND_EVENT, { bubbles: true }));
    setExpanded(open);
  };

  const first = attachments[0];
  if (first === undefined) return null;

  const taskLink = (attachmentId: string) => {
    const task = filedTask?.(attachmentId);
    return task === undefined || onOpenTask === undefined ? null : (
      <button
        type="button"
        onClick={() => onOpenTask(task.taskId)}
        className={`max-w-full ${align === 'end' ? 'self-end' : 'self-start'} truncate px-1 text-micro text-muted hover:text-foreground`}
      >
        → {task.title}
      </button>
    );
  };

  const layout = attachmentLayout(attachments.length, expanded);
  if (layout === 'single') {
    return (
      <div
        className={`flex min-w-0 max-w-full flex-col gap-0.5 ${
          align === 'end' ? 'items-end' : 'items-start'
        }`}
      >
        <AttachmentCard attachment={first} align={align} />
        {taskLink(first.id)}
      </div>
    );
  }

  const stacked = layout === 'stack';
  const seeAll = t('attachments.seeAll', { count: attachments.length });
  const previewing = attachments.find((attachment) => attachment.id === previewingId);
  const position = previewing === undefined ? null : previewPosition(attachments, previewing.id);
  const stepTo = (id: string | null) => (id === null ? null : () => setPreviewingId(id));

  return (
    <div
      ref={root}
      className={`flex max-w-full ${
        stacked
          ? `items-center gap-3 ${align === 'end' ? '' : 'flex-row-reverse'}`
          : `flex-col gap-1.5 ${align === 'end' ? 'items-end' : 'items-start'}`
      }`}
    >
      {layout === 'pair' ? null : (
        // One button for both states, so opening the stack from the keyboard
        // leaves focus on the control that closes it again.
        <Button
          ref={toggle}
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onPress={() => setOpen(!expanded)}
          className="h-7 min-h-0 shrink-0 gap-1 rounded-full px-2.5 text-caption font-medium text-room-muted hover:text-room-foreground"
        >
          {expanded ? t('attachments.showLess') : seeAll}
          {expanded ? (
            <IconChevronUp aria-hidden className="size-3.5" stroke={1.8} />
          ) : (
            <IconChevronRight aria-hidden className="size-3.5 rtl:-scale-x-100" stroke={1.8} />
          )}
        </Button>
      )}
      <div
        data-attachment-layout={layout}
        className={
          stacked
            ? 'crewaid-attachment-stack relative'
            : `mb-1.5 flex max-w-[460px] flex-wrap gap-2 ${align === 'end' ? 'justify-end' : 'justify-start'}`
        }
      >
        {/* Only the front file renders while collapsed, so a folded message
          downloads one image rather than all of them. */}
        {(stacked ? [first] : attachments).map((attachment, index) => (
          <div
            key={attachment.id}
            className={`relative flex w-[148px] flex-col gap-0.5 ${
              layout === 'grid' && index > 0 ? 'crewaid-attachment-enter' : ''
            }`}
          >
            <AttachmentTile
              attachment={attachment}
              onOpen={
                previewKindOf(attachment) === null ? null : () => setPreviewingId(attachment.id)
              }
              front={
                stacked
                  ? {
                      label: seeAll,
                      onExpand: () => {
                        setOpen(true);
                        toggle.current?.focus();
                      },
                    }
                  : undefined
              }
            />
            {stacked ? null : taskLink(attachment.id)}
          </div>
        ))}
      </div>
      {previewing === undefined || position === null ? null : (
        <AttachmentPreviewOverlay
          attachment={previewing}
          onClose={() => setPreviewingId(null)}
          navigation={{
            index: position.index,
            total: position.total,
            onPrevious: stepTo(position.previousId),
            onNext: stepTo(position.nextId),
          }}
        />
      )}
    </div>
  );
}
