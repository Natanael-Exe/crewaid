import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { TurnActivity } from '../../state/chatReducer';
import {
  distanceFromBottom,
  followTarget,
  followsAfterScroll,
  isPinned,
  nearOlderHistory,
  REPLY_TOP_GAP_PX,
  showsJumpButton,
} from '../../state/transcriptScroll';
import { hasBubble, textOfPart, toTranscriptRows, workReceiptOf } from '../../state/transcriptRows';
import type { TranscriptMessage } from '../../state/viewTypes';
import {
  enteringMessageIds,
  rememberMessages,
  type EntranceHistory,
} from '../../styles/messageEntrance';
import type { PendingVoiceNote } from '../../voice/useVoiceOutbox';

/** The row entrances in room.css: a sent message rises from the composer, a reply settles in. */
const ENTRANCE_ANIMATIONS: ReadonlySet<string> = new Set(['crewaid-message-in', 'crewaid-send-in']);

/**
 * Dispatched, bubbling, by a transcript element the person is about to open in
 * place. A following view then holds at that element's top instead of chasing
 * the new bottom past the control they just used.
 */
export const EXPAND_EVENT = 'crewaid:expand';

/** How long a jumped-to message stays highlighted before fading. */
const FOCUS_MARK_MS = 2400;

/**
 * Whether a transcript row counts as a reply the person reads — matching
 * unread counts (D-259): only `'reply'` and `'ask'` rows count, never steps,
 * receipts, output-only rows, notices, or the person's own messages.
 */
export function isReplyMessage(message: TranscriptMessage): boolean {
  if (message.author !== 'BOT' || message.live === true) return false;
  if (workReceiptOf(message) !== undefined) return false;
  if (message.display !== undefined) {
    return message.display === 'reply' || message.display === 'ask';
  }
  return message.parts.some((part) => part.type === 'text' && textOfPart(part).trim() !== '');
}

/**
 * The first reply or ask newer than `lastReadAt`, for placing the "New messages"
 * divider and opening the thread there (D-259). Returns null when `lastReadAt`
 * is null or no reply arrived after it.
 */
export function firstUnreadReplyId(
  messages: readonly TranscriptMessage[],
  lastReadAt: Date | null,
): string | null {
  if (lastReadAt === null) return null;
  const cutoff = lastReadAt.getTime();
  if (Number.isNaN(cutoff)) return null;
  const found = messages.find((message) => isReplyMessage(message) && message.createdAt > cutoff);
  return found?.id ?? null;
}

export function resolveFocusMessageId(
  messages: readonly TranscriptMessage[],
  focusMessageId: string,
): string;
export function resolveFocusMessageId(
  messages: readonly TranscriptMessage[],
  focusMessageId: string | null | undefined,
  lastReadAt?: Date | null,
): string | null;
export function resolveFocusMessageId(
  messages: readonly TranscriptMessage[],
  focusMessageId: string | null | undefined,
  lastReadAt?: Date | null,
): string | null {
  if (focusMessageId != null) {
    return (
      messages.find((message) => message.foldedMessageIds?.includes(focusMessageId))?.id ??
      focusMessageId
    );
  }
  return lastReadAt != null ? firstUnreadReplyId(messages, lastReadAt) : null;
}

export type InitialScrollPlan =
  | { readonly kind: 'message'; readonly messageId: string }
  | { readonly kind: 'offset'; readonly scrollTop: number }
  | { readonly kind: 'bottom' };

/**
 * Decides where a conversation opens: unread divider first (Task 14),
 * remembered scroll offset second (Task 13), bottom otherwise.
 */
export function resolveInitialScroll(input: {
  readonly unreadMessageId?: string | null | undefined;
  readonly savedScrollTop?: number | null | undefined;
}): InitialScrollPlan {
  if (input.unreadMessageId != null) {
    return { kind: 'message', messageId: input.unreadMessageId };
  }
  if (input.savedScrollTop !== null && input.savedScrollTop !== undefined) {
    return { kind: 'offset', scrollTop: Math.max(0, input.savedScrollTop) };
  }
  return { kind: 'bottom' };
}

