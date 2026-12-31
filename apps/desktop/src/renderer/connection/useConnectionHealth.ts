import { useEffect, useState } from 'react';
import { authBridge } from '../bridge';
import type { AuthStatus } from '../../signIn';
import type { WsConnectionState } from './wsClient';

/**
 * How the app's connection is doing, in the terms a person would use.
 *
 * - `offline`: this computer has no way out. The server is not the problem.
 * - `reconnecting`: the server cannot be reached, for now.
 * - `trouble`: the same, for long enough that waiting quietly is not an answer.
 */
export type ConnectionHealth = 'live' | 'offline' | 'reconnecting' | 'trouble';

/** A drop shorter than this repairs itself before anyone could read about it. */
const BLIP_MS = 2_000;
const TROUBLE_AFTER_MS = 30_000;

/**
 * Follows the live socket, and asks the main process whose side a drop is on.
 *
 * The socket alone cannot say: a browser reports every failure the same way.
 * The main process makes the same request the launch screen classifies, so
 * both name a lost network by the same rule, including Wi-Fi that is joined
 * but leads nowhere and a server that needs no internet at all.
 */
export function useConnectionHealth(
  connection: WsConnectionState,
  ask: () => Promise<AuthStatus> = authBridge.status,
): ConnectionHealth {
  const live = connection.status === 'connected';
  const [offline, setOffline] = useState(false);
  const [waited, setWaited] = useState<'blip' | 'reconnecting' | 'trouble'>('blip');

  useEffect(() => {
    if (live) {
      setWaited('blip');
      return undefined;
    }
    const timers = [
      setTimeout(() => setWaited('reconnecting'), BLIP_MS),
      setTimeout(() => setWaited('trouble'), TROUBLE_AFTER_MS),
    ];
    return () => timers.forEach(clearTimeout);
  }, [live]);

  // Asked again at every attempt and when the computer drops off the network:
  // a network can come back to a server that is away, and the other way round.
  useEffect(() => {
    if (live) {
      setOffline(false);
      return undefined;
    }
    let version = 0;
    const check = () => {
      const current = ++version;
      void ask()
        .then((status) => {
          if (version === current) {
            setOffline(status.status === 'error' && status.code === 'OFFLINE');
          }
        })
        .catch(() => undefined);
    };
    check();
    window.addEventListener('offline', check);
    return () => {
      version += 1;
      window.removeEventListener('offline', check);
    };
  }, [live, connection.status, connection.attempt, ask]);

  if (live) return 'live';
  if (offline) return 'offline';
  return waited === 'blip' ? 'live' : waited;
}
