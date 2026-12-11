/*
 * Speech retention adapted from ChatGPT Audio Controls & Read Aloud.
 * Copyright (c) 2026 Infoxica. MIT. See licenses/infoxica-MIT.txt.
 */
import { parseBranch, parseMessagePage, type HistoryUpdate } from '../chatgpt/index.ts';

export const AUDIO_LIMIT = 32 * 1024 * 1024;
const HISTORY_LIMIT = 20 * 1024 * 1024;
const IDLE_LIMIT = 60_000;
const PREFIX_LENGTH = 2048;

export interface Ticket {
  serial: number;
  conversation: string;
  id: string;
  nativeId?: string;
  nativeIds?: string[];
}

export type Completion = 'pending' | 'complete' | 'unavailable' | 'truncated';
export interface Retained {
  ticket: Ticket;
  blob?: Blob;
  completion: Completion;
  activity: number;
  hold: boolean;
}

interface Transfer extends Retained {
  request: AbortController;
  copy: AbortController;
  host?: AbortSignal;
  idle?: number;
  prefix: Uint8Array;
  claimed: boolean;
  cancelled?: boolean;
  detach: () => void;
}

interface ObjectSource {
  candidates: Transfer[];
  transfer?: Transfer;
  blob?: Blob;
  prefix?: Uint8Array;
  streaming?: boolean;
  ended?: boolean;
  verifiedFile?: boolean;
  endError?: EndOfStreamError;
}

export interface NativeMedia {
  audio: HTMLAudioElement;
  url: string;
  object?: ObjectSource;
  capture: Retained;
  direct: boolean;
}

interface Hooks {
  ticket(messageId?: string): Ticket | undefined;
  isCurrent(ticket: Ticket): boolean;
  attach(media: NativeMedia): boolean;
  rejected(ticket: Ticket, media: HTMLAudioElement, error: unknown): void;
  history(id: string, update: HistoryUpdate): void;
  historyToken?(id: string): string | undefined;
}

function parseUrl(input: RequestInfo | URL): URL | undefined {
  try {
    return new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
  } catch { return undefined; }
}

function speechUrl(url?: URL): boolean {
  return Boolean(url?.origin === location.origin
    && /^\/backend-api\/(?:anonym\/)?(?:synthesize|speech\/generation)\/?$/.test(url.pathname));
}

function messageId(url: URL): string | undefined {
  return url.searchParams.get('message_id') ?? url.searchParams.get('messageId') ?? undefined;
}

function declaredLength(response: Response): number {
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  return length && (!encoding || encoding === 'identity') ? Number(length) : 0;
}

class IncompleteBody extends Error {}

