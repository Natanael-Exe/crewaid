import { Button } from '@heroui/react';
import type { ReactNode } from 'react';
import type { Edition } from '@crewaid/shared';
import { useT } from '../i18n/i18n';
import { LaunchRoom } from './LaunchScreen';
import { launchCopy, type UnreachableCause } from './launchState';
import { useConnectionRetry } from './useConnectionRetry';

/**
 * The app cannot get through, and says whose side that is on.
 *
 * One screen for every startup step that needs the server, so a connection
 * lost while reading the plan reads the same as one lost while signing in. It
 * is the launch screen with words on it: the character is in the same place.
 */
export function ConnectionProblem({
  cause,
  edition,
  onRetry,
  children,
}: {
  readonly cause: UnreachableCause;
  readonly edition: Edition | null;
  readonly onRetry: () => Promise<void>;
  /** Other ways out, under the button. */
  readonly children?: ReactNode;
}) {
  const t = useT();
  const { retrying, retry } = useConnectionRetry(onRetry);
  const { title, body } = launchCopy({ kind: 'unreachable', cause }, edition);
  return (
    <LaunchRoom waving={false}>
      {/* Announced again when the cause changes under a scheduled retry. */}
      <div role="status" aria-live="polite" className="max-w-[400px]">
        <h1>{title}</h1>
        <p className="mt-2 text-callout leading-[21px] text-muted select-text">{body}</p>
      </div>
      <Button
        variant="primary"
        isDisabled={retrying}
        onPress={retry}
        className="mt-6 h-10 min-w-36 rounded-full px-6 text-callout font-medium"
      >
        {retrying ? t('launch.launchGate.connecting') : t('launch.planGate.tryAgain')}
      </Button>
      {children}
    </LaunchRoom>
  );
}
