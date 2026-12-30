import type {
  Bot,
  Json,
  ProviderExplanation,
  ToolInfo,
  WorkflowChainSummary,
} from '@crewaid/shared';
import { Button, ScrollShadow } from '@heroui/react';
import { IconArrowLeft } from '@tabler/icons-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConnectionStatusBadge } from '../connection/ConnectionStatusBadge';
import type { WsConnectionState } from '../connection/wsClient';
import { useT } from '../i18n/i18n';
import type { PendingApproval, TurnActivity } from '../state/chatReducer';
import type { QueuedMessage } from '../state/messageQueue';
import {
  coalesceDeliveryReceipts,
  coalesceRoutineMessages,
  hasVisibleTranscriptContent,
} from '../state/transcriptRows';
import type { TranscriptMessage } from '../state/viewTypes';
import type { PendingVoiceNote } from '../voice/useVoiceOutbox';
import { FileDropOverlay, useFileDrop } from './attachments/AttachmentDropZone';
import type { PendingAttachment } from './attachments/attachmentState';
import { PendingVoiceNoteRow } from './attachments/PendingVoiceNoteRow';
import { BotAvatar } from './BotAvatar';
import { Composer } from './composer/Composer';
import type { CatalogMemory } from './composer/ModelPicker';
import type { ComposerSeed } from './composer/composerState';
import type { ComposerVoice } from './composer/useVoiceCapture';
import type { PartRenderContext } from './PartRenderer';
import type { CodingTaskProgress } from '../chat/codingProgress';
import type { TurnPlanStep } from '../chat/turnPlan';
import { ApprovalPromptList } from './tools/ApprovalPrompt';
import { TranscriptRow, type TranscriptWork } from './transcript/MessageGroup';
import type { TranscriptProactiveProps } from './transcript/ProactiveInitiativeBar';
import {
  ConversationLoading,
  EmptyConversation,
  ErrorBanner,
  JumpToLatestButton,
  OlderHistoryBanner,
  UnreadDivider,
} from './transcript/TranscriptStates';
import {
  firstUnreadReplyId,
  resolveFocusMessageId,
  useTranscriptScroll,
} from './transcript/useTranscriptScroll';
import { WorkflowControls } from './transcript/WorkflowControls';
import {
  answeredHandoffMessageIds,
  extractLatestHandoff,
  type HandoffActions,
  type LatestHandoffSummary,
} from './visuals/HandoffBlock';
import { liveStepLine, liveWorkPhase, WorkingIndicator } from './WorkingIndicator';

export type { TranscriptMessage } from '../state/viewTypes';
export type { MessageAction, MessageWorkAction, PeerLabel } from './transcript/MessageBubble';
export type { TranscriptWork } from './transcript/MessageGroup';
export { ConversationLoading, JumpToLatestButton } from './transcript/TranscriptStates';

/**
 * Tail messages kept out of `content-visibility: auto` so a still-growing reply
 * cannot snap back to a stale cached height when scrolled off screen.
 */
const LIVE_TAIL_MESSAGES = 6;