export interface UseTranscriptScrollOptions {
  botId: string;
  messages: readonly TranscriptMessage[];
  historyLoaded: boolean;
  hasOlderMessages: boolean;
  loadingOlder: boolean;
  olderHistoryError: string | null;
  showBotWork: boolean;
  activity: TurnActivity | undefined;
  approvalCount: number;
  pendingVoiceNotes: readonly PendingVoiceNote[] | undefined;
  focusMessageId: string | null | undefined;
  onFocused: (() => void) | undefined;
  onReachTop: (() => void) | undefined;
  /** Remembered scroll offset from ThreadStore; null = open at bottom. */
  initialScrollTop?: number | null | undefined;
  /** Called as the operator scrolls so switching bots remembers the offset. */
  onScrollTopChange?: ((scrollTop: number | null) => void) | undefined;
  /** First unread reply id (D-259); takes precedence over saved scrollTop on open. */
  unreadReplyId?: string | null | undefined;
  /** True once live hydrate has settled (false while painting cached snapshot). */
  liveHydrated?: boolean | undefined;
}

export interface UseTranscriptScrollResult {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  showJumpButton: boolean;
  /** Replies that arrived while the person was scrolled up. */
  newReplies: number;
  jumpToBottom: (behavior: ScrollBehavior) => void;
  requestOlder: () => void;
  handleScroll: (event: { currentTarget: HTMLDivElement }) => void;
  handleScrollEnd: (event: { currentTarget: HTMLDivElement }) => void;
}

/**
 * Manages transcript scroll anchoring, tail following, jump-to-latest state,
 * viewport backfilling for hidden-only pages, older-page anchor restoration,
 * unified resize observation, and jump-to-message focus highlighting.
 */
