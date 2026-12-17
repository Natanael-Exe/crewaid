import { randomUUID } from 'node:crypto';
import { chat } from '@tanstack/ai';

import type { PdfPageReader, PdfReaderSource } from '../attachments/pdf-page-reader.js';
import type { ResolvedTextModel } from './model-resolution.service.js';
import { reasoningChatOptions } from './reasoning-policy.js';

/** What a page read needs from a resolved model. */
export type PdfReaderModel = Pick<
  ResolvedTextModel,
  'adapter' | 'kind' | 'capabilities' | 'upstreamModelId'
>;

export const PDF_PAGE_PROMPT =
  'You are given one page of a PDF as an image. Transcribe everything written on it into ' +
  'Markdown, in reading order. Use Markdown headings, lists and tables where the page uses ' +
  'them. Describe each chart, diagram or picture in one short italic line, with any numbers ' +
  'it shows. Output only the Markdown for this page: no preamble, no commentary, no code fences.';

/**
 * What a page the model found nothing on reads as. A blank or picture-only
 * slide is a page that was read, not a failure: it must not stop the reading
 * from being saved and paid for again on every turn.
 */
export const BLANK_PAGE_TEXT = '_No readable content on this page._';

const WRAPPING_FENCE = /^```(?:markdown|md)?[^\S\n]*\n([\s\S]*?)\n?```$/i;

function linkedAbortController(signal: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller;
}

/** One call per page, with nothing but the page: no history, never stored. */
export function modelPdfPageReader(model: PdfReaderModel): PdfPageReader {
  return {
    async read({ page, jpeg }, signal) {
      const { text } = await chat({
        adapter: model.adapter,
        debug: false,
        threadId: `pdf-page:${randomUUID()}`,
        stream: false,
        abortController: linkedAbortController(signal),
        systemPrompts: [PDF_PAGE_PROMPT],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', content: `Page ${page}` },
              {
                type: 'image',
                source: {
                  type: 'data',
                  mimeType: 'image/jpeg',
                  value: Buffer.from(jpeg).toString('base64'),
                },
              },
            ],
          },
        ],
        ...reasoningChatOptions(model, 'utility'),
      });
      // Models told not to fence often fence anyway; the fence is not the page.
      const trimmed = text.trim();
      const body = (WRAPPING_FENCE.exec(trimmed)?.[1] ?? trimmed).trim();
      return body === '' ? BLANK_PAGE_TEXT : body;
    },
  };
}

async function choosePdfReader(input: {
  readonly utility?: () => Promise<PdfReaderModel>;
  readonly run: PdfReaderModel;
}): Promise<PdfPageReader | null> {
  if (input.utility !== undefined) {
    try {
      const utility = await input.utility();
      if (utility.capabilities.vision) return modelPdfPageReader(utility);
    } catch {
      // An unavailable utility model is not a reason to leave pages unread
      // when the run's own model can see.
    }
  }
  return input.run.capabilities.vision ? modelPdfPageReader(input.run) : null;
}

/**
 * The account's utility model when it can see images, else the run's model
 * when it can, else none. Resolved at most once per source, however many PDFs
 * a turn loads.
 */
export function pickPdfReader(input: {
  readonly utility?: () => Promise<PdfReaderModel>;
  readonly run: PdfReaderModel;
}): PdfReaderSource {
  let chosen: Promise<PdfPageReader | null> | undefined;
  return () => (chosen ??= choosePdfReader(input));
}
