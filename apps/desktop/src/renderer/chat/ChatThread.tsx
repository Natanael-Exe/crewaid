import { useLocale } from '../i18n/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { useAguiChat } from './useAguiChat';
import type { Message } from '@ag-ui/core';
import type { ChatInterrupt } from './crewaidChat';
import { TargetRunChangedError } from './crewaidChat';
import type { CodingTaskProgress } from './codingProgress';
import type { TurnPlanStep } from './turnPlan';
import {
  ApprovalBindingSchema,
  ToolApprovalRequestSchema,
  type BotThread,
  type Json,
  type MessageWithAttachments,
  type ServerFrame,
  type TranscriptAttachment,
} from '@crewaid/shared';

import type { ChatError, PendingApproval } from '../state/chatReducer';
import { findExchangeMessageId } from '../state/transcriptRows';
import { useShowBotWork } from '../state/transcriptPrefs';
import type { ExchangeFocus } from '../state/useShellNavigation';
import type { TranscriptMessage } from '../state/viewTypes';
import { threadStoreScope, type ThreadStore } from './threadStore';
import { crewaidChat, createRunAnnouncements, type CrewaidChat } from './crewaidChat';
import type { ChatEndpoint } from './chatEndpoint';
import { fetchRequestSteps, fetchToolResult } from '../api/chatSteps';
import type { PartRenderContext } from '../components/PartRenderer';
import { t } from '../i18n/i18n';

/**
 * The one place the standalone AG-UI chat client lives.
 *
 * `App` mounts this with `key={thread.id}`, and that key is load-bearing: the
 * hook preserves its messages across a client rebuild on purpose, so re-keying
 * it in place is exactly how one bot's conversation would leak into another's.
 * A key change unmounts and remounts, and the fresh client hydrates from the
 * server — which is correct rather than merely safe, because the server is the
 * authority for a thread's transcript and a run that was
 * produced while nobody watched is replayed in full from its durable log.
 *
 * A render prop rather than a wrapper around `Transcript`, so that the
 * transcript's props still have exactly one call site (`App`) and this file
 * does not become a second place that knows what a transcript needs.
 */

export type QueuedSendResult =
  | { readonly kind: 'sent'; readonly messageId: string }
  | { readonly kind: 'target-changed'; readonly activeRunId: string | null }
  | { readonly kind: 'failed' };

export type ChatThreadView = {
  readonly startedAt: number | undefined;
  readonly activeRunId: string | null;
  /** Resolved focus message id from either direct focus or a peer exchange jump. */
  readonly resolvedFocusMessageId: string | null;
  readonly messages: TranscriptMessage[];
  /** The first hydrate has landed, so an empty transcript means empty. */
  readonly historyLoaded: boolean;
  /** True only after this mount's live hydrate has settled (distinguishes cache paint from live). */
  readonly liveHydrated: boolean;
  readonly hasOlderMessages: boolean;
  readonly loadingOlder: boolean;
  readonly olderHistoryError: string | null;
  readonly loadOlder: () => void;
  /** The thread is producing a run — this window's, or anyone's. */
  readonly generating: boolean;
  readonly error: ChatError | null;
  readonly retrying: boolean;
  readonly retry?: (() => void) | undefined;
  readonly approvals: readonly PendingApproval[];
  readonly codingProgress: ReadonlyMap<string, CodingTaskProgress>;
  readonly turnPlan: readonly TurnPlanStep[];
  readonly respondToApproval: (toolCallId: string, approved: boolean, editedArgs?: Json) => void;
  /** The stored message's id once it is admitted; null when it was refused. */
  readonly send: (
    text: string,
    attachmentIds: readonly string[],
    attachments?: readonly TranscriptAttachment[],
    /** For a caller that keeps the message if it fails: the id it is known by, and its Retry. */
    keeper?: { readonly messageId: string; readonly retry: () => void },
  ) => Promise<string | null>;
  /** Idempotent send for queued messages, optionally targeting a run to stop and preempt. */
  readonly sendQueued: (input: {
    readonly text: string;
    readonly attachmentIds: readonly string[];
    readonly attachments?: readonly TranscriptAttachment[] | undefined;
    readonly messageId?: string | undefined;
    readonly interruptRunId?: string | undefined;
    /** What the chat's Retry does if this send fails: the queue sends the row again. */
    readonly retry?: (() => void) | undefined;
  }) => Promise<QueuedSendResult>;
  readonly stop: () => void;
  /** Put the `/new` boundary this window just created in the transcript. */
  readonly appendStoredRow: (row: MessageWithAttachments) => void;
  /**
   * The reply whose voice note arrived live in this window. Only a
   * reply heard as it lands plays by itself; one read from history waits.
   */
  readonly spokenReplyId: string | null;
  /** On-demand loaders for slim work receipts (D-259). */
  readonly receiptSteps: NonNullable<PartRenderContext['receiptSteps']>;
  /** Unsent composer draft restored from the in-memory store (D-259). */
  readonly initialDraft: string;
  readonly onDraftChange: (draft: string) => void;
  /** Remembered scroll offset from the in-memory store; null = bottom (D-259). */
  readonly initialScrollTop: number | null;
  readonly onScrollTopChange: (scrollTop: number | null) => void;
  /** Read cursor captured when the thread opened, before markRead moves it forward. */
  readonly lastReadAt: Date | null;
};

