import { DEFAULT_RESET_ITEMS } from '@crewaid/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ResetChoices } from '../src/renderer/settings/ResetChoices';
import { inResetOrder, resetNotes, resetOutcomeKey } from '../src/renderer/settings/resetSelection';

describe('what a reset will also take', () => {
  it('warns that bot-only memories and delivered files go with the bots', () => {
    expect(resetNotes(['bots'])).toEqual(['memoriesWithBots', 'workWithBots']);
  });

  it('warns that kept bots lose an erased model', () => {
    expect(resetNotes(['models'])).toEqual(['modelsWithoutBots']);
  });

  it('says nothing when everything involved is erased anyway', () => {
    expect(resetNotes(['bots', 'memories', 'work', 'models'])).toEqual([]);
  });
});

describe('the reset request', () => {
  it('sends the items in the order the dialog lists them', () => {
    expect(inResetOrder(['work', 'bots'])).toEqual(['bots', 'work']);
  });

  it('promises the welcome screen only when the bots are erased', () => {
    expect(resetOutcomeKey(['memories'], false)).toBe('settings.account.resetKeepSignIn');
    expect(resetOutcomeKey(['bots'], false)).toBe('settings.account.resetLocal');
    expect(resetOutcomeKey(['memories'], true)).toBe('settings.account.resetCloud');
  });
});

describe('the reset checklist', () => {
  const labels = [
    'Bots & chats',
    'Memories',
    'Work',
    'Model connections',
    'Plugins',
    'Telegram',
    'Local folders',
  ];

  it('lists every item and starts on the content, not the connections', () => {
    const html = renderToStaticMarkup(
      <ResetChoices selected={DEFAULT_RESET_ITEMS} onChange={() => undefined} />,
    );
    for (const label of labels) expect(html).toContain(label.replace('&', '&amp;'));
    expect(html.match(/data-reset-item="/g)).toHaveLength(7);
    expect(html.match(/<input[^>]*type="checkbox"[^>]*checked=""/g)).toHaveLength(3);
    expect(html).not.toContain('data-reset-note');
  });

  it('shows what erasing only the bots also takes', () => {
    const html = renderToStaticMarkup(
      <ResetChoices selected={['bots']} onChange={() => undefined} />,
    );
    expect(html).toContain('data-reset-note="memoriesWithBots"');
    expect(html).toContain('data-reset-note="workWithBots"');
  });

  it('never promises a kept bot a model it may not have', () => {
    const html = renderToStaticMarkup(
      <ResetChoices selected={['models']} onChange={() => undefined} />,
    );
    expect(html).toContain('can’t reply until you add one');
  });

  it('says a paired folder is unpaired, not deleted', () => {
    const html = renderToStaticMarkup(<ResetChoices selected={[]} onChange={() => undefined} />);
    expect(html).toContain('Your files stay where they are.');
  });
});
