// @vitest-environment happy-dom
import { EditorView } from '@codemirror/view';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolInfo } from '@crewaid/shared';
import { Composer } from '../src/renderer/components/composer/Composer';
import { QueuedMessageList } from '../src/renderer/components/composer/QueuedMessageRow';

/** The composer driven by its keys: what is sent, what is completed, what is kept. */

const BOT = 'clx1a2b3c4d5e6f7g8h9i0j1';
const TOOLS: ToolInfo[] = [
  {
    name: 'browser_read',
    alias: 'read-page',
    label: 'Read the page',
    summary: 'Reads the page.',
    description: 'Reads the page.',
    reach: 'contained',
    origin: 'builtin',
  },
];
const BOTS = [{ id: 'q', name: 'Quill', role: 'Writer', avatarColor: '#7B5CE0' }];

const swallow = (event: Event) => event.stopImmediatePropagation();

let container: HTMLDivElement;
let root: Root;
type Props = ComponentProps<typeof Composer>;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Browsers report a moved selection later; this DOM does it in the middle of
  // the edit that moved it, which no editor expects.
  document.addEventListener('selectionchange', swallow, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.removeEventListener('selectionchange', swallow, true);
});

async function mount(props: Partial<Props> = {}) {
  const calls = { onSend: vi.fn(), onQueue: vi.fn(), onFiles: vi.fn(), onNewTopic: vi.fn() };
  const render = (more: Partial<Props>) =>
    act(async () =>
      root.render(
        <Composer
          botId={BOT}
          botModelId="default"
          botApprovalMode="ASK"
          botName="Nathan"
          streaming={false}
          pending={[]}
          onStop={() => {}}
          onRemovePending={() => {}}
          onRetryPending={() => {}}
          tools={TOOLS}
          bots={BOTS}
          {...calls}
          {...props}
          {...more}
        />,
      ),
    );
  await render({});
  return { ...calls, render };
}

function box(): HTMLElement {
  const element = container.querySelector<HTMLElement>('.cm-content');
  if (element === null) throw new Error('no message box');
  return element;
}

function view(): EditorView {
  const found = EditorView.findFromDOM(box());
  if (found === null) throw new Error('no editor');
  return found;
}

const draft = () => view().state.doc.toString();

async function type(text: string) {
  for (const character of text)
    await act(async () =>
      view().dispatch(view().state.replaceSelection(character), { userEvent: 'input.type' }),
    );
}

async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    box().dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

