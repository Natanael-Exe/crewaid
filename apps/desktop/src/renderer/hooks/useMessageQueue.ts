import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { TranscriptAttachment } from '@crewaid/shared';
import { ApiRequestError, deleteAttachment, uploadAttachment, type ApiClient } from '../api';
import type { ChatThreadView } from '../chat/ChatThread';
import {
  claimableAttachments,
  extractClaimedPending,
  normalizeAttachmentError,
  pendingAdded,
  pendingRemoved,
  pendingStatus,
  restorePending,
  toAttachmentError,
  validateFile,
  type PendingAttachment,
  type PendingMap,
} from '../components/attachments/attachmentState';
import {
  botsWithQueue,
  editQueued,
  enqueue,
  markUnsent,
  moveQueued,
  nextDrain,
  nextLocalId,
  putBack,
  queueOf,
  readPersistedQueues,
  removeQueued,
  setQueuedNotice,
  writePersistedQueues,
  type MessageQueues,
  type QueuedMessage,
} from '../state/messageQueue';
import { t } from '../i18n/i18n';

const QUEUE_STORAGE_KEY = 'crewaid.queued-messages';

function queueStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Drop exactly the chips a send claimed. `attachmentIds` are remote ids while
 * the pending tray is keyed by client-local ids.
 */
function claimedRemoved(list: PendingMap, claimedIds: readonly string[]): PendingMap {
  return extractClaimedPending(list, claimedIds).remaining;
}

export interface UseMessageQueueOptions {
  readonly client: ApiClient;
  readonly selectedId: string | null;
}

export interface MessageQueueController {
  readonly threadSend: RefObject<ChatThreadView['send'] | null>;
  readonly threadSendQueued: RefObject<ChatThreadView['sendQueued'] | null>;
  readonly threadGenerating: boolean;
  /** True while the open thread reports an unanswered approval interrupt. */
  readonly threadAwaitingApproval: boolean;
  readonly threadStartedAt: number | null;
  readonly interruptingId: string | null;
  /** Queued rows whose message is on its way: locked until the server answers. */
  readonly sendingIds: ReadonlySet<string>;
  readonly noteGenerating: (generating: boolean) => void;
  readonly noteActiveRun: (runId: string | null) => void;
  /** The open thread's run paused on a tool, or no longer is. */
  readonly noteAwaitingApproval: (awaiting: boolean) => void;
  /** A row's editor opened or closed: the queue does not send a row you are editing. */
  readonly noteEditing: (localId: string, open: boolean) => void;
  readonly pending: PendingAttachment[];
  readonly stageFiles: (files: File[]) => void;
  readonly removePending: (localId: string) => void;
  readonly retryPending: (localId: string) => void;
  readonly claimPending: (attachmentIds: readonly string[]) => void;
  readonly queuedFor: (botId: string) => readonly QueuedMessage[];
  /** Sends now, and leaves a failure to the caller, which knows what to do with its words. */
  readonly postMessageId: (
    text: string,
    attachmentIds: readonly string[],
  ) => Promise<string | null>;
  /** Sends now. A message that does not arrive stays above the composer, marked as not sent. */
  readonly postMessage: (
    text: string,
    attachmentIds: readonly string[],
    options?: { readonly answer?: true },
  ) => Promise<boolean>;
  readonly queueMessage: (botId: string, text: string, attachmentIds: readonly string[]) => void;
  /** Queues what the person chose on a question card. */
  readonly queueAnswer: (botId: string, text: string) => void;
  readonly queueOrSend: (botId: string, text: string, attachmentIds: readonly string[]) => void;
  readonly editQueuedMessage: (botId: string, localId: string, text: string) => void;
  readonly removeQueuedMessage: (botId: string, localId: string) => void;
  readonly sendQueuedNow: (botId: string, localId: string) => void;
  readonly moveQueuedMessage: (botId: string, from: number, to: number) => void;
}

/**
 * Owns staged attachment uploads, per-bot client-side message queues, the
 * single-message drain loop, and thread send coordination.
 */
