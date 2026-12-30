import { useEffect, useState } from 'react';
import { downloadAttachment, useApiClient } from '../../api';

/**
 * Fetches an image attachment's blob URL on mount and revokes it on unmount so
 * the image can render full-bleed without a heavy card wrapper around it.
 */
export function useAttachmentImageUrl(attachmentId: string, enabled: boolean): string | null {
  const client = useApiClient();
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setUrl(null);
      return undefined;
    }
    const mounted = { current: true };
    const controller = new AbortController();
    void (async () => {
      try {
        const blob = await downloadAttachment(client, attachmentId, controller.signal);
        if (mounted.current) setUrl(URL.createObjectURL(blob));
      } catch {
        // Fallback file pill remains interactive when inline image fetch fails.
      }
    })();
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [client, attachmentId, enabled]);

  // The blob URL must not outlive the element that shows it.
  useEffect(() => {
    return () => {
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [url]);

  return url;
}
