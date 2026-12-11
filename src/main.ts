import { NativeAudioCapture } from './audio/capture.ts';
import { AudioEngine, type Playback, type Target } from './audio/engine.ts';
import { isActivePlayback, SleepTimer, type SleepMode } from './audio/sleep.ts';
import { PlaybackQueue } from './audio/queue.ts';
import { ChatGPTAdapter, conversationId } from './chatgpt/site.ts';
import { ReadingChrome } from './chatgpt/chrome.ts';
import type { NavigationTarget } from './chatgpt/navigation.ts';
import { ConversationIndex, type HistoryUpdate } from './chatgpt/index.ts';
import { FollowReading } from './reading/follow.ts';
import { combineQuestions, quoteElement, quoteSelection, ReadingInbox, timeLabel } from './reading/inbox.ts';
import { TextAudioMapper } from './reading/mapper.ts';
import { type InboxItem, type Quote, type Settings, StorageAdapter } from './reading/storage.ts';
import { resolveLocale, translator, type MessageKey } from './i18n/index.ts';
import { MobileUI } from './ui/mobile.ts';

interface SavedSelection { id: string; quote: Quote; fraction?: number; truncated: boolean }
const FAULT = {
  startup: 'faultStartup',
  interrupted: 'faultInterrupted',
  network: 'faultNetwork',
  decoder: 'faultDecoder',
  source: 'faultSource',
  truncated: 'faultTruncated',
  position: 'faultPosition',
} as const satisfies Record<string, MessageKey>;
const NOTICE = {
  locating: 'noticeLocating',
  missing: 'noticeMissing',
  'next-locate': 'noticeNextLocate',
  'next-scan': 'noticeNextScan',
  'next-gap': 'noticeNextGap',
  generating: 'noticeGenerating',
  complete: 'noticeComplete',
  changed: 'noticeChanged',
} as const satisfies Record<string, MessageKey>;

class MobileReader {
  private adapter = new ChatGPTAdapter((): number => this.ui?.readingObstruction() ?? 0);
  private index = new ConversationIndex();
  private storage = new StorageAdapter();
  private inbox = new ReadingInbox(this.storage);
  private mapper = new TextAudioMapper();
  private settings = this.storage.settings();
  private locale = resolveLocale(this.settings.language, navigator.languages);
  private t = translator(this.locale);
  private follow = new FollowReading(this.adapter, this.mapper, () => this.settings.follow);
  private capture: NativeAudioCapture = new NativeAudioCapture({
    ticket: messageId => this.queue.ticketFor(messageId),
    isCurrent: ticket => this.queue.isCurrent(ticket),
    attach: media => this.engine.attach(media),
    rejected: (ticket, audio, error) => this.engine.rejected(ticket, audio, error),
    history: (id, update) => this.nativeHistory(id, update),
    historyToken: id => id === this.adapter.id && id === conversationId() ? `${this.adapter.visit}:${this.index.revision}` : undefined,
  });
  private sleep = new SleepTimer();
  private sleepTick?: number;
  private engine: AudioEngine = new AudioEngine(this.capture, value => this.queue.onMedia(value));
  private queue: PlaybackQueue = new PlaybackQueue(this.adapter, this.index, this.engine, {
    sync: () => this.refresh(),
    continuous: () => this.settings.continuous,
    permitsNewPlayback: () => {
      this.observeSleep(this.engine.snapshot);
      return this.sleep.allowsAutomatic;
    },
    follows: () => this.follow.enabled && this.canFollowOnPage,
    canLocate: () => !document.hidden && !this.follow.suspended && this.canFollowOnPage
      && !this.movement && (window.getSelection()?.isCollapsed ?? true),
    changed: value => this.changed(value),
    debug: event => { if (this.settings.debug) console.debug('[ChatGPT Mobile Reader] ' + event); },
  });
  private ui?: MobileUI;
  private readingChrome?: ReadingChrome;
  private readonly touch = navigator.maxTouchPoints > 0 || matchMedia('(any-pointer: coarse)').matches;
  private controlsRevealed = false;
  private snapshot: Playback = this.engine.snapshot;
  private pendingHistory = new Map<string, HistoryUpdate[]>();
  private items: InboxItem[] = [];
  private reading?: string;
  private syncing = false;
  private frame?: number;
  private selectionTimer?: number;
  private selection?: SavedSelection;
  private movement?: AbortController;
  private scanning = false;
  private navigating?: NavigationTarget;
  private lastPositionSaved = 0;
  private saveKey?: string;
  private mediaControls = false;
  private mediaPhase?: Playback['phase'];
  private fullscreenRequest = 0;
  private ownsFullscreen = false;
  private fullscreenWanted = false;
  private fullscreenRestore = false;

