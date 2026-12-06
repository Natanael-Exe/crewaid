import type { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';

export const MAX_ATTACHMENT_TEXT_CHARS = 16_000;
const PDF_EXTRACTION_TIMEOUT_MS = 8_000;
const PDF_WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './pdf-text-worker.ts' : './pdf-text-worker.js',
  import.meta.url,
);

const TEXT_MIME_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);

export interface AttachmentText {
  readonly text: string;
  readonly truncated: boolean;
  readonly pagesWithoutText?: number;
}

export function isTextAttachment(mimeType: string): boolean {
  return mimeType === 'application/pdf' || TEXT_MIME_TYPES.has(mimeType);
}

export async function readAttachmentText(stream: Readable): Promise<AttachmentText> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_ATTACHMENT_TEXT_CHARS) return limitText(text);
  }
  return limitText(text + decoder.decode());
}

function limitText(text: string): AttachmentText {
  return {
    text: text.slice(0, MAX_ATTACHMENT_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/u, ''),
    truncated: text.length > MAX_ATTACHMENT_TEXT_CHARS,
  };
}

export async function extractPdfText(data: Uint8Array): Promise<AttachmentText> {
  // End parsing on timeout without blocking the orchestrator's event loop.
  const bytes = Uint8Array.from(data);
  const worker = new Worker(PDF_WORKER_URL, {
    workerData: { bytes, maxChars: MAX_ATTACHMENT_TEXT_CHARS },
    transferList: [bytes.buffer],
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<AttachmentText>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error('PDF text extraction timed out')),
        PDF_EXTRACTION_TIMEOUT_MS,
      );
      worker.once('message', resolve);
      // Keep an error listener attached until termination so a late error cannot go uncaught.
      worker.on('error', reject);
      worker.once('exit', () => reject(new Error('PDF worker exited before producing text')));
    });
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}
