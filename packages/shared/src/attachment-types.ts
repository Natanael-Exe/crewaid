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

/** The declared media type without encoding parameters such as `codecs=opus`. */
export function baseMimeType(type: string | undefined): string {
  return type?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
}

/** The browser may have no MIME mapping for files such as Markdown. */
export function attachmentMimeType(type: string | undefined, filename: string | undefined): string {
  const mimeType = baseMimeType(type);
  if (mimeType !== 'application/octet-stream') return mimeType;
  const extension = filename?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? '';
  return ATTACHMENT_MIME_BY_EXTENSION.get(extension) ?? mimeType;
}
