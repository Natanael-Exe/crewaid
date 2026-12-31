import type { Interrupt, Message, ResumeEntry } from '@ag-ui/core';
import { InterruptSchema, MessageSchema } from '@ag-ui/core/schemas';
import { EventType, type StreamChunk } from '@tanstack/ai/client';
import {
  fetchServerSentEvents,
  StreamHttpError,
  StreamReconnectLimitError,
} from '@tanstack/ai-client';
import {
  ChatHydrationSchema,
  ToolApprovalAnswerSchema,
  type ChatForwardedProps,
  type RequestReceipt,
  type RunDisplayStatus,
  type TranscriptAttachment,
} from '@crewaid/shared';
import type { ChatError } from '../state/chatReducer';
import type { ChatEndpoint } from './chatEndpoint';
import { bodyCode } from '../api/apiError';
import { admissionFailure, conflictActiveRunId, runFailure } from './chatFailure';
import { parseCodingProgress, type CodingTaskProgress } from './codingProgress';
import { parseTurnPlan, type TurnPlanStep } from './turnPlan';
import { parseTurnSteered } from './turnSteered';
import { parseTextWithdrawn } from './textWithdrawn';
import { ChatTranscript, type AttachmentOverlay } from './chatTranscript';
import { parseRunTriggerEvent, stampRunTriggers } from './runTrigger';
import { t } from '../i18n/i18n';
import { reconnectDelayMs } from '../connection/wsBackoff';
import { crewaidMetadataIn } from './messageMetadata';

export type RunAnnouncements = {
  readonly subscribe: (listener: (runId: string) => void) => () => void;
};
/**
 * What a run being read has shown so far beside its messages, and how far into
 * its log that is. A run's log only grows and is read in order, so the count of
 * events says when a second read of it has caught up with the first.
 */
export type LiveRun = {
  readonly runId: string;
  readonly events: number;
  readonly turnPlan: readonly TurnPlanStep[];
  readonly codingProgress: ReadonlyMap<string, CodingTaskProgress>;
};
export type CrewaidChatOptions = {
  readonly endpoint: ChatEndpoint;
  readonly runs: RunAnnouncements;
  readonly threadId: string;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly onHydrated?: () => void;
  /**
   * D-259: `slim` history holds what the chat shows; a request's steps load
   * when its receipt opens. `full` keeps every step, for a person who chose to
   * see the bot's work. Slim when absent.
   */
  readonly view?: 'slim' | 'full';
  /** Cached thread copy painted immediately while the live hydrate runs. */
  readonly seed?: {
    readonly messages: readonly Message[];
    readonly receipts?: readonly RequestReceipt[];
    readonly cursor?: string | undefined;
    readonly runStatuses?: ReadonlyMap<string, RunDisplayStatus>;
    readonly runDurations?: ReadonlyMap<string, number>;
    readonly liveRun?: LiveRun | null;
  };
};

class AdmissionError extends Error {}
/** A send or an answer the server refused, with the sentence the person reads. */
class RefusedAdmission extends AdmissionError {
  constructor(
    readonly failure: ChatError,
    readonly activeRunId: string | null = null,
    /** The server's own refusal code, which `failure` words only when a person can act on it. */
    readonly refusal: string | null = null,
  ) {
    super(failure.message);
  }
}

/** Raised when "Stop and send" targets a run that already changed. */
export class TargetRunChangedError extends Error {
  constructor(
    message: string,
    readonly activeRunId: string | null,
  ) {
    super(message);
    this.name = 'TargetRunChangedError';
  }
}

/** How long a dropped stream keeps reconnecting before it is called lost. */
const RECONNECT_BUDGET_MS = 60_000;
/** A history read on a link that just came back must not hang on the old one. */
const CATCH_UP_TIMEOUT_MS = 10_000;
/** What a proxy or a restarting server answers, as opposed to a refusal. */
const TEMPORARY_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/**
 * A response whose body can be cut from this side. The reader then sees an
 * ordinary dropped connection and carries on from its last event.
 */
function severable(response: Response, signal: AbortSignal): Response {
  if (response.body === null) return response;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  // Both ends failing is the point; the reader is told through `readable`.
  void response.body.pipeTo(writable, { signal }).catch(() => undefined);
  return new Response(readable, response);
}

type QueuedRun = {
  readonly runId: string;
  readonly response?: Response;
  readonly controller?: AbortController;
};

export type ChatInterrupt = {
  readonly kind: 'generic';
  readonly definitionId: string | undefined;
  readonly payload: unknown;
  readonly status: 'pending' | 'error';
  readonly resolveInterrupt: (answer: unknown) => void;
};
/** Failure codes that retrying the exact same request cannot resolve on its own. */
const NON_RETRYABLE_ERRORS: ReadonlySet<string> = new Set([
  'PAYMENT_REQUIRED',
  'PAYLOAD_TOO_LARGE',
  'INSUFFICIENT_STORAGE',
  'NOT_FOUND',
  'THREAD_AWAITING_APPROVAL',
  'RUN_BUSY',
  'INTERRUPT_NOT_PENDING',
  'TARGET_RUN_CHANGED',
]);