export function useTranscriptScroll({
  botId,
  messages,
  historyLoaded,
  hasOlderMessages,
  loadingOlder,
  olderHistoryError,
  showBotWork,
  activity,
  approvalCount,
  pendingVoiceNotes,
  focusMessageId,
  onFocused,
  onReachTop,
  initialScrollTop,
  onScrollTopChange,
  unreadReplyId,
  liveHydrated,
}: UseTranscriptScrollOptions): UseTranscriptScrollResult {
  const effectiveLiveHydrated = liveHydrated ?? historyLoaded;
  const hasActivity = activity !== undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const onScrollTopChangeRef = useRef(onScrollTopChange);
  onScrollTopChangeRef.current = onScrollTopChange;

  const [distance, setDistance] = useState(0);
  const [newReplies, setNewReplies] = useState(0);
  // Kept in a ref rather than state so layout-effect pins never lag behind a re-render.
  const following = useRef(true);
  const lastScrollTop = useRef(0);
  // Suppresses user-scroll detection while a smooth programmatic jump animates.
  const jumping = useRef(false);
  // The newest bot row that arrived while following, or the element the person
  // just opened; the follow holds at its first line once it outgrows the view
  // (see `followTarget`).
  const readingAnchor = useRef<string | HTMLElement | null>(null);
  const setFollowing = useCallback((value: boolean) => {
    following.current = value;
    // While following, the layout effects and ResizeObserver own the scroll.
    // A browser anchor can move it upward as lazy rows change height, which
    // the scroll handler would otherwise interpret as the reader scrolling up.
    scrollRef.current?.toggleAttribute('data-following-tail', value);
  }, []);

  // Highlight timers outlive the focus effect because `onFocused` clears `focusMessageId` immediately.
  const unmarkTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = unmarkTimers.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (focusMessageId === null || focusMessageId === undefined) return;
    const resolvedId = resolveFocusMessageId(messages, focusMessageId);
    const el = scrollRef.current?.querySelector<HTMLElement>(
      `[data-message="${CSS.escape(resolvedId)}"]`,
    );
    if (el === null || el === undefined) return;
    setFollowing(false);
    el.scrollIntoView({ block: 'center' });
    el.dataset['focused'] = 'true';
    const timer = setTimeout(() => {
      delete el.dataset['focused'];
      unmarkTimers.current.delete(timer);
    }, FOCUS_MARK_MS);
    unmarkTimers.current.add(timer);
    onFocused?.();
  }, [focusMessageId, messages, onFocused, setFollowing]);

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const anchor = readingAnchor.current;
    const row =
      typeof anchor === 'string'
        ? (contentRef.current?.querySelector<HTMLElement>(
            `[data-motion-message="${CSS.escape(anchor)}"]`,
          ) ?? null)
        : anchor?.isConnected === true
          ? anchor
          : null;
    let reply: { top: number; height: number } | null = null;
    if (row !== null) {
      const top = row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      // An opened element carries the control that closes it at its top, which
      // whatever sits below the element can push out of view as well.
      const height = typeof anchor === 'string' ? row.offsetHeight : el.scrollHeight - top;
      reply = { top, height };
    }
    const target = followTarget(el, reply);
    el.scrollTop = target.top;
    lastScrollTop.current = el.scrollTop;
    if (target.holds) {
      setFollowing(false);
      readingAnchor.current = null;
      setDistance(distanceFromBottom(el));
    } else {
      setDistance(0);
    }
  }, [setFollowing]);

  const jumpToBottom = useCallback(
    (behavior: ScrollBehavior) => {
      const el = scrollRef.current;
      if (el === null) return;
      setFollowing(true);
      readingAnchor.current = null;
      if (behavior === 'smooth') jumping.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior });
      lastScrollTop.current = el.scrollTop;
      setDistance(0);
      setNewReplies(0);
      onScrollTopChangeRef.current?.(null);
    },
    [setFollowing],
  );

  // Runs before the pin below so a reply that lands in one piece is anchored
  // in the same commit, instead of being pinned to its end and pulled back.
  // A new message from the person always returns the view to the tail; a new
  // bot row becomes the reading anchor while the view is following.
  // Rows also animate in once after initial hydration unless motion is reduced.
  const entranceHistory = useRef<EntranceHistory | null>(null);
  const wasLiveHydrated = useRef<boolean>(effectiveLiveHydrated);
  useLayoutEffect(() => {
    if (!historyLoaded) return;
    const justSettledLive = effectiveLiveHydrated && !wasLiveHydrated.current;
    wasLiveHydrated.current = effectiveLiveHydrated;
    // While painting cached history, or on the commit where live hydrate merges
    // over a cached snapshot, adopt the ids silently: history rows must neither
    // animate in as new nor inflate the scrolled-up reply counter (D-259).
    if (!effectiveLiveHydrated || justSettledLive) {
      entranceHistory.current = rememberMessages(botId, messages);
      return;
    }
    const entering = enteringMessageIds(entranceHistory.current, botId, messages, historyLoaded);
    entranceHistory.current = rememberMessages(botId, messages);
    if (entering.length === 0) return;
    const byId = new Map(messages.map((message) => [message.id, message]));
    let arrivedWhileAway = 0;
    for (const id of entering) {
      const msg = byId.get(id);
      const author = msg?.author;
      if (author === 'USER') {
        setFollowing(true);
        setNewReplies(0);
        readingAnchor.current = null;
      } else if (author === 'BOT' && following.current) {
        readingAnchor.current = id;
      } else if (msg !== undefined && !following.current && isReplyMessage(msg)) {
        arrivedWhileAway += 1;
      }
    }
    if (arrivedWhileAway > 0) setNewReplies((count) => count + arrivedWhileAway);
    if (
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset['reduceMotion'] === 'true'
    )
      return;
    for (const id of entering) {
      const row = contentRef.current?.querySelector<HTMLElement>(
        `[data-motion-message="${CSS.escape(id)}"]`,
      );
      if (row === null || row === undefined) continue;
      row.dataset['messageEnter'] = 'true';
      const finish = (event: AnimationEvent) => {
        // Ignore child animations (mascots/spinners); only the row's entrance clears the flag.
        if (event.target !== row || !ENTRANCE_ANIMATIONS.has(event.animationName)) return;
        delete row.dataset['messageEnter'];
        row.removeEventListener('animationend', finish);
        row.removeEventListener('animationcancel', finish);
      };
      row.addEventListener('animationend', finish);
      row.addEventListener('animationcancel', finish);
    }
  }, [botId, historyLoaded, effectiveLiveHydrated, messages, setFollowing]);

  // Layout effect so streamed tokens and new tail prompts paint already pinned.
  useLayoutEffect(() => {
    if (!following.current) return;
    pinToBottom();
  }, [pinToBottom, messages, hasActivity, approvalCount, pendingVoiceNotes]);

  // Pages with only hidden thinking/tool rows produce no overflow to trigger a scroll
  // event; backfill one page per oldest boundary until the viewport has scrollable slack.
  const filledBoundary = useRef<string | null>(null);
  useEffect(() => {
    filledBoundary.current = null;
  }, [botId]);

  const fillViewportRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (
      !historyLoaded ||
      !hasOlderMessages ||
      loadingOlder ||
      olderHistoryError !== null ||
      scroller === null ||
      content === null ||
      onReachTop === undefined
    ) {
      fillViewportRef.current = () => undefined;
      return;
    }
    const boundary = `${botId}:${messages[0]?.id ?? ''}:${showBotWork}`;
    // Even with "Show thinking and actions" on, an expanded work receipt can
    // exceed viewport height while leaving no user turn or reply visible yet.
    const lacksSpeech = !messages.some(
      (message) =>
        message.author === 'USER' ||
        (message.attachments?.length ?? 0) > 0 ||
        hasBubble(toTranscriptRows(message.parts)),
    );
    const fill = () => {
      if (
        filledBoundary.current === boundary ||
        scroller.clientHeight === 0 ||
        (!lacksSpeech && scroller.scrollHeight > scroller.clientHeight + 120)
      )
        return;
      filledBoundary.current = boundary;
      onReachTop();
    };
    fillViewportRef.current = fill;
    fill();
    return () => {
      fillViewportRef.current = () => undefined;
    };
  }, [
    botId,
    historyLoaded,
    hasOlderMessages,
    loadingOlder,
    olderHistoryError,
    messages,
    showBotWork,
    onReachTop,
  ]);

  // Preserve the first visible row when prepending older pages; native scroll
  // anchoring alone drifts across `content-visibility: auto` rows.
  const olderAnchor = useRef<{ id: string; top: number; boundary: string | undefined } | null>(
    null,
  );
  const rememberOlderAnchor = () => {
    const scroller = scrollRef.current;
    if (scroller !== null && !following.current) {
      const top = scroller.getBoundingClientRect().top;
      const row = [...scroller.querySelectorAll<HTMLElement>('[data-motion-message]')].find(
        (node) => node.getBoundingClientRect().bottom > top,
      );
      const motionId = row?.dataset['motionMessage'];
      if (row !== undefined && motionId !== undefined) {
        olderAnchor.current = {
          id: motionId,
          top: row.getBoundingClientRect().top - top,
          boundary: messages[0]?.id,
        };
      }
    }
  };

  const requestOlder = () => {
    if (!hasOlderMessages || loadingOlder || onReachTop === undefined) return;
    rememberOlderAnchor();
    onReachTop();
  };

  useLayoutEffect(() => {
    const anchor = olderAnchor.current;
    if (anchor === null || anchor.boundary === messages[0]?.id) return;
    olderAnchor.current = null;
    const scroller = scrollRef.current;
    const row = contentRef.current?.querySelector<HTMLElement>(
      `[data-motion-message="${CSS.escape(anchor.id)}"]`,
    );
    if (scroller === null || row === undefined || row === null || following.current) return;
    scroller.scrollTop +=
      row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
    lastScrollTop.current = scroller.scrollTop;
  }, [messages]);

  useEffect(() => {
    const content = contentRef.current;
    if (content === null) return;
    const onExpand = (event: Event) => {
      if (following.current && event.target instanceof HTMLElement)
        readingAnchor.current = event.target;
    };
    content.addEventListener(EXPAND_EVENT, onExpand);
    return () => content.removeEventListener(EXPAND_EVENT, onExpand);
  }, []);

  // Single ResizeObserver handles both async content growth (media/reflow) and pane resizes.
  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (content === null || scroller === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      fillViewportRef.current();
      if (following.current && !jumping.current) {
        pinToBottom();
      } else if (!jumping.current) {
        const next = distanceFromBottom(scroller);
        setDistance((previous) =>
          showsJumpButton(previous) === showsJumpButton(next) ? previous : next,
        );
      }
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [pinToBottom]);

  // Land on the unread divider, the remembered position, or the newest message
  // whenever switching bots. A cached paint lands immediately; if live hydrate
  // later brings unread replies (and the reader hasn't manually scrolled),
  // re-land on the unread divider so unread > savedScrollTop > bottom holds.
  const landedFor = useRef<{ botId: string; stage: 'cached' | 'final' } | null>(null);
  const userScrolledFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const landed = landedFor.current?.botId === botId ? landedFor.current : null;
    if (landed?.stage === 'final') return;
    const el = scrollRef.current;
    if (el === null) return;
    if (landed?.stage === 'cached') {
      if (!effectiveLiveHydrated) return;
      // Live hydrate settled after a cached paint: only re-land if unread replies arrived
      // and the user has not scrolled manually.
      if (userScrolledFor.current !== botId && unreadReplyId != null) {
        const target =
          contentRef.current?.querySelector<HTMLElement>('[data-unread-divider]') ??
          contentRef.current?.querySelector<HTMLElement>(
            `[data-message="${CSS.escape(unreadReplyId)}"]`,
          );
        if (target !== null && target !== undefined) {
          readingAnchor.current = null;
          const top =
            target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
          el.scrollTop = Math.max(0, top - REPLY_TOP_GAP_PX);
          lastScrollTop.current = el.scrollTop;
          const nextDistance = distanceFromBottom(el);
          setFollowing(isPinned(nextDistance));
          setDistance(nextDistance);
        }
      }
      landedFor.current = { botId, stage: 'final' };
      return;
    }
    const plan = resolveInitialScroll({
      unreadMessageId: unreadReplyId,
      savedScrollTop: initialScrollTop,
    });
    const nextStage: 'cached' | 'final' = effectiveLiveHydrated ? 'final' : 'cached';
    if (plan.kind === 'message') {
      const target =
        contentRef.current?.querySelector<HTMLElement>('[data-unread-divider]') ??
        contentRef.current?.querySelector<HTMLElement>(
          `[data-message="${CSS.escape(plan.messageId)}"]`,
        );
      if (target !== null && target !== undefined) {
        readingAnchor.current = null;
        const top =
          target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
        el.scrollTop = Math.max(0, top - REPLY_TOP_GAP_PX);
        lastScrollTop.current = el.scrollTop;
        const nextDistance = distanceFromBottom(el);
        setFollowing(isPinned(nextDistance));
        setDistance(nextDistance);
        landedFor.current = { botId, stage: nextStage };
        return;
      }
    }
    if (plan.kind === 'offset') {
      if (messages.length === 0) return;
      readingAnchor.current = null;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(plan.scrollTop, maxTop);
      lastScrollTop.current = el.scrollTop;
      const nextDistance = distanceFromBottom(el);
      setFollowing(isPinned(nextDistance));
      setDistance(nextDistance);
      landedFor.current = { botId, stage: nextStage };
      return;
    }
    setFollowing(true);
    setNewReplies(0);
    readingAnchor.current = null;
    pinToBottom();
    if (messages.length > 0 || effectiveLiveHydrated) {
      landedFor.current = { botId, stage: nextStage };
    }
  }, [
    botId,
    messages,
    unreadReplyId,
    initialScrollTop,
    effectiveLiveHydrated,
    pinToBottom,
    setFollowing,
  ]);

  // Persist the final scroll position when unmounting (switching away).
  useEffect(
    () => () => {
      if (landedFor.current?.botId !== botId) return;
      onScrollTopChangeRef.current?.(following.current ? null : lastScrollTop.current);
    },
    [botId],
  );

  const handleScroll = (event: { currentTarget: HTMLDivElement }) => {
    const el = event.currentTarget;
    if (jumping.current) {
      lastScrollTop.current = el.scrollTop;
      return;
    }
    userScrolledFor.current = botId;
    const next = distanceFromBottom(el);
    setDistance((previous) =>
      showsJumpButton(previous) === showsJumpButton(next) ? previous : next,
    );
    const nextFollowing = followsAfterScroll({
      following: following.current,
      distance: next,
      scrollTop: el.scrollTop,
      lastScrollTop: lastScrollTop.current,
    });
    setFollowing(nextFollowing);
    if (nextFollowing) setNewReplies(0);
    lastScrollTop.current = el.scrollTop;
    if (landedFor.current?.botId === botId) {
      onScrollTopChangeRef.current?.(nextFollowing ? null : el.scrollTop);
    }
    // Update the anchor while loading because trackpad momentum continues mid-request.
    if (loadingOlder) rememberOlderAnchor();
    if (olderHistoryError === null && nearOlderHistory(el)) requestOlder();
  };

  const handleScrollEnd = (event: { currentTarget: HTMLDivElement }) => {
    if (!jumping.current) return;
    jumping.current = false;
    const el = event.currentTarget;
    lastScrollTop.current = el.scrollTop;
    setDistance(distanceFromBottom(el));
    if (landedFor.current?.botId === botId) {
      onScrollTopChangeRef.current?.(following.current ? null : el.scrollTop);
    }
  };

  return {
    scrollRef,
    contentRef,
    showJumpButton: showsJumpButton(distance),
    newReplies,
    jumpToBottom,
    requestOlder,
    handleScroll,
    handleScrollEnd,
  };
}