export type ChatThreadProps = {
  readonly botId: string;
  readonly thread: BotThread;
  readonly endpoint: ChatEndpoint;
  readonly threadStore: ThreadStore;
  /** Whether the shell already knows this bot is working before hydrate joins the run. */
  readonly botWorking?: boolean;
  /** How many times the live connection has come back; each one is a gap to read again. */
  readonly reconnects?: number;
  /** Subscribes to this bot's WebSocket frames, for the two the client is told about. */
  readonly onFrames: (botId: string, listener: (frame: ServerFrame) => void) => () => void;
  /** Ends the thread's run on the server. Closing a stream is not a cancel. */
  readonly onCancel: () => void;
  /**
   * A message the shell wants brought into view, from Work or search.
   *
   * Paging back to it belongs here because only this component knows what is
   * loaded. `onFocusUnreachable` says the search gave up — a message in a
   * deleted part of the history must not page the whole transcript in.
   */
  readonly focusMessageId?: string | null;
  readonly focusExchange?: ExchangeFocus | null;
  readonly onFocusUnreachable?: () => void;
  /**
   * Filled with this thread's send, for the shell's queue drain.
   *
   * The queue is the operator's drafts and is held per bot by the shell, which
   * outlives any one thread's client; a ref is how the shell reaches the
   * client that can actually send. Only the thread on screen has one, so a
   * queue is drained when its bot is being looked at.
   */
  readonly sendRef?: MutableRefObject<ChatThreadView['send'] | null>;
  readonly sendQueuedRef?: MutableRefObject<ChatThreadView['sendQueued'] | null>;
  /** Called once the thread can send — how the shell delivers a message it queued for this bot. */
  readonly onSendReady?: (send: ChatThreadView['send']) => void;
  /** Told once there is something to read: the history, or why it did not load. */
  readonly onOpened?: () => void;
  /** Told when the thread starts and stops producing, for that same drain. */
  readonly onGeneratingChange?: (generating: boolean) => void;
  /** Told whenever the thread's active run id changes, for target-run-scoped interrupts. */
  readonly onActiveRunChange?: (runId: string | null) => void;
  /** The run paused on a tool. Reported in the commit that ends `generating`. */
  readonly onAwaitingApprovalChange?: (awaiting: boolean) => void;
  /**
   * This window's client can no longer follow the thread, and must be
   * mounted again to read it from the server. The shell re-keys it.
   */
  readonly onStale?: () => void;
  /** Clears staged pending attachment chips when a failed send succeeds on retry. */
  readonly onRetryClaimedAttachments?: (attachmentIds: readonly string[]) => void;
  readonly children: (view: ChatThreadView) => ReactNode;
};

/** How far back a jump-to-message will page before it gives up. */
const MAX_FOCUS_PAGES = 20;

// Empty interrupt snapshots still arrive during streaming. Keep the row context stable.
const NO_PENDING_APPROVALS: readonly PendingApproval[] = [];

/**
 * One of this thread's pending interrupts, if it is the tool approval.
 *
 * Narrowed on the DEFINITION id rather than on `kind`: an AG-UI interrupt with
 * no binding this client registered is also `kind: 'generic'`, and resolving
 * one of those would send an answer nobody is waiting for.
 */
type ToolApprovalInterrupt = ChatInterrupt;

