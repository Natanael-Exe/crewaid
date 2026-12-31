import { useCallback, useEffect, useState } from 'react';
import type { LoadStatus } from '../state/chatReducer';
import { useLaunchHold } from './LaunchScreen';

/** A slow history must not keep a working app hidden; the shell loads the rest in place. */
const SHELL_WAIT_MS = 4000;

export type ShellProgress = {
  readonly botsStatus: LoadStatus;
  readonly botCount: number;
  /** False while Work covers the conversation. */
  readonly chatVisible: boolean;
  /** Whether the picked bot has a conversation, or null before one is picked. */
  readonly hasThread: boolean | null;
  readonly endpointStatus: 'loading' | 'ready' | 'failed';
  readonly conversationShown: boolean;
};

/** Whether the shell has something to show, or a reason why not that it words itself. */
export function shellHasOpened(progress: ShellProgress): boolean {
  if (progress.botsStatus === 'error') return true;
  if (progress.botsStatus !== 'ready') return false;
  if (progress.botCount === 0 || !progress.chatVisible) return true;
  if (progress.hasThread === null) return false;
  if (!progress.hasThread || progress.endpointStatus === 'failed') return true;
  return progress.conversationShown;
}

/**
 * Hold the launch screen until the shell first opens, and never again: a later
 * reload or a switch of conversation is the shell's own to show.
 */
export function useShellLaunch(progress: Omit<ShellProgress, 'conversationShown'>): {
  readonly onConversationShown: () => void;
} {
  const [conversationShown, setConversationShown] = useState(false);
  const [opened, setOpened] = useState(false);
  const ready = shellHasOpened({ ...progress, conversationShown });
  useEffect(() => {
    if (ready) setOpened(true);
  }, [ready]);
  useEffect(() => {
    const giveUp = setTimeout(() => setOpened(true), SHELL_WAIT_MS);
    return () => clearTimeout(giveUp);
  }, []);
  useLaunchHold(!opened);
  return { onConversationShown: useCallback(() => setConversationShown(true), []) };
}
