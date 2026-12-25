import { useCallback, useEffect, useState } from 'react';
import type { WorkflowChainSummary } from '@crewaid/shared';
import { listWorkflows, stopWorkflow, wrapUpWorkflow, type ApiClient } from '../api';
import { runMutation, type BotMutation } from './botMutation';

const NO_CHAINS: readonly WorkflowChainSummary[] = [];

/**
 * The workflows running over the open conversation, and what the person can do
 * to one. `refreshKey` changes when they may have moved.
 */
export function useBotWorkflows(
  client: ApiClient,
  botId: string | null,
  refreshKey: string,
): {
  readonly chains: readonly WorkflowChainSummary[];
  readonly busyChainId: string | null;
  readonly stop: (chainId: string) => Promise<BotMutation<void>>;
  readonly wrapUp: (chainId: string) => Promise<BotMutation<void>>;
} {
  // Held with the bot it was read for: a slow answer about the last bot then
  // has nowhere to show, whichever request it was the answer to.
  const [loaded, setLoaded] = useState<{
    readonly botId: string;
    readonly chains: readonly WorkflowChainSummary[];
  } | null>(null);
  const [busyChainId, setBusyChainId] = useState<string | null>(null);

  const load = useCallback(
    async (of: string, signal?: AbortSignal) => {
      try {
        const { chains } = await listWorkflows(client, of, signal);
        if (signal?.aborted) return;
        setLoaded((current) =>
          // A refresh for a bot already left must not evict the open one's.
          signal === undefined && current !== null && current.botId !== of
            ? current
            : { botId: of, chains },
        );
      } catch {
        // The last list stays; the next change of status asks again.
      }
    },
    [client],
  );

  useEffect(() => {
    if (botId === null) return;
    const controller = new AbortController();
    void load(botId, controller.signal);
    return () => controller.abort();
  }, [botId, refreshKey, load]);

  const act = useCallback(
    async (
      request: typeof stopWorkflow | typeof wrapUpWorkflow,
      chainId: string,
    ): Promise<BotMutation<void>> => {
      if (botId === null) return { ok: true, value: undefined };
      setBusyChainId(chainId);
      const result = await runMutation(async () => {
        await request(client, botId, chainId);
      });
      setBusyChainId((busy) => (busy === chainId ? null : busy));
      void load(botId);
      return result;
    },
    [botId, client, load],
  );
  const stop = useCallback((chainId: string) => act(stopWorkflow, chainId), [act]);
  const wrapUp = useCallback((chainId: string) => act(wrapUpWorkflow, chainId), [act]);

  return {
    chains: loaded !== null && loaded.botId === botId ? loaded.chains : NO_CHAINS,
    busyChainId,
    stop,
    wrapUp,
  };
}