/** A BOT row by this bot itself, rather than a teammate's delivered message. */
function isOwnReply(row: MessageWithAttachments, botId: string): boolean {
  return row.author === 'BOT' && (row.fromBotId === null || row.fromBotId === botId);
}

function isToolApproval(interrupt: { readonly kind: string }): interrupt is ToolApprovalInterrupt {
  return (
    interrupt.kind === 'generic' &&
    (interrupt as { definitionId?: unknown }).definitionId === 'crewaid.tool-approval'
  );
}

export function ChatThread(props: ChatThreadProps): ReactNode {
  const locale = useLocale();
  const {
    botId,
    thread,
    endpoint,
    threadStore,
    botWorking = false,
    reconnects = 0,
    onFrames,
    onCancel,
    children,
  } = props;
  const {
    focusMessageId,
    focusExchange,
    onFocusUnreachable,
    sendRef,
    sendQueuedRef,
    onGeneratingChange,
    onActiveRunChange,
    onAwaitingApprovalChange,
    onStale,
  } = props;
  const onRetryClaimedAttachments = props.onRetryClaimedAttachments;
  // Latest callback, read when the thread becomes ready rather than on every render.
  const onSendReady = useRef(props.onSendReady);
  onSendReady.current = props.onSendReady;
  const scope = useMemo(() => threadStoreScope(endpoint), [endpoint]);
  const [initialSnapshot] = useState(() => threadStore.read(scope, thread.id));
  const hasCachedMessages = initialSnapshot?.messagesLoaded === true;
  const [openedLastReadAt] = useState<Date | null>(() => thread.lastReadAt ?? null);
  const lastDraft = useRef(initialSnapshot?.draft ?? '');
  const lastScrollTop = useRef<number | null>(initialSnapshot?.scrollTop ?? null);

  // Pin while on screen so eviction never drops the thread the person is looking at.
  useEffect(() => threadStore.pin(thread.id, 'onScreen'), [threadStore, thread.id]);

  // One per mounted thread, so the adapter and the frame reader agree about
  // which runs belong to it without either knowing the other.
  const announcements = useMemo(() => createRunAnnouncements(), []);
  // D-259: a person who shows the bot's work gets every step with the history;
  // anyone else gets what the chat shows, and a request's steps on demand.
  // Changing it opens the thread again, the way switching threads does.
  const view = useShowBotWork() ? 'full' : 'slim';
  const [hydratedClient, setHydratedClient] = useState<CrewaidChat | null>(null);
  const connection = useMemo(() => {
    const cached = threadStore.read(scope, thread.id);
    const client = crewaidChat({
      endpoint,
      threadId: thread.id,
      runs: announcements,
      view,
      ...(cached?.messagesLoaded === true
        ? {
            seed: {
              messages: cached.messages,
              receipts: cached.receipts,
              cursor: cached.cursor,
              runStatuses: cached.runStatuses,
              runDurations: cached.runDurations,
              liveRun: cached.liveRun,
            },
          }
        : {}),
      onHydrated: () => setHydratedClient(client),
    });
    return client;
  }, [endpoint, scope, thread.id, threadStore, announcements, view]);
  const hydrated = hydratedClient === connection;

  const chat = useAguiChat(connection);
  const {
    removeMessages,
    appendStored,
    sendMessage,
    retry: retryChat,
    stop: stopChat,
    resync,
  } = chat;

  // A thread opened after a gap has just read its history, so only a later one counts.
  const readAt = useRef(reconnects);
  useEffect(() => {
    if (readAt.current === reconnects) return;
    readAt.current = reconnects;
    resync();
  }, [reconnects, resync]);

  /**
   * The WebSocket frames the chat client is told about.
   *
   * Everything else about this thread's transcript comes from the chat routes.
   * These are about the thread and belong to no run's log, so a frame is
   * the only live signal there is:
   *
   * - `run.started` is how a window joins a run it did not start —
   * a routine, a teammate, or a message answered after the turn that was
   * running when it was sent;
   * - `message.deleted` removes a canonical row or clears the chat;
   * - `message.created` is a stored row no run's log carries: a person's
   * message sent from Telegram or another window, a teammate's, a
   * routine's prompt, or the limit notice MOD-AI-17 posts between runs.
   * The bot's own reply is the one row its run streams, so it is left out;
   * - `message.attachments` carries files published during a run and spoken replies synthesized after it.
   */
  const appended = useRef(new Set<string>()).current;
  // The rows as last rendered. A frame lands between renders, so an append
  // reads the client's list back for the next frame in the same tick.
  const rendered = useRef(chat.messages);
  rendered.current = chat.messages;
  // Whether a question on screen is still this window's to answer.
  const asking = useRef(false);
  // The spoken reply that arrived while this thread was on screen, to play once.
  const [spokenReplyId, setSpokenReplyId] = useState<string | null>(null);
  const appendStoredRow = useCallback(
    (row: MessageWithAttachments) => {
      const rowAttachments: TranscriptAttachment[] = row.attachments.map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        kind: a.kind,
        durationMs: a.durationMs,
      }));
      const alreadyRendered = rendered.current.some((message) => message.id === row.id);
      if (alreadyRendered) {
        // Reconcile server-confirmed attachments onto an optimistic message that may lack them.
        if (rowAttachments.length > 0) {
          connection.applyAttachments({ messageId: row.id, attachments: rowAttachments });
        }
        return;
      }
      if (appended.has(row.id)) return;
      appended.add(row.id);
      // Set, never `append`: the client's `append` is a send, and streams a
      // run for whatever it was given. This row is already stored, and the
      // run it would start is refused (`/new` sends nothing, D-147).
      const message: Message = {
        id: row.id,
        // `ModelMessage` has no system role to carry a product row in, which
        // is the same reason the server's operator view reads one as an
        // assistant message: `metadata.crewaid.author` is what the transcript
        // reads, and it says SYSTEM.
        role: row.author === 'USER' ? 'user' : 'assistant',
        content: row.content,
        metadata: {
          tanstack: { createdAt: row.createdAt },
          crewaid: {
            author: row.author,
            fromBotId: row.fromBotId,
            runId: null,
            sequence: 0,
            stopReason: row.stopReason,
            taskId: row.taskId,
            routineId: row.routineId,
            initiativeId: row.initiativeId,
            automated: row.automated,
            chainId: row.chainId,
            hopCount: row.hopCount,
            startsTopic: row.startsTopic,
            attachments: rowAttachments,
          },
        },
      };
      appendStored(message);
      rendered.current = connection.getSnapshot().messages;
    },
    [appended, appendStored, connection],
  );

  useEffect(
    () =>
      onFrames(botId, (frame) => {
        if (frame.type === 'run.started') {
          // A run starting while this window still shows a question it never
          // answered means it was answered somewhere else: the client only
          // clears an interrupt it resolved itself, so it would keep asking.
          // The server's hydrate is the record, so read it again. When the
          // question is in fact still open, the hydrate brings it back.
          if (asking.current && onStale !== undefined) {
            onStale();
            return;
          }
          announcements.announce(frame.payload.runId);
          return;
        }
        if (frame.type === 'message.deleted') {
          removeMessages(
            frame.payload.cleared === true ? 'all' : new Set(frame.payload.messageIds),
          );
          rendered.current = connection.getSnapshot().messages;
          return;
        }
        if (frame.type === 'message.attachments') {
          connection.applyAttachments(frame.payload);
          if (frame.payload.attachments.some((a) => a.kind === 'VOICE_NOTE'))
            setSpokenReplyId(frame.payload.messageId);
          return;
        }
        if (frame.type === 'message.created' && !isOwnReply(frame.payload, botId))
          appendStoredRow(frame.payload);
      }),
    [botId, onFrames, announcements, connection, removeMessages, appendStoredRow, onStale],
  );

  /** What this window answered, until the thread's interrupts clear. */
  const [answered, setAnswered] = useState<Readonly<Record<string, 'approved' | 'declined'>>>({});

  const [submitted, setSubmitted] = useState<Readonly<Record<string, PendingApproval>>>({});

  const approvals = useMemo<readonly PendingApproval[]>(() => {
    const rows: PendingApproval[] = [];
    for (const interrupt of chat.interrupts) {
      if (!isToolApproval(interrupt)) continue;
      const parsed = ToolApprovalRequestSchema.safeParse(interrupt.payload);
      if (!parsed.success) continue;
      const binding = ApprovalBindingSchema.safeParse(parsed.data.binding);
      if (!binding.success) continue;
      const answer = interrupt.status === 'error' ? undefined : answered[parsed.data.toolCallId];
      rows.push({
        toolCallId: parsed.data.toolCallId,
        turnId: parsed.data.runId,
        toolName: parsed.data.toolName,
        args: parsed.data.args,
        binding: binding.data,
        ...(answer === undefined ? {} : { answered: answer }),
      });
    }
    // Submitting interrupts are temporarily omitted by the client. Keep their
    // cards mounted so a failed request preserves the operator's argument edits.
    if (chat.resuming) {
      for (const approval of Object.values(submitted))
        if (!rows.some((row) => row.toolCallId === approval.toolCallId)) rows.push(approval);
    }
    return rows.length === 0 ? NO_PENDING_APPROVALS : rows;
  }, [chat.interrupts, chat.resuming, answered, submitted]);
  asking.current = approvals.some((approval) => approval.answered === undefined);

  const respondToApproval = useCallback(
    (toolCallId: string, approved: boolean, editedArgs?: Json) => {
      const match = chat.interrupts.find((interrupt) => {
        if (!isToolApproval(interrupt)) return false;
        const parsed = ToolApprovalRequestSchema.safeParse(interrupt.payload);
        return parsed.success && parsed.data.toolCallId === toolCallId;
      });
      if (match === undefined || !isToolApproval(match)) return;
      const approval = approvals.find((row) => row.toolCallId === toolCallId);
      if (approval !== undefined)
        setSubmitted((current) => ({
          ...Object.fromEntries(
            Object.entries(current).filter(([, row]) => row.turnId === approval.turnId),
          ),
          [toolCallId]: { ...approval, answered: approved ? 'approved' : 'declined' },
        }));
      setAnswered((current) => ({
        ...current,
        [toolCallId]: approved ? 'approved' : 'declined',
      }));
      match.resolveInterrupt({ approved, ...(editedArgs === undefined ? {} : { editedArgs }) });
    },
    [chat.interrupts, approvals],
  );

  const send = useCallback(
    async (
      text: string,
      attachmentIds: readonly string[],
      attachments?: readonly TranscriptAttachment[],
      keeper?: { readonly messageId: string; readonly retry: () => void },
    ): Promise<string | null> => {
      try {
        return await sendMessage(text, {
          // The one key this server takes through `forwardedProps`.
          body: { attachmentIds: [...attachmentIds] },
          ...(attachments === undefined ? {} : { attachments }),
          ...keeper,
        });
      } catch {
        // The failure is on screen through `error`; the composer keeps its
        // chips, which is what the null is for.
        return null;
      }
    },
    [sendMessage],
  );

  const sendQueued = useCallback<ChatThreadView['sendQueued']>(
    async ({ text, attachmentIds, attachments, messageId, interruptRunId, retry }) => {
      try {
        const id = await sendMessage(text, {
          body: {
            attachmentIds: [...attachmentIds],
            ...(interruptRunId === undefined ? {} : { interruptRunId }),
          },
          ...(attachments === undefined ? {} : { attachments }),
          ...(messageId === undefined ? {} : { messageId }),
          ...(interruptRunId === undefined ? {} : { quietConflict: true }),
          ...(retry === undefined ? {} : { retry }),
        });
        return { kind: 'sent', messageId: id };
      } catch (error) {
        if (error instanceof TargetRunChangedError) {
          return { kind: 'target-changed', activeRunId: error.activeRunId };
        }
        return { kind: 'failed' };
      }
    },
    [sendMessage],
  );

  const stop = useCallback(() => {
    // The frame is the authority: closing a stream is a disconnect, not
    // a cancel. `stop` then ends this window's read of a run that is ending.
    onCancel();
    stopChat();
  }, [onCancel, stopChat]);

  const project = useMemo(
    () => threadStore.projection(thread.id, botId),
    [threadStore, thread.id, botId],
  );
  const projectingLive = chat.sessionGenerating || chat.isLoading || (!hydrated && botWorking);
  const liveRunId =
    (hydrated ? chat.activeRunId : (chat.activeRunId ?? initialSnapshot?.liveRunId ?? null)) ??
    undefined;
  const messages = useMemo(
    () =>
      project(chat.messages, projectingLive, hydrated ? approvals : NO_PENDING_APPROVALS, {
        streamingTrigger: chat.streamingTrigger,
        liveRunId,
        runStatuses: chat.runStatuses,
        runDurations: chat.runDurations,
        receipts: chat.receipts,
        unverifiedCache: !hydrated,
      }),
    [
      chat.messages,
      project,
      projectingLive,
      hydrated,
      approvals,
      chat.streamingTrigger,
      liveRunId,
      chat.runStatuses,
      chat.runDurations,
      chat.receipts,
      locale,
    ],
  );
  // Save shown wire messages even while the bot works so switching away and
  // back paints immediately from memory before the live hydrate merges in.
  useEffect(() => {
    if (!hydrated || chat.error !== undefined) return;
    threadStore.write(scope, thread.id, {
      messages: chat.messages,
      receipts: chat.receipts,
      cursor: chat.cursor,
      runStatuses: chat.runStatuses,
      liveRunId: chat.activeRunId,
      liveRun: chat.liveRun,
      runDurations: chat.runDurations,
    });
  }, [
    hydrated,
    chat.error,
    threadStore,
    scope,
    thread.id,
    chat.messages,
    chat.receipts,
    chat.cursor,
    chat.runStatuses,
    chat.activeRunId,
    chat.liveRun,
    chat.runDurations,
  ]);

  const onDraftChange = useCallback(
    (draft: string) => {
      if (draft === lastDraft.current) return;
      lastDraft.current = draft;
      threadStore.write(scope, thread.id, { draft });
    },
    [threadStore, scope, thread.id],
  );

  const onScrollTopChange = useCallback(
    (scrollTop: number | null) => {
      if (scrollTop === lastScrollTop.current) return;
      lastScrollTop.current = scrollTop;
      threadStore.write(scope, thread.id, { scrollTop });
    },
    [threadStore, scope, thread.id],
  );

  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderHistoryError, setOlderHistoryError] = useState<string | null>(null);
  const olderInFlight = useRef(false);
  const loadOlder = useCallback(() => {
    if (!hydrated || !chat.hasOlderMessages || olderInFlight.current) return;
    olderInFlight.current = true;
    setLoadingOlder(true);
    setOlderHistoryError(null);
    void chat
      .loadOlderMessages()
      .catch(() => {
        setOlderHistoryError(t('chat.chatThread.earlierMessagesCouldNotLoad'));
      })
      .finally(() => {
        olderInFlight.current = false;
        setLoadingOlder(false);
      });
  }, [hydrated, chat.hasOlderMessages, chat.loadOlderMessages]);

  /**
   * Jump to a message older than the window that is painted: read one older
   * page at a time until it arrives, or give up after a bound. The transcript
   * brings it into view and clears the request once it is there.
   */
  const pagedFor = useRef<{ messageId: string; pages: number } | null>(null);
  useEffect(() => {
    if (focusMessageId === null || focusMessageId === undefined) {
      pagedFor.current = null;
      return;
    }
    if (!hydrated) return;
    if (loadingOlder || olderHistoryError !== null) return;
    if (chat.messages.some((message) => message.id === focusMessageId)) return;
    const paged =
      pagedFor.current?.messageId === focusMessageId
        ? pagedFor.current
        : { messageId: focusMessageId, pages: 0 };
    if (!chat.hasOlderMessages || paged.pages >= MAX_FOCUS_PAGES) {
      pagedFor.current = null;
      onFocusUnreachable?.();
      return;
    }
    pagedFor.current = { messageId: focusMessageId, pages: paged.pages + 1 };
    loadOlder();
  }, [
    focusMessageId,
    hydrated,
    chat,
    onFocusUnreachable,
    loadOlder,
    loadingOlder,
    olderHistoryError,
  ]);

  const resolvedExchangeId = useMemo(
    () => (focusExchange == null ? null : findExchangeMessageId(messages, focusExchange)),
    [focusExchange, messages],
  );
  const resolvedFocusMessageId = focusMessageId ?? resolvedExchangeId;

  const pagedForExchange = useRef<{ key: string; pages: number } | null>(null);
  useEffect(() => {
    if (focusExchange == null || focusMessageId != null) {
      pagedForExchange.current = null;
      return;
    }
    if (!hydrated || loadingOlder || olderHistoryError !== null) return;
    if (resolvedExchangeId !== null) return;
    const key = `${focusExchange.botId}:${focusExchange.timestamp}:${focusExchange.excerpt.slice(0, 24)}`;
    const paged =
      pagedForExchange.current?.key === key ? pagedForExchange.current : { key, pages: 0 };
    if (!chat.hasOlderMessages || paged.pages >= MAX_FOCUS_PAGES) {
      pagedForExchange.current = null;
      onFocusUnreachable?.();
      return;
    }
    pagedForExchange.current = { key, pages: paged.pages + 1 };
    loadOlder();
  }, [
    focusExchange,
    focusMessageId,
    hydrated,
    loadingOlder,
    olderHistoryError,
    resolvedExchangeId,
    chat.hasOlderMessages,
    onFocusUnreachable,
    loadOlder,
  ]);

  // The shell's queue drain reaches this thread's send through the ref it
  // owns. Cleared on unmount, so a drain can never reach a dead client.
  useEffect(() => {
    if (hydrated) onSendReady.current?.(send);
  }, [hydrated, send]);
  useEffect(() => {
    if (sendRef === undefined) return;
    sendRef.current = send;
    return () => {
      sendRef.current = null;
    };
  }, [sendRef, send]);
  useEffect(() => {
    if (sendQueuedRef === undefined) return;
    // Cached content never enables queued sends or "Send now" until live hydrate settles (D-259).
    sendQueuedRef.current = hydrated ? sendQueued : null;
    return () => {
      sendQueuedRef.current = null;
    };
  }, [sendQueuedRef, sendQueued, hydrated]);

  const { onOpened } = props;
  const openedThread = hydrated || hasCachedMessages || chat.error !== undefined;
  useEffect(() => {
    if (openedThread) onOpened?.();
  }, [openedThread, onOpened]);

  const generating = chat.sessionGenerating || chat.isLoading;
  useEffect(() => {
    if (!hydrated) return;
    onGeneratingChange?.(generating);
    // A thread that unmounts while producing must not leave the shell holding
    // "it is working" for a client that no longer exists.
    return () => onGeneratingChange?.(false);
  }, [hydrated, generating, onGeneratingChange]);
  const awaitingApproval = chat.interrupts.length > 0;
  useEffect(() => {
    if (!hydrated) return;
    onAwaitingApprovalChange?.(awaitingApproval);
    return () => onAwaitingApprovalChange?.(false);
  }, [hydrated, awaitingApproval, onAwaitingApprovalChange]);
  useEffect(() => {
    onActiveRunChange?.(chat.activeRunId);
    return () => onActiveRunChange?.(null);
  }, [chat.activeRunId, onActiveRunChange]);

  // The client's error is already the person's sentence — the server's
  // for a run, `chatFailure.ts`'s for this window's own round trips. Replacing
  // it here is how "your key was rejected" used to reach them as "something
  // went wrong".
  const error: ChatError | null = chat.error ?? null;
  const retry = useCallback(() => {
    void retryChat().then((claimed) => {
      if (claimed !== null && claimed.length > 0) onRetryClaimedAttachments?.(claimed);
    });
  }, [retryChat, onRetryClaimedAttachments]);

  const receiptSteps = useMemo<NonNullable<PartRenderContext['receiptSteps']>>(
    () => ({
      botId,
      slim: view === 'slim',
      loadSteps: (triggerId, signal) =>
        fetchRequestSteps(endpoint, botId, thread.id, triggerId, globalThis.fetch, signal),
      loadToolResult: (messageId, signal) =>
        fetchToolResult(endpoint, botId, thread.id, messageId, globalThis.fetch, signal),
    }),
    [endpoint, botId, thread.id, view],
  );

  return children({
    startedAt: chat.startedAt,
    activeRunId: chat.activeRunId,
    resolvedFocusMessageId,
    messages,
    historyLoaded: hydrated || hasCachedMessages,
    liveHydrated: hydrated,
    // A cached copy may paint before hydration enables paging. Do not
    // let its viewport spend the one automatic fill on a disabled request.
    hasOlderMessages: hydrated && chat.hasOlderMessages,
    loadingOlder,
    olderHistoryError,
    loadOlder,
    generating,
    error,
    retrying: chat.retrying,
    ...(chat.canRetry ? { retry } : {}),
    approvals: hydrated ? approvals : NO_PENDING_APPROVALS,
    codingProgress: chat.codingProgress,
    turnPlan: chat.turnPlan,
    respondToApproval,
    send,
    sendQueued,
    stop,
    appendStoredRow,
    spokenReplyId,
    receiptSteps,
    initialDraft: initialSnapshot?.draft ?? '',
    onDraftChange,
    initialScrollTop: initialSnapshot?.scrollTop ?? null,
    onScrollTopChange,
    lastReadAt: openedLastReadAt,
  });
}
