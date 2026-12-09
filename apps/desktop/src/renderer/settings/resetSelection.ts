import { RESET_ITEMS, type ResetItem } from '@crewaid/shared';

/**
 * The reset dialog's choices, as pure functions.
 *
 * No item has to be erased because another one is, but some leave a mark on
 * what is kept. The server applies the same rules; these only say them before
 * the person confirms, so nothing kept changes without a sentence about it.
 */

export type ResetNote = 'memoriesWithBots' | 'workWithBots' | 'modelsWithoutBots';

export function resetNotes(selected: readonly ResetItem[]): ResetNote[] {
  const chosen = new Set(selected);
  const notes: ResetNote[] = [];
  // Memories scoped to one bot or group cascade with it.
  if (chosen.has('bots') && !chosen.has('memories')) notes.push('memoriesWithBots');
  // Tasks are the person's plan and stay; what the bots delivered is theirs.
  if (chosen.has('bots') && !chosen.has('work')) notes.push('workWithBots');
  // A kept bot on an erased model falls back to the default alias.
  if (chosen.has('models') && !chosen.has('bots')) notes.push('modelsWithoutBots');
  return notes;
}

/** The list order, so a request never depends on the order the boxes were ticked. */
export function inResetOrder(selected: readonly ResetItem[]): ResetItem[] {
  return RESET_ITEMS.filter((item) => selected.includes(item));
}

/** The welcome screen comes back only when there are no bots left to open. */
export function resetOutcomeKey(
  selected: readonly ResetItem[],
  cloud: boolean,
):
  | 'settings.account.resetCloud'
  | 'settings.account.resetLocal'
  | 'settings.account.resetKeepSignIn' {
  if (cloud) return 'settings.account.resetCloud';
  return selected.includes('bots')
    ? 'settings.account.resetLocal'
    : 'settings.account.resetKeepSignIn';
}
