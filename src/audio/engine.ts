import type { NativeAudioCapture, NativeMedia, Ticket } from './capture.ts';
import { downloadExtension, loadRetained } from './retained.ts';

export type Phase = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'blocked' | 'error' | 'ended';
export type Fault = 'startup' | 'interrupted' | 'network' | 'decoder' | 'source' | 'truncated' | 'position';
export type Target = { seconds: number } | { fraction: number };

export interface Playback {
  ticket?: Ticket;
  phase: Phase;
  fault?: Fault;
  position: number;
  duration: number;
  seekEnd: number;
  rate: number;
  download: boolean;
  checkingEnd?: boolean;
}

interface ObservedEnd { position: number; duration: number }

interface Session {
  ticket: Ticket;
  abort: AbortController;
  listeners?: AbortController;
  native?: NativeMedia;
  audio?: HTMLAudioElement;
  ownsAudio: boolean;
  url?: string;
  wanted: boolean;
  position: number;
  expected: number;
  knownDuration: number;
  requestedAt: number;
  progressedAt: number;
  playAttempt: number;
  rateCorrections: number;
  target?: Target;
  originalMuted?: boolean;
  desiredSeek?: number;
  building: boolean;
  awaitingCopy: boolean;
  checkingEnd?: ObservedEnd & { deadline: number };
  tick?: number;
}

function durationOf(audio?: HTMLAudioElement): number {
  return audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
}

function lastRange(ranges?: TimeRanges): number {
  return ranges?.length ? ranges.end(ranges.length - 1) : 0;
}

export function endedNormally(position: number, duration: number, expected: number, complete: boolean): boolean {
  if (!complete || !(duration > 0) || !Number.isFinite(position)) return false;
  const tolerance = Math.min(1.25, Math.max(0.15, duration * 0.015));
  return position > 0 && position >= duration - tolerance && duration >= expected - tolerance;
}

export class AudioEngine {
  private capture: NativeAudioCapture;
  private changed: (value: Playback) => void;
  private session?: Session;
  private rate = 1;
  private phase: Phase = 'idle';
  private fault?: Fault;

  constructor(capture: NativeAudioCapture, changed: (value: Playback) => void) {
    this.capture = capture;
    this.changed = changed;
  }

  get snapshot(): Playback {
    const session = this.session;
    const audio = session?.audio;
    const duration = session ? this.finalDuration(session) : 0;
    const seekEnd = session?.target ? 0 : Math.max(
      lastRange(audio?.seekable), lastRange(audio?.buffered), session?.ownsAudio ? duration : 0,
    );
    return {
      ticket: session?.ticket, phase: this.phase, fault: this.fault, position: session?.position ?? 0,
      duration, seekEnd: Number.isFinite(seekEnd) ? seekEnd : 0, rate: audio?.playbackRate ?? this.rate,
      download: Boolean(session && this.blob(session)), checkingEnd: Boolean(session?.checkingEnd),
    };
  }

  begin(ticket: Ticket, target?: Target, expected = 0): void {
    this.clear();
    const timestamp = performance.now();
    const session: Session = {
      ticket, abort: new AbortController(), ownsAudio: false, wanted: true, playAttempt: 0, rateCorrections: 0,
      position: target && 'seconds' in target ? target.seconds : 0, expected, knownDuration: expected,
      target, requestedAt: timestamp, progressedAt: timestamp, building: false, awaitingCopy: false,
    };
    this.session = session;
    this.update('loading');
    this.monitor(session);
  }

  attach(media: NativeMedia): boolean {
    const session = this.session;
    if (!session || media.capture.ticket !== session.ticket || session.ownsAudio) return false;
    if (session.audio === media.audio && session.native?.url === media.url) return session.wanted;
    if (session.audio && session.audio !== media.audio) {
      session.listeners?.abort();
      session.audio.pause();
      this.restoreMute(session);
      if (session.position > 0) session.target = { seconds: session.position };
    }
    session.checkingEnd = undefined;
    session.native = media;
    session.audio = media.audio;
    session.progressedAt = performance.now();
    this.tune(media.audio);
    if (session.target) this.muteForSeek(session);
    this.watch(session, media.audio);
    this.monitor(session);
    this.update(session.wanted ? 'loading' : undefined);
    return session.wanted;
  }

  rejected(ticket: Ticket, media: HTMLAudioElement, error: unknown): void {
    const session = this.session;
    if (!session || !session.wanted || session.ticket !== ticket || session.audio !== media) return;
    this.playRejected(session, error);
  }

