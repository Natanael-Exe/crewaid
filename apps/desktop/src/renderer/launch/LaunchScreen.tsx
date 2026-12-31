import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from 'react';
import { useT } from '../i18n/i18n';
import { CrewaidCharacter } from './CrewaidCharacter';

type Hold = () => () => void;
const HoldContext = createContext<Hold | null>(null);

/**
 * Keep the launch screen up while `active`.
 *
 * A layout effect, so that a stage which finishes and the next one it mounts
 * swap their holds inside one commit and the screen never opens between them.
 */
export function useLaunchHold(active: boolean): void {
  const hold = useContext(HoldContext);
  useLayoutEffect(() => (active ? hold?.() : undefined), [active, hold]);
}

/**
 * The one loading screen between opening the app and using it.
 *
 * It covers its children rather than replacing them, because the last stage is
 * the shell itself, which has to be mounted to load. Each stage holds the
 * screen up through `useLaunchHold` instead of drawing a loading state, so
 * there is one element for the whole start and nothing to flash between steps.
 */
export function LaunchScreen({ children }: { readonly children: ReactNode }) {
  const t = useT();
  // Null until the first commit, whose holds are not counted yet.
  const [holds, setHolds] = useState<number | null>(null);
  const hold = useCallback<Hold>(() => {
    setHolds((count) => (count ?? 0) + 1);
    return () => setHolds((count) => (count ?? 1) - 1);
  }, []);
  useLayoutEffect(() => setHolds((count) => count ?? 0), []);
  const open = holds === null || holds > 0;

  return (
    <HoldContext.Provider value={hold}>
      {children}
      <div className="crewaid-launch" data-open={open}>
        <LaunchRoom waving>
          <p role="status" aria-live="polite" className="crewaid-launch-label">
            {open ? t('launch.launchGate.connecting') : null}
          </p>
        </LaunchRoom>
      </div>
    </HoldContext.Provider>
  );
}

/**
 * One flat colour with the character on it, and whatever is said under it.
 *
 * The character's place depends on the window alone, never on the words, so it
 * does not move when loading turns into a message.
 */
export function LaunchRoom({
  waving,
  children,
}: {
  readonly waving: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <div className="crewaid-launch-room">
      {/* The shell's title bars are not here, and Electron's frame is hidden. */}
      <div className="window-drag absolute inset-x-0 top-0 h-12" />
      <CrewaidCharacter waving={waving} />
      {children}
    </div>
  );
}

/** What a stage renders while it holds the launch screen, which covers it. */
export function LaunchBackdrop() {
  return <div className="crewaid-launch-room" aria-busy />;
}