export type SendMessageOptions = {
  readonly body: { readonly attachmentIds: string[]; readonly interruptRunId?: string };
  readonly attachments?: readonly TranscriptAttachment[];
  /** Client-supplied stable id so reconnects and retries are idempotent. */
  readonly messageId?: string;
  /** Suppress the global transcript error banner on TARGET_RUN_CHANGED conflicts. */
  readonly quietConflict?: boolean;
  /**
   * Who sends this message again when Retry is pressed after it failed. A
   * queued message goes back through its queue, which sends what its row
   * shows now; resending the text it failed with would undo an edit.
   */
  readonly retry?: () => void;
};

type FailedSend = {
  readonly text: string;
  readonly data?: SendMessageOptions | undefined;
};

type FailedResume = {
  readonly resume: ResumeEntry[];
  readonly parentRunId: string | undefined;
};

export type ChatSnapshot = {
  readonly messages: Message[];
  readonly interrupts: ChatInterrupt[];
  readonly sessionGenerating: boolean;
  /** Currently streaming or queued run id on this thread, or null when idle. */
  readonly activeRunId: string | null;
  /** The message that started the request of the run being read, once the run names it. */
  readonly streamingTrigger: string | undefined;
  readonly startedAt: number | undefined;
  readonly isLoading: boolean;
  readonly resuming: boolean;
  readonly retrying: boolean;
  readonly canRetry: boolean;
  readonly hasOlderMessages: boolean;
  /** Older-history pagination cursor, stored alongside cached messages (D-259). */
  readonly cursor: string | undefined;
  /** Latest live progress event per active `code_task` call id. */
  readonly codingProgress: ReadonlyMap<string, CodingTaskProgress>;
  /** Latest live step checklist emitted by `update_plan` during the active turn. */
  readonly turnPlan: readonly TurnPlanStep[];
  /** The run on screen and how much of it is shown, stored with the messages; null when idle. */
  readonly liveRun: LiveRun | null;
  /** Mid-run user message ids folded into the active turn via soft-steering (D-248). */
  readonly steeredMessageIds: ReadonlySet<string>;
  /** Already worded for the person; rendered as given. */
  readonly error: ChatError | undefined;
  /** Each request's work as the server summarised it (D-259). */
  readonly receipts: readonly RequestReceipt[];
  /** How each run this window read ended, which decides its steps' display (D-259). */
  readonly runStatuses: ReadonlyMap<string, RunDisplayStatus>;
  /** Measured duration (ms) for runs that finished live in this window (D-259). */
  readonly runDurations: ReadonlyMap<string, number>;
};
const EMPTY_CODING_PROGRESS: ReadonlyMap<string, CodingTaskProgress> = new Map();
const EMPTY_TURN_PLAN: readonly TurnPlanStep[] = [];
const EMPTY_STEERED_MESSAGE_IDS: ReadonlySet<string> = new Set();
function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One transcript and one sequential run reader per mounted thread. */
export class CrewaidChat {
  private transcript = new ChatTranscript(() => this.changed());
  /**
   * The cached copy of a run this thread was left in the middle of. The run is
   * read again from its first event, and that rebuild is not news: the copy
   * stays on screen until `transcript` holds everything it shows.
   */
  private held: { readonly run: LiveRun; readonly transcript: ChatTranscript } | undefined;
  private interrupts: readonly Interrupt[] = [];
  private lifetime = new AbortController();
  private reader: AbortController | undefined;
  private readonly opened = new Set<string>();
  private readonly waiting: QueuedRun[] = [];
  private reading = false;
  private readingRunId: string | undefined;
  private readingEvents = 0;
  // The trigger of each bot step a run streamed, kept for this window's life:
  // streamed steps carry no metadata, and the transcript reads where the bot's
  // next request starts from it. Learned from the run's `crewaid.run.trigger`.
  private readonly streamedTriggers = new Map<string, string>();
  // The run each streamed bot step came from, kept for the same reason: a
  // streamed step names no run, and its run's end decides what it shows.
  private readonly streamedRuns = new Map<string, string>();
  private readonly streamedInitiatives = new Map<string, string>();
  private runStatuses: ReadonlyMap<string, RunDisplayStatus> = new Map();
  private runDurations: ReadonlyMap<string, number> = new Map();
  private readonly receiptsByTrigger = new Map<string, RequestReceipt>();
  private receipts: readonly RequestReceipt[] = [];
  private readingTrigger: string | undefined;
  private readingInitiativeId: string | undefined;
  private readingFrom: ReadonlySet<string> = new Set();
  private readonly runStarts = new Map<string, number>();
  private readonly codingProgressByCall = new Map<string, CodingTaskProgress>();
  private activeTurnPlan: readonly TurnPlanStep[] = EMPTY_TURN_PLAN;
  private readonly steeredIds = new Set<string>();
  /** Something may have happened that this window was not told about. */
  private behind = false;
  private catchingUp = false;
  private catchUpTries = 0;
  private catchUpTimer: ReturnType<typeof setTimeout> | undefined;
  private catchUpRequest: AbortController | undefined;
  /** Counts this window's own edits, so a history read knows one overtook it. */
  private edits = 0;
  /** The connection the live reply is being read from. */
  private link = new AbortController();
  private hydrated = false;
  private hydration: Promise<void> | undefined;
  private admitting = 0;
  private resuming = false;
  private resumeError = false;
  private retrying = false;
  private lastFailedSend: FailedSend | null = null;
  private lastFailedResume: FailedResume | null = null;
  private error: ChatError | undefined;
  /** The run behind the banner's error, while that error is the one showing. */
  private failedRun: { readonly runId: string; readonly error: ChatError } | undefined;
  private cursor: string | undefined;
  private pausedRunId: string | undefined;
  private readonly listeners = new Set<() => void>();
  private notification: ReturnType<typeof setTimeout> | undefined;
  private snapshot: ChatSnapshot;
  private readonly answers: Record<string, { status: 'resolved'; payload: unknown }> = {};
  private unsubscribeRuns: (() => void) | undefined;

