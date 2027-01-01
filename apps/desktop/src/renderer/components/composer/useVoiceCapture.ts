import { useCallback, useEffect, useRef, useState } from 'react';
import { failureOf } from '../../api';
import {
  RecorderError,
  VoiceRecorder,
  browserRecorderDeps,
  type RecorderDeps,
} from '../../voice/recorder';
import { resolveMicrophone } from '../../voice/microphonePreference';
import { t } from '../../i18n/i18n';

/**
 * What the composer needs to listen. The shell provides it, bound to
 * this bot and the API client; the composer only records.
 */
export type ComposerVoice = {
  /** Whether this account has a key to listen and speak with. */
  readonly configured: boolean;
  /** Dictation: the clip's words, to land in the draft. */
  readonly transcribe: (clip: Blob, signal?: AbortSignal) => Promise<string>;
  /** A voice message: upload it, then post its transcript with it. */
  readonly sendVoiceNote: (clip: Blob, durationMs: number) => Promise<void>;
  /** Tests record against fakes; the app uses the browser's recorder. */
  readonly recorderDeps?: RecorderDeps;
};

export type CapturePurpose = 'dictation' | 'message';

export type VoiceCapture = {
  /** What is being recorded, or null. */
  readonly purpose: CapturePurpose | null;
  /** Recording, or sending the finished clip up. */
  readonly stage: 'idle' | 'recording' | 'working';
  readonly elapsedMs: number;
  readonly error: string | null;
  /** True when a failed dictation recording is retained and can be resent. */
  readonly canRetry: boolean;
  readonly start: (purpose: CapturePurpose) => void;
  /** Stop and use the clip. */
  readonly finish: () => void;
  /** Stop and drop the clip. */
  readonly cancel: () => void;
  /** Resend a failed dictation recording to the server without re-recording. */
  readonly retry: () => void;
  readonly dismissError: () => void;
};

/** Dictation fills a draft; a voice message is a turn of speech. */
export const DICTATION_MAX_MS = 2 * 60 * 1000;
export const VOICE_MESSAGE_MAX_MS = 5 * 60 * 1000;

