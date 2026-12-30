import { isCsvAttachment } from './csv';

export type PreviewKind = 'image' | 'video' | 'pdf' | 'markdown' | 'csv' | 'text';

/** Which renderer a preview uses, from the wire mime type (and `.csv` extension). */
export function previewKindOf(attachment: {
  mimeType: string;
  filename: string;
}): PreviewKind | null {
  const mime = attachment.mimeType;
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'video/mp4' || mime === 'video/webm') return 'video';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/markdown') return 'markdown';
  if (isCsvAttachment(attachment)) return 'csv';
  if (mime.startsWith('text/') || mime === 'application/json') return 'text';
  return null;
}
