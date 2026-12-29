import type { MessageAttachment } from './AttachmentCard';
import { previewKindOf } from './AttachmentPreviewOverlay';

export type AttachmentLayout = 'single' | 'pair' | 'stack' | 'grid';

/** Two files fit side by side, so only three or more are worth folding away. */
export function attachmentLayout(count: number, expanded: boolean): AttachmentLayout {
  if (count <= 1) return 'single';
  if (count === 2) return 'pair';
  return expanded ? 'grid' : 'stack';
}

export interface PreviewPosition {
  /** Zero-based, among the files that can be previewed. */
  readonly index: number;
  readonly total: number;
  readonly previousId: string | null;
  readonly nextId: string | null;
}

/** Where a file sits among its message's previewable files; null when it has no preview. */
export function previewPosition(
  attachments: readonly MessageAttachment[],
  id: string,
): PreviewPosition | null {
  const previewable = attachments.filter((attachment) => previewKindOf(attachment) !== null);
  const index = previewable.findIndex((attachment) => attachment.id === id);
  if (index === -1) return null;
  return {
    index,
    total: previewable.length,
    previousId: previewable[index - 1]?.id ?? null,
    nextId: previewable[index + 1]?.id ?? null,
  };
}

/** Which way an arrow key steps, or null when the key belongs to something else. */
export function arrowStep({
  key,
  modified,
  rtl,
  targetOwnsArrows,
}: {
  readonly key: string;
  readonly modified: boolean;
  readonly rtl: boolean;
  /** The focused control moves a caret, a scrubber or a selection with arrows. */
  readonly targetOwnsArrows: boolean;
}): -1 | 1 | null {
  if (modified || targetOwnsArrows) return null;
  if (key === 'ArrowRight') return rtl ? -1 : 1;
  if (key === 'ArrowLeft') return rtl ? 1 : -1;
  return null;
}