describe('sending from the message box', () => {
  it('sends the Markdown exactly as typed, and empties the box', async () => {
    const { onSend } = await mount();
    await type('Copy **all** `*.ts` files from __init__');
    await press('Enter');
    expect(onSend.mock.calls).toEqual([['Copy **all** `*.ts` files from __init__', []]]);
    expect(draft()).toBe('');
  });

  it('starts the next list item on Shift+Enter, and sends the whole list on Enter', async () => {
    const { onSend } = await mount();
    await type('- milk');
    await press('Enter', { shiftKey: true });
    await type('eggs');
    expect(onSend).not.toHaveBeenCalled();
    await press('Enter');
    expect(onSend.mock.calls).toEqual([['- milk\n- eggs', []]]);
  });

  it('leaves out a list item that was started and never written', async () => {
    const { onSend } = await mount();
    await type('- milk');
    await press('Enter', { shiftKey: true });
    await press('Enter');
    expect(onSend.mock.calls).toEqual([['- milk', []]]);
  });

  it('does not send an empty message when only a blank line and empty list item exist', async () => {
    const { onSend } = await mount({ initialDraft: '\n- ' });
    await press('Enter');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not make a title of the line above such an item', async () => {
    const { onSend } = await mount({ initialDraft: 'Groceries\n- ' });
    await press('Enter');
    expect(onSend.mock.calls).toEqual([['Groceries', []]]);
  });

  it('sends from inside a code block too', async () => {
    const { onSend } = await mount({ initialDraft: '```\nls' });
    await press('Enter');
    expect(onSend.mock.calls).toEqual([['```\nls', []]]);
  });

  it('does not send while a character is being chosen', async () => {
    const { onSend } = await mount({ initialDraft: 'に' });
    await press('Enter', { isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('sends the last letters when Enter follows them at once', async () => {
    const { onSend } = await mount();
    await act(async () => {
      for (const character of 'hi')
        view().dispatch(view().state.replaceSelection(character), { userEvent: 'input.type' });
      box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSend.mock.calls).toEqual([['hi', []]]);
  });

  it('queues while the bot works', async () => {
    const { onQueue, onSend } = await mount({ streaming: true, initialDraft: '**then** this' });
    await press('Enter');
    expect(onQueue.mock.calls).toEqual([['**then** this', []]]);
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe('');
  });
});

describe('palettes over the message box', () => {
  it('completes a tool where the caret is', async () => {
    const { onSend } = await mount({ initialDraft: 'please ' });
    await type('/re');
    expect(container.querySelector('[data-tool-palette]')).not.toBeNull();
    expect(box().getAttribute('aria-activedescendant')).toBe('crewaid-tool-palette-opt-0');
    await press('Enter');
    expect(draft()).toBe('please /read-page ');
    expect(container.querySelector('[data-tool-palette]')).toBeNull();
    expect(box().hasAttribute('aria-activedescendant')).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    await type('now');
    expect(draft()).toBe('please /read-page now');
  });

  it('completes when Enter follows the last letter at once', async () => {
    const { onSend } = await mount();
    await act(async () => {
      for (const character of '/re')
        view().dispatch(view().state.replaceSelection(character), { userEvent: 'input.type' });
      box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe('/read-page ');
  });

  it('completes a bot, and does not reopen over what is typed after it', async () => {
    await mount();
    await type('@qu');
    await press('Tab');
    expect(draft()).toBe('@Quill ');
    await type('hello');
    expect(container.querySelector('[data-bot-palette]')).toBeNull();
    expect(draft()).toBe('@Quill hello');
  });

  it('closes on Escape and keeps the draft', async () => {
    await mount();
    await type('/re');
    await press('Escape');
    expect(container.querySelector('[data-tool-palette]')).toBeNull();
    expect(draft()).toBe('/re');
  });

  it('runs /new without sending it', async () => {
    const { onNewTopic, onSend } = await mount();
    await type('/new');
    await press('Enter');
    expect(onNewTopic).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe('');
  });
});

describe('drafts in the message box', () => {
  it('restores one, and reports each change so it can be restored again', async () => {
    const onDraftChange = vi.fn();
    await mount({ initialDraft: '- a', onDraftChange });
    expect(draft()).toBe('- a');
    await type('b');
    expect(onDraftChange).toHaveBeenLastCalledWith('- ab');
  });

  it('takes a seed once, and leaves it to the person to send', async () => {
    const onSeedApplied = vi.fn();
    const { render, onSend } = await mount({ onSeedApplied });
    await render({ seed: { botId: BOT, text: 'Plan my **week**', nonce: 1 } });
    expect(draft()).toBe('Plan my **week**');
    expect(onSeedApplied.mock.calls).toEqual([[1]]);
    await type('!');
    await render({ seed: { botId: BOT, text: 'Plan my **week**', nonce: 1 } });
    expect(draft()).toBe('Plan my **week**!');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('turns a very long paste into a file', async () => {
    const { onFiles } = await mount();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { items: [], files: [], getData: () => 'x'.repeat(3_001) },
    });
    await act(async () => void box().dispatchEvent(event));
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(draft()).toBe('');
  });
});

describe('editing a queued message', () => {
  async function edit() {
    const onEdit = vi.fn();
    await act(async () =>
      root.render(
        <QueuedMessageList
          items={[{ localId: 'q1', text: '- a\n- b', attachmentIds: [] }]}
          onEdit={onEdit}
          onRemove={() => {}}
          onSendNow={() => {}}
          onMove={() => {}}
        />,
      ),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="Edit"]')?.click(),
    );
    const field = container.querySelector<HTMLTextAreaElement>('textarea');
    if (field === null) throw new Error('no multi-line field');
    const enter = (init: KeyboardEventInit) =>
      act(async () => {
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }),
        );
      });
    return { onEdit, field, enter };
  }

  it('keeps its line breaks, and saves on Enter', async () => {
    const { onEdit, field, enter } = await edit();
    expect(field.value).toBe('- a\n- b');
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setValue?.call(field, '- a\n- b\n- c');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await enter({ shiftKey: true });
    expect(onEdit).not.toHaveBeenCalled();
    await enter({ isComposing: true });
    expect(onEdit).not.toHaveBeenCalled();
    await enter({});
    expect(onEdit.mock.calls).toEqual([['q1', '- a\n- b\n- c']]);
  });
});