export async function readBody(response: Response, limit: number, signal: AbortSignal,
  chunk?: (part: Uint8Array<ArrayBuffer>) => void): Promise<Blob> {
  const expected = declaredLength(response);
  if (!response.body || expected > limit) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Body exceeds retention limit');
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let size = 0;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  try {
    while (true) {
      signal.throwIfAborted();
      let result: ReadableStreamReadResult<Uint8Array<ArrayBuffer>>;
      try { result = await reader.read(); }
      catch { throw new IncompleteBody('Speech transport ended before EOF'); }
      signal.throwIfAborted();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > limit) { cancel(); throw new Error('Body exceeds retention limit'); }
      if (result.value.byteLength) chunk?.(result.value);
      parts.push(result.value);
    }
    if (!size || (expected && size !== expected)) throw new IncompleteBody('Speech body is incomplete');
    return new Blob(parts, { type: response.headers.get('content-type') || 'application/octet-stream' });
  } finally {
    if (signal.aborted) cancel();
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function appendPrefix(prefix: Uint8Array, data: Uint8Array): Uint8Array {
  const length = Math.min(data.length, PREFIX_LENGTH - prefix.length);
  if (!length) return prefix;
  const result = new Uint8Array(prefix.length + length);
  result.set(prefix);
  result.set(data.subarray(0, length), prefix.length);
  return result;
}

function matchesPrefix(prefix: Uint8Array, transfer: Transfer): boolean {
  return prefix.length >= 256 && transfer.prefix.length >= prefix.length
    && prefix.every((byte, index) => transfer.prefix[index] === byte);
}

function audioType(value: string): boolean {
  return /^(audio\/|application\/(?:ogg|octet-stream))/i.test(value);
}

/** Watches only site-initiated speech requests. The site keeps its original Response. */
export class NativeAudioCapture {
  private transfers = new Set<Transfer>();
  private objects = new Map<string, ObjectSource>();
  private mediaSources = new WeakMap<MediaSource, ObjectSource>();
  private buffers = new WeakMap<SourceBuffer, ObjectSource>();
  private blobTransfers = new WeakMap<Blob, Transfer>();
  private retainedObjects = new WeakSet<object>();
  private resolving = new WeakMap<HTMLAudioElement, Promise<void>>();
  private historyJobs = new Map<string, AbortController>();
  private historyRequests = new Map<string, number>();
  private historySerial = 0;
  private nativePlay = HTMLMediaElement.prototype.play;
  private hooks: Hooks;

  constructor(hooks: Hooks) { this.hooks = hooks; }

  install(): void {
    const capture = this;
    const nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = parseUrl(input);
      if (!url) return nativeFetch.call(this, input, init);
      if (speechUrl(url)) {
        const ticket = capture.hooks.ticket(messageId(url));
        if (!ticket) return nativeFetch.call(this, input, init);
        const conversation = url.searchParams.get('conversation_id');
        if (conversation && conversation !== ticket.conversation) return nativeFetch.call(this, input, init);
        if (!capture.hooks.isCurrent(ticket)) {
          return Promise.reject(new DOMException('Read Aloud was replaced', 'AbortError'));
        }
        return capture.fetchSpeech(input, init, ticket, (value, options) => nativeFetch.call(this, value, options));
      }
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const history = url.origin === location.origin && method.toUpperCase() === 'GET';
      const graph = history && url.pathname.match(/^\/backend-api\/conversation\/([\w-]+)\/?$/)?.[1];
      const paged = history && !url.searchParams.has('after')
        && url.pathname.match(/^\/backend-api\/conversations\/([\w-]+)\/messages\/?$/)?.[1];
      const response = nativeFetch.call(this, input, init);
      const historyId = graph || paged;
      if (historyId) {
        const before = graph ? undefined : url.searchParams.get('before');
        const token = capture.hooks.historyToken?.(historyId);
        if (token !== undefined) {
          const key = JSON.stringify([token, historyId, graph ? 'graph' : 'page', before]);
          const serial = ++capture.historySerial;
          capture.historyJobs.get(key)?.abort();
          capture.historyRequests.delete(key);
          capture.historyRequests.set(key, serial);
          while (capture.historyRequests.size > 64) capture.historyRequests.delete(capture.historyRequests.keys().next().value!);
          const current = () => capture.hooks.historyToken?.(historyId) === token && capture.historyRequests.get(key) === serial;
          void response.then(value => capture.readHistory(historyId, value, before, key, current)).catch(() => {});
        }
      }
      return response;
    };

    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = function (object) {
      const url = create.call(this, object);
      if (!capture.retainedObjects.has(object)) capture.registerObject(object, url);
      return url;
    };
    URL.revokeObjectURL = function (url) {
      // The active media retains its own record after ChatGPT revokes a URL.
      capture.objects.delete(url);
      return revoke.call(this, url);
    };
    this.installMse();

    HTMLMediaElement.prototype.play = function () {
      let media: NativeMedia | undefined;
      if (this instanceof HTMLAudioElement) {
        try { media = capture.resolve(this); } catch { /* The native action remains usable. */ }
      }
      if (media && (!capture.hooks.isCurrent(media.capture.ticket) || !capture.hooks.attach(media))) return Promise.resolve();
      if (!media && this instanceof HTMLAudioElement) {
        const source = capture.objects.get(this.src || this.currentSrc);
        if (source && source.candidates.length > 1) return capture.resolveWhileMuted(this, source);
      }
      const result = capture.nativePlay.call(this);
      if (media) void result.catch(error => capture.hooks.rejected(media!.capture.ticket, media!.audio, error));
      return result;
    };
    document.addEventListener('play', event => {
      const audio = event.target;
      if (!(audio instanceof HTMLAudioElement) || this.resolving.has(audio)) return;
      const media = this.resolve(audio);
      if (media && (!this.hooks.isCurrent(media.capture.ticket) || !this.hooks.attach(media))) audio.pause();
    }, true);
  }

  activity(ticket: Ticket): number {
    return Math.max(0, ...[...this.transfers].filter(transfer => transfer.ticket === ticket).map(transfer => transfer.activity));
  }

  nativeResume(audio: HTMLAudioElement): Promise<void> { return this.nativePlay.call(audio); }

  localSource(object: Blob | MediaSource): string {
    this.retainedObjects.add(object);
    return URL.createObjectURL(object);
  }

  stop(ticket: Ticket): void {
    for (const transfer of this.transfers) {
      if (transfer.ticket !== ticket) continue;
      clearTimeout(transfer.idle);
      transfer.detach();
      transfer.cancelled = true;
      transfer.copy.abort();
      transfer.request.abort();
      transfer.blob = undefined;
      // Keep the small association until newer requests displace it.
      if (transfer.completion === 'pending') transfer.completion = 'unavailable';
    }
    for (const object of this.objects.values()) {
      const owner = object.transfer
        ?? (object.candidates.length === 1 ? object.candidates[0] : undefined);
      if (owner?.ticket === ticket) object.blob = undefined;
    }
  }

  private async fetchSpeech(input: RequestInfo | URL, options: RequestInit | undefined,
    ticket: Ticket, fetch: typeof window.fetch): Promise<Response> {
    const host = options?.signal !== undefined ? options.signal ?? undefined
      : input instanceof Request ? input.signal : undefined;
    if (host?.aborted) return fetch(input, options);
    const request = new AbortController();
    const copy = new AbortController();
    const transfer: Transfer = {
      ticket, request, copy, host, hold: false, completion: 'pending',
      activity: performance.now(), prefix: new Uint8Array(), claimed: false, detach: () => {},
    };
    const abort = () => {
      if (!transfer.hold || transfer.completion !== 'pending') request.abort(host?.reason);
    };
    host?.addEventListener('abort', abort, { once: true });
    transfer.detach = () => host?.removeEventListener('abort', abort);
    this.transfers.add(transfer);
    while (this.transfers.size > 8) {
      const old = this.transfers.values().next().value!;
      this.stop(old.ticket);
      this.transfers.delete(old);
    }
    this.progress(transfer);
    let response: Response;
    try { response = await fetch(input, { ...options, signal: request.signal }); }
    catch (error) {
      this.finish(transfer, request.signal.aborted ? 'unavailable' : 'truncated');
      throw error;
    }
    transfer.activity = performance.now();
    if (!response.ok || response.status === 206 || !audioType(response.headers.get('content-type') ?? 'application/octet-stream')) {
      this.finish(transfer, response.ok ? 'unavailable' : 'truncated');
      return response;
    }
    try {
      if (transfer.completion === 'pending') {
        // Borrow the existing stream, with a separate idle deadline renewed by each chunk.
        void readBody(response.clone(), AUDIO_LIMIT, copy.signal, part => {
          transfer.prefix = appendPrefix(transfer.prefix, part);
          this.progress(transfer);
        }).then(blob => this.finish(transfer, 'complete', blob), error => {
          this.finish(transfer, error instanceof IncompleteBody && !copy.signal.aborted ? 'truncated' : 'unavailable');
        });
      }
      const originalBlob = response.blob.bind(response);
      response.blob = async () => {
        const blob = await originalBlob();
        this.blobTransfers.set(blob, transfer);
        return blob;
      };
    } catch { this.finish(transfer, 'unavailable'); }
    return response;
  }

  private progress(transfer: Transfer): void {
    transfer.activity = performance.now();
    clearTimeout(transfer.idle);
    // Expiring a clone must leave the native reader alone, unless its own caller already aborted.
    transfer.idle = window.setTimeout(() => this.finish(transfer, 'unavailable'), IDLE_LIMIT);
  }

  private finish(transfer: Transfer, completion: Completion, blob?: Blob): void {
    if (transfer.completion !== 'pending') return;
    clearTimeout(transfer.idle);
    transfer.completion = completion;
    transfer.blob = blob;
    if (completion !== 'complete') transfer.copy.abort();
    if (transfer.host?.aborted) transfer.request.abort(transfer.host.reason);
  }

  private registerObject(object: Blob | MediaSource, url: string): void {
    const isMediaSource = typeof MediaSource !== 'undefined' && object instanceof MediaSource;
    const blob = object instanceof Blob ? object : undefined;
    const tagged = blob && this.blobTransfers.get(blob);
    if (!isMediaSource && !tagged && (!blob || !audioType(blob.type))) return;
    const now = performance.now();
    const candidates = tagged ? [tagged] : [...this.transfers].filter(transfer =>
      !transfer.claimed && (!transfer.cancelled || transfer.prefix.length > 0) && now - transfer.activity < IDLE_LIMIT);
    if (!isMediaSource && !candidates.length) return;
    const source: ObjectSource = { candidates, transfer: tagged, streaming: isMediaSource, verifiedFile: Boolean(tagged && blob?.size) };
    if (tagged && blob?.size && blob.size <= AUDIO_LIMIT && !tagged.cancelled) source.blob = blob;
    if (!tagged && blob && candidates.length > 1) {
      void blob.slice(0, PREFIX_LENGTH).arrayBuffer().then(bytes => { source.prefix = new Uint8Array(bytes); }).catch(() => {});
    }
    if (isMediaSource) {
      this.mediaSources.set(object, source);
      object.addEventListener('sourceended', () => { source.ended = true; });
    }
    this.objects.set(url, source);
    while (this.objects.size > 12) this.objects.delete(this.objects.keys().next().value!);
  }

  private installMse(): void {
    if (typeof MediaSource === 'undefined' || typeof SourceBuffer === 'undefined') return;
    const capture = this;
    const add = MediaSource.prototype.addSourceBuffer;
    const append = SourceBuffer.prototype.appendBuffer;
    const end = MediaSource.prototype.endOfStream;
    MediaSource.prototype.addSourceBuffer = function (type) {
      const buffer = add.call(this, type);
      const source = capture.mediaSources.get(this);
      if (source && audioType(type)) capture.buffers.set(buffer, source);
      return buffer;
    };
    SourceBuffer.prototype.appendBuffer = function (data) {
      append.call(this, data);
      const source = capture.buffers.get(this);
      if (!source || (source.prefix?.length ?? 0) >= PREFIX_LENGTH) return;
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      source.prefix = appendPrefix(source.prefix ?? new Uint8Array(), bytes);
    };
    MediaSource.prototype.endOfStream = function (error) {
      end.call(this, error);
      const source = capture.mediaSources.get(this);
      if (source) { source.ended = true; source.endError = error; }
    };
  }

  private resolve(audio: HTMLAudioElement): NativeMedia | undefined {
    const url = audio.getAttribute('src') ? audio.src : audio.currentSrc;
    if (!url) return;
    const object = this.objects.get(url);
    if (object) {
      if (!object.candidates.length && !object.blob) {
        // A MediaSource can be created just before the site initiates its request.
        object.candidates = [...this.transfers].filter(transfer => !transfer.claimed && (!transfer.cancelled || transfer.prefix.length > 0)
          && performance.now() - transfer.activity < IDLE_LIMIT);
      }
      if (!object.transfer) {
        const candidates = object.prefix
          ? object.candidates.filter(transfer => matchesPrefix(object.prefix!, transfer))
          : [];
        if (candidates.length === 1) object.transfer = candidates[0];
        else if (object.candidates.length === 1) {
          const only = object.candidates[0];
          if (!object.prefix || object.prefix.length < 256 || only.prefix.length < object.prefix.length) object.transfer = only;
        }
      }
      if (!object.transfer) return;
      object.transfer.claimed = true;
      return { audio, url, object, capture: object.transfer, direct: false };
    }
    const path = parseUrl(url);
    if (!path || !speechUrl(path)) return;
    const ticket = this.hooks.ticket(messageId(path));
    if (!ticket) return;
    return { audio, url, capture: { ticket, completion: 'unavailable', hold: false, activity: performance.now() }, direct: true };
  }

  /**
   * MSE may create its URL before any bytes identify the source. If a switch
   * left two candidates, decode muted until the prefix can prove the owner.
   */
  private resolveWhileMuted(audio: HTMLAudioElement, source: ObjectSource): Promise<void> {
    const pending = this.resolving.get(audio);
    if (pending) return pending;
    if (source.candidates.every(candidate => !this.hooks.isCurrent(candidate.ticket))) return Promise.resolve();

    const url = audio.src || audio.currentSrc;
    const initialMute = audio.muted;
    audio.muted = true;
    const play = this.nativeResume(audio).then(async () => {
      for (let attempt = 0; attempt < 14 && (audio.src || audio.currentSrc) === url; attempt++) {
        const media = this.resolve(audio);
        if (media) {
          if (!this.hooks.isCurrent(media.capture.ticket)) audio.pause();
          audio.muted = initialMute;
          if (!this.hooks.isCurrent(media.capture.ticket) || !this.hooks.attach(media)) audio.pause();
          return;
        }
        await new Promise<void>(resolve => window.setTimeout(resolve, 35));
      }
      if ((audio.src || audio.currentSrc) !== url) return;
      const prefix = source.prefix;
      const unrelated = prefix && prefix.length >= 256
        && source.candidates.every(candidate => candidate.prefix.length >= prefix.length && !matchesPrefix(prefix, candidate));
      if (!unrelated) audio.pause();
      audio.muted = initialMute;
    }, error => {
      if ((audio.src || audio.currentSrc) === url) {
        audio.muted = initialMute;
        const media = this.resolve(audio);
        if (media && this.hooks.isCurrent(media.capture.ticket) && this.hooks.attach(media)) {
          this.hooks.rejected(media.capture.ticket, audio, error);
        }
      }
      throw error;
    }).finally(() => this.resolving.delete(audio));
    this.resolving.set(audio, play);
    return play;
  }

  resetHistory(): void {
    for (const controller of this.historyJobs.values()) controller.abort();
    this.historyJobs.clear();
    this.historyRequests.clear();
  }

  private async readHistory(id: string, response: Response, before: string | null | undefined,
    key: string, current: () => boolean): Promise<void> {
    if (!current() || !response.ok || !/json/i.test(response.headers.get('content-type') ?? '') || !response.body) return;
    this.historyJobs.get(key)?.abort();
    this.historyJobs.delete(key);
    const controller = new AbortController();
    this.historyJobs.set(key, controller);
    while (this.historyJobs.size > 6) {
      const oldest = this.historyJobs.keys().next().value!;
      this.historyJobs.get(oldest)?.abort();
      this.historyJobs.delete(oldest);
    }
    const timeout = window.setTimeout(() => controller.abort(), 9000);
    try {
      const blob = await readBody(response.clone(), HISTORY_LIMIT, controller.signal);
      const json: unknown = JSON.parse(await blob.text());
      if (controller.signal.aborted || !current()) return;
      if (before === undefined) {
        const branch = parseBranch(json);
        if (branch?.length) this.hooks.history(id, { kind: 'branch', branch });
      } else {
        const page = parseMessagePage(json, before);
        if (page) this.hooks.history(id, { kind: 'page', page });
      }
    } catch { /* The DOM index remains available. */ }
    finally {
      clearTimeout(timeout);
      if (this.historyJobs.get(key) === controller) this.historyJobs.delete(key);
    }
  }
}