export interface TranscriptProps {
  bot: Bot;
  pendingVoiceNotes?: readonly PendingVoiceNote[];
  onRetryVoiceNote?: (note: PendingVoiceNote) => void;
  onDiscardVoiceNote?: (id: string) => void;
  aboveComposer?: React.ReactNode;
  emptyState?: React.ReactNode;
  threadStart?: React.ReactNode;
  afterMessages?: React.ReactNode;
  composerSeed?: ComposerSeed | null | undefined;
  onComposerSeedApplied?: ((nonce: number) => void) | undefined;
  handoffActions?: HandoffActions | undefined;
  onLatestHandoffChange?: ((handoff: LatestHandoffSummary | null) => void) | undefined;
  composerPlaceholder?: string | undefined;
  initialDraft?: string | undefined;
  onDraftChange?: ((draft: string) => void) | undefined;
  initialScrollTop?: number | null | undefined;
  onScrollTopChange?: ((scrollTop: number | null) => void) | undefined;
  /** Conversation's lastReadAt snapshot at open time for the "New messages" line (D-259). */
  lastReadAt?: Date | null | undefined;
  voice?: ComposerVoice | undefined;
  spokenReplyId?: string | null;
  /** Gates empty-state rendering so switching to a busy bot never flashes it before hydration. */
  historyLoaded?: boolean;
  /** True once live hydrate has settled (defaults to `historyLoaded`). */
  liveHydrated?: boolean;
  hasOlderMessages?: boolean;
  loadingOlder?: boolean;
  olderHistoryError?: string | null;
  /** Narrow peer summary so transcript rows do not re-render on sandbox status churn. */
  peers?:
    | readonly {
        id: string;
        name: string;
        role: string;
        avatarColor: string;
        avatarShape?: Bot['avatarShape'];
        avatarUrl?: Bot['avatarUrl'];
      }[]
    | undefined;
  onBotMention?: ((botId: string) => void) | undefined;
  /** Opens a peer bot's thread at the exact handoff exchange and saves a return position. */
  onOpenPeerExchange?: ((peerBotId: string, msg: TranscriptMessage) => void) | undefined;
  /** Return-back affordance after following a peer attribution link. */
  returnTo?: { readonly botName: string; readonly onReturn: () => void } | null | undefined;
  /** Active multi-bot chains involving this bot or its group (for Stop workflow / Wrap up). */
  workflows?: readonly WorkflowChainSummary[] | undefined;
  workflowBusyChainId?: string | null | undefined;
  onWrapUpWorkflow?: ((chainId: string) => void) | undefined;
  onStopWorkflow?: ((chainId: string) => void) | undefined;
  connection: WsConnectionState;
  messages: readonly TranscriptMessage[];
  pending: PendingAttachment[];
  onSend: (text: string, attachmentIds: string[]) => void;
  onModelChanged?: (() => void) | undefined;
  onOpenModels?: (() => void) | undefined;
  onStop: () => void;
  onNewTopic?: (() => void) | undefined;
  error?: { message: string; explanation?: ProviderExplanation | undefined } | null;
  onRetryError?: (() => void) | undefined;
  retryingError?: boolean | undefined;
  approvals?: readonly PendingApproval[] | undefined;
  codingProgress?: ReadonlyMap<string, CodingTaskProgress> | undefined;
  turnPlan?: readonly TurnPlanStep[] | undefined;
  onApprovalRespond?:
    ((toolCallId: string, approved: boolean, editedArgs?: Json) => void) | undefined;
  onReachTop?: (() => void) | undefined;
  focusMessageId?: string | null | undefined;
  onFocused?: (() => void) | undefined;
  showBotWork?: boolean | undefined;
  /** Keep stable across renders because rows are memoised. */
  work?: TranscriptWork | undefined;
  onFiles: (files: File[]) => void;
  onRemovePending: (localId: string) => void;
  onRetryPending: (localId: string) => void;
  activity?: TurnActivity | undefined;
  activeRunId?: string | null | undefined;
  /** Override for tests without IntersectionObserver; in the app observed automatically. */
  workingInView?: boolean | undefined;
  queued?: readonly QueuedMessage[] | undefined;
  interruptingQueuedId?: string | null | undefined;
  sendingQueuedIds?: ReadonlySet<string> | undefined;
  onEditingQueued?: ((localId: string, open: boolean) => void) | undefined;
  onQueue?: ((text: string, attachmentIds: string[]) => void) | undefined;
  onEditQueued?: ((localId: string, text: string) => void) | undefined;
  onRemoveQueued?: ((localId: string) => void) | undefined;
  onSendQueuedNow?: ((localId: string) => void) | undefined;
  onMoveQueued?: ((from: number, to: number) => void) | undefined;
  tools?: readonly ToolInfo[] | undefined;
  onViewComputer?: (() => void) | undefined;
  receiptSteps?: PartRenderContext['receiptSteps'];
  catalogVersion?: number | undefined;
  catalogMemory?: CatalogMemory | undefined;
  proactive?: TranscriptProactiveProps | undefined;
}