  constructor() {
    this.capture.install();
    if (document.body) this.mount();
    else document.addEventListener('DOMContentLoaded', () => this.mount(), { once: true });
  }

  private mount(): void {
    this.readingChrome = new ReadingChrome();
    this.ui = new MobileUI({
      toggle: () => this.toggle(),
      move: delta => this.moveTrack(delta),
      seek: seconds => this.queue.seek(seconds),
      rate: rate => { this.updateSettings({ rate }); this.queue.rate(rate); },
      continuous: () => {
        this.updateSettings({ continuous: !this.settings.continuous });
        this.queue.onModeChange();
      },
      follow: follow => {
        this.updateSettings({ follow });
        if (follow !== 'off' && this.queue.trackId) void this.returnTo();
        else if (follow === 'off') this.follow.reset();
      },
      debug: debug => this.updateSettings({ debug }),
      language: language => this.updateSettings({ language }),
      fontScale: fontScale => this.updateSettings({ fontScale }),
      immersive: immersive => {
        this.ui?.closeFloating();
        this.updateSettings({ immersive });
        this.showPageControls(!immersive);
        void this.setFullscreen(immersive);
      },
      fullscreen: () => {
        if (document.fullscreenElement) {
          void this.setFullscreen(false, true);
        } else {
          this.updateSettings({ immersive: true });
          this.showPageControls(false);
          void this.setFullscreen(true);
        }
      },
      ballOpen: () => {
        if (this.fullscreenWanted && this.fullscreenRestore && !document.fullscreenElement) void this.setFullscreen(true);
      },
      ask: () => {
        if (this.controlsRevealed) this.adapter.blurComposer();
        this.showPageControls(!this.controlsRevealed);
        if (this.controlsRevealed) this.adapter.focusComposer();
      },
      viewportReleased: () => this.refresh(),
      playerMode: playerMode => {
        this.updateSettings({ playerMode });
      },
      moveBall: ball => this.updateSettings({ ball }),
      startSleep: (minutes, mode) => this.startSleep(minutes, mode),
      cancelSleep: () => this.cancelSleep(),
      returnTo: () => void this.returnTo(),
      retry: () => {
        this.stopMovement();
        this.beforeManualPlayback();
        this.queue.retry();
      },
      download: () => {
        const row = this.queue.trackId && this.index.get(this.queue.trackId);
        if (!this.queue.download(row ? this.t('downloadName', { number: row.number }) : this.t('readAloudName'))) this.ui?.message(this.t('noDownload'));
      },
      mark: () => this.mark(),
      selectSave: () => this.saveSelection(),
      selectPlay: () => this.playSelection(),
      jump: row => void this.jump(row.userId ?? row.id),
      play: row => { if (row.answer) this.openTrack(row.answer.id); },
      scan: () => void this.scan(),
      navigate: target => void this.navigate(target),
      stopNavigation: () => { this.stopMovement(); this.render(); },
      openItem: (item, play) => this.openItem(item, play),
      note: (item, note) => this.note(item, note),
      remove: ids => this.remove(ids),
      copy: items => void this.copy(items),
      fill: items => {
        this.showPageControls(true);
        if (this.adapter.fillDraft(combineQuestions(items, this.t))) this.ui?.message(this.t('draftFilled'));
        else this.ui?.message(this.t('draftMissing'));
      },
    }, this.locale, this.touch);
    this.adapter.watch(() => this.routeChanged(), () => this.refresh());
    this.reloadItems();
    this.queue.rate(this.settings.rate);
    this.refresh();
    this.installInteractionListeners();
  }

