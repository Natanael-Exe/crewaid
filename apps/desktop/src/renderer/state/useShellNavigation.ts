import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { DeliverableView, SandboxState } from '@crewaid/shared';
import { getDeliverable, type ApiClient } from '../api';
import type { SearchTarget } from '../work/SearchPalette';
import { ALL_PROJECTS, type ProjectScope, type WorkView } from '../work/workState';

export type MessageFocus = {
  readonly botId: string;
  readonly messageId: string;
  readonly pages: number;
};

export type ExchangeFocus = {
  readonly botId: string;
  readonly chainId: string | null;
  readonly timestamp: number;
  readonly excerpt: string;
};

export type ReturnPosition = {
  readonly botId: string;
  readonly botName: string;
  readonly messageId: string;
};

/**
 * The Work records open in the rail. It shows the first there is of task,
 * deliverable and goal; the ones beneath are what closing it goes back to.
 *
 * One value rather than a state for each, so a move says everything that is
 * open afterwards and cannot leave a record from before it on top.
 */
type WorkDetail = {
  readonly taskId: string | null;
  readonly deliverable: DeliverableView | null;
  readonly goalId: string | null;
};
const NOTHING_OPEN: WorkDetail = { taskId: null, deliverable: null, goalId: null };

/** The Work page on screen, and the one bot it was opened for, if any. */
type WorkPage = { readonly view: WorkView | null; readonly botId: string | null };
const NO_WORK_PAGE: WorkPage = { view: null, botId: null };

/**
 * Where the right rail starts when the user has not chosen for themselves.
 *
 * The live computer is the one thing in the rail Hark-style calm must not
 * hide, so a bot whose computer is running or starting opens with the rail
 * out. A new account (the welcome conversation leads) and a bot with no
 * computer running open with it tucked away.
 */
export function railStartsCollapsed({
  welcoming,
  computer,
}: {
  readonly welcoming: boolean;
  /** The selected bot's computer; `null` when it has none. */
  readonly computer: SandboxState | null;
}): boolean {
  return welcoming || computer === null || computer === 'STOPPED';
}

function readRailPreference(key: string): boolean | null {
  try {
    const stored = localStorage.getItem(key);
    return stored === 'true' ? true : stored === 'false' ? false : null;
  } catch {
    return null;
  }
}

/**
 * Navigation, active bot/work selection, and right-rail state for the desktop shell.
 * Kept out of App.tsx so routing transitions stay cohesive and testable.
 */
const selectedBotKey = (userId: string) => `crewaid.selected-bot.${userId}`;
const railPreferenceKey = (userId: string) => `crewaid.rail-collapsed.${userId}`;

export function clearSavedShellNavigation(userId: string): void {
  try {
    localStorage.removeItem(selectedBotKey(userId));
    localStorage.removeItem(railPreferenceKey(userId));
  } catch {
    /* The account operation succeeds even if this window cannot use storage. */
  }
}

