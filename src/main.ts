import { NativeAudioCapture } from './audio/capture.ts';
import { AudioEngine, type Playback, type Target } from './audio/engine.ts';
import { PlaybackQueue } from './audio/queue.ts';
import { ChatGPTAdapter } from './chatgpt/site.ts';
import { ConversationIndex, type BranchMessage } from './chatgpt/index.ts';
import { FollowReading } from './reading/follow.ts';
import { combineQuestions, quoteElement, quoteSelection, ReadingInbox, timeLabel } from './reading/inbox.ts';
import { TextAudioMapper } from './reading/mapper.ts';
import { type InboxItem, type Quote, type Settings, StorageAdapter } from './reading/storage.ts';
import { MobileUI } from './ui/mobile.ts';

interface SavedSelection { id: string; quote: Quote; fraction?: number; truncated: boolean }
const FAULT = {
  startup: '站点尚未启动朗读，请原位置重试。',
  interrupted: '朗读意外停止，已保留播放位置。',
  network: '网络或缓冲超时，已保留播放位置。',
  decoder: '音频解码失败，已保留播放位置。',
  source: '原音频已卸载，点按可重试。',
  truncated: '音频可能提前结束，已保留位置。',
  position: '该音频未能定位到保存位置。',
};
const NOTICE = {
  locating: '正在定位原文和原生朗读按钮…',
  missing: '回答或原生朗读入口暂时无法定位。',
  'next-locate': '下一条尚未挂载，点按定位并继续。',
  'next-gap': '当前索引缺少相邻回答，请加载历史或滚动后重查。',
  generating: '正在等待回答生成或准备好朗读。',
  complete: '已播到当前分支末尾。',
  changed: '当前对话分支已变化，请重新选择回答。',
};

class MobileReader {
  private adapter = new ChatGPTAdapter();
  private index = new ConversationIndex();
  private storage = new StorageAdapter();
  private inbox = new ReadingInbox(this.storage);
  private mapper = new TextAudioMapper();
  private settings = this.storage.settings();
  private follow = new FollowReading(this.adapter, this.mapper, () => this.settings.follow);
  private capture: NativeAudioCapture = new NativeAudioCapture({
    ticket: messageId => this.queue.ticketFor(messageId),
    isCurrent: ticket => this.queue.isCurrent(ticket),
    attach: media => this.engine.attach(media),
    rejected: (ticket, audio, error) => this.engine.rejected(ticket, audio, error),
    history: (id, branch) => this.nativeHistory(id, branch),
  });
  private engine: AudioEngine = new AudioEngine(this.capture, value => this.queue.onMedia(value));
  private queue: PlaybackQueue = new PlaybackQueue(this.adapter, this.index, this.engine, {
    sync: () => this.refresh(),
    continuous: () => this.settings.continuous,
    follows: () => this.follow.enabled && !this.ui?.hasPanel,
    changed: value => this.changed(value),
    debug: event => { if (this.settings.debug) console.debug('[ChatGPT Mobile Reader] ' + event); },
  });
  private ui?: MobileUI;
  private snapshot: Playback = this.engine.snapshot;
  private pendingBranches = new Map<string, BranchMessage[]>();
  private items: InboxItem[] = [];
  private reading?: string;
  private syncing = false;
  private frame?: number;
  private selectionTimer?: number;
  private selection?: SavedSelection;
  private movement?: AbortController;
  private scanning = false;
  private lastPositionSaved = 0;
  private saveKey?: string;
  private mediaControls = false;
  private mediaPhase?: Playback['phase'];

  constructor() {
    this.capture.install();
    if (document.body) this.mount();
    else document.addEventListener('DOMContentLoaded', () => this.mount(), { once: true });
  }

