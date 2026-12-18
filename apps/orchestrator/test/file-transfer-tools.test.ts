import { describe, expect, it, vi } from 'vitest';

import type { BotFileRead } from '../src/attachments/attachments.service.js';
import {
  fileTransferTools,
  safeUploadName,
  type ConversationFilePort,
} from '../src/agent/file-transfer-tools.js';
import type { ToolDefinition as Tool } from '../src/agent/tool-contract.js';
import type { ToolContext } from '../src/agent/tool-registry.js';
import { createTurnFileTracker } from '../src/agent/turn-file-tracker.js';

/**
 * `copy_file_to_computer`, the reverse of `attach_file`: a file the
 * conversation holds, written into the bot's own uploads folder. Asserted by
 * the command and write that reach the machine and the sentence the model
 * reads back.
 */

const BOT = 'clx1a2b3c4d5e6f7g8h9i0j1';
const DIR = `/home/bot/agents/${BOT}/uploads`;

type Ran = { command: string };
type Written = { path: string; content: Uint8Array };

function context(
  overrides: { run?: (options: Ran) => { exitCode: number; stdout: string; stderr: string } } = {},
): { ctx: ToolContext; ran: Ran[]; writes: Written[] } {
  const ran: Ran[] = [];
  const writes: Written[] = [];
  const session = {
    run: async (options: Ran) => {
      ran.push(options);
      return overrides.run?.(options) ?? { exitCode: 0, stdout: '', stderr: '' };
    },
    writeBinaryFile: async (options: Written) => {
      writes.push(options);
    },
  };
  return {
    ran,
    writes,
    ctx: {
      userId: 'user-under-test',
      botId: BOT,
      attachmentHost: () => Promise.resolve('message-under-test'),
      trigger: { id: 'trigger-under-test', chainId: null, hopCount: 0 },
      browser: async () => {
        throw new Error('copying a file must not open a browser');
      },
      session: async () => session,
      fileTracker: createTurnFileTracker(),
    } as unknown as ToolContext,
  };
}

async function call(
  files: ConversationFilePort,
  ctx: ToolContext,
  input: unknown,
): Promise<unknown> {
  const entry = fileTransferTools({ files }).find((tool) => tool.name === 'copy_file_to_computer');
  if (entry === undefined) throw new Error('no copy_file_to_computer tool');
  const built = entry.build(ctx) as Tool & {
    execute: (input: unknown, options: unknown) => Promise<unknown>;
  };
  return built.execute(input, {});
}

const found = (filename: string, data: Uint8Array): BotFileRead => ({
  kind: 'found',
  id: 'att-1',
  filename,
  mimeType: 'application/pdf',
  data,
});

describe('copy_file_to_computer', () => {
  it('writes the newest conversation file with that name into the bot’s uploads folder', async () => {
    const { ctx, ran, writes } = context();
    const files = {
      readForBot: vi.fn(async () => found('deck.pdf', Uint8Array.of(37, 80, 68, 70))),
    };
    const out = await call(files, ctx, { filename: 'deck.pdf' });
    expect(files.readForBot).toHaveBeenCalledWith('user-under-test', BOT, 'deck.pdf');
    expect(ran[0]?.command).toContain(`rm -f -- '${DIR}/deck.pdf'`);
    expect(writes).toEqual([{ path: `${DIR}/deck.pdf`, content: Uint8Array.of(37, 80, 68, 70) }]);
    expect(out).toBe(`Copied "deck.pdf" (4 bytes) to ${DIR}/deck.pdf.`);
    // The copy is the person's file, not work the bot made this turn.
    expect(ctx.fileTracker?.writtenPaths.size).toBe(0);
  });

  it('lists the files the conversation has when the name matches none', async () => {
    const { ctx, writes } = context();
    const files: ConversationFilePort = {
      readForBot: async () => ({ kind: 'missing', available: ['deck.pdf', 'photo.png'] }),
    };
    expect(await call(files, ctx, { filename: 'deck-v2.pdf' })).toBe(
      'No file named "deck-v2.pdf" in this conversation. Files here: "deck.pdf", "photo.png".',
    );
    const empty: ConversationFilePort = {
      readForBot: async () => ({ kind: 'missing', available: [] }),
    };
    expect(await call(empty, ctx, { filename: 'deck.pdf' })).toBe(
      'There are no files in this conversation.',
    );
    expect(writes).toEqual([]);
  });

  it('says when the file is gone from storage', async () => {
    const { ctx, ran, writes } = context();
    const files: ConversationFilePort = {
      readForBot: async () => ({ kind: 'gone', filename: 'deck.pdf' }),
    };
    expect(await call(files, ctx, { filename: 'deck.pdf' })).toBe(
      '"deck.pdf" is no longer in storage, so it cannot be copied.',
    );
    expect(ran).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('refuses to write through an uploads folder that is not a plain folder', async () => {
    const { ctx, ran, writes } = context({ run: () => ({ exitCode: 1, stdout: '', stderr: '' }) });
    const files: ConversationFilePort = {
      readForBot: async () => found('deck.pdf', Uint8Array.of(1)),
    };
    expect(await call(files, ctx, { filename: 'deck.pdf' })).toBe(
      `copy_file_to_computer failed: ${DIR} is not a plain folder on this computer.`,
    );
    expect(ran[0]?.command).toContain(`[ "$(realpath -e -- '${DIR}')" = '${DIR}' ]`);
    expect(writes).toEqual([]);
  });

  it('reports clearly when a folder already exists at the upload target path', async () => {
    const { ctx, writes } = context({ run: () => ({ exitCode: 2, stdout: '', stderr: '' }) });
    const files: ConversationFilePort = {
      readForBot: async () => found('deck.pdf', Uint8Array.of(1)),
    };
    expect(await call(files, ctx, { filename: 'deck.pdf' })).toBe(
      `copy_file_to_computer failed: ${DIR}/deck.pdf already exists as a folder.`,
    );
    expect(writes).toEqual([]);
  });

  it('keeps a file name inside the uploads folder', async () => {
    expect(safeUploadName('../../.ssh/authorized_keys')).toBe('authorized_keys');
    expect(safeUploadName('..\\..\\evil.pdf')).toBe('evil.pdf');
    expect(safeUploadName('..')).toBe('upload');
    expect(safeUploadName('.env')).toBe('upload-.env');
    expect(safeUploadName('a\u0000b.pdf')).toBe('a_b.pdf');

    const { ctx, writes } = context();
    const files: ConversationFilePort = {
      readForBot: async () => found('../../.ssh/authorized_keys', Uint8Array.of(1)),
    };
    await call(files, ctx, { filename: '../../.ssh/authorized_keys' });
    expect(writes[0]?.path).toBe(`${DIR}/authorized_keys`);
  });
});
