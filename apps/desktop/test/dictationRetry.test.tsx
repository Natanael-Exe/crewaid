// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@heroui/react';
import { ApiRequestError } from '../src/renderer/api';
import {
  useVoiceCapture,
  type ComposerVoice,
  type VoiceCapture,
} from '../src/renderer/components/composer/useVoiceCapture';
import { VoiceError } from '../src/renderer/components/composer/VoiceControls';
import type { MediaRecorderLike, RecorderDeps } from '../src/renderer/voice/recorder';

function fakeRecorderDeps(payload = 'spoken-audio'): RecorderDeps {
  let handlers: Parameters<MediaRecorderLike['listen']>[0] | null = null;
  const recorder: MediaRecorderLike = {
    mimeType: 'audio/webm;codecs=opus',
    start: () => undefined,
    stop: () => {
      queueMicrotask(() => {
        handlers?.data(new Blob([payload], { type: 'audio/webm' }));
        handlers?.stop();
      });
    },
    listen: (next) => {
      handlers = next;
    },
  };
  return {
    getUserMedia: async () => ({ getTracks: () => [{ stop: () => undefined }] }),
    createRecorder: () => recorder,
    isTypeSupported: (type) => type === 'audio/webm;codecs=opus',
    now: () => 1_000,
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => undefined,
  };
}

describe('dictation retry', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root !== null) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mount(voice: ComposerVoice, onDictated: (text: string) => void) {
    let latest!: VoiceCapture;
    function Harness() {
      const capture = useVoiceCapture(voice, onDictated);
      latest = capture;
      return (
        <I18nProvider locale="en-US">
          <VoiceError capture={capture} />
        </I18nProvider>
      );
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<Harness />);
    });
    return {
      get capture() {
        return latest;
      },
      get container() {
        return container!;
      },
    };
  }

  it('retains the failed dictation clip and resends the exact audio blob on retry', async () => {
    const receivedBlobs: Blob[] = [];
    const transcribe = vi
      .fn<(clip: Blob, signal?: AbortSignal) => Promise<string>>()
      .mockImplementationOnce(async (clip) => {
        receivedBlobs.push(clip);
        throw new Error('network down');
      })
      .mockImplementationOnce(async (clip) => {
        receivedBlobs.push(clip);
        return 'ship the pricing update tomorrow';
      });
    const onDictated = vi.fn();
    const voice: ComposerVoice = {
      configured: true,
      transcribe,
      sendVoiceNote: vi.fn().mockResolvedValue(undefined),
      recorderDeps: fakeRecorderDeps('my-important-dictation'),
    };

    const mounted = mount(voice, onDictated);

    await act(async () => {
      mounted.capture.start('dictation');
    });
    expect(mounted.capture.stage).toBe('recording');

    await act(async () => {
      mounted.capture.finish();
    });

    expect(mounted.capture.stage).toBe('idle');
    expect(mounted.capture.error).toBe('The recording couldn’t be sent. Try again.');
    expect(mounted.capture.canRetry).toBe(true);
    expect(onDictated).not.toHaveBeenCalled();

    const retryButton = mounted.container.querySelector('[data-voice-retry="true"]');
    expect(retryButton).not.toBeNull();
    expect(retryButton?.textContent).toContain('Try again');

    await act(async () => {
      mounted.capture.retry();
    });

    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(receivedBlobs[1]).toBe(receivedBlobs[0]);
    expect(onDictated).toHaveBeenCalledWith('ship the pricing update tomorrow');
    expect(mounted.capture.error).toBeNull();
    expect(mounted.capture.canRetry).toBe(false);
    expect(mounted.container.querySelector('[data-voice-retry="true"]')).toBeNull();
  });

  it('drops the retained dictation clip when the error is dismissed', async () => {
    const transcribe = vi
      .fn<(clip: Blob, signal?: AbortSignal) => Promise<string>>()
      .mockRejectedValue(new Error('offline'));
    const mounted = mount(
      {
        configured: true,
        transcribe,
        sendVoiceNote: vi.fn().mockResolvedValue(undefined),
        recorderDeps: fakeRecorderDeps(),
      },
      vi.fn(),
    );

    await act(async () => {
      mounted.capture.start('dictation');
    });
    await act(async () => {
      mounted.capture.finish();
    });
    expect(mounted.capture.canRetry).toBe(true);

    act(() => {
      mounted.capture.dismissError();
    });
    expect(mounted.capture.error).toBeNull();
    expect(mounted.capture.canRetry).toBe(false);

    await act(async () => {
      mounted.capture.retry();
    });
    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it('does not offer retry when the server reports nothing was heard', async () => {
    const transcribe = vi
      .fn<(clip: Blob, signal?: AbortSignal) => Promise<string>>()
      .mockRejectedValue(new ApiRequestError({ code: 'INVALID_REQUEST', message: 'empty' }));
    const mounted = mount(
      {
        configured: true,
        transcribe,
        sendVoiceNote: vi.fn().mockResolvedValue(undefined),
        recorderDeps: fakeRecorderDeps(),
      },
      vi.fn(),
    );

    await act(async () => {
      mounted.capture.start('dictation');
    });
    await act(async () => {
      mounted.capture.finish();
    });

    expect(mounted.capture.error).toBe('Nothing was heard in that recording.');
    expect(mounted.capture.canRetry).toBe(false);
    expect(mounted.container.querySelector('[data-voice-retry="true"]')).toBeNull();
  });
});