  private mount(): void {
    this.ui = new MobileUI({
      toggle: () => this.toggle(),
      move: delta => { this.stopMovement(); this.queue.advance(delta); },
      seek: seconds => this.queue.seek(seconds),
      rate: rate => { this.updateSettings({ rate }); this.queue.rate(rate); },
      continuous: () => this.updateSettings({ continuous: !this.settings.continuous }),
      follow: follow => {
        this.updateSettings({ follow });
        if (follow !== 'off' && this.queue.trackId) void this.returnTo();
        else if (follow === 'off') this.follow.reset();
      },
      debug: debug => this.updateSettings({ debug }),
      returnTo: () => void this.returnTo(),
      retry: () => { this.stopMovement(); this.queue.retry(); },
      download: () => {
        const row = this.queue.trackId && this.index.get(this.queue.trackId);
        if (!this.queue.download(row ? `ChatGPT-回答-${row.number}` : 'ChatGPT-朗读')) this.ui?.message('音频还未完整留存。');
      },
      mark: () => this.mark(),
      selectSave: () => this.saveSelection(),
      selectPlay: () => this.playSelection(),
      jump: row => void this.jump(row.userId ?? row.id),
      play: row => { if (row.answer) this.openTrack(row.answer.id); },
      scan: () => void this.scan(),
      openItem: (item, play) => this.openItem(item, play),
      note: (item, note) => this.note(item, note),
      remove: ids => this.remove(ids),
      copy: items => void this.copy(items),
      fill: items => {
        if (this.adapter.fillDraft(combineQuestions(items))) this.ui?.message('已填入草稿。');
        else this.ui?.message('当前页面没有可写入的输入框，请使用复制问题。');
      },
    });
    this.adapter.watch(() => this.routeChanged(), () => this.refresh());
    this.reloadItems();
    this.queue.rate(this.settings.rate);
    this.refresh();
    this.installInteractionListeners();
  }

  private installInteractionListeners(): void {
    document.addEventListener('click', event => {
      if (!event.isTrusted || !this.adapter.id || this.ui?.owns(event)) return;
      const action = this.adapter.clickedAction(event);
      if (action) {
        this.refresh();
        this.stopMovement();
        this.queue.nativeClick(action.id, action.stop);
      }
    }, true);
    document.addEventListener('selectionchange', () => this.syncSelection());
    const suspend = (event: Event) => {
      if (this.ui?.owns(event) || this.ui?.hasPanel) return;
      this.follow.suspend();
      this.stopMovement();
      this.queue.cancelLocate();
      this.render();
    };
    document.addEventListener('wheel', suspend, { capture: true, passive: true });
    let start: { x: number; y: number } | undefined;
    document.addEventListener('touchstart', event => {
      const touch = event.touches[0];
      start = touch ? { x: touch.clientX, y: touch.clientY } : undefined;
    }, { passive: true });
    document.addEventListener('touchmove', event => {
      const touch = event.touches[0];
      if (start && touch && Math.hypot(touch.clientY - start.y, touch.clientX - start.x) > 12) {
        start = undefined;
        suspend(event);
      }
    }, { passive: true });
    document.addEventListener('keydown', event => {
      if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(event.key)
          && !(event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]'))) suspend(event);
    });
    document.addEventListener('scroll', () => this.render(), { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.savePosition(this.snapshot, true);
      else this.refresh();
    });
    window.addEventListener('pagehide', () => {
      this.savePosition(this.snapshot, true);
      this.queue.reset();
      this.stopMovement();
    });
    window.addEventListener('storage', event => {
      if (this.adapter.id && this.storage.matchesStorageChange(this.adapter.id, event.key)) this.reloadItems();
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.ui?.layout(this.adapter.composer()));
  }

  private nativeHistory(id: string, branch: BranchMessage[]): void {
    this.pendingBranches.set(id, branch);
    while (this.pendingBranches.size > 2) this.pendingBranches.delete(this.pendingBranches.keys().next().value!);
    if (id === this.adapter.id) this.refresh();
  }

  private routeChanged(): void {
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
      const branch = this.pendingBranches.get(this.adapter.id);
      if (branch) {
        this.index.offer(branch);
        this.pendingBranches.delete(this.adapter.id);
      }
      const page = this.adapter.snapshot();
      this.index.update(page.turns, page.busy, page.newest);
      this.queue.refresh();
      this.ui?.layout(this.adapter.composer());
      this.render();
    } finally { this.syncing = false; }
  }

