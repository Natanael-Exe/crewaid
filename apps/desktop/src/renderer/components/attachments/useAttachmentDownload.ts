import { useEffect, useRef, useState } from 'react';
import {
  downloadAttachment,
  failureOf,
  isAbortError,
  isRetryable,
  useApiClient,
  type ApiFailure,
} from '../../api';
import type { MessageAttachment } from './AttachmentCard';
import { saveBlobAs } from './saveBlob';

/** One authenticated download at a time, dropped when its card goes away. */
export function useAttachmentDownload(attachment: MessageAttachment): {
  busy: boolean;
  failure: ApiFailure | null;
  /** The failure is final, so there is nothing to retry. */
  permanent: boolean;
  download: () => Promise<void>;
} {
  const client = useApiClient();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  // A transcript re-renders under the operator — a reconnect resync, a page of
  // older history, switching bots. Without this the fetch keeps buffering a
  // whole file into the heap for a card nobody can see, then saves it.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inFlight.current?.abort();
    };
  }, []);

  async function download(): Promise<void> {
    // The button stays focusable while busy, so it can still be activated;
    // the in-flight ref is what makes that safe even before React re-renders.
    if (inFlight.current !== null) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setFailure(null);
    try {
      const blob = await downloadAttachment(client, attachment.id, controller.signal);
      // Abort is cooperative. A cached/small response can settle just before
      // cleanup calls abort, so gate the side effect as well as state writes.
      if (!mounted.current) return;
      saveBlobAs(blob, attachment.filename);
    } catch (caught: unknown) {
      // An abort is this card unmounting, not something to report — and a
      // component that is gone must not be told about it either way.
      if (!mounted.current || isAbortError(caught)) return;
      setFailure(failureOf(caught));
    } finally {
      if (mounted.current) setBusy(false);
      if (inFlight.current === controller) inFlight.current = null;
    }
  }

  return {
    busy,
    failure,
    permanent: failure !== null && !isRetryable(failure.code),
    download,
  };
}