  constructor(private readonly options: CrewaidChatOptions) {
    if (options.seed !== undefined) {
      this.seedInternal(options.seed);
    }
    this.snapshot = this.capture();
  }
  private seedInternal(seed: NonNullable<CrewaidChatOptions['seed']>): void {
    this.transcript.seed(seed.messages);
    if (seed.receipts !== undefined) {
      this.receiptsByTrigger.clear();
      for (const receipt of seed.receipts) this.receiptsByTrigger.set(receipt.triggerId, receipt);
      this.receipts = [...this.receiptsByTrigger.values()];
    }
    if (seed.cursor !== undefined) this.cursor = seed.cursor;
    if (seed.runStatuses !== undefined && seed.runStatuses.size > 0) {
      this.runStatuses = new Map(seed.runStatuses);
    }
    if (seed.runDurations !== undefined && seed.runDurations.size > 0) {
      this.runDurations = new Map(seed.runDurations);
    }
    if (seed.liveRun != null) this.held = { run: seed.liveRun, transcript: this.transcript };
  }
  /** Changes the thread itself, so also the copy on screen while a run is read again. */
  private edit(change: (transcript: ChatTranscript) => void): void {
    const { transcript, held } = this;
    this.edits++;
    change(transcript);
    if (held !== undefined && held.transcript !== transcript) change(held.transcript);
  }
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getSnapshot = (): ChatSnapshot => this.snapshot;
  /** Notes the run, and its trigger, on every bot step the current read has streamed so far. */
  private recordStreamedTriggers(): void {
    const trigger = this.readingTrigger;
    const runId = this.readingRunId;
    const initiativeId = this.readingInitiativeId;
    if (trigger === undefined && runId === undefined && initiativeId === undefined) return;
    for (const message of this.transcript.rows()) {
      if (message.role !== 'assistant' || this.readingFrom.has(message.id)) continue;
      if (trigger !== undefined && !this.streamedTriggers.has(message.id))
        this.streamedTriggers.set(message.id, trigger);
      if (runId !== undefined && !this.streamedRuns.has(message.id))
        this.streamedRuns.set(message.id, runId);
      if (initiativeId !== undefined && !this.streamedInitiatives.has(message.id))
        this.streamedInitiatives.set(message.id, initiativeId);
    }
  }
  private visibleMessages(): Message[] {
    this.recordStreamedTriggers();
    return stampRunTriggers(
      (this.held?.transcript ?? this.transcript).rows(),
      this.streamedTriggers,
      this.streamedRuns,
      this.streamedInitiatives,
    );
  }
  /** A run this window read has ended: how, decides what its steps show (D-259). */
  private ended(runId: string, status: RunDisplayStatus): void {
    if (status !== 'running') {
      const startedAt = this.runStarts.get(runId);
      if (startedAt !== undefined && !this.runDurations.has(runId)) {
        this.runDurations = new Map([
          ...this.runDurations,
          [runId, Math.max(0, Date.now() - startedAt)],
        ]);
      }
    }
    if (this.runStatuses.get(runId) === status) return;
    this.runStatuses = new Map([...this.runStatuses, [runId, status]]);
  }
  /** The run on screen: the cached copy of it while that is held, else the one being read. */
  private liveRun(): LiveRun | null {
    if (this.held !== undefined) return this.held.run;
    if (this.readingRunId === undefined) return null;
    return {
      runId: this.readingRunId,
      events: this.readingEvents,
      turnPlan: this.activeTurnPlan,
      codingProgress: this.codingProgress(),
    };
  }
  private codingProgress(): ReadonlyMap<string, CodingTaskProgress> {
    return this.codingProgressByCall.size === 0
      ? EMPTY_CODING_PROGRESS
      : new Map(this.codingProgressByCall);
  }
  private capture(): ChatSnapshot {
    const liveRun = this.liveRun();
    return {
      messages: this.visibleMessages(),
      interrupts: this.interrupts.map((interrupt) => {
        const metadata: unknown = interrupt.metadata;
        const fields = object(metadata);
        const binding = object(fields?.['tanstack:interruptBinding']);
        return {
          kind: 'generic',
          definitionId:
            typeof binding?.['definitionId'] === 'string' ? binding['definitionId'] : undefined,
          payload: fields?.['tanstack:interruptPayload'],
          status: this.resumeError ? 'error' : 'pending',
          resolveInterrupt: (answer: unknown) => this.resolve(interrupt, answer),
        };
      }),
      sessionGenerating: this.reading || this.waiting.length > 0,
      activeRunId: this.readingRunId ?? this.waiting[0]?.runId ?? null,
      streamingTrigger: this.readingTrigger,
      startedAt:
        this.readingRunId === undefined ? undefined : this.runStarts.get(this.readingRunId),
      isLoading: this.admitting > 0,
      resuming: this.resuming,
      retrying: this.retrying,
      canRetry:
        this.error !== undefined &&
        (this.lastFailedSend !== null ||
          this.lastFailedResume !== null ||
          !NON_RETRYABLE_ERRORS.has(this.error.code)),
      hasOlderMessages: this.cursor !== undefined,
      cursor: this.cursor,
      codingProgress: liveRun?.codingProgress ?? this.codingProgress(),
      turnPlan: liveRun?.turnPlan ?? EMPTY_TURN_PLAN,
      liveRun,
      steeredMessageIds:
        this.steeredIds.size === 0 ? EMPTY_STEERED_MESSAGE_IDS : new Set(this.steeredIds),
      error: this.error,
      receipts: this.receipts,
      runStatuses: this.runStatuses,
      runDurations: this.runDurations,
    };
  }
  private changed(immediate = false): void {
    // While the copy is held, replayed events change nothing on screen: there is nothing to draw.
    if (!immediate && (this.notification !== undefined || this.held !== undefined)) return;
    const publish = () => {
      this.notification = undefined;
      this.snapshot = this.capture();
      for (const listener of this.listeners) listener();
    };
    if (immediate) {
      clearTimeout(this.notification);
      publish();
    } else this.notification = setTimeout(publish, 16);
  }
  start(): void {
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
    const signal = this.lifetime.signal;
    this.unsubscribeRuns = this.options.runs.subscribe((runId) => this.enqueue(runId));
    this.hydration = this.hydrate()
      .catch(() => {
        if (!signal.aborted) {
          this.held = undefined;
          this.error = { code: 'HISTORY_FAILED', message: t('chat.chatFailure.historyFailed') };
          this.changed(true);
        }
      })
      .finally(() => {
        if (!signal.aborted) {
          this.hydrated = true;
          this.options.onHydrated?.();
          void this.drain();
          void this.catchUp();
        }
      });
  }
  dispose(): void {
    this.unsubscribeRuns?.();
    this.lifetime.abort();
    this.reader?.abort();
    clearTimeout(this.catchUpTimer);
    this.behind = false;
    clearTimeout(this.notification);
    for (const pending of this.waiting) {
      pending.controller?.abort();
      void pending.response?.body?.cancel();
    }
    this.hydrated = false;
    this.waiting.length = 0;
    this.opened.clear();
    this.runStarts.clear();
    this.codingProgressByCall.clear();
    this.activeTurnPlan = EMPTY_TURN_PLAN;
    this.steeredIds.clear();
    // A started client can be started again: it goes back to the copy it held.
    if (this.held !== undefined) this.transcript = this.held.transcript;
  }
  readonly stop = (): void => {
    this.reader?.abort();
  };
  /**
   * The connection is back after a gap. Whatever was announced meanwhile was
   * announced to nobody, so the history is read again, and a reply that was
   * streaming is asked for afresh: its old connection can be dead without
   * having said so.
   */
  readonly resync = (): void => {
    this.behind = true;
    this.catchUpTries = 0;
    this.link.abort(new Error('The connection was replaced.'));
    this.link = new AbortController();
    this.catchUpRequest?.abort();
    void this.catchUp();
  };
  /** Whether a history read now would undo or miss what this window is in the middle of. */
  private busy(): boolean {
    return this.reading || this.admitting > 0 || this.resuming || this.retrying;
  }
  /**
   * Read the missed history, once nothing is under way, and until it works.
   *
   * It waits out a streaming reply, because the page would replace the rows
   * the reply is being written into; the reply's own log misses nothing. A
   * page that something overtook on its way here is read again for the same
   * reason.
   */
  private async catchUp(): Promise<void> {
    const lifetime = this.lifetime.signal;
    if (!this.behind || this.catchingUp || !this.hydrated || lifetime.aborted) return;
    if (this.busy()) return;
    clearTimeout(this.catchUpTimer);
    this.catchingUp = true;
    this.behind = false;
    const request = new AbortController();
    this.catchUpRequest = request;
    const timeout = setTimeout(() => request.abort(), CATCH_UP_TIMEOUT_MS);
    const failure = this.error;
    let failed = false;
    try {
      await this.hydrate(undefined, request.signal);
      if (lifetime.aborted) return;
      this.catchUpTries = 0;
      // The two failures this repairs. A message that was not sent still is not.
      if (
        !this.behind &&
        this.error === failure &&
        (failure?.code === 'HISTORY_FAILED' || failure?.code === 'RUN_DISCONNECTED')
      ) {
        this.error = undefined;
        this.changed(true);
      }
    } catch {
      // A fresh resync aborted this read on purpose, so retry immediately instead of backing off.
      failed = !this.behind;
      this.behind = true;
    } finally {
      clearTimeout(timeout);
      this.catchUpRequest = undefined;
      this.catchingUp = false;
    }
    if (lifetime.aborted || !this.behind) return;
    if (failed)
      this.catchUpTimer = setTimeout(
        () => void this.catchUp(),
        reconnectDelayMs(this.catchUpTries++),
      );
    else void this.catchUp();
  }
  /** Take rows out of the transcript: some by id, or the whole conversation. */
  readonly removeMessages = (ids: ReadonlySet<string> | 'all'): void => {
    this.edit((transcript) => transcript.remove(ids));
    this.changed(true);
  };