export function useVoiceCapture(
  voice: ComposerVoice | undefined,
  onDictated: (text: string) => void,
): VoiceCapture {
  const [purpose, setPurpose] = useState<CapturePurpose | null>(null);
  const [stage, setStage] = useState<VoiceCapture['stage']>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const recorder = useRef<VoiceRecorder | null>(null);
  const purposeRef = useRef<CapturePurpose | null>(null);
  const busyRef = useRef(false);
  const attemptRef = useRef(0);
  const inFlightRef = useRef<AbortController | null>(null);
  const failedDictationRef = useRef<Blob | null>(null);
  // The latest callbacks, so a recording that outlives a render uses them.
  const latest = useRef({ voice, onDictated });
  latest.current = { voice, onDictated };

  const clearFailedDictation = useCallback(() => {
    failedDictationRef.current = null;
    setCanRetry(false);
  }, []);

  const reset = useCallback(() => {
    recorder.current = null;
    purposeRef.current = null;
    busyRef.current = false;
    setPurpose(null);
    setStage('idle');
    setElapsedMs(0);
  }, []);

  const transcribeDictation = useCallback(
    async (blob: Blob, attemptId: number) => {
      const current = latest.current.voice;
      if (current === undefined) {
        if (attemptRef.current === attemptId) reset();
        return;
      }
      const controller = new AbortController();
      inFlightRef.current = controller;
      try {
        const text = await current.transcribe(blob, controller.signal);
        if (attemptRef.current !== attemptId || controller.signal.aborted) return;
        clearFailedDictation();
        if (text !== '') latest.current.onDictated(text);
      } catch (failure) {
        if (attemptRef.current !== attemptId || controller.signal.aborted) return;
        if (isRetryableDictationFailure(failure)) {
          failedDictationRef.current = blob;
          setCanRetry(true);
        } else {
          clearFailedDictation();
        }
        setError(voiceErrorCopy(failure));
      } finally {
        if (inFlightRef.current === controller) inFlightRef.current = null;
        if (attemptRef.current === attemptId) reset();
      }
    },
    [clearFailedDictation, reset],
  );

  const finish = useCallback(() => {
    const active = recorder.current;
    const what = purposeRef.current;
    if (active === null || what === null) return;
    // Consume Finish once, including while the recorder delivers its last chunk.
    purposeRef.current = null;
    const attemptId = ++attemptRef.current;
    setStage('working');
    void (async () => {
      const clip = await active.stop();
      if (recorder.current !== active || attemptRef.current !== attemptId) return;
      recorder.current = null;
      if (clip === null) {
        reset();
        return;
      }
      if (what === 'dictation') {
        await transcribeDictation(clip.blob, attemptId);
        return;
      }
      try {
        const current = latest.current.voice;
        if (current === undefined) return;
        await current.sendVoiceNote(clip.blob, clip.durationMs);
      } catch (failure) {
        if (attemptRef.current === attemptId) setError(voiceErrorCopy(failure));
      } finally {
        if (attemptRef.current === attemptId) reset();
      }
    })();
  }, [reset, transcribeDictation]);

  const start = useCallback(
    (next: CapturePurpose) => {
      const current = latest.current.voice;
      if (current === undefined || !current.configured || busyRef.current) return;
      clearFailedDictation();
      setError(null);
      busyRef.current = true;
      const created = new VoiceRecorder(current.recorderDeps ?? browserRecorderDeps(), {
        maxDurationMs: next === 'dictation' ? DICTATION_MAX_MS : VOICE_MESSAGE_MAX_MS,
        // At the cap the clip is used, not lost: a long message still sends.
        onLimit: () => {
          if (recorder.current === created) finish();
        },
        microphone: () => resolveMicrophone(),
      });
      recorder.current = created;
      purposeRef.current = next;
      setPurpose(next);
      setStage('recording');
      created.start().catch((failure: unknown) => {
        if (recorder.current !== created) return;
        setError(voiceErrorCopy(failure));
        reset();
      });
    },
    [clearFailedDictation, finish, reset],
  );

  const retry = useCallback(() => {
    const blob = failedDictationRef.current;
    const current = latest.current.voice;
    if (blob === null || current === undefined || !current.configured || busyRef.current) return;
    const attemptId = ++attemptRef.current;
    busyRef.current = true;
    setError(null);
    setPurpose('dictation');
    setStage('working');
    void transcribeDictation(blob, attemptId);
  }, [transcribeDictation]);

  const cancel = useCallback(() => {
    attemptRef.current += 1;
    inFlightRef.current?.abort();
    inFlightRef.current = null;
    recorder.current?.cancel();
    reset();
  }, [reset]);

  const dismissError = useCallback(() => {
    setError(null);
    clearFailedDictation();
  }, [clearFailedDictation]);

  // The timer reads the recorder rather than counting ticks, so a throttled
  // background window still shows the right length when it comes back.
  useEffect(() => {
    if (stage !== 'recording') return;
    const timer = window.setInterval(() => {
      setElapsedMs(recorder.current?.elapsedMs() ?? 0);
    }, 250);
    return () => window.clearInterval(timer);
  }, [stage]);

  // Leaving the composer (a bot switch remounts it) lets go of the microphone.
  useEffect(
    () => () => {
      attemptRef.current += 1;
      inFlightRef.current?.abort();
      inFlightRef.current = null;
      recorder.current?.cancel();
      recorder.current = null;
      purposeRef.current = null;
      busyRef.current = false;
      failedDictationRef.current = null;
    },
    [],
  );

  return {
    purpose,
    stage,
    elapsedMs,
    error,
    canRetry,
    start,
    finish,
    cancel,
    retry,
    dismissError,
  };
}

/** Whether keeping the recorded dictation clip for an in-place retry can succeed. */
export function isRetryableDictationFailure(failure: unknown): boolean {
  if (failure instanceof RecorderError) return false;
  const { code } = failureOf(failure);
  return code !== 'INVALID_REQUEST' && code !== 'TOO_LARGE';
}

/** One sentence the person can act on; never a server's own text. */
export function voiceErrorCopy(failure: unknown): string {
  if (failure instanceof RecorderError) {
    switch (failure.code) {
      case 'PERMISSION_DENIED':
        return t('composer.voice.denied');
      case 'NO_MICROPHONE':
        return t('composer.voice.noMic');
      default:
        return t('composer.voice.startFailed');
    }
  }
  const { code, message } = failureOf(failure);
  if (code === 'CONFLICT') return t('composer.voice.needsKey');
  if (code === 'PLAN_REQUIRED') return message;
  if (code === 'INVALID_REQUEST') return t('composer.voice.nothingHeard');
  if (code === 'TOO_LARGE') return t('composer.voice.tooLong');
  return t('composer.voice.sendFailed');
}