  private installInteractionListeners(): void {
    document.addEventListener('click', event => {
      if (!event.isTrusted || !this.adapter.id || this.ui?.owns(event)) return;
      if (event.target instanceof Element && event.target.closest('button,[role="menuitem"]')) this.refresh();
      const action = this.adapter.clickedAction(event);
      if (action) {
        this.refresh();
        this.stopMovement();
        if (!action.stop) this.beforeManualPlayback();
        this.queue.nativeClick(action.id, action.stop);
      }
    }, true);
    document.addEventListener('selectionchange', () => this.syncSelection());
    const suspend = (event: Event) => {
      if (this.ui?.owns(event) || this.ui?.hasPanel) return;
      this.follow.suspend();
      this.stopMovement();
      this.adapter.navigation.clearFocus();
      this.queue.cancelLocate();
      this.render();
    };
    document.addEventListener('wheel', suspend, { capture: true, passive: true });
    let start: { id: number; x: number; y: number; suspended: boolean } | undefined;
    document.addEventListener('touchstart', event => {
      const touch = event.touches.length === 1 ? event.touches[0] : undefined;
      start = touch && !this.ui?.owns(event)
        ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, suspended: false }
        : undefined;
    }, { passive: true });
    document.addEventListener('touchmove', event => {
      const touch = event.touches[0];
      if (!start || event.touches.length !== 1 || touch.identifier !== start.id) return;
      const x = touch.clientX - start.x;
      const y = touch.clientY - start.y;
      if (!start.suspended && Math.hypot(x, y) > 12) {
        start.suspended = true;
        suspend(event);
      }
    }, { passive: true });
    const endTouch = () => { start = undefined; };
    document.addEventListener('touchend', endTouch, { passive: true });
    document.addEventListener('touchcancel', endTouch, { passive: true });
    document.addEventListener('keydown', event => {
      if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(event.key)
          && !(event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]'))) suspend(event);
    });
    document.addEventListener('scroll', () => this.render(), { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => {
      this.observeSleep(this.engine.snapshot);
      this.render();
      if (document.hidden) {
        if (this.fullscreenWanted && (this.ownsFullscreen || document.fullscreenElement === document.documentElement)) this.fullscreenRestore = true;
        this.ui?.closeFloating();
        this.savePosition(this.snapshot, true);
        this.queue.cancelLocate();
      }
      else this.refresh();
    });
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement) {
        if (this.ownsFullscreen && this.fullscreenWanted) this.fullscreenRestore = true;
        this.ownsFullscreen = false;
      }
      this.refresh();
    });
    window.addEventListener('pagehide', () => {
      this.capture.resetHistory();
      this.pendingHistory.clear();
      this.cancelSleep();
      this.savePosition(this.snapshot, true);
      this.queue.reset();
      this.stopMovement();
    });
    window.addEventListener('languagechange', () => this.updateLocale());
    window.addEventListener('storage', event => {
      if (this.adapter.id && this.storage.matchesStorageChange(this.adapter.id, event.key)) this.reloadItems();
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.ui?.layout());
  }

  private nativeHistory(id: string, update: HistoryUpdate): void {
    if (id !== this.adapter.id) return;
    this.adapter.confirmIds((update.kind === 'branch' ? update.branch : update.page.messages).map(message => message.id));
    const buffered = this.pendingHistory.get(id) ?? [];
    buffered.push(update);
    this.pendingHistory.delete(id);
    this.pendingHistory.set(id, buffered.slice(-64));
    while (this.pendingHistory.size > 2) this.pendingHistory.delete(this.pendingHistory.keys().next().value!);
    if (id === this.adapter.id) this.refresh();
  }

  private routeChanged(): void {
    if (!this.adapter.id) void this.setFullscreen(false);
    this.capture.resetHistory();
    this.pendingHistory.clear();
    this.controlsRevealed = false;
    this.readingChrome?.update({}, false);
    this.savePosition(this.snapshot, true);
    this.queue.reset();
    this.index.reset();
    this.follow.reset();
    this.stopMovement();
    this.lastPositionSaved = 0;
    this.saveKey = undefined;
    this.reading = undefined;
    this.selection = undefined;
    this.ui?.selection(false, false);
    this.reloadItems();
    this.refresh();
  }

  private refresh(): void {
    if (this.syncing || !this.adapter.id) return;
    this.syncing = true;
    try {
      const updates = this.pendingHistory.get(this.adapter.id);
      this.pendingHistory.delete(this.adapter.id);
      for (const update of updates ?? []) {
        if (update.kind === 'page') this.index.offerPage(update.page);
        else this.index.offer(update.branch);
      }
      const page = this.adapter.snapshot();
      this.index.update(page.turns, page.busy, page.newest);
      this.queue.refresh();
      this.layoutPageControls();
      this.render();
    } finally { this.syncing = false; }
  }

  private showPageControls(show: boolean): void {
    this.controlsRevealed = show;
    this.layoutPageControls();
    this.render();
  }

  private async setFullscreen(enter: boolean, explicitExit = false): Promise<void> {
    this.fullscreenWanted = enter;
    if (!enter) this.fullscreenRestore = false;
    const request = ++this.fullscreenRequest;
    const root = document.documentElement;
    try {
      if (!enter) {
        if (document.fullscreenElement && (explicitExit || this.ownsFullscreen && document.fullscreenElement === root)) await document.exitFullscreen();
        return;
      }
      if (document.fullscreenElement) return;
      if (!document.fullscreenEnabled || !root.requestFullscreen) {
        this.ui?.message(this.t('fullscreenUnavailable'));
        return;
      }
      // Keep this call in the checkbox/button's user activation, before any await.
      await root.requestFullscreen({ navigationUI: 'hide' });
      if (request !== this.fullscreenRequest || !this.settings.immersive || !this.adapter.id) {
        if (document.fullscreenElement === root) await document.exitFullscreen();
        return;
      }
      this.ownsFullscreen = true;
      this.fullscreenRestore = false;
    } catch {
      if (request === this.fullscreenRequest) this.ui?.message(this.t('fullscreenUnavailable'));
    } finally {
      this.refresh();
    }
  }

  private layoutPageControls(): void {
    const page = this.adapter.pageChrome();
    const viewport = window.visualViewport;
    const keyboardOpen = Boolean(viewport && innerHeight - viewport.height > Math.max(120, innerHeight * 0.2));
    const hide = this.touch && this.settings.immersive && this.index.rows.length > 0 && !this.controlsRevealed
      && !(keyboardOpen && page.composer?.contains(document.activeElement));
    const immersive = this.readingChrome?.update(page, hide, () => {
      const id = this.adapter.browsing();
      return id ? this.adapter.body(id) : undefined;
    }, this.touch && this.settings.immersive);
    this.ui?.layout({ header: page.header, composer: page.composer, immersive });
  }

  private changed(value: Playback): void {
    if (this.observeSleep(value)) value = this.engine.snapshot;
    this.snapshot = value;
    if (this.canFollowOnPage) this.follow.update(value);
    this.savePosition(value);
    this.updateMediaControls(value);
    this.render();
  }

  private get canFollowOnPage(): boolean { return !this.ui?.hasPanel && !this.ui?.isComposing; }

  private savePosition(value: Playback, force = false): void {
    const ticket = value.ticket;
    if (!ticket) return;
    if (value.phase === 'ended') {
      if (this.storage.checkpoint(ticket.conversation)?.answerId === ticket.id) this.storage.saveCheckpoint(ticket.conversation);
      return;
    }
    if (value.position < 0.1 || !['playing', 'paused', 'buffering', 'error', 'blocked'].includes(value.phase)) return;
    const key = `${ticket.serial}:${value.phase}`;
    const now = performance.now();
    if (!force && this.saveKey === key && now - this.lastPositionSaved < 5600) return;
    this.saveKey = key;
    this.lastPositionSaved = now;
    this.storage.saveCheckpoint(ticket.conversation, { answerId: ticket.id, seconds: value.position, duration: value.duration });
  }

  private updateMediaControls(value: Playback): void {
    if (!navigator.mediaSession) return;
    const session = navigator.mediaSession;
    if (value.ticket && !this.mediaControls && value.phase === 'playing') {
      this.mediaControls = true;
      const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
        play: () => { if (!isActivePlayback(this.queue.media.phase)) this.toggle(); },
        pause: () => this.queue.pause(),
        seekbackward: action => this.queue.seek(this.queue.media.position - (action.seekOffset ?? 10)),
        seekforward: action => this.queue.seek(this.queue.media.position + (action.seekOffset ?? 10)),
        seekto: action => { if (action.seekTime !== undefined) this.queue.seek(action.seekTime); },
        previoustrack: () => this.moveTrack(-1),
        nexttrack: () => this.moveTrack(1),
      };
      for (const [action, handler] of Object.entries(handlers)) {
        try { session.setActionHandler(action as MediaSessionAction, handler); } catch { /* Optional platform action. */ }
      }
      if (typeof MediaMetadata !== 'undefined') session.metadata = new MediaMetadata({ title: this.t('readAloudName') });
    } else if (!value.ticket && !this.queue.trackId && this.mediaControls) {
      for (const action of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'] as const) {
        try { session.setActionHandler(action, null); } catch { /* Unsupported platform action. */ }
      }
      this.mediaControls = false;
      this.mediaPhase = undefined;
      session.metadata = null;
      session.playbackState = 'none';
    }
    if (this.mediaControls && this.mediaPhase !== value.phase) {
      this.mediaPhase = value.phase;
      session.playbackState = value.phase === 'playing' ? 'playing' : 'paused';
    }
  }

  private currentStatus(): string {
    const value = this.snapshot;
    if (this.queue.notice) return this.t(NOTICE[this.queue.notice]);
    if (value.phase === 'blocked') return this.t('blocked');
    if (value.fault) return this.t(FAULT[value.fault]);
    if (value.phase === 'loading') return this.t('loading');
    if (value.phase === 'buffering') return this.t(value.checkingEnd ? 'checkingEnd' : 'buffering');
    if (value.phase === 'ended') return this.t('ended');
    return '';
  }

  private render(): void {
    if (!this.ui || this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      const id = this.adapter.id;
      this.reading = this.adapter.browsing() ?? this.reading;
      const track = this.queue.trackId;
      const bookmark = id && !track ? this.storage.checkpoint(id) : undefined;
      const row = this.index.get(track ?? bookmark?.answerId ?? this.reading ?? '');
      const title = row ? `${row.number}. ${row.title || this.t(row.userId ? 'attachmentPrompt' : 'answer')}` : track || bookmark ? this.t('historyAnswer') : this.t('reader');
      const value = this.snapshot;
      const canRetry = ['error', 'blocked'].includes(value.phase)
        || ['missing', 'next-locate', 'next-gap'].includes(this.queue.notice ?? '');
      this.ui?.render({
        id, title, state: value, settings: this.settings, locale: this.locale, sleep: this.sleep.view(),
        status: this.currentStatus() || (bookmark ? this.t('resumePrevious', { time: timeLabel(bookmark.seconds) }) : ''),
        canRetry, locating: this.queue.locating, canReturn: Boolean(track),
        canStart: Boolean(track || bookmark || this.index.rows.some(entry => entry.answer?.state === 'ready')),
        suspended: this.follow.suspended && this.settings.follow !== 'off',
        rows: this.index.rows, playing: track, browsing: this.reading, complete: this.index.complete,
        scanning: this.scanning, navigating: this.navigating, items: this.items, storageAvailable: this.storage.available,
        restoreFullscreen: this.fullscreenWanted && this.fullscreenRestore && !document.fullscreenElement,
      });
    });
  }

  private toggle(): void {
    const id = this.adapter.id;
    if (!id) return;
    this.stopMovement();
    if (!isActivePlayback(this.engine.snapshot.phase) && !this.queue.locating) this.beforeManualPlayback();
    if (this.queue.toggle()) return;
    const saved = this.storage.checkpoint(id);
    if (saved) { this.openTrack(saved.answerId, { seconds: saved.seconds }, saved.duration); return; }
    this.refresh();
    const viewed = this.reading && this.index.get(this.reading);
    const row = viewed && viewed.answer?.state === 'ready' ? viewed
      : this.index.rows.filter(candidate => candidate.answer?.state === 'ready' && candidate.mounted).at(-1);
    if (row?.answer) this.openTrack(row.answer.id);
  }

  private openTrack(id: string, target?: Target, duration?: number): void {
    this.stopMovement();
    this.beforeManualPlayback();
    this.queue.open(id, target, duration);
  }

  private moveTrack(delta: -1 | 1): void {
    this.stopMovement();
    this.beforeManualPlayback();
    this.queue.advance(delta);
  }

  private startSleep(minutes: number, mode: SleepMode): void {
    if (!this.sleep.start(minutes, mode)) return;
    this.updateSettings({ sleepMinutes: minutes, sleepMode: mode });
    this.sleepTick ??= window.setInterval(() => {
      this.observeSleep(this.engine.snapshot);
      this.render();
    }, 1000);
  }

  private stopSleepTick(): void {
    clearInterval(this.sleepTick);
    this.sleepTick = undefined;
  }

  private cancelSleep(): void {
    this.sleep.clear();
    this.stopSleepTick();
    this.render();
  }

  private beforeManualPlayback(): void {
    this.follow.reset();
    this.observeSleep(this.engine.snapshot);
    if (!this.sleep.allowsAutomatic) this.cancelSleep();
  }

  private observeSleep(value: Playback): boolean {
    const pause = this.sleep.observe(value);
    if (!this.sleep.counting && this.sleepTick !== undefined) this.stopSleepTick();
    if (pause) this.queue.pause();
    return pause;
  }

  private updateSettings(change: Partial<Settings>): void {
    this.settings = { ...this.settings, ...change };
    this.storage.saveSettings(this.settings);
    this.updateLocale();
  }

  private updateLocale(): void {
    const locale = resolveLocale(this.settings.language, navigator.languages);
    if (locale !== this.locale) {
      this.locale = locale;
      this.t = translator(locale);
      if (this.mediaControls && navigator.mediaSession?.metadata) {
        navigator.mediaSession.metadata.title = this.t('readAloudName');
      }
    }
    this.render();
  }

  private stopMovement(): void {
    this.movement?.abort();
    this.movement = undefined;
    this.scanning = false;
    this.navigating = undefined;
  }

  private async navigate(target: NavigationTarget): Promise<void> {
    this.stopMovement();
    this.queue.cancelLocate();
    this.follow.suspend();
    this.refresh();
    const controller = new AbortController();
    this.movement = controller;
    this.navigating = target;
    this.render();
    try {
      const result = await this.adapter.navigation.go(target, controller.signal, () => this.refresh(), () => {
        if (!this.index.complete) return false;
        const row = target === 'start' ? this.index.rows[0] : this.index.rows.at(-1);
        const id = target === 'start' ? row?.userId ?? row?.id : row?.id;
        return Boolean(id && this.adapter.isMounted(id));
      });
      if (controller.signal.aborted) return;
      if (result === 'incomplete') this.ui?.message(this.t('navigationIncomplete'));
      else if (result === 'edge') {
        const key = target === 'previous' ? 'noPreviousQuestion'
          : target === 'next' ? 'noNextQuestion'
            : target === 'end' ? 'reachedEnd'
              : this.index.complete ? 'reachedStart' : 'reachedLoadedStart';
        this.ui?.message(this.t(key));
      }
    } finally {
      if (this.movement === controller) { this.stopMovement(); this.refresh(); }
    }
  }

  private async scan(): Promise<void> {
    if (this.scanning) { this.stopMovement(); this.render(); return; }
    this.stopMovement();
    this.queue.cancelLocate();
    this.follow.suspend();
    this.refresh();
    const anchor = this.adapter.browsing();
    this.scanning = true;
    const controller = new AbortController();
    this.movement = controller;
    this.render();
    try {
      await this.adapter.navigation.scan(anchor, controller.signal, () => this.refresh(),
        () => this.index.complete, id => this.queue.relative(id));
      if (!controller.signal.aborted) this.ui?.message(this.t('historyUpdated'));
    } finally {
      if (this.movement === controller) { this.stopMovement(); this.refresh(); }
    }
  }

  private async position(id: string): Promise<boolean> {
    this.stopMovement();
    this.refresh();
    if (this.adapter.isMounted(id)) return true;
    const controller = new AbortController();
    this.movement = controller;
    this.ui?.message(this.t('locateSource'));
    const found = await this.adapter.navigation.locate(id, controller.signal, () => this.queue.relative(id), () => this.refresh());
    if (controller.signal.aborted) return false;
    this.movement = undefined;
    if (!found) this.ui?.message(this.t('sourceMissing'));
    return found;
  }

  private async jump(id: string, item?: InboxItem): Promise<boolean> {
    this.follow.suspend();
    this.render();
    const found = await this.position(id);
    if (!found) return false;
    this.adapter.navigation.clearFocus();
    const body = this.adapter.body(id);
    const target = body && item?.quote ? quoteElement(body, item.quote)
      : body && item?.seconds !== undefined && this.snapshot.ticket?.id === id
        ? this.mapper.at(body, item.seconds, this.snapshot.duration)?.element : undefined;
    this.adapter.reveal(id, target, Boolean(target));
    if (item?.quote && !target) this.ui?.message(this.t('quoteChanged'));
    return true;
  }

  private async returnTo(): Promise<void> {
    const id = this.queue.trackId;
    if (!id) return;
    if (!(await this.position(id)) || this.queue.trackId !== id) return;
    if (!this.follow.returnTo(this.snapshot)) this.adapter.reveal(id);
    this.render();
  }

  private syncSelection(): void {
    if (this.ui?.hasPanel || !this.adapter.id) return;
    clearTimeout(this.selectionTimer);
    const selected = window.getSelection();
    const range = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : undefined;
    const answer = range && this.adapter.selectedAnswer(range);
    if (!range || !answer) {
      this.selectionTimer = window.setTimeout(() => {
        this.selection = undefined;
        this.ui?.selection(false, false);
      }, 240);
      return;
    }
    const quote = quoteSelection(answer.body, range);
    if (!quote) return;
    const fraction = this.index.get(answer.id)?.answer?.state === 'ready'
      ? this.mapper.fromSelection(answer.body, range.startContainer) : undefined;
    this.selection = { id: answer.id, quote, fraction, truncated: range.toString().trim().length > quote.exact.length };
    this.follow.suspend();
    this.stopMovement();
    this.queue.cancelLocate();
    this.ui?.selection(true, fraction !== undefined);
    this.render();
  }

  private saveSelection(): void {
    const id = this.adapter.id;
    const saved = this.selection;
    if (!id || !saved) return;
    this.inbox.add(id, { answerId: saved.id, title: this.title(saved.id), quote: saved.quote });
    this.resetSelection();
    this.reloadItems();
    this.ui?.message(saved.truncated ? this.t('savedPartial') : this.t('savedSelection'));
  }

  private playSelection(): void {
    const selected = this.selection;
    if (!selected || selected.fraction === undefined) return;
    this.resetSelection();
    this.openTrack(selected.id, selected.fraction > 0 ? { fraction: selected.fraction } : undefined);
  }

  private resetSelection(): void {
    this.selection = undefined;
    window.getSelection()?.removeAllRanges();
    this.ui?.selection(false, false);
  }

  private mark(): void {
    const value = this.snapshot;
    const id = value.ticket?.id;
    const conversation = this.adapter.id;
    if (!id || !conversation || value.position < 0.05) return;
    const body = this.adapter.body(id);
    const paragraph = body && this.mapper.at(body, value.position, value.duration);
    this.inbox.add(conversation, {
      answerId: id, title: this.title(id), seconds: value.position,
      approximation: paragraph ? paragraph.text.slice(0, 350) : undefined,
    });
    this.reloadItems();
    this.ui?.message(this.t('marked', { time: timeLabel(value.position) }));
  }

  private title(id: string): string {
    const row = this.index.get(id);
    if (!row) return this.t('historyAnswer');
    return row.title || this.t(row.userId ? 'attachmentPrompt' : 'answer');
  }

  private reloadItems(): void {
    this.items = this.adapter.id ? this.storage.items(this.adapter.id) : [];
    this.render();
  }

  private note(item: InboxItem, note: string): void {
    if (!this.adapter.id) return;
    this.follow.suspend();
    this.storage.saveItem(this.adapter.id, { ...item, note });
    if (!this.storage.available) this.ui?.message(this.t('noteVolatile'));
  }

  private remove(ids: string[]): void {
    if (!this.adapter.id) return;
    this.storage.removeItems(this.adapter.id, ids);
    this.reloadItems();
    this.ui?.message(this.t('removed', { count: ids.length }));
  }

  private openItem(item: InboxItem, play: boolean): void {
    if (play && item.seconds !== undefined) {
      const conversation = this.adapter.id;
      const seconds = item.seconds;
      void this.jump(item.answerId, item).then(found => {
        if (found && conversation === this.adapter.id) this.openTrack(item.answerId, { seconds });
      });
    } else void this.jump(item.answerId, item);
  }

  private async copy(items: InboxItem[]): Promise<void> {
    const value = combineQuestions(items, this.t);
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      this.ui?.message(this.t('copied'));
    } catch { this.ui?.showCopyText(value); }
  }
}

const flag = '__chatgptMobileReaderInstalled_v1';
const page = window as Window & { [flag]?: boolean };
if (window === window.top && !page[flag]) {
  Object.defineProperty(page, flag, { value: true });
  new MobileReader();
}