export function useShellNavigation({
  userId,
  client,
  welcoming,
}: {
  readonly userId: string;
  readonly client: ApiClient;
  /** A new account's welcome conversation is showing. */
  readonly welcoming: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(selectedBotKey(userId));
    } catch {
      return null;
    }
  });
  useEffect(() => {
    if (!selectedId) return;
    try {
      localStorage.setItem(selectedBotKey(userId), selectedId);
    } catch {
      /* Session selection remains usable without storage. */
    }
  }, [selectedId, userId]);

  // The rail's state, in order of precedence:
  //  1. `opened` — the user just opened something that lives in the rail (a
  //     task, a goal, a deliverable, a bot's profile, its computer);
  //  2. `preference` — the user's own toggle, kept across launches;
  //  3. `quiet` — `railStartsCollapsed` for the selected bot, decided once per
  //     bot. A computer that starts mid-conversation does not re-decide it:
  //     the panel jumping open under the pointer is worse than a status dot.
  const railKey = railPreferenceKey(userId);
  const [preference, setPreference] = useState<boolean | null>(() => readRailPreference(railKey));
  const [opened, setOpened] = useState(false);
  const [quiet, setQuiet] = useState(welcoming);
  const decidedFor = useRef<string | null | undefined>(undefined);
  /**
   * Called by the shell with the selected bot's computer once the bot list can
   * answer (`undefined` until then; `null` for a bot with none).
   */
  const settleRail = useCallback(
    (botId: string | null, computer: SandboxState | null | undefined) => {
      if (computer === undefined || decidedFor.current === botId) return;
      decidedFor.current = botId;
      setQuiet(railStartsCollapsed({ welcoming, computer }));
    },
    [welcoming],
  );
  const railCollapsed = opened ? false : (preference ?? quiet);
  const setRailCollapsed = useCallback((collapsed: boolean) => {
    if (!collapsed) setOpened(true);
  }, []);

  const [screenExpanded, setScreenExpanded] = useState(false);
  const [profileBotId, setProfileBotIdState] = useState<string | null>(null);
  // Opening a profile brings the rail out. Clearing it does not put the rail
  // away: it is cleared on every bot switch and conversation jump, including
  // the jump from an open task, whose details must stay in the rail.
  const setProfileBotId = useCallback((botId: string | null) => {
    setProfileBotIdState(botId);
    if (botId !== null) setOpened(true);
  }, []);
  const [workPage, setWorkPage] = useState(NO_WORK_PAGE);
  const [workScope, setWorkScope] = useState<ProjectScope>(ALL_PROJECTS);
  const [detail, setDetail] = useState(NOTHING_OPEN);
  /** The deliverable being fetched to open, until any other move replaces it. */
  const awaited = useRef<string | null>(null);
  const [workActions, setWorkActions] = useState<ReactNode>(null);
  const [focus, setFocus] = useState<MessageFocus | null>(null);
  const [exchangeFocus, setExchangeFocus] = useState<ExchangeFocus | null>(null);
  const [returnBack, setReturnBack] = useState<ReturnPosition | null>(null);

  const viewComputer = useCallback(() => {
    setOpened(true);
    setScreenExpanded(true);
  }, []);
  const toggleRail = useCallback(() => {
    const next = !railCollapsed;
    setPreference(next);
    setOpened(false);
    setScreenExpanded(false);
    try {
      localStorage.setItem(railKey, String(next));
    } catch {
      /* The toggle still applies for this session without storage. */
    }
  }, [railCollapsed, railKey]);

  const showDetail = useCallback((next: WorkDetail | ((open: WorkDetail) => WorkDetail)) => {
    awaited.current = null;
    setDetail(next);
  }, []);
  /** Leaves any Work page for the conversation. */
  const showChat = useCallback(() => {
    awaited.current = null;
    setWorkPage(NO_WORK_PAGE);
  }, []);

  const selectBot = useCallback(
    (botId: string) => {
      setSelectedId(botId);
      setProfileBotId(null);
      showChat();
      setExchangeFocus(null);
      setReturnBack(null);
    },
    [setProfileBotId, showChat],
  );

  /** Another task in place of the one open, or `null` to go back to what is beneath it. */
  const selectTask = useCallback(
    (taskId: string | null) => showDetail((open) => ({ ...open, taskId })),
    [showDetail],
  );

  const openTask = useCallback(
    (taskId: string) => {
      selectTask(taskId);
      setRailCollapsed(false);
    },
    [selectTask, setRailCollapsed],
  );

  const openGoal = useCallback(
    (goalId: string) => {
      showDetail({ ...NOTHING_OPEN, goalId });
      setRailCollapsed(false);
    },
    [showDetail, setRailCollapsed],
  );
  const closeGoal = useCallback(
    () => showDetail((open) => ({ ...open, goalId: null })),
    [showDetail],
  );

  const openDeliverable = useCallback(
    (deliverable: DeliverableView, switchView = false) => {
      showDetail((open) => ({ ...open, taskId: null, deliverable }));
      setRailCollapsed(false);
      if (switchView) {
        // Already there, the page keeps the bot it is filtered to.
        setWorkPage((page) =>
          page.view === 'deliverables' ? page : { view: 'deliverables', botId: null },
        );
      }
    },
    [showDetail, setRailCollapsed],
  );
  const closeDeliverable = useCallback(
    () => showDetail((open) => ({ ...open, deliverable: null })),
    [showDetail],
  );

  const openConversation = useCallback(
    (botId: string, messageId: string | null) => {
      selectBot(botId);
      setFocus(messageId === null ? null : { botId, messageId, pages: 0 });
    },
    [selectBot],
  );

  const openPeerExchange = useCallback(
    (target: ExchangeFocus, returnTo: ReturnPosition) => {
      setSelectedId(target.botId);
      setProfileBotId(null);
      showChat();
      setFocus(null);
      setExchangeFocus(target);
      setReturnBack(returnTo);
    },
    [setProfileBotId, showChat],
  );

  const returnToPrevious = useCallback(() => {
    if (returnBack === null) return;
    const dest = returnBack;
    setReturnBack(null);
    setExchangeFocus(null);
    setSelectedId(dest.botId);
    setProfileBotId(null);
    showChat();
    setFocus({ botId: dest.botId, messageId: dest.messageId, pages: 0 });
  }, [returnBack, setProfileBotId, showChat]);

  const clearFocus = useCallback(() => {
    setFocus(null);
    setExchangeFocus(null);
  }, []);

  const closeWorkDetail = useCallback(() => {
    showDetail(NOTHING_OPEN);
    setOpened(false);
  }, [showDetail]);

  const openWorkPage = useCallback(
    (view: WorkView | null, botId: string | null = null) => {
      closeWorkDetail();
      setWorkPage({ view, botId });
    },
    [closeWorkDetail],
  );
  const openWorkView = useCallback((view: WorkView | null) => openWorkPage(view), [openWorkPage]);
  const seeAllBotTasks = useCallback(
    (botId: string) => openWorkPage('tasks', botId),
    [openWorkPage],
  );
  const seeAllBotDeliverables = useCallback(
    (botId: string | null) => openWorkPage('deliverables', botId),
    [openWorkPage],
  );

  const goTo = useCallback(
    (target: SearchTarget) => {
      showDetail(NOTHING_OPEN);
      setRailCollapsed(false);
      switch (target.kind) {
        case 'message':
          openConversation(target.botId, target.id);
          return;
        case 'task':
          setWorkPage({ view: 'tasks', botId: null });
          showDetail({ ...NOTHING_OPEN, taskId: target.id });
          return;
        case 'goal':
          setWorkPage({ view: 'goals', botId: null });
          showDetail({ ...NOTHING_OPEN, goalId: target.id });
          return;
        case 'project':
          setWorkPage({ view: 'tasks', botId: null });
          setWorkScope({ kind: 'project', projectId: target.id });
          return;
        case 'deliverable':
          setWorkPage({ view: 'deliverables', botId: null });
          awaited.current = target.id;
          void getDeliverable(client, target.id)
            .then((deliverable) => {
              if (awaited.current === target.id) showDetail({ ...NOTHING_OPEN, deliverable });
            })
            .catch(() => undefined);
          return;
      }
    },
    [client, openConversation, setRailCollapsed, showDetail],
  );

  // In a Work view the rail only appears while a Work record is open.
  // In chat view, an opened deliverable also closes on Escape.
  const workDetailOpen =
    detail.taskId !== null ||
    detail.deliverable !== null ||
    (workPage.view === 'goals' && detail.goalId !== null);

  useEffect(() => {
    if (!workDetailOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      closeWorkDetail();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [workDetailOpen, closeWorkDetail]);

  return {
    selectedId,
    setSelectedId,
    railCollapsed,
    settleRail,
    openRail: () => setRailCollapsed(false),
    screenExpanded,
    setScreenExpanded,
    viewComputer,
    toggleRail,
    profileBotId,
    setProfileBotId,
    workView: workPage.view,
    workScope,
    setWorkScope,
    selectedTaskId: detail.taskId,
    selectTask,
    selectedGoalId: detail.goalId,
    closeGoal,
    selectedDeliverable: detail.deliverable,
    closeDeliverable,
    workActions,
    setWorkActions,
    tasksBotFilter: workPage.view === 'tasks' ? workPage.botId : null,
    deliverablesBotFilter: workPage.view === 'deliverables' ? workPage.botId : null,
    focus,
    exchangeFocus,
    returnBack,
    clearFocus,
    selectBot,
    openTask,
    openGoal,
    openDeliverable,
    openConversation,
    openPeerExchange,
    returnToPrevious,
    closeWorkDetail,
    openWorkView,
    seeAllBotTasks,
    seeAllBotDeliverables,
    goTo,
    workDetailOpen,
  };
}