export function Transcript({
  bot,
  peers,
  connection,
  messages,
  pending,
  onSend,
  onModelChanged,
  onOpenModels,
  onStop,
  onNewTopic,
  error,
  onRetryError,
  retryingError = false,
  approvals,
  codingProgress,
  turnPlan,
  onApprovalRespond,
  onReachTop,
  focusMessageId,
  onFocused,
  work,
  showBotWork = true,
  onFiles,
  onRemovePending,
  onRetryPending,
  activity,
  activeRunId,
  workingInView: workingInViewProp,
  queued,
  interruptingQueuedId,
  sendingQueuedIds,
  onEditingQueued,
  onQueue,
  onEditQueued,
  onRemoveQueued,
  onSendQueuedNow,
  onMoveQueued,
  tools,
  onViewComputer,
  receiptSteps,
  catalogVersion,
  catalogMemory,
  onBotMention,
  onOpenPeerExchange,
  returnTo,
  workflows,
  workflowBusyChainId,
  onWrapUpWorkflow,
  onStopWorkflow,
  historyLoaded = false,
  liveHydrated,
  hasOlderMessages = false,
  loadingOlder = false,
  olderHistoryError = null,
  voice,
  spokenReplyId = null,
  aboveComposer,
  emptyState,
  threadStart,
  afterMessages,
  composerSeed,
  onComposerSeedApplied,
  handoffActions,
  onLatestHandoffChange,
  composerPlaceholder,
  initialDraft,
  onDraftChange,
  initialScrollTop,
  onScrollTopChange,
  lastReadAt = null,
  pendingVoiceNotes,
  onRetryVoiceNote,
  onDiscardVoiceNote,
  proactive,
}: TranscriptProps) {
  const t = useT();

  const renderContext = useMemo<PartRenderContext | undefined>(() => {
    const toolLabels =
      tools === undefined || tools.length === 0
        ? undefined
        : new Map(tools.map((tool) => [tool.name, tool.label]));
    const mentionBots = peers?.map((peer) => ({ ...peer }));
    if (
      toolLabels === undefined &&
      mentionBots === undefined &&
      onViewComputer === undefined &&
      approvals === undefined &&
      (codingProgress === undefined || codingProgress.size === 0) &&
      handoffActions === undefined &&
      receiptSteps === undefined
    )
      return undefined;
    return {
      ...(toolLabels === undefined ? {} : { toolLabels }),
      pendingToolCalls: new Set(
        approvals
          ?.filter((approval) => approval.answered === undefined)
          .map((approval) => approval.toolCallId),
      ),
      ...(codingProgress === undefined || codingProgress.size === 0 ? {} : { codingProgress }),
      ...(tools === undefined ? {} : { tools: new Map(tools.map((tool) => [tool.name, tool])) }),
      ...(onViewComputer === undefined ? {} : { onViewComputer }),
      ...(mentionBots === undefined ? {} : { mentionBots }),
      ...(onBotMention === undefined ? {} : { onBotMention }),
      ...(handoffActions === undefined ? {} : { handoffActions }),
      ...(receiptSteps === undefined ? {} : { receiptSteps }),
    };
  }, [
    onBotMention,
    peers,
    tools,
    onViewComputer,
    approvals,
    codingProgress,
    handoffActions,
    receiptSteps,
  ]);

  const latestHandoff = useMemo(() => extractLatestHandoff(messages), [messages]);
  useEffect(() => {
    onLatestHandoffChange?.(latestHandoff);
  }, [latestHandoff, onLatestHandoffChange]);

  const answeredHandoffs = useMemo(() => answeredHandoffMessageIds(messages), [messages]);
  const visibleFocusId =
    focusMessageId == null ? focusMessageId : resolveFocusMessageId(messages, focusMessageId);
  const tail = useMemo(() => {
    const visible = messages.filter((message) => hasVisibleTranscriptContent(message, showBotWork));
    const groupedReceipts = coalesceDeliveryReceipts(visible, visibleFocusId);
    return showBotWork ? coalesceRoutineMessages(groupedReceipts, visibleFocusId) : groupedReceipts;
  }, [messages, showBotWork, visibleFocusId]);
  const effectiveLiveHydrated = liveHydrated ?? historyLoaded;
  const unreadKey = `${bot.id}:${lastReadAt?.getTime() ?? 'none'}`;
  const frozenUnreadRef = useRef<{ key: string; id: string | null; frozen: boolean }>({
    key: unreadKey,
    id: null,
    frozen: false,
  });
  const [unreadDismissedFor, setUnreadDismissedFor] = useState<string | null>(null);
  if (frozenUnreadRef.current.key !== unreadKey) {
    frozenUnreadRef.current = { key: unreadKey, id: null, frozen: false };
  }
  if (!frozenUnreadRef.current.frozen) {
    const computed = firstUnreadReplyId(tail, lastReadAt);
    frozenUnreadRef.current.id = computed;
    if (effectiveLiveHydrated) frozenUnreadRef.current.frozen = true;
  }
  const unreadReplyId = unreadDismissedFor === unreadKey ? null : frozenUnreadRef.current.id;

  const handleSend = useCallback(
    (text: string, attachmentIds: string[]) => {
      setUnreadDismissedFor(unreadKey);
      onSend(text, attachmentIds);
    },
    [onSend, unreadKey],
  );

  const {
    scrollRef,
    contentRef,
    showJumpButton,
    newReplies,
    jumpToBottom,
    requestOlder,
    handleScroll,
    handleScrollEnd,
  } = useTranscriptScroll({
    botId: bot.id,
    messages,
    historyLoaded,
    liveHydrated: effectiveLiveHydrated,
    hasOlderMessages,
    loadingOlder,
    olderHistoryError,
    showBotWork,
    activity,
    approvalCount: approvals?.length ?? 0,
    pendingVoiceNotes,
    focusMessageId,
    onFocused,
    onReachTop,
    initialScrollTop,
    onScrollTopChange,
    unreadReplyId,
  });
  const hasApprovals = approvals !== undefined && approvals.length > 0;
  const hasActivity = activity !== undefined;
  const hasWorkingIndicator = hasActivity && !hasApprovals;
  const activityStatus = activity?.status;
  const botNameById = useMemo(() => {
    const map = new Map<string, string>();
    map.set(bot.id, bot.name);
    for (const peer of peers ?? []) map.set(peer.id, peer.name);
    return map;
  }, [bot.id, bot.name, peers]);

  const livePhase = useMemo(
    () =>
      !hasActivity
        ? undefined
        : liveWorkPhase(messages, activityStatus ?? bot.status, tools, codingProgress),
    [hasActivity, activityStatus, messages, bot.status, tools, codingProgress],
  );
  const liveStep = useMemo(
    () => (!hasActivity ? undefined : liveStepLine(messages, activeRunId ?? undefined)),
    [hasActivity, messages, activeRunId],
  );
  const writing = messages.at(-1)?.live === true || liveStep !== undefined;

  // The header pill duplicates the typing bubble while the bubble is on screen,
  // so it shows only when the bubble scrolls out of view (or where no observer exists).
  const [observedWorkingInView, setObservedWorkingInView] = useState(false);
  useEffect(() => {
    if (workingInViewProp !== undefined) return;
    if (!hasWorkingIndicator || typeof IntersectionObserver === 'undefined') {
      setObservedWorkingInView(false);
      return;
    }
    const root = scrollRef.current;
    const target = contentRef.current?.querySelector('[data-working-indicator]');
    if (root === null || target === null || target === undefined) {
      setObservedWorkingInView(false);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry !== undefined) setObservedWorkingInView(entry.isIntersecting);
      },
      { root },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasWorkingIndicator, bot.id, scrollRef, contentRef, workingInViewProp]);
  const workingInView = workingInViewProp ?? observedWorkingInView;
  const { draggingFiles, dropProps } = useFileDrop(onFiles);

  return (
    <section
      aria-label={t('transcript.label')}
      data-connection-status={connection.status}
      aria-busy={(!historyLoaded && error == null) || loadingOlder}
      className="crewaid-bot-context relative flex h-full min-w-0 flex-1 flex-col"
      {...dropProps}
    >
      <header className="crewaid-transcript-header shrink-0">
        {/* On the reading column, so the name sits above the conversation it
            names instead of out at the pane's edge. */}
        <div className="crewaid-transcript-header-row mx-auto flex w-full max-w-[calc(var(--chat-column)+48px)] items-center gap-3 px-6">
          <BotAvatar bot={bot} size="collapsed" status={bot.status} />
          {/* Name and role share one line so the conversation gets the height. */}
          <div className="flex min-w-0 items-baseline gap-2">
            <h1 className="shrink-0">{bot.name}</h1>
            <p className="truncate text-footnote text-room-muted">{bot.role}</p>
          </div>
          <div className="ms-auto flex items-center gap-2">
            {returnTo == null ? null : (
              <Button
                variant="secondary"
                size="sm"
                data-return-to-bot
                onPress={returnTo.onReturn}
                className="h-7 gap-1 rounded-full px-2.5 text-caption font-medium"
              >
                <IconArrowLeft aria-hidden className="size-3.5" stroke={1.8} />
                <span>{t('transcript.returnTo', { bot: returnTo.botName })}</span>
              </Button>
            )}
            {workflows !== undefined &&
            workflows.length > 0 &&
            onWrapUpWorkflow !== undefined &&
            onStopWorkflow !== undefined ? (
              <WorkflowControls
                chains={workflows}
                botNameById={botNameById}
                busyChainId={workflowBusyChainId}
                onWrapUp={onWrapUpWorkflow}
                onStopWorkflow={onStopWorkflow}
              />
            ) : null}
            {/* Rest is the default and says nothing; only work in progress is
              worth a badge, and only when the typing bubble is out of view. */}
            {activity === undefined || workingInView ? null : (
              <span className="crewaid-working-pill">{livePhase ?? t('transcript.working')}</span>
            )}
            <ConnectionStatusBadge state={connection} />
          </div>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
        {loadingOlder || olderHistoryError !== null ? (
          <OlderHistoryBanner
            loading={loadingOlder}
            error={olderHistoryError}
            onRetry={requestOlder}
          />
        ) : null}

        <ScrollShadow
          ref={scrollRef}
          data-transcript-scroll
          size={18}
          offset={8}
          className="min-h-0 flex-1 data-following-tail:[overflow-anchor:none]"
          onScroll={handleScroll}
          onScrollEnd={handleScrollEnd}
        >
          <div
            ref={contentRef}
            data-transcript-content
            className="mx-auto flex min-h-full w-full max-w-[calc(var(--chat-column)+48px)] flex-col gap-2 px-6 pt-2 pb-4 [overflow-anchor:auto]"
          >
            {!historyLoaded && error == null ? <ConversationLoading /> : null}
            {historyLoaded &&
            messages.length === 0 &&
            (pendingVoiceNotes?.length ?? 0) === 0 &&
            activity === undefined &&
            !hasApprovals
              ? (emptyState ?? <EmptyConversation bot={bot} />)
              : null}
            {historyLoaded && !hasOlderMessages && messages.length > 0 ? threadStart : null}

            {tail.map((msg, i) => {
              const prev = i > 0 ? tail[i - 1] : undefined;
              // Group by speaker (author + originating peer), not author alone.
              const startsStack =
                !prev ||
                prev.author !== msg.author ||
                prev.fromBotId !== msg.fromBotId ||
                msg.author === 'SYSTEM';
              const startsDay = msg.dateLabel !== undefined && msg.dateLabel !== prev?.dateLabel;
              return (
                <Fragment key={msg.id}>
                  {unreadReplyId === msg.id ? <UnreadDivider /> : null}
                  <TranscriptRow
                    msg={msg}
                    dayLabel={
                      startsDay && msg.dateLabel !== undefined
                        ? `${msg.dateLabel} ${msg.timeLabel}`
                        : null
                    }
                    spaced={!startsDay && startsStack}
                    skippable={i < tail.length - LIVE_TAIL_MESSAGES}
                    peers={peers}
                    renderContext={renderContext}
                    work={work}
                    settled={msg.live !== true}
                    showWork={showBotWork}
                    autoplayVoice={msg.id === spokenReplyId}
                    focused={visibleFocusId === msg.id}
                    handoffDecisionsResolved={answeredHandoffs.has(msg.id)}
                    onOpenPeerExchange={onOpenPeerExchange}
                    proactive={proactive}
                  />
                </Fragment>
              );
            })}

            {pendingVoiceNotes
              ?.filter(
                (note) =>
                  note.attachmentId === null ||
                  !messages.some((message) =>
                    message.attachments?.some((attachment) => attachment.id === note.attachmentId),
                  ),
              )
              .map((note) => (
                <PendingVoiceNoteRow
                  key={note.id}
                  note={note}
                  onRetry={() => onRetryVoiceNote?.(note)}
                  onDiscard={() => onDiscardVoiceNote?.(note.id)}
                />
              ))}

            {!writing && activity === undefined && !hasApprovals ? afterMessages : null}

            {/* Hidden while an approval prompt is open so the UI never claims the bot is still running. */}
            {activity !== undefined &&
            !hasApprovals &&
            turnPlan !== undefined &&
            turnPlan.length > 0 ? (
              <div
                data-turn-plan
                className="mb-1.5 rounded-lg border border-border/60 bg-surface/60 px-3 py-2 text-caption"
              >
                <div className="mb-1 font-medium text-muted">{t('turnPlan.title')}</div>
                <ul className="space-y-0.5">
                  {turnPlan.map((step, index) => (
                    <li
                      key={`${String(index)}-${step.title}`}
                      data-plan-status={step.status}
                      className="flex items-center gap-2 text-foreground/90"
                    >
                      <span
                        aria-hidden
                        className={
                          step.status === 'completed'
                            ? 'text-success'
                            : step.status === 'blocked'
                              ? 'text-danger'
                              : step.status === 'in_progress'
                                ? 'text-accent'
                                : 'text-muted'
                        }
                      >
                        {step.status === 'completed'
                          ? '✓'
                          : step.status === 'blocked'
                            ? '!'
                            : step.status === 'in_progress'
                              ? '●'
                              : '○'}
                      </span>
                      <span
                        className={step.status === 'completed' ? 'text-muted line-through' : ''}
                      >
                        {step.title}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {activity !== undefined && !hasApprovals ? (
              <WorkingIndicator
                bot={bot}
                startedAt={activity.startedAt}
                status={activity.status ?? bot.status}
                phase={livePhase}
                stepLine={liveStep}
              />
            ) : null}

            {hasApprovals && onApprovalRespond !== undefined ? (
              <ApprovalPromptList
                approvals={approvals}
                botName={bot.name}
                onRespond={onApprovalRespond}
              />
            ) : null}
          </div>
        </ScrollShadow>

        {showJumpButton ? (
          <JumpToLatestButton
            onClick={() => {
              setUnreadDismissedFor(unreadKey);
              jumpToBottom('smooth');
            }}
            newReplies={newReplies}
          />
        ) : null}
      </div>

      <footer className="crewaid-transcript-footer shrink-0 pb-4">
        {error ? (
          <div className="mx-auto w-full max-w-[calc(var(--chat-column)+48px)] px-(--transcript-gutter)">
            <ErrorBanner
              message={error.message}
              explanation={error.explanation}
              onRetry={onRetryError}
              retrying={retryingError}
            />
          </div>
        ) : null}
        {aboveComposer}
        <div className="px-(--transcript-gutter)">
          <Composer
            seed={composerSeed}
            onSeedApplied={onComposerSeedApplied}
            placeholder={composerPlaceholder}
            initialDraft={initialDraft}
            onDraftChange={onDraftChange}
            botId={bot.id}
            botModelId={bot.modelId}
            botApprovalMode={bot.approvalMode}
            onApprovalModeChanged={onModelChanged}
            botReasoningEffort={bot.reasoningEffort ?? null}
            onReasoningEffortChanged={onModelChanged}
            botName={bot.name}
            // Queue whenever a turn is active, even during quiet tool stretches with no streaming text.
            streaming={writing || activity !== undefined}
            queued={queued}
            interruptingQueuedId={interruptingQueuedId}
            sendingQueuedIds={sendingQueuedIds}
            onEditingQueued={onEditingQueued}
            onQueue={onQueue}
            onEditQueued={onEditQueued}
            onRemoveQueued={onRemoveQueued}
            onSendQueuedNow={onSendQueuedNow}
            onMoveQueued={onMoveQueued}
            pending={pending}
            onSend={handleSend}
            onModelChanged={onModelChanged}
            onOpenModels={onOpenModels}
            onStop={onStop}
            onNewTopic={onNewTopic}
            onFiles={onFiles}
            onRemovePending={onRemovePending}
            onRetryPending={onRetryPending}
            tools={tools}
            bots={peers?.filter((peer) => peer.id !== bot.id)}
            catalogVersion={catalogVersion}
            catalogMemory={catalogMemory}
            voice={voice}
          />
        </div>
      </footer>
      {draggingFiles ? <FileDropOverlay /> : null}
    </section>
  );
}
