import { Checkbox } from '@heroui/react';
import { RESET_ITEMS, type ResetItem } from '@crewaid/shared';
import { ListView } from '../components/ui';
import { useT, type PlainKey } from '../i18n/i18n';
import { inResetOrder, resetNotes, type ResetNote } from './resetSelection';

/**
 * The checklist inside the reset dialog: what will be erased, one row per
 * item, and a sentence for anything a kept item loses along the way.
 *
 * Presentational: the dialog owns the selection, so closing it can put the
 * defaults back and the request reads the same list the person saw.
 */

const ITEM_COPY: Record<ResetItem, { readonly label: PlainKey; readonly description: PlainKey }> = {
  bots: {
    label: 'settings.account.resetItem.bots',
    description: 'settings.account.resetItem.bots.description',
  },
  memories: {
    label: 'settings.account.resetItem.memories',
    description: 'settings.account.resetItem.memories.description',
  },
  work: {
    label: 'settings.account.resetItem.work',
    description: 'settings.account.resetItem.work.description',
  },
  models: {
    label: 'settings.account.resetItem.models',
    description: 'settings.account.resetItem.models.description',
  },
  plugins: {
    label: 'settings.account.resetItem.plugins',
    description: 'settings.account.resetItem.plugins.description',
  },
  telegram: {
    label: 'settings.account.resetItem.telegram',
    description: 'settings.account.resetItem.telegram.description',
  },
  localConnectors: {
    label: 'settings.account.resetItem.localConnectors',
    description: 'settings.account.resetItem.localConnectors.description',
  },
};

const NOTE_COPY: Record<ResetNote, PlainKey> = {
  memoriesWithBots: 'settings.account.resetNote.memoriesWithBots',
  workWithBots: 'settings.account.resetNote.workWithBots',
  modelsWithoutBots: 'settings.account.resetNote.modelsWithoutBots',
};

type Props = {
  readonly selected: readonly ResetItem[];
  readonly onChange: (next: ResetItem[]) => void;
  readonly isDisabled?: boolean;
};

export function ResetChoices({ selected, onChange, isDisabled = false }: Props) {
  const t = useT();
  const notes = resetNotes(selected);
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={isDisabled}>
      <legend className="mb-2 text-footnote text-foreground">
        {t('settings.account.resetChoose')}
      </legend>
      <ListView>
        {RESET_ITEMS.map((item) => {
          const copy = ITEM_COPY[item];
          return (
            <li key={item} className="crewaid-list-view-item" data-reset-item={item}>
              <Checkbox
                isSelected={selected.includes(item)}
                isDisabled={isDisabled}
                onChange={(checked) =>
                  onChange(
                    inResetOrder(
                      checked ? [...selected, item] : selected.filter((each) => each !== item),
                    ),
                  )
                }
                className="w-full"
              >
                <Checkbox.Content className="crewaid-list-view-row cursor-pointer items-start gap-2.5">
                  <Checkbox.Control className="mt-0.5 shrink-0">
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-footnote font-medium text-foreground">
                      {t(copy.label)}
                    </span>
                    <span className="text-caption leading-[17px] text-muted">
                      {t(copy.description)}
                    </span>
                  </span>
                </Checkbox.Content>
              </Checkbox>
            </li>
          );
        })}
      </ListView>
      {notes.map((note) => (
        <p key={note} data-reset-note={note} className="text-caption leading-[17px] text-muted">
          {t(NOTE_COPY[note])}
        </p>
      ))}
    </fieldset>
  );
}
