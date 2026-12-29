import { Button } from '@heroui/react';
import { IconFile, IconLink, IconMessage } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { DeliverableView } from '@crewaid/shared';
import type { ApiClient } from '../api/apiClient';
import { listDeliverables } from '../api/work';
import { artifactIdentity } from '../components/attachments/artifactIdentity';
import { fileMark } from '../components/attachments/artifactMarks';
import { currentLocale, useT } from '../i18n/i18n';

const SHOWN = 5;

type ListProps = {
  botId: string;
  onOpenDeliverable: (item: DeliverableView) => void;
  onSeeAll: (botId: string | null) => void;
};

export function BotDeliverablesSection({
  client,
  revision,
  ...props
}: ListProps & { client: ApiClient; revision: number }) {
  const { botId } = props;
  // By bot: going back to one shows its last list at once, and never another bot's.
  const [itemsByBot, setItemsByBot] = useState<ReadonlyMap<string, readonly DeliverableView[]>>(
    () => new Map(),
  );
  useEffect(() => {
    let live = true;
    listDeliverables(client, { conversationBotId: botId, limit: 15 })
      .then((page) => {
        if (live) setItemsByBot((held) => new Map(held).set(botId, page.items));
      })
      // The last list stays; the next read replaces it.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, botId, revision]);

  return <BotDeliverablesList {...props} items={itemsByBot.get(botId) ?? []} />;
}

export function BotDeliverablesList({
  botId,
  items,
  onOpenDeliverable,
  onSeeAll,
}: ListProps & { items: readonly DeliverableView[] }) {
  const t = useT();
  const active = items.filter((item) => item.supersededById === null);
  if (active.length === 0) return null;
  const publisherFilter = active.every((item) => item.botId === botId) ? botId : null;
  return (
    <section
      aria-label={t('work.botDeliverablesSection.deliverables')}
      className="flex flex-col gap-2"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-callout font-medium text-foreground">
          {t('work.botDeliverablesSection.deliverables')}
        </h3>
        <Button
          size="sm"
          variant="ghost"
          onPress={() => onSeeAll(publisherFilter)}
          className="h-6 min-w-0 px-2 text-micro text-muted hover:text-foreground"
        >
          {t('work.botDeliverablesSection.seeAll')}
        </Button>
      </div>
      <ul className="flex flex-col gap-1">
        {active.slice(0, SHOWN).map((item) => {
          const mark = item.attachment === null ? undefined : fileMark(item.attachment);
          const Icon =
            item.attachment !== null
              ? artifactIdentity(item.attachment).Icon
              : item.kind === 'LINK'
                ? IconLink
                : item.kind === 'MESSAGE'
                  ? IconMessage
                  : IconFile;
          const date = item.createdAt.toLocaleDateString(currentLocale(), {
            month: 'short',
            day: 'numeric',
          });
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => onOpenDeliverable(item)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg bg-surface px-2.5 py-1.5 text-start text-foreground outline-none hover:bg-surface-secondary focus-visible:ring-2 focus-visible:ring-focus"
              >
                {mark === undefined ? (
                  <Icon aria-hidden className="size-4 shrink-0 text-muted" stroke={1.7} />
                ) : (
                  <img src={mark} alt="" className="size-5 shrink-0 object-contain" />
                )}
                <span className="min-w-0">
                  <span className="block truncate text-footnote">{item.title}</span>
                  <span className="block truncate text-micro text-muted">
                    {[item.publisherName, date].filter(Boolean).join(' · ')}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