export function useMessageQueue({
  client,
  selectedId,
}: UseMessageQueueOptions): MessageQueueController {
  const [pending, setPending] = useState<PendingMap>({});
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  // Held outside the chat reducer and persisted in sessionStorage so queued
  // messages and their target run survive bot switches and reconnects.
  const [queues, setQueues] = useState<MessageQueues>(() =>
    readPersistedQueues(queueStorage(), QUEUE_STORAGE_KEY),
  );
  useEffect(() => {
    writePersistedQueues(queueStorage(), QUEUE_STORAGE_KEY, queues);
  }, [queues]);
  // Ref keeps one stable map across renders so abort and upload always agree.
  const aborters = useRef(new Map<string, AbortController>()).current;
  // Per row, by local id. Refs, not state, because the drain effect decides
  // from them in the same commit that changes them, and a second run of it
  // (StrictMode, or a render before the state lands) must not send twice.
  //   sending: on its way; locked, so what arrives is what the row shows.
  //   posting: direct sends in flight per bot; anything queued behind them
  //     must wait until they settle, even if the thread remounts meanwhile.
  //   refused: the server refused it; not sent again on its own until it
  //     changes, which is what stops a retry storm. Only that row waits.
  //   editing: its editor is open; the queue waits for the edit.
  const sending = useRef(new Set<string>()).current;
  const posting = useRef(new Map<string, Set<string>>()).current;
  const refused = useRef(new Set<string>()).current;
  const editing = useRef(new Set<string>()).current;
  const [sendingIds, setSendingIds] = useState<ReadonlySet<string>>(() => new Set());
  // Re-runs the drain when only a ref changed: a thread mounting, an editor closing.
  const [drainTick, wakeDrain] = useReducer((tick: number) => tick + 1, 0);

  const threadSend = useRef<ChatThreadView['send'] | null>(null);
  const threadSendQueued = useRef<ChatThreadView['sendQueued'] | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const [threadGenerating, setThreadGenerating] = useState(false);
  const [threadAwaitingApproval, setThreadAwaitingApproval] = useState(false);
  // The thread reports from its effects, which run before this hook's in the
  // same commit. The drain reads this copy: the state above is still the last
  // render's, which for a thread mounting mid-run says the bot is idle.
  const generatingRef = useRef(false);
  // From the thread like the flag above, not from the bot's status: that comes
  // over another connection, and could still say "working" when the run ends.
  const awaitingApprovalRef = useRef(false);
  // Local timestamp when the user clicked Send, before server status frames arrive.
  const [threadStartedAt, setThreadStartedAt] = useState<number | null>(null);
  const [interruptingId, setInterruptingId] = useState<string | null>(null);

  const noteGenerating = useCallback((generating: boolean) => {
    generatingRef.current = generating;
    setThreadGenerating(generating);
    setThreadStartedAt((current) => (generating ? (current ?? Date.now()) : null));
    // A thread reports here when it mounts, after putting its send in the
    // ref; an idle thread changes no state, so wake the drain explicitly.
    wakeDrain();
  }, []);

  const noteActiveRun = useCallback((runId: string | null) => {
    activeRunIdRef.current = runId;
  }, []);

  const noteAwaitingApproval = useCallback((awaiting: boolean) => {
    awaitingApprovalRef.current = awaiting;
    setThreadAwaitingApproval(awaiting);
    wakeDrain();
  }, []);

  const noteEditing = useCallback(
    (localId: string, open: boolean) => {
      if (open) editing.add(localId);
      else if (editing.delete(localId)) wakeDrain();
    },
    [editing],
  );

  const markSending = useCallback(
    (localId: string, on: boolean) => {
      if (on) sending.add(localId);
      else sending.delete(localId);
      setSendingIds(new Set(sending));
    },
    [sending],
  );

  // The chat's Retry for a failed queued send: the queue sends the row again,
  // as it reads now, in its turn. The chat never resends queued text itself.
  const retryQueued = useCallback(
    (botId: string, localId: string) => {
      if (!refused.delete(localId)) return;
      setQueues((current) => setQueuedNotice(current, botId, localId, undefined));
    },
    [refused],
  );

  /**
   * Sends one queued row and settles it: gone once the server has it,
   * otherwise kept with a notice. Only a refusal of a plain send, answered
   * to the thread that is still on screen, holds the row back: a failed
   * Stop and send, or a send cut off by the thread going away, is retried by
   * the drain when the bot is free.
   */
  const sendRow = useCallback(
    (
      botId: string,
      item: QueuedMessage,
      send: ChatThreadView['sendQueued'],
      interruptRunId?: string,
    ): Promise<void> => {
      markSending(item.localId, true);
      return send({
        text: item.text,
        attachmentIds: item.attachmentIds,
        ...(item.attachments === undefined ? {} : { attachments: item.attachments }),
        messageId: item.messageId,
        ...(interruptRunId === undefined ? {} : { interruptRunId }),
        retry: () => retryQueued(botId, item.localId),
      }).then((result) => {
        markSending(item.localId, false);
        if (result.kind === 'sent') {
          refused.delete(item.localId);
          setPending((list) => claimedRemoved(list, [...item.attachmentIds]));
          setQueues((current) => removeQueued(current, botId, item.localId));
          return;
        }
        if (result.kind === 'target-changed') {
          // Preserve the message, refresh its target run, and ask the user to retry.
          const nextRun = result.activeRunId ?? activeRunIdRef.current;
          setQueues((current) =>
            setQueuedNotice(
              current,
              botId,
              item.localId,
              t('composer.queue.targetChanged'),
              nextRun,
            ),
          );
          return;
        }
        if (interruptRunId !== undefined) {
          setQueues((current) =>
            setQueuedNotice(current, botId, item.localId, t('composer.queue.interruptFailed')),
          );
          return;
        }
        if (threadSendQueued.current !== send) return;
        refused.add(item.localId);
        setQueues((current) =>
          markUnsent(current, botId, item.localId, t('composer.queue.sendFailed')),
        );
      });
    },
    [markSending, refused, retryQueued],
  );

  const post = useCallback(
    (
      text: string,
      attachmentIds: readonly string[],
      kept?: { readonly botId: string; readonly answer?: true | undefined },
    ): Promise<string | null> => {
      const send = threadSend.current;
      // Only the mounted thread on screen has a live chat client.
      if (send === null) return Promise.resolve(null);
      const currentPending = pendingRef.current;
      const attachments = claimableAttachments(currentPending, attachmentIds);
      // The ids it keeps if it fails: the server may have stored it before the
      // answer was lost, and must know it when it comes again.
      const localId = nextLocalId();
      const messageId = crypto.randomUUID();
      if (kept !== undefined) {
        let active = posting.get(kept.botId);
        if (active === undefined) {
          active = new Set();
          posting.set(kept.botId, active);
        }
        active.add(localId);
      }
      const finishPosting = () => {
        if (kept === undefined) return;
        const active = posting.get(kept.botId);
        if (active === undefined) return;
        active.delete(localId);
        if (active.size === 0) posting.delete(kept.botId);
      };
      const { claimed } = extractClaimedPending(currentPending, attachmentIds);
      // Move claimed chips out of the composer immediately so they transition
      // directly into the optimistic user message instead of lingering during POST.
      if (claimed.length > 0) {
        setPending((list) => claimedRemoved(list, attachmentIds));
      }
      return send(
        text,
        attachmentIds,
        attachments.length > 0 ? attachments : undefined,
        kept === undefined
          ? undefined
          : { messageId, retry: () => retryQueued(kept.botId, localId) },
      ).then(
        (id) => {
          finishPosting();
          if (id !== null) {
            if (kept !== undefined) wakeDrain();
            return id;
          }
          if (kept !== undefined) {
            // Nobody was there to see it fail if its thread went away, so it is
            // no refusal: it goes out when the person is back, like any row.
            const seen = threadSend.current === send;
            if (seen) refused.add(localId);
            setQueues((current) =>
              putBack(current, kept.botId, {
                localId,
                messageId,
                text,
                attachmentIds,
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(kept.answer === undefined ? {} : { answer: kept.answer }),
                ...(seen ? { unsent: true as const } : {}),
              }),
            );
          } else if (claimed.length > 0) {
            // Restore already-uploaded chips if admission failed so nothing disappears.
            setPending((list) => restorePending(list, claimed));
          }
          return null;
        },
        (error) => {
          finishPosting();
          if (kept !== undefined) wakeDrain();
          throw error;
        },
      );
    },
    [posting, refused, retryQueued],
  );

  const postMessageId = useCallback(
    (text: string, attachmentIds: readonly string[]) => post(text, attachmentIds),
    [post],
  );

  const postMessage = useCallback(
    (
      text: string,
      attachmentIds: readonly string[],
      options?: { readonly answer?: true },
    ): Promise<boolean> =>
      post(
        text,
        attachmentIds,
        selectedId === null ? undefined : { botId: selectedId, answer: options?.answer },
      ).then((id) => id !== null),
    [post, selectedId],
  );

  // Drain one queued message at a time once the visible bot stops generating.
  // Only the thread on screen can send, so nothing goes while it is away or
  // still loading; a bot waits while a direct send or one of its rows is on
  // its way, or while its first row is refused or being edited, or is an
  // answer that would decline a tool nobody has decided on yet.
  useEffect(() => {
    const send = threadSendQueued.current;
    if (send === null) return;
    const blocked = new Set<string>();
    for (const botId of botsWithQueue(queues)) {
      const items = queueOf(queues, botId);
      const head = items[0];
      if (
        (posting.get(botId)?.size ?? 0) > 0 ||
        items.some((item) => sending.has(item.localId)) ||
        (head !== undefined &&
          (refused.has(head.localId) ||
            editing.has(head.localId) ||
            (head.answer === true && awaitingApprovalRef.current)))
      ) {
        blocked.add(botId);
      }
    }
    const next = nextDrain(
      queues,
      (botId) => botId !== selectedId || generatingRef.current,
      blocked,
    );
    if (next === undefined) return;
    void sendRow(next.botId, next.message, send);
    // `sendingIds` changes whenever a send settles. A send cut off by its
    // thread going away settles without touching the queue, and the drain must
    // still look again, or the row waits beside an idle bot.
  }, [
    queues,
    selectedId,
    threadGenerating,
    drainTick,
    sendingIds,
    sendRow,
    sending,
    posting,
    refused,
    editing,
  ]);

  const addToQueue = useCallback(
    (
      botId: string,
      message: Pick<QueuedMessage, 'text' | 'attachmentIds' | 'attachments' | 'answer'>,
    ) => {
      setQueues((current) =>
        enqueue(current, botId, {
          localId: nextLocalId(),
          messageId: crypto.randomUUID(),
          targetRunId: botId === selectedId ? activeRunIdRef.current : null,
          ...message,
        }),
      );
    },
    [selectedId],
  );

  const queueMessage = useCallback(
    (botId: string, text: string, attachmentIds: readonly string[]) => {
      const attachments = claimableAttachments(pendingRef.current, attachmentIds);
      addToQueue(botId, {
        text,
        attachmentIds,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      setPending((list) => claimedRemoved(list, attachmentIds));
    },
    [addToQueue],
  );

  const queueAnswer = useCallback(
    (botId: string, text: string) => addToQueue(botId, { text, attachmentIds: [], answer: true }),
    [addToQueue],
  );

  const queueOrSend = useCallback(
    (botId: string, text: string, attachmentIds: readonly string[]) => {
      if (botId !== selectedId || threadGenerating) {
        queueMessage(botId, text, attachmentIds);
      } else {
        void postMessage(text, attachmentIds);
      }
    },
    [selectedId, threadGenerating, queueMessage, postMessage],
  );

  const editQueuedMessage = useCallback(
    (botId: string, localId: string, text: string) => {
      const item = queueOf(queues, botId).find((row) => row.localId === localId);
      // A row on its way is locked; an unchanged one keeps its id and any hold.
      if (item === undefined || sending.has(localId) || item.text === text) return;
      refused.delete(localId);
      setQueues((current) => editQueued(current, botId, localId, text, crypto.randomUUID()));
    },
    [queues, sending, refused],
  );

  const removeQueuedMessage = useCallback(
    (botId: string, localId: string) => {
      // Read before setState so StrictMode double-invocations cannot issue duplicate DELETEs.
      const item = queueOf(queues, botId).find((row) => row.localId === localId);
      // A row on its way is locked: the server may store it, files and all.
      if (item === undefined || sending.has(localId)) return;
      for (const id of item.attachmentIds) {
        void deleteAttachment(client, id).catch(() => undefined);
      }
      refused.delete(localId);
      setQueues((current) => removeQueued(current, botId, localId));
    },
    [client, queues, sending, refused],
  );

  const sendQueuedNow = useCallback(
    (botId: string, localId: string) => {
      const item = queueOf(queues, botId).find((row) => row.localId === localId);
      if (item === undefined || interruptingId !== null || sending.has(localId)) return;
      // Rows are only on screen beside their thread; without one, the drain
      // sends this when it can.
      const send = threadSendQueued.current;
      if (send === null) return;
      const targetRunId = threadGenerating
        ? (item.targetRunId ?? activeRunIdRef.current ?? undefined)
        : undefined;
      setInterruptingId(localId);
      refused.delete(localId);
      void sendRow(botId, item, send, targetRunId).finally(() => {
        setInterruptingId(null);
      });
    },
    [queues, interruptingId, threadGenerating, sending, refused, sendRow],
  );

  const moveQueuedMessage = useCallback(
    (botId: string, from: number, to: number) => {
      const items = queueOf(queues, botId);
      const low = Math.min(from, to);
      const high = Math.max(from, to);
      // A row on its way keeps its place, and nothing passes it.
      if (items.some((item, index) => index >= low && index <= high && sending.has(item.localId))) {
        return;
      }
      setQueues((current) => moveQueued(current, botId, from, to));
    },
    [queues, sending],
  );

  const queuedFor = useCallback((botId: string) => queueOf(queues, botId), [queues]);

  const stageFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        const localId = crypto.randomUUID();
        const item: PendingAttachment = { localId, file, status: 'queued' };
        const invalid = validateFile(file);
        setPending((list) => pendingAdded(list, item));
        if (invalid) {
          setPending((list) => pendingStatus(list, localId, 'error', { error: invalid }));
          continue;
        }
        const controller = new AbortController();
        aborters.set(localId, controller);
        setPending((list) => pendingStatus(list, localId, 'uploading'));
        uploadAttachment(client, file, controller.signal)
          .then((result) => {
            const uploaded: TranscriptAttachment = {
              id: result.id,
              filename: result.filename,
              mimeType: result.mimeType,
              sizeBytes: result.sizeBytes,
              kind: 'FILE',
              durationMs: null,
            };
            setPending((list) =>
              pendingStatus(list, localId, 'ready', { remoteId: result.id, uploaded }),
            );
          })
          .catch((error: unknown) => {
            const normalized =
              error instanceof ApiRequestError
                ? toAttachmentError(error.failure)
                : normalizeAttachmentError(undefined);
            // Ignore errors for chips already removed (including aborts).
            setPending((list) => {
              if (!list[localId]) return list;
              return pendingStatus(list, localId, 'error', { error: normalized });
            });
          })
          .finally(() => aborters.delete(localId));
      }
    },
    [aborters, client],
  );

  const removePending = useCallback(
    (localId: string) => {
      aborters.get(localId)?.abort();
      // Read before setState so StrictMode double-invocations cannot issue two DELETEs.
      const item = pending[localId];
      if (item?.status === 'ready' && item.remoteId !== undefined) {
        void deleteAttachment(client, item.remoteId).catch(() => undefined);
      }
      setPending((list) => pendingRemoved(list, localId));
    },
    [aborters, client, pending],
  );

  const retryPending = useCallback(
    (localId: string) => {
      // Read before setState so StrictMode double-invocations cannot upload twice.
      const item = pending[localId];
      if (!item) return;
      setPending((list) => pendingRemoved(list, localId));
      stageFiles([item.file]);
    },
    [pending, stageFiles],
  );

  const claimPending = useCallback((attachmentIds: readonly string[]) => {
    setPending((list) => claimedRemoved(list, attachmentIds));
  }, []);

  const pendingList = useMemo(() => Object.values(pending), [pending]);

  return {
    threadSend,
    threadSendQueued,
    threadGenerating,
    threadAwaitingApproval,
    threadStartedAt,
    interruptingId,
    sendingIds,
    noteGenerating,
    noteActiveRun,
    noteAwaitingApproval,
    noteEditing,
    pending: pendingList,
    stageFiles,
    removePending,
    retryPending,
    claimPending,
    queuedFor,
    postMessageId,
    postMessage,
    queueMessage,
    queueAnswer,
    queueOrSend,
    editQueuedMessage,
    removeQueuedMessage,
    sendQueuedNow,
    moveQueuedMessage,
  };
}