  readonly applyAttachments = (payload: AttachmentOverlay): void => {
    this.edit((transcript) => transcript.attach(payload));
    this.changed(true);
  };
  /**
   * A stored row this window did not send: a message from Telegram or another
   * window, a teammate's, a routine's prompt, a notice.
   */
  readonly appendStored = (message: Message): void => {
    this.edit((transcript) => {
      if (!transcript.has(message.id)) transcript.append(message);
      else {
        const { attachments } = crewaidMetadataIn(message);
        if (attachments.length > 0) transcript.attach({ messageId: message.id, attachments });
      }
    });
    this.changed(true);
  };
  private request(url: string, init?: RequestInit): Promise<Response> {
    return (this.options.fetchFn ?? globalThis.fetch)(url, {
      ...init,
      headers: { ...this.options.endpoint.headers, ...init?.headers },
    });
  }
  /** A request that ends with the conversation: nobody is left to read the answer. */
  private fetch(url: string, init?: RequestInit): Promise<Response> {
    return this.request(url, {
      ...init,
      signal:
        init?.signal == null
          ? this.lifetime.signal
          : AbortSignal.any([init.signal, this.lifetime.signal]),
    });
  }
  /**
   * Reads one page of history: the newest, or the one before a cursor.
   *
   * `catchUp` marks a read behind a conversation already on screen. It keeps
   * the older pages the person scrolled to, and gives way to anything that
   * happened here while it was out.
   */
  private async hydrate(before?: string, catchUp?: AbortSignal): Promise<void> {
    const url = new URL(this.options.endpoint.url);
    url.searchParams.set('threadId', this.options.threadId);
    url.searchParams.set('limit', '150');
    url.searchParams.set('view', this.options.view ?? 'slim');
    if (before !== undefined) url.searchParams.set('before', before);
    const lifetime = this.lifetime.signal;
    const edits = this.edits;
    const response = await this.fetch(url.toString(), { signal: catchUp ?? lifetime });
    if (!response.ok) throw new AdmissionError('History could not load.');
    const hydration = ChatHydrationSchema.parse(await response.json());
    if (lifetime.aborted) return;
    if (catchUp !== undefined && (this.busy() || this.edits !== edits)) {
      this.behind = true;
      return;
    }
    const messages = hydration.messages.map((message) => MessageSchema.parse(message) as Message);
    const older = catchUp === undefined ? [] : this.rowsBefore(messages[0]);
    if (older.length === 0)
      this.cursor = hydration.page?.truncated === true ? hydration.page.cursor : undefined;
    // A request can sit on two pages; its receipt is the same on both.
    if (before === undefined && older.length === 0) this.receiptsByTrigger.clear();
    for (const receipt of hydration.receipts)
      this.receiptsByTrigger.set(receipt.triggerId, receipt);
    this.receipts = [...this.receiptsByTrigger.values()];
    if (before !== undefined) {
      this.edit((transcript) => transcript.prepend(messages));
      this.changed(true);
      return;
    }
    const active = hydration.activeRun?.runId;
    // A run this window lost sight of is over unless the server says otherwise.
    this.runStatuses = new Map(
      [...this.runStatuses].filter(([runId, status]) => status !== 'running' || runId === active),
    );
    if (active !== undefined && hydration.activeRun?.startedAt !== undefined)
      this.runStarts.set(active, hydration.activeRun.startedAt);
    const paused =
      (hydration.interrupts?.pending.length ?? 0) > 0 &&
      (active === undefined || hydration.interrupts?.runId === active);
    // The copy stands only for the run it was taken from, while that run is read again.
    if (active !== undefined && !paused && active === this.held?.run.runId)
      this.transcript = new ChatTranscript(() => this.changed());
    else this.held = undefined;
    // Replay supplies current-run content. Seeding its partial snapshot would append it twice.
    this.transcript.load([
      ...older,
      ...(active !== undefined && !paused
        ? messages.filter((message) => {
            const metadata: unknown = message.metadata;
            const run = object(object(object(metadata)?.['tanstack'])?.['run']);
            return run?.['id'] !== active && crewaidMetadataIn(message).runId !== active;
          })
        : messages),
    ]);
    this.park(
      paused
        ? (hydration.interrupts?.pending.map((interrupt) => InterruptSchema.parse(interrupt)) ?? [])
        : [],
      hydration.interrupts?.runId,
    );
    if (active !== undefined && !paused) this.enqueue(active);
    this.changed(true);
  }
  /** The rows on screen above `first`; none when it is not on screen, so nothing says where it goes. */
  private rowsBefore(first: Message | undefined): Message[] {
    if (first === undefined) return [];
    const rows = this.transcript.rows();
    return rows.slice(
      0,
      Math.max(
        0,
        rows.findIndex((row) => row.id === first.id),
      ),
    );
  }
  /** The questions this thread waits on, and the run that asked them. */
  private park(interrupts: readonly unknown[], runId?: string): void {
    this.interrupts = interrupts as readonly Interrupt[];
    this.pausedRunId = interrupts.length > 0 ? runId : undefined;
    // A question read again keeps the answer it was given while others are still open.
    const open = new Set(this.interrupts.map((interrupt) => interrupt.id));
    for (const id of Object.keys(this.answers)) if (!open.has(id)) delete this.answers[id];
  }
  readonly loadOlderMessages = async (): Promise<void> => {
    if (this.cursor !== undefined) await this.hydrate(this.cursor);
  };
  readonly sendMessage = async (text: string, data?: SendMessageOptions): Promise<string> => {
    await this.hydration;
    if (this.lifetime.signal.aborted) throw new AdmissionError('The conversation was closed.');
    const message: Message = {
      id: data?.messageId ?? crypto.randomUUID(),
      role: 'user',
      content: text,
    };
    // Uploads already exist before Send. Keep their display metadata locally
    // so a fresh voice note is a player immediately, without a history reload.
    const displayed: Message = data?.attachments?.length
      ? {
          ...message,
          metadata: {
            tanstack: { createdAt: Date.now() },
            crewaid: {
              author: 'USER',
              fromBotId: null,
              runId: null,
              sequence: 0,
              stopReason: null,
              taskId: null,
              routineId: null,
              chainId: null,
              hopCount: 0,
              startsTopic: false,
              attachments: data.attachments,
            },
          },
        }
      : message;
    this.edit((transcript) => {
      if (!transcript.has(displayed.id)) transcript.append(displayed);
    });
    this.changed(true);
    try {
      await this.admit(
        [message],
        data?.body ?? {},
        undefined,
        undefined,
        data?.quietConflict === true,
      );
      this.lastFailedSend = null;
    } catch (error) {
      this.edit((transcript) => transcript.remove(new Set([message.id])));
      const refusal = error instanceof RefusedAdmission ? error.failure.code : undefined;
      if (error instanceof RefusedAdmission && error.failure.code === 'TARGET_RUN_CHANGED') {
        this.lastFailedSend = null;
        this.changed(true);
        throw new TargetRunChangedError(error.failure.message, error.activeRunId);
      }
      this.lastFailedSend =
        refusal !== undefined && NON_RETRYABLE_ERRORS.has(refusal)
          ? null
          : data === undefined
            ? { text, data: { body: { attachmentIds: [] }, messageId: message.id } }
            : { text, data: { ...data, messageId: message.id } };
      this.changed(true);
      throw error;
    }
    // The id the server stores the message under, which is how a
    // caller recognises the run that answers it.
    return message.id;
  };
  /**
   * Retry the last failed operation: replay a rejected/offline send (with its
   * attachments), resubmit a failed approval answer, re-hydrate a disconnected
   * stream or failed history load, or ask the bot to retry a failed run.
   * Returns claimed attachment ids when a failed send succeeds on retry.
   */
  readonly retry = async (): Promise<readonly string[] | null> => {
    if (
      this.retrying ||
      this.admitting > 0 ||
      this.resuming ||
      this.lifetime.signal.aborted ||
      this.error === undefined
    ) {
      return null;
    }
    this.retrying = true;
    this.changed(true);
    try {
      if (this.lastFailedSend !== null) {
        const failed = this.lastFailedSend;
        this.lastFailedSend = null;
        const owner = failed.data?.retry;
        if (owner !== undefined) {
          this.error = undefined;
          owner();
          return null;
        }
        try {
          await this.sendMessage(failed.text, failed.data);
          return failed.data?.body.attachmentIds ?? [];
        } catch {
          return null;
        }
      }
      if (this.lastFailedResume !== null) {
        const failed = this.lastFailedResume;
        this.lastFailedResume = null;
        this.resuming = true;
        this.resumeError = false;
        this.changed(true);
        try {
          await this.admit([], {}, failed.resume, failed.parentRunId);
        } catch (error) {
          this.resumeError = true;
          const refusal = error instanceof RefusedAdmission ? error.failure.code : undefined;
          if (refusal === undefined || !NON_RETRYABLE_ERRORS.has(refusal)) {
            this.lastFailedResume = failed;
          }
        } finally {
          this.resuming = false;
          this.changed(true);
        }
        return null;
      }
      if (this.error.code === 'HISTORY_FAILED' || this.error.code === 'RUN_DISCONNECTED') {
        this.error = undefined;
        this.changed(true);
        try {
          await this.hydrate();
          this.behind = false;
          this.hydrated = true;
          this.options.onHydrated?.();
          void this.drain();
        } catch {
          if (!this.lifetime.signal.aborted) {
            this.error = { code: 'HISTORY_FAILED', message: t('chat.chatFailure.historyFailed') };
            this.changed(true);
          }
        }
        return null;
      }
      if (NON_RETRYABLE_ERRORS.has(this.error.code)) return null;
      const failed = this.failedRun;
      if (failed !== undefined && failed.error === this.error) {
        // The server carries on from the failed run with a hidden instruction,
        // so no message the person never wrote lands in the transcript.
        this.failedRun = undefined;
        try {
          await this.admit([], { continueRunId: failed.runId } satisfies ChatForwardedProps);
        } catch (error) {
          if (error instanceof RefusedAdmission && error.refusal === 'RUN_SUPERSEDED') {
            // A later run already answered: there is nothing left to carry on from.
            this.error = undefined;
          } else if (this.error !== undefined && !NON_RETRYABLE_ERRORS.has(this.error.code)) {
            // The request never landed, so the next press carries on from the same run.
            this.failedRun = { runId: failed.runId, error: this.error };
          }
        }
        return null;
      }
      // An error with no run behind it: ask in words. The failed run's finished
      // tool calls are saved in the thread, so asking the bot to carry on, not
      // to try again, keeps it from repeating what it already did.
      try {
        await this.sendMessage(t('chat.retryPrompt'));
      } catch {
        // sendMessage already surfaced the new error.
      }
      return null;
    } finally {
      this.retrying = false;
      this.changed(true);
      void this.catchUp();
    }
  };
  private async admit(
    messages: Message[],
    forwardedProps: unknown,
    resume?: ResumeEntry[],
    parentRunId?: string,
    quietConflict = false,
  ): Promise<void> {
    const runId = crypto.randomUUID();
    const controller = new AbortController();
    const lifetime = this.lifetime.signal;
    const sending = resume === undefined ? 'message' : 'answer';
    this.opened.add(runId); // Reserve before HTTP: the announcement may beat the response.
    this.admitting++;
    if (!quietConflict) this.error = undefined;
    this.changed(true);
    try {
      // Leaving the conversation does not call back what was sent from it, so
      // whoever sent it learns whether it arrived.
      const response = await this.request(this.options.endpoint.url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId: this.options.threadId,
          runId,
          messages,
          tools: [],
          state: {},
          context: [],
          forwardedProps,
          ...(resume === undefined ? {} : { resume, parentRunId }),
        }),
      });
      if (!response.ok) {
        // The body names the refusals a person can act on.
        const body = await response.text().catch(() => undefined);
        throw new RefusedAdmission(
          admissionFailure(response.status, body, sending),
          conflictActiveRunId(body),
          bodyCode(body),
        );
      }
      if (response.status === 202 || lifetime.aborted) {
        void response.body?.cancel();
        return;
      }
      // Approval-text steering (D-248): a plain user message sent while parked on
      // pending approvals resolves those interrupts server-side and immediately
      // streams the replacement run; an answer resolves them the same way.
      this.park([]);
      this.waiting.push({ runId, response, controller });
      void this.drain();
    } catch (error) {
      controller.abort();
      this.opened.delete(runId);
      const isQuietTargetChanged =
        quietConflict &&
        error instanceof RefusedAdmission &&
        error.failure.code === 'TARGET_RUN_CHANGED';
      if (!isQuietTargetChanged) {
        // Anything but a refusal is the request never arriving.
        this.error =
          error instanceof RefusedAdmission
            ? error.failure
            : admissionFailure(undefined, undefined, sending);
      }
      throw error;
    } finally {
      this.admitting--;
      this.changed(true);
      void this.catchUp();
    }
  }
  private resolve(interrupt: Interrupt, answer: unknown): void {
    const parsed = ToolApprovalAnswerSchema.safeParse(answer);
    if (!parsed.success || this.resuming) return;
    this.answers[interrupt.id] = { status: 'resolved', payload: parsed.data };
    const pending = this.interrupts;
    if (!pending.every((entry) => this.answers[entry.id] !== undefined)) return;
    this.resuming = true;
    this.resumeError = false;
    this.changed(true);
    const resume = pending.map((entry): ResumeEntry => ({
      interruptId: entry.id,
      ...this.answers[entry.id]!,
      metadata: entry.metadata ?? {},
    }));
    const parentRunId = this.pausedRunId;
    void this.admit([], {}, resume, parentRunId)
      .then(() => {
        this.lastFailedResume = null;
      })
      .catch((error) => {
        this.resumeError = true;
        const refusal = error instanceof RefusedAdmission ? error.failure.code : undefined;
        this.lastFailedResume =
          refusal !== undefined && NON_RETRYABLE_ERRORS.has(refusal)
            ? null
            : { resume, parentRunId };
        for (const key of Object.keys(this.answers)) delete this.answers[key];
      })
      .finally(() => {
        this.resuming = false;
        this.changed(true);
        void this.catchUp();
      });
  }
  private enqueue(runId: string): void {
    if (this.opened.has(runId)) return;
    this.opened.add(runId);
    this.waiting.push({ runId });
    void this.drain();
  }
  private receive(chunk: StreamChunk, runId: string): void {
    this.transcript.apply(chunk);
    if (chunk.type === EventType.RUN_STARTED) {
      this.park([]);
      const started = typeof chunk.timestamp === 'number' ? chunk.timestamp : Date.now();
      this.runStarts.set(runId, Math.min(this.runStarts.get(runId) ?? Infinity, started));
    } else if (chunk.type === EventType.RUN_FINISHED) {
      const parked = chunk.outcome?.type === 'interrupt';
      if (chunk.outcome?.type === 'interrupt') this.park(chunk.outcome.interrupts, runId);
      this.ended(runId, parked ? 'interrupted' : 'completed');
    } else if (chunk.type === EventType.RUN_ERROR) {
      // A stop leaves no banner: the reply's own note says it was stopped.
      const failure = runFailure(chunk);
      if (failure !== null) {
        this.error = failure;
        this.failedRun = { runId, error: failure };
      }
      this.ended(runId, failure === null ? 'aborted' : 'failed');
    } else if (chunk.type === EventType.CUSTOM) {
      const withdrawn = parseTextWithdrawn(chunk.name, chunk.value);
      if (withdrawn !== undefined) this.transcript.withdraw(withdrawn);
      const progress = parseCodingProgress(chunk.name, chunk.value);
      if (progress !== undefined) this.codingProgressByCall.set(progress.toolCallId, progress);
      const plan = parseTurnPlan(chunk.name, chunk.value);
      if (plan !== undefined) this.activeTurnPlan = plan;
      const steered = parseTurnSteered(chunk.name, chunk.value);
      if (steered !== undefined) for (const id of steered.messageIds) this.steeredIds.add(id);
      const triggerEvent = parseRunTriggerEvent(chunk.name, chunk.value);
      if (triggerEvent !== undefined) {
        this.readingTrigger = triggerEvent.triggerMessageId;
        if (triggerEvent.initiativeId !== undefined) {
          this.readingInitiativeId = triggerEvent.initiativeId;
        }
      }
    }
    this.readingEvents++;
    if (this.held !== undefined && this.readingEvents >= this.held.run.events)
      this.held = undefined;
    this.changed();
  }
  /** A run's events to its end: from the send that started it, or joined from its log. */
  private async *read(run: QueuedRun, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    let admitted = run.response;
    let offset = '-1';
    const stream = fetchServerSentEvents(this.options.endpoint.url, {
      reconnect: { budgetMs: RECONNECT_BUDGET_MS },
      fetchClient: async (input, init) => {
        if (admitted !== undefined) {
          const response = admitted;
          admitted = undefined;
          return severable(response, this.link.signal);
        }
        offset = new Headers(init?.headers).get('Last-Event-ID') ?? offset;
        const url = new URL(input instanceof Request ? input.url : input);
        url.searchParams.set('offset', offset);
        // Taken before the request: one still out when the connection is replaced is cut too.
        const link = this.link.signal;
        const response = await this.fetch(url.toString(), {
          signal: AbortSignal.any([signal, link]),
        });
        return severable(response, link);
      },
    });
    let ended = false;
    let failingSince: number | undefined;
    for (let delayMs = 250; !signal.aborted; delayMs = Math.min(delayMs * 2, 5000)) {
      try {
        for await (const chunk of stream.joinRun(run.runId, signal)) {
          failingSince = undefined;
          delayMs = 250;
          if (chunk.type === EventType.RUN_FINISHED || chunk.type === EventType.RUN_ERROR)
            ended = true;
          yield chunk;
        }
      } catch (error) {
        const refused = error instanceof StreamHttpError && !TEMPORARY_STATUSES.has(error.status);
        if (!ended && (refused || error instanceof StreamReconnectLimitError)) throw error;
      }
      if (ended || signal.aborted) return;
      // TanStack reconnects a stream that has delivered something. A run that
      // has not yet, or whose connection closed with nothing new, is ours.
      failingSince ??= Date.now();
      if (Date.now() - failingSince > RECONNECT_BUDGET_MS) throw new Error('The run was lost.');
      const wait = delayMs;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
  private async drain(): Promise<void> {
    if (this.reading || !this.hydrated || this.lifetime.signal.aborted) return;
    const lifetime = this.lifetime.signal;
    this.reading = true;
    this.changed(true);
    try {
      while (this.waiting.length > 0 && !lifetime.aborted) {
        const next = this.waiting.shift()!;
        if (next.runId !== this.held?.run.runId) this.held = undefined;
        this.readingRunId = next.runId;
        this.readingEvents = 0;
        this.readingTrigger = undefined;
        this.readingInitiativeId = undefined;
        this.readingFrom = new Set(this.transcript.rows().map((message) => message.id));
        const reader = next.controller ?? new AbortController();
        this.reader = reader;
        this.transcript.beginRun();
        let lost = false;
        try {
          for await (const chunk of this.read(next, reader.signal)) this.receive(chunk, next.runId);
        } catch (error) {
          if (!reader.signal.aborted && !lifetime.aborted) {
            lost = true;
            // A server that was only away is asked again until it answers. One
            // that refused this run would refuse it the same way each time.
            this.behind ||= !(
              error instanceof StreamHttpError && !TEMPORARY_STATUSES.has(error.status)
            );
            // Let Retry read this run again, and keep half-streamed step text
            // folded as running instead of promoting it to a reply bubble.
            this.opened.delete(next.runId);
            if (!this.runStatuses.has(next.runId)) this.ended(next.runId, 'running');
            this.error = {
              code: 'RUN_DISCONNECTED',
              message: t('chat.chatFailure.runDisconnected'),
            };
          }
        } finally {
          const cutShort = lost || reader.signal.aborted;
          // A read the person stopped ends the run's text where it stood.
          if (reader.signal.aborted && !lifetime.aborted && !this.runStatuses.has(next.runId))
            this.ended(next.runId, 'aborted');
          reader.abort();
          this.reader = undefined;
          this.recordStreamedTriggers();
          if (this.held !== undefined && !lifetime.aborted) {
            // Cut short before it caught up, the replay has less of the run than the copy.
            if (cutShort) this.transcript = this.held.transcript;
            this.held = undefined;
          }
          this.readingRunId = undefined;
          this.readingTrigger = undefined;
          this.readingInitiativeId = undefined;
          this.activeTurnPlan = EMPTY_TURN_PLAN;
          this.steeredIds.clear();
          this.changed(true);
        }
      }
    } finally {
      this.reading = false;
      this.changed(true);
      if (this.waiting.length > 0 && !this.lifetime.signal.aborted) void this.drain();
      void this.catchUp();
    }
  }
}
export function crewaidChat(options: CrewaidChatOptions): CrewaidChat {
  return new CrewaidChat(options);
}
export function createRunAnnouncements(): RunAnnouncements & { announce: (runId: string) => void } {
  const listeners = new Set<(runId: string) => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    announce(runId) {
      for (const listener of listeners) listener(runId);
    },
  };
}
