import { canonicalizeWebSourceUrl, type WebSource } from '@crewaid/shared';
import { IconExternalLink, IconWorld } from '@tabler/icons-react';
import { useState, type ReactElement } from 'react';
import { systemBrowser } from '../../bridge';
import { orderWebSources } from '../../chat/webSources';
import { useT } from '../../i18n/i18n';

const INLINE_LIMIT = 4;

export interface WebSourcesBarProps {
  readonly sources: readonly WebSource[];
  readonly markdown: string;
  readonly onOpenUrl?: ((url: string) => void) | undefined;
  readonly defaultExpanded?: boolean | undefined;
}

/**
 * Opens a web source URL via the injected handler or the Electron system
 * browser bridge. Never invokes `window.open`.
 */
export function openWebSource(url: string, onOpenUrl?: (url: string) => void): void {
  if (onOpenUrl !== undefined) {
    onOpenUrl(url);
    return;
  }
  void systemBrowser.open(url);
}

/** One clickable source domain pill carrying the full page title tooltip. */
export function WebSourceChip({
  source,
  onOpen,
}: {
  readonly source: WebSource;
  readonly onOpen: (url: string) => void;
}): ReactElement {
  return (
    <button
      type="button"
      data-web-source-url={source.url}
      title={source.title}
      onClick={() => onOpen(source.url)}
      className="inline-flex max-w-[14rem] cursor-[var(--cursor-interactive,pointer)] items-center gap-1 rounded-full border border-separator/80 bg-surface-secondary/70 px-2.5 py-0.5 text-micro text-muted outline-none hover:bg-surface-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-focus"
    >
      <span className="truncate">{source.domain}</span>
      <IconExternalLink aria-hidden className="size-2.5 shrink-0 opacity-70" stroke={1.8} />
    </button>
  );
}

/**
 * Collapsible strip of web sources consulted or cited for an assistant reply.
 * Shows cited sources first, up to 4 inline pills by default, with a `+N more`
 * disclosure toggle for additional sources.
 */
export function WebSourcesBar({
  sources,
  markdown,
  onOpenUrl,
  defaultExpanded = false,
}: WebSourcesBarProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const ordered = orderWebSources(sources, markdown);
  if (ordered.length === 0) return null;

  const hasMore = ordered.length > INLINE_LIMIT;
  const visible = expanded ? ordered : ordered.slice(0, INLINE_LIMIT);
  const hiddenCount = ordered.length - INLINE_LIMIT;
  const handleOpen = (url: string) => openWebSource(url, onOpenUrl);

  return (
    <div
      data-web-sources={ordered.length}
      role="region"
      aria-label={t('transcript.sources.count', { count: ordered.length })}
      className="mt-1 flex flex-wrap items-center gap-1.5 px-1"
    >
      <span className="inline-flex items-center gap-1 text-micro text-muted">
        <IconWorld aria-hidden className="size-3 shrink-0" stroke={1.8} />
        <span>{t('transcript.sources.label')}</span>
      </span>
      {visible.map((source) => (
        <WebSourceChip
          key={canonicalizeWebSourceUrl(source.url) ?? source.url}
          source={source}
          onOpen={handleOpen}
        />
      ))}
      {hasMore ? (
        <button
          type="button"
          data-web-sources-toggle
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          className="inline-flex cursor-[var(--cursor-interactive,pointer)] items-center rounded-full px-2 py-0.5 text-micro font-medium text-muted outline-none hover:bg-surface-secondary/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-focus"
        >
          {expanded
            ? t('transcript.sources.less')
            : t('transcript.sources.more', { count: hiddenCount })}
        </button>
      ) : null}
    </div>
  );
}
