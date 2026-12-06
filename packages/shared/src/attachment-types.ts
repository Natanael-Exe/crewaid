export const WORD_DOCUMENT_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const ATTACHMENT_MIME_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  ['txt', 'text/plain'],
  ['log', 'text/plain'],
  ['csv', 'text/csv'],
  ['md', 'text/markdown'],
  ['markdown', 'text/markdown'],
  ['json', 'application/json'],
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['zip', 'application/zip'],
  ['docx', WORD_DOCUMENT_MIME],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['ogg', 'audio/ogg'],
  ['m4a', 'audio/mp4'],
  ['mp3', 'audio/mpeg'],
  ['wav', 'audio/wav'],
]);

export const VOICE_MIME_TYPES: readonly string[] = [
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
];

export const ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  ...ATTACHMENT_MIME_BY_EXTENSION.values(),
  ...VOICE_MIME_TYPES,
]);

const ATTACHMENT_MIME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['text/x-markdown', 'text/markdown'],
  ['application/x-zip-compressed', 'application/zip'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/x-wav', 'audio/wav'],
]);

/** The declared media type without encoding parameters such as `codecs=opus`. */
export function baseMimeType(type: string | undefined): string {
  return type?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
}

/**
 * Resolve the canonical attachment MIME type from the browser-reported type
 * and filename extension, normalizing common platform aliases without widening
 * the allowlist.
 */
export function attachmentMimeType(type: string | undefined, filename: string | undefined): string {
  const raw = baseMimeType(type);
  const mimeType = ATTACHMENT_MIME_ALIASES.get(raw) ?? raw;
  const extension = filename?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? '';
  // Windows browsers with Excel installed often report `.csv` uploads as `application/vnd.ms-excel`.
  if (mimeType === 'application/vnd.ms-excel' && extension === 'csv') return 'text/csv';
  if (mimeType !== 'application/octet-stream') return mimeType;
  return ATTACHMENT_MIME_BY_EXTENSION.get(extension) ?? mimeType;
}
