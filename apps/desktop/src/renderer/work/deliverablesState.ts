import { formatFileSize } from '../i18n/fileSize';

export { CSV_PREVIEW_ROWS, parseCsv } from '../components/attachments/csv';

/**
 * Deliverables' small derivations: CSV parsing (shared with the attachment
 * previewer) and a byte size in words. Pure and bounded, because a preview
 * is a glance at a file, not an editor for it.
 */

export function byteSize(bytes: number): string {
  return formatFileSize(bytes);
}

/** Text files larger than this are not rendered in the rail; Download still works. */
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
