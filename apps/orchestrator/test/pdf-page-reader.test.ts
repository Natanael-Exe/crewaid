import { EventType, type StreamChunk, type TextOptions } from '@tanstack/ai';
import { BaseTextAdapter } from '@tanstack/ai/adapters';
import { describe, expect, it } from 'vitest';

import type { RenderedPdfPage } from '../src/attachments/model-attachment-text.js';
import {
  readPdfPages,
  type PdfPageReader,
  type PdfReaderSource,
} from '../src/attachments/pdf-page-reader.js';
import {
  BLANK_PAGE_TEXT,
  modelPdfPageReader,
  PDF_PAGE_PROMPT,
  pickPdfReader,
  type PdfReaderModel,
} from '../src/models/pdf-page-model.js';

/** A model that answers every call with one fixed reply and keeps what it was sent. */
class Recorder extends BaseTextAdapter<
  'rec',
  Record<string, unknown>,
  readonly ['text', 'image'],
  never
> {
  readonly name = 'rec';
  readonly sent: TextOptions<Record<string, unknown>>[] = [];
  constructor(private readonly reply: string) {
    super({}, 'rec');
  }
  async *chatStream(options: TextOptions<Record<string, unknown>>): AsyncIterable<StreamChunk> {
    this.sent.push(options);
    const at = Date.now();
    yield { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: at } as StreamChunk;
    yield {
      type: EventType.TEXT_MESSAGE_START,
      messageId: 'm',
      role: 'assistant',
      timestamp: at,
    } as StreamChunk;
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: 'm',
      delta: this.reply,
      timestamp: at,
    } as StreamChunk;
    yield { type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: at } as StreamChunk;
    yield {
      type: EventType.RUN_FINISHED,
      runId: 'r',
      threadId: 't',
      timestamp: at,
      finishReason: 'stop',
    } as StreamChunk;
  }
  structuredOutput(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
}

function model(adapter: Recorder, vision: boolean): PdfReaderModel {
  return {
    adapter,
    kind: 'openrouter',
    capabilities: { tools: true, vision, reasoning: false },
    upstreamModelId: 'test/model',
  };
}

const page = (n: number): RenderedPdfPage => ({ page: n, jpeg: Uint8Array.of(0xff, 0xd8, 0xff) });
const signal = (): AbortSignal => new AbortController().signal;

async function readWith(source: PdfReaderSource): Promise<string> {
  const reader = await source();
  if (reader === null) throw new Error('no reader');
  return reader.read(page(1), signal());
}

describe('PDF page reader', () => {
  it('sends one page image with the page prompt and returns the Markdown', async () => {
    const adapter = new Recorder('# Pricing\n\n- Starter $20');
    const text = await modelPdfPageReader(model(adapter, true)).read(page(6), signal());
    expect(text).toBe('# Pricing\n\n- Starter $20');
    const [sent] = adapter.sent;
    expect(sent?.systemPrompts).toEqual([PDF_PAGE_PROMPT]);
    expect(sent?.messages[0]?.content).toContainEqual({
      type: 'image',
      source: { type: 'data', mimeType: 'image/jpeg', value: '/9j/' },
    });
  });

  it('strips a wrapping ```markdown fence and maps an empty reply to BLANK_PAGE_TEXT', async () => {
    const fenced = modelPdfPageReader(model(new Recorder('```markdown\n# Team\n```'), true));
    expect(await fenced.read(page(1), signal())).toBe('# Team');
    const blank = modelPdfPageReader(model(new Recorder('  '), true));
    expect(await blank.read(page(1), signal())).toBe(BLANK_PAGE_TEXT);
  });

  it('picks the utility model when it sees images, else the run model, else nothing', async () => {
    const run = model(new Recorder('run'), true);
    expect(
      await readWith(
        pickPdfReader({ utility: async () => model(new Recorder('util'), true), run }),
      ),
    ).toBe('util');
    expect(
      await readWith(
        pickPdfReader({ utility: async () => model(new Recorder('util'), false), run }),
      ),
    ).toBe('run');
    expect(
      await readWith(
        pickPdfReader({
          utility: async () => {
            throw new Error('down');
          },
          run,
        }),
      ),
    ).toBe('run');
    expect(await pickPdfReader({ run: model(new Recorder('run'), false) })()).toBeNull();
  });

  it('resolves the utility model at most once per source', async () => {
    let resolved = 0;
    const source = pickPdfReader({
      utility: async () => {
        resolved += 1;
        return model(new Recorder('util'), true);
      },
      run: model(new Recorder('run'), true),
    });
    await Promise.all([source(), source(), source()]);
    expect(resolved).toBe(1);
  });

  it('reads at most four pages at once and reports failed and timed-out pages', async () => {
    let active = 0;
    let peak = 0;
    const reader: PdfPageReader = {
      async read({ page: n }) {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        if (n === 3) throw new Error('model error');
        if (n === 5) await new Promise(() => undefined);
        return `p${n}`;
      },
    };
    const result = await readPdfPages(reader, [1, 2, 3, 4, 5, 6, 7].map(page), {
      timeoutMs: 100,
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect([...result.read.keys()].sort()).toEqual([1, 2, 4, 6, 7]);
    expect(result.failed.sort()).toEqual([3, 5]);
  });

  it('retries a transient provider error before succeeding on a page', async () => {
    let attempts = 0;
    class Flaky extends Recorder {
      override async *chatStream(
        options: TextOptions<Record<string, unknown>>,
      ): AsyncIterable<StreamChunk> {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
        }
        yield* super.chatStream(options);
      }
    }
    const reader = modelPdfPageReader(model(new Flaky('# Recovered'), true));
    expect(await reader.read(page(1), signal())).toBe('# Recovered');
    expect(attempts).toBe(2);
  });

  it('rejects instead of returning BLANK_PAGE_TEXT when the call aborts with empty text', async () => {
    const controller = new AbortController();
    class Aborting extends Recorder {
      override async *chatStream(
        options: TextOptions<Record<string, unknown>>,
      ): AsyncIterable<StreamChunk> {
        this.sent.push(options);
        controller.abort(new Error('stopped'));
        yield {
          type: EventType.RUN_STARTED,
          runId: 'r',
          threadId: 't',
          timestamp: Date.now(),
        } as StreamChunk;
      }
    }
    const reader = modelPdfPageReader(model(new Aborting(''), true));
    await expect(reader.read(page(1), controller.signal)).rejects.toThrow(/stopped|abort/i);
  });

  it('stops reading remaining pages when the caller aborts', async () => {
    const controller = new AbortController();
    const seen: number[] = [];
    const reader: PdfPageReader = {
      async read({ page: n }, sig) {
        seen.push(n);
        if (n === 1) controller.abort(new Error('user stopped'));
        sig.throwIfAborted();
        return `p${n}`;
      },
    };
    const result = await readPdfPages(reader, [1, 2, 3, 4, 5].map(page), {
      concurrency: 1,
      signal: controller.signal,
    });
    expect(seen).toEqual([1]);
    expect(result.read.size).toBe(0);
    expect(result.failed).toEqual([1, 2, 3, 4, 5]);
  });
});
