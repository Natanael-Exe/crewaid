import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import { useEffect } from 'react';
import { useT } from '../../i18n/i18n';
import { IconButtonTooltip } from '../ui';
import { arrowStep } from './attachmentLayout';

export interface PreviewNavigation {
  /** Zero-based position among the message's previewable files. */
  readonly index: number;
  readonly total: number;
  /** Null at the first file. */
  readonly onPrevious: (() => void) | null;
  /** Null at the last file. */
  readonly onNext: (() => void) | null;
}

/** Controls that move a caret, a scrubber or a selection with the arrow keys. */
const OWNS_ARROWS = 'input, textarea, select, video, audio, [contenteditable], [role="menu"]';

function ownsArrows(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(OWNS_ARROWS) !== null) return true;
  // A wide table or code block scrolls sideways with the same keys.
  for (let node: Element | null = target; node !== null; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth) continue;
    const { overflowX } = getComputedStyle(node);
    if (overflowX === 'auto' || overflowX === 'scroll') return true;
  }
  return false;
}

/** Left and right step between files while a preview is open. */
export function usePreviewArrows(navigation: PreviewNavigation | undefined): void {
  useEffect(() => {
    if (navigation === undefined || navigation.total < 2) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const step = arrowStep({
        key: event.key,
        modified: event.altKey || event.ctrlKey || event.metaKey || event.shiftKey,
        rtl: document.documentElement.dir === 'rtl',
        targetOwnsArrows: event.defaultPrevented || ownsArrows(event.target),
      });
      if (step === null) return;
      const go = step === 1 ? navigation.onNext : navigation.onPrevious;
      if (go === null) return;
      event.preventDefault();
      go();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [navigation]);
}

/**
 * Previous, "2 of 5", next. The step at either end stays focusable rather than
 * disabled: reaching the last file would otherwise drop keyboard focus.
 */
export function PreviewStepper({ navigation }: { readonly navigation: PreviewNavigation }) {
  const t = useT();
  const { index, total, onPrevious, onNext } = navigation;
  return (
    <div className="flex shrink-0 items-center gap-0.5" data-preview-stepper>
      <IconButtonTooltip
        label={t('attachments.previousFile')}
        aria-disabled={onPrevious === null}
        onPress={() => onPrevious?.()}
        className="size-7 min-w-7 rounded-full p-0 text-muted aria-disabled:opacity-40"
      >
        <IconChevronLeft className="size-4 rtl:-scale-x-100" stroke={1.8} aria-hidden />
      </IconButtonTooltip>
      <span role="status" className="px-1 text-caption tabular-nums text-muted">
        {t('attachments.position', { index: index + 1, total })}
      </span>
      <IconButtonTooltip
        label={t('attachments.nextFile')}
        aria-disabled={onNext === null}
        onPress={() => onNext?.()}
        className="size-7 min-w-7 rounded-full p-0 text-muted aria-disabled:opacity-40"
      >
        <IconChevronRight className="size-4 rtl:-scale-x-100" stroke={1.8} aria-hidden />
      </IconButtonTooltip>
    </div>
  );
}
