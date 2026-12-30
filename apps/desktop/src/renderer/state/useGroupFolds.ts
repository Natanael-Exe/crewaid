import { useCallback, useMemo, useRef, useState } from 'react';
import type { BotGroup } from '@crewaid/shared';
import type { BotMutation, ChatController } from './useChat';

/**
 * Folding a sidebar group, drawn at the click and saved behind it.
 *
 * The server keeps the fold so it follows the account, but nothing about
 * opening a group waits on it: its bots are already here. What was asked for
 * covers the server's value until the write settles, and a refused write
 * leaves the server's value showing.
 */
export function useGroupFolds(
  groups: readonly BotGroup[],
  saveGroup: ChatController['saveGroup'],
): {
  readonly groups: readonly BotGroup[];
  readonly foldGroup: (groupId: string, collapsed: boolean) => Promise<BotMutation<unknown>>;
} {
  const [asked, setAsked] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // The fold last asked for, of each group with a write out. One write per group
  // at a time: two at once could reach the server in either order.
  const saving = useRef(new Map<string, boolean>());

  const foldGroup = useCallback(
    async (groupId: string, collapsed: boolean): Promise<BotMutation<unknown>> => {
      const wanted = saving.current;
      const underWay = wanted.has(groupId);
      wanted.set(groupId, collapsed);
      setAsked((held) => new Map(held).set(groupId, collapsed));
      // The write that is out sends this one next, and reports for both.
      if (underWay) return { ok: true, value: undefined };

      let sent = collapsed;
      let result = await saveGroup(groupId, { collapsed: sent });
      while (result.ok && wanted.get(groupId) !== sent) {
        sent = !sent;
        result = await saveGroup(groupId, { collapsed: sent });
      }
      wanted.delete(groupId);
      setAsked((held) => {
        const next = new Map(held);
        next.delete(groupId);
        return next;
      });
      return result;
    },
    [saveGroup],
  );

  const shown = useMemo(
    () =>
      asked.size === 0
        ? groups
        : groups.map((group) => {
            const collapsed = asked.get(group.id);
            return collapsed === undefined ? group : { ...group, collapsed };
          }),
    [asked, groups],
  );
  return { groups: shown, foldGroup };
}
