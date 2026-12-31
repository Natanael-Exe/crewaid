import { Button, Spinner } from '@heroui/react';
import { IconWifiOff } from '@tabler/icons-react';
import { useT } from '../i18n/i18n';
import type { ConnectionHealth } from './useConnectionHealth';

/**
 * The app lost its connection while someone was working, and says whose side
 * that is on. One line for the whole window, since every view needs the server.
 *
 * It is a row of the room rather than a layer over it, so it never covers what
 * the person was reading. The live region stays mounted while there is nothing
 * to say: a region added together with its words is often not read out.
 */
export function ConnectionNotice({
  health,
  onRetry,
}: {
  readonly health: ConnectionHealth;
  readonly onRetry: () => void;
}) {
  const t = useT();
  const text = {
    live: null,
    offline: t('connection.notice.offline'),
    reconnecting: t('connection.notice.reconnecting'),
    trouble: t('connection.notice.trouble'),
  }[health];
  return (
    <div
      role="status"
      aria-live="polite"
      data-connection-health={health}
      className={text === null ? 'sr-only' : 'flex shrink-0 justify-center'}
    >
      {text === null ? null : (
        <div className="flex min-h-9 max-w-full items-center gap-2.5 rounded-full bg-surface px-4 py-1.5 text-footnote text-foreground shadow-surface">
          {health === 'offline' ? (
            <IconWifiOff aria-hidden className="size-4 shrink-0 text-warning" stroke={1.8} />
          ) : (
            <Spinner size="sm" aria-hidden="true" />
          )}
          <span className="min-w-0">{text}</span>
          {/* Offline, there is nothing to try: the app reconnects by itself the
              moment the computer has a network again. */}
          {health === 'trouble' ? (
            <Button
              variant="secondary"
              size="sm"
              onPress={onRetry}
              className="-me-2 h-7 shrink-0 rounded-full px-3 text-caption font-medium"
            >
              {t('transcript.tryAgain')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}
