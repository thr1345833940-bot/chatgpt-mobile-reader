/*
 * Local Blob and MSE fallback adapted from ChatGPT Audio Controls & Read Aloud.
 * Copyright (c) 2026 Infoxica. MIT. See licenses/infoxica-MIT.txt.
 */
import type { NativeAudioCapture } from './capture.ts';

function ready(audio: HTMLAudioElement, signal: AbortSignal, start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const args = { once: true, signal: controller.signal };
    function finish(error?: Error) {
      controller.abort();
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    }
    const aborted = () => finish(new DOMException('Session changed', 'AbortError'));
    const timeout = () => finish(new Error('Metadata unavailable'));
    const timer = window.setTimeout(timeout, 12_000);
    audio.addEventListener('loadedmetadata', () => finish(), args);
    audio.addEventListener('error', timeout, args);
    if (signal.aborted) { aborted(); return; }
    signal.addEventListener('abort', aborted, { once: true });
    try { start(); } catch { timeout(); }
  });
}

export async function loadRetained(audio: HTMLAudioElement, blob: Blob, signal: AbortSignal,
  capture: NativeAudioCapture, setUrl: (url: string) => void): Promise<void> {
  try {
    await ready(audio, signal, () => setUrl(capture.localSource(blob)));
    return;
  } catch (error) {
    signal.throwIfAborted();
    if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(blob.type)) throw error;
  }
  const bytes = await blob.arrayBuffer();
  signal.throwIfAborted();
  const source = new MediaSource();
  const listeners = new AbortController();
  const options = { once: true, signal: listeners.signal };
  try {
    await ready(audio, signal, () => {
      const failed = () => audio.dispatchEvent(new Event('error'));
      source.addEventListener('sourceopen', () => {
        try {
          const buffer = source.addSourceBuffer(blob.type);
          buffer.addEventListener('error', failed, options);
          buffer.addEventListener('updateend', () => {
            try {
              if (!buffer.buffered.length) throw new Error('Empty audio');
              source.duration = buffer.buffered.end(buffer.buffered.length - 1);
              source.endOfStream();
            } catch { failed(); }
          }, options);
          buffer.appendBuffer(bytes);
        } catch { failed(); }
      }, options);
      setUrl(capture.localSource(source));
    });
  } finally { listeners.abort(); }
}

export function downloadExtension(type: string): string {
  switch (type.split(';')[0].toLowerCase()) {
    case 'audio/aac': case 'audio/aacp': case 'audio/x-aac': return 'aac';
    case 'audio/mpeg': case 'audio/mp3': return 'mp3';
    case 'audio/mp4': case 'audio/x-m4a': return 'm4a';
    case 'audio/wav': case 'audio/x-wav': case 'audio/wave': return 'wav';
    case 'audio/ogg': case 'application/ogg': return 'ogg';
    case 'audio/opus': return 'opus';
    case 'audio/webm': return 'webm';
    case 'audio/flac': return 'flac';
    default: return 'audio';
  }
}