  private changed(value: Playback): void {
    this.snapshot = value;
    if (!this.ui?.hasPanel) this.follow.update(value);
    this.savePosition(value);
    this.updateMediaControls(value);
    this.render();
  }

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
        play: () => { if (this.queue.media.phase !== 'playing') this.queue.toggle(); },
        pause: () => this.queue.pause(),
        seekbackward: action => this.queue.seek(this.queue.media.position - (action.seekOffset ?? 10)),
        seekforward: action => this.queue.seek(this.queue.media.position + (action.seekOffset ?? 10)),
        seekto: action => { if (action.seekTime !== undefined) this.queue.seek(action.seekTime); },
        previoustrack: () => this.queue.advance(-1),
        nexttrack: () => this.queue.advance(1),
      };
      for (const [action, handler] of Object.entries(handlers)) {
        try { session.setActionHandler(action as MediaSessionAction, handler); } catch { /* Optional platform action. */ }
      }
      if (typeof MediaMetadata !== 'undefined') session.metadata = new MediaMetadata({ title: 'ChatGPT 朗读' });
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
    if (this.queue.notice) return NOTICE[this.queue.notice];
    if (value.phase === 'blocked') return '浏览器需要一次点按才能继续播放。';
    if (value.fault) return FAULT[value.fault];
    if (value.phase === 'loading') return '正在载入原生音频…';
    if (value.phase === 'buffering') return '正在缓冲…';
    if (value.phase === 'ended') return '本条朗读结束。';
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
      const title = row ? `${row.number}. ${row.title}` : track || bookmark ? '历史回答' : '阅读器';
      const value = this.snapshot;
      const canRetry = ['error', 'blocked'].includes(value.phase)
        || ['missing', 'next-locate', 'next-gap'].includes(this.queue.notice ?? '');
      this.ui?.render({
        id, title, state: value, settings: this.settings,
        status: this.currentStatus() || (bookmark ? `继续上次播放 · ${timeLabel(bookmark.seconds)}` : ''),
        canRetry, canReturn: Boolean(track), canStart: Boolean(track || bookmark || this.index.rows.some(entry => entry.answer?.state === 'ready')),
        suspended: this.follow.suspended && this.settings.follow !== 'off',
        rows: this.index.rows, playing: track, browsing: this.reading, complete: this.index.complete,
        scanning: this.scanning, items: this.items, storageAvailable: this.storage.available,
      });
    });
  }

  private toggle(): void {
    const id = this.adapter.id;
    if (!id) return;
    this.stopMovement();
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
    this.queue.open(id, target, duration);
  }

  private updateSettings(change: Partial<Settings>): void {
    this.settings = { ...this.settings, ...change };
    this.storage.saveSettings(this.settings);
    this.render();
  }

  private stopMovement(): void {
    this.movement?.abort();
    this.movement = undefined;
    this.scanning = false;
  }

  private async scan(): Promise<void> {
    if (this.scanning) { this.stopMovement(); this.render(); return; }
    this.stopMovement();
    this.scanning = true;
    const controller = new AbortController();
    this.movement = controller;
    this.render();
    try {
      await this.adapter.loadOlder(controller.signal);
      if (!controller.signal.aborted) this.ui?.message('已更新目录中的可见历史。');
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
    this.ui?.message('正在滚动查找原文…');
    const found = await this.adapter.locate(id, controller.signal, () => this.queue.relative(id));
    if (controller.signal.aborted) return false;
    this.movement = undefined;
    if (!found) this.ui?.message('暂时找不到原文。请加载更早消息或切换回原来的分支。');
    return found;
  }

  private async jump(id: string, item?: InboxItem): Promise<boolean> {
    this.follow.suspend();
    this.render();
    const found = await this.position(id);
    if (!found) return false;
    const body = this.adapter.body(id);
    const target = body && item?.quote ? quoteElement(body, item.quote)
      : body && item?.seconds !== undefined && this.snapshot.ticket?.id === id
        ? this.mapper.at(body, item.seconds, this.snapshot.duration)?.element : undefined;
    this.adapter.reveal(id, target, Boolean(target));
    if (item?.quote && !target) this.ui?.message('已回到原回答，选区文字可能已修改。');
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
    this.ui?.message(saved.truncated ? '已暂存选区前 6000 个字符。' : '已暂存选中文字。');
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
    this.ui?.message(`已标记 ${timeLabel(value.position)}。`);
  }

  private title(id: string): string { return this.index.get(id)?.title ?? '历史回答'; }

  private reloadItems(): void {
    this.items = this.adapter.id ? this.storage.items(this.adapter.id) : [];
    this.render();
  }

  private note(item: InboxItem, note: string): void {
    if (!this.adapter.id) return;
    this.follow.suspend();
    this.storage.saveItem(this.adapter.id, { ...item, note });
    if (!this.storage.available) this.ui?.message('批注暂时只能保存在当前页面。');
  }

  private remove(ids: string[]): void {
    if (!this.adapter.id) return;
    this.storage.removeItems(this.adapter.id, ids);
    this.reloadItems();
    this.ui?.message(`已删除 ${ids.length} 条暂存。`);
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
    const value = combineQuestions(items);
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      this.ui?.message('已复制问题列表。');
    } catch { this.ui?.showCopyText(value); }
  }
}

const flag = '__chatgptMobileReaderInstalled_v1';
const page = window as Window & { [flag]?: boolean };
if (window === window.top && !page[flag]) {
  Object.defineProperty(page, flag, { value: true });
  new MobileReader();
}