  private playRejected(session: Session, error: unknown): void {
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      session.wanted = false;
      this.update('blocked');
    } else if (error instanceof DOMException && error.name === 'AbortError') {
      this.fail('interrupted');
    } else this.fail('decoder');
  }

  pause(): void {
    const session = this.session;
    if (!session) return;
    this.measure(session);
    session.wanted = false;
    session.playAttempt++;
    session.checkingEnd = undefined;
    if (session.native) session.native.capture.hold = true;
    session.audio?.pause();
    this.update('paused');
  }

  resume(): void {
    const session = this.session;
    if (!session || session.wanted && (this.phase === 'playing' || this.phase === 'loading' || this.phase === 'buffering')) return;
    session.wanted = true;
    this.monitor(session);
    session.progressedAt = performance.now();
    if (session.building) { this.update('loading'); return; }
    const audio = session.audio;
    if (audio && !audio.error && !audio.ended && this.sourcePresent(session) && !session.awaitingCopy) {
      if (!session.target && session.position > 0.5 && Math.abs(audio.currentTime - session.position) > 0.6) {
        session.target = { seconds: session.position };
        this.muteForSeek(session);
      }
      this.update('buffering');
      this.play(session, audio);
    } else if (!this.rebuild()) {
      if (session.native?.capture.completion === 'pending') {
        session.awaitingCopy = true;
        this.update('loading');
      } else this.fail('source');
    }
  }

  rebuild(): boolean {
    const session = this.session;
    const blob = session && this.blob(session);
    if (!session || !blob || session.building) return false;
    session.listeners?.abort();
    session.audio?.pause();
    this.restoreMute(session);
    if (session.ownsAudio) this.dropOwned(session);
    const audio = new Audio();
    session.audio = audio;
    session.ownsAudio = true;
    session.awaitingCopy = false;
    session.checkingEnd = undefined;
    session.building = true;
    session.wanted = true;
    this.monitor(session);
    session.target ??= { seconds: session.position };
    session.progressedAt = performance.now();
    this.tune(audio);
    this.muteForSeek(session);
    this.update('loading');
    void loadRetained(audio, blob, session.abort.signal, this.capture, url => {
      if (session.url) URL.revokeObjectURL(session.url);
      session.url = url;
      audio.src = url;
      audio.load();
    }).then(() => {
      if (this.session !== session) return;
      session.building = false;
      this.watch(session, audio);
      this.applyTarget(session);
      if (session.wanted) this.play(session, audio);
    }, () => {
      if (this.session !== session) return;
      session.building = false;
      this.fail('decoder');
    });
    return true;
  }

  recoverExisting(): boolean {
    const session = this.session;
    if (!session?.audio || !this.sourcePresent(session) || session.audio.error || session.audio.ended) return false;
    this.resume();
    return true;
  }

  seek(seconds: number): void {
    const session = this.session;
    const audio = session?.audio;
    const max = this.snapshot.seekEnd;
    if (!session || !audio || !max || !Number.isFinite(seconds)) return;
    const position = Math.min(max, Math.max(0, seconds));
    try {
      audio.currentTime = position;
      session.position = position;
      session.progressedAt = performance.now();
      this.update();
    } catch { /* The buffered range can move during native decoding. */ }
  }

  setRate(rate: number): void {
    if (!Number.isFinite(rate)) return;
    this.rate = Math.max(0.5, Math.min(3, rate));
    if (this.session) this.session.rateCorrections = 0;
    if (this.session?.audio) this.tune(this.session.audio);
    this.update();
  }

  private tune(audio: HTMLAudioElement): void {
    audio.defaultPlaybackRate = audio.playbackRate = this.rate;
  }

  download(name: string): boolean {
    const blob = this.session && this.blob(this.session);
    if (!blob) return false;
    const anchor = document.createElement('a');
    const url = this.capture.localSource(blob);
    anchor.href = url;
    anchor.download = `${name}.${downloadExtension(blob.type)}`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
    return true;
  }

  clear(): void {
    const session = this.session;
    this.session = undefined;
    this.phase = 'idle';
    this.fault = undefined;
    if (!session) return;
    clearInterval(session.tick);
    session.abort.abort();
    session.listeners?.abort();
    session.audio?.pause();
    this.restoreMute(session);
    if (session.ownsAudio) this.dropOwned(session);
    this.capture.stop(session.ticket);
  }

  private dropOwned(session: Session): void {
    session.audio?.removeAttribute('src');
    session.audio?.load();
    if (session.url) URL.revokeObjectURL(session.url);
    session.url = undefined;
  }

  private watch(session: Session, audio: HTMLAudioElement): void {
    session.listeners?.abort();
    const listener = new AbortController();
    session.listeners = listener;
    const options = { signal: listener.signal };
    const active = () => this.session === session && session.audio === audio;
    for (const event of ['timeupdate', 'durationchange', 'progress', 'loadedmetadata', 'canplay', 'seeked', 'playing', 'ratechange']) {
      audio.addEventListener(event, () => {
        if (!active()) return;
        if ((event === 'playing' || event === 'loadedmetadata' || event === 'ratechange')
            && session.wanted && audio.playbackRate !== this.rate && session.rateCorrections < 3) {
          session.rateCorrections++;
          this.tune(audio);
        }
        this.applyTarget(session);
        if (session.target && session.wanted) { this.update('buffering'); return; }
        this.measure(session);
        if (session.wanted && !audio.paused && !audio.ended && !audio.seeking
          && (event === 'playing' || event === 'timeupdate' || event === 'seeked') && audio.readyState >= 2) {
          this.update('playing');
        } else this.update();
      }, options);
    }
    for (const event of ['waiting', 'stalled', 'emptied']) {
      audio.addEventListener(event, () => {
        if (active() && session.wanted && !audio.ended && !session.building) this.update('buffering');
      }, options);
    }
    const beforeSiteCleanup = { ...options, capture: true };
    const observeEnd = () => {
      if (!active() || !session.wanted || session.checkingEnd || !audio.ended) return;
      const end = this.readEnd(session, audio);
      if (!end) { this.fail('truncated'); return; }
      session.checkingEnd = { ...end, deadline: performance.now() + 2800 };
      this.confirmEnd(session);
    };
    audio.addEventListener('pause', () => {
      if (!active() || !session.wanted) return;
      if (audio.ended) {
        // The page can clear the audio in its own pause handler before ended is delivered.
        observeEnd();
        return;
      }
      window.setTimeout(() => {
        if (active() && session.wanted && !session.checkingEnd
            && audio.paused && !audio.ended && !session.building) this.fail('interrupted');
      }, 350);
    }, beforeSiteCleanup);
    audio.addEventListener('ended', observeEnd, beforeSiteCleanup);
    audio.addEventListener('error', () => {
      if (active() && session.wanted) {
        const network = audio.error?.code === MediaError.MEDIA_ERR_NETWORK || session.native?.object?.endError === 'network';
        this.fail(network ? 'network' : 'decoder');
      }
    }, options);
  }

  private readEnd(session: Session, audio: HTMLAudioElement): ObservedEnd | undefined {
    if (audio.error || session.target || session.native?.object?.endError || !this.sourcePresent(session)) return;
    this.measure(session);
    const duration = durationOf(audio) || session.knownDuration;
    const position = audio.currentTime;
    return endedNormally(position, duration, session.expected, true) ? { position, duration } : undefined;
  }

  private confirmEnd(session: Session): void {
    const end = session.checkingEnd;
    if (!end || !session.wanted) return;
    const native = session.native;
    if (native?.object?.endError || native?.capture.completion === 'truncated') {
      this.fail('truncated');
      return;
    }
    if (session.ownsAudio || native?.direct || this.verified(native)) {
      session.checkingEnd = undefined;
      session.position = end.position;
      session.knownDuration = end.duration;
      session.wanted = false;
      this.update('ended');
      return;
    }
    const mayStillSettle = native?.capture.completion === 'pending'
      || (native?.object?.streaming && native.capture.completion === 'complete' && !native.object.ended);
    if (mayStillSettle && performance.now() < end.deadline) this.update('buffering');
    else this.fail('truncated');
  }

  private play(session: Session, audio: HTMLAudioElement): void {
    const attempt = ++session.playAttempt;
    void this.capture.nativeResume(audio).catch(error => {
      if (this.session === session && session.wanted && session.playAttempt === attempt) this.playRejected(session, error);
    });
  }

  private sourcePresent(session: Session): boolean {
    const audio = session.audio;
    if (!audio) return false;
    const source = audio.getAttribute('src') ? audio.src : audio.currentSrc;
    if (!source) return false;
    if (session.native && !session.ownsAudio && !audio.getAttribute('src') && !audio.querySelector('source')) return false;
    return session.ownsAudio ? source === session.url : source === session.native?.url;
  }

  private verified(native?: NativeMedia): boolean {
    if (!native || native.capture.completion === 'truncated') return false;
    if (native.object?.streaming) return Boolean(native.object.ended && native.capture.completion === 'complete');
    return Boolean(native.object?.verifiedFile || native.capture.completion === 'complete');
  }

  private finalDuration(session: Session): number {
    const release = session.ownsAudio || session.native?.direct || this.verified(session.native);
    const duration = release && this.sourcePresent(session) ? durationOf(session.audio) : 0;
    return duration || session.knownDuration;
  }

  private blob(session: Session): Blob | undefined {
    const native = session.native;
    if (native?.capture.completion === 'truncated') return;
    return native?.capture.blob ?? (this.verified(native) ? native?.object?.blob : undefined);
  }

  private measure(session: Session): void {
    const audio = session.audio;
    if (!audio || session.target || session.building || !this.sourcePresent(session)) return;
    if (Number.isFinite(audio.currentTime) && (audio.currentTime > 0 || session.position < 0.5 || audio.seeking)) {
      if (Math.abs(audio.currentTime - session.position) > 0.035) session.progressedAt = performance.now();
      session.position = audio.currentTime;
    }
    const duration = this.finalDuration(session);
    session.knownDuration = Math.max(session.knownDuration, duration);
    session.expected = Math.max(session.expected, duration, lastRange(audio.buffered));
  }

  private muteForSeek(session: Session): void {
    if (!session.audio || session.originalMuted !== undefined) return;
    session.originalMuted = session.audio.muted;
    session.audio.muted = true;
  }

  private restoreMute(session: Session): void {
    if (session.audio && session.originalMuted !== undefined) session.audio.muted = session.originalMuted;
    session.originalMuted = undefined;
  }

  private applyTarget(session: Session): void {
    const { audio, target } = session;
    if (!audio || !target || audio.readyState < 1 || session.building) return;
    const availableDuration = (session.ownsAudio || this.verified(session.native) || session.native?.direct) ? durationOf(audio) : 0;
    if ('fraction' in target && !availableDuration) return;
    const desired = 'seconds' in target ? target.seconds : availableDuration * target.fraction;
    if (availableDuration && desired >= availableDuration - 0.08 && desired > 0) {
      this.fail('position');
      return;
    }
    const available = Math.max(lastRange(audio.seekable), lastRange(audio.buffered), session.ownsAudio ? availableDuration : 0);
    if (desired > available + 0.03) return;
    if (session.desiredSeek !== desired && Math.abs(audio.currentTime - desired) > 0.045) {
      try { audio.currentTime = desired; session.desiredSeek = desired; } catch { return; }
    }
    if (audio.seeking) return;
    session.target = undefined;
    session.desiredSeek = undefined;
    session.position = audio.currentTime;
    session.progressedAt = performance.now();
    this.restoreMute(session);
  }

  private monitor(session: Session): void {
    session.tick ??= window.setInterval(() => this.check(session), 1100);
  }

  private check(session: Session): void {
    if (this.session !== session || session.building) return;
    if (!session.wanted) {
      if (session.native?.capture.completion !== 'pending') {
        clearInterval(session.tick);
        session.tick = undefined;
      }
      // Capture can finish while the player is paused or waiting for a tap.
      this.update();
      return;
    }
    if (session.checkingEnd) { this.confirmEnd(session); return; }
    if (session.awaitingCopy) {
      if (this.rebuild()) return;
      if (session.native?.capture.completion !== 'pending') { this.fail('source'); return; }
    }
    this.applyTarget(session);
    this.measure(session);
    if (!session.wanted) return;
    const now = performance.now();
    const received = this.capture.activity(session.ticket);
    const activity = Math.max(session.requestedAt, session.progressedAt, received);
    const patience = session.target || session.awaitingCopy || (!session.audio && received > 0) ? 64_000 : 25_000;
    if (now - activity > patience) {
      this.fail(!session.audio ? 'startup' : session.target ? 'position' : 'network');
      return;
    }
    this.update();
  }

  private fail(fault: Fault): void {
    const session = this.session;
    if (!session?.wanted) return;
    session.wanted = false;
    session.checkingEnd = undefined;
    this.measure(session);
    if (session.native) session.native.capture.hold = true;
    session.audio?.pause();
    this.update('error', fault);
  }

  private update(phase?: Phase, fault?: Fault): void {
    if (phase) { this.phase = phase; this.fault = fault; }
    this.changed(this.snapshot);
  }
}
