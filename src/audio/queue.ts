import type { ConversationIndex, Row } from '../chatgpt/index.ts';
import type { ChatGPTAdapter } from '../chatgpt/site.ts';
import type { Ticket } from './capture.ts';
import type { AudioEngine, Playback, Target } from './engine.ts';

type Notice = 'locating' | 'next-scan' | 'missing' | 'next-locate' | 'next-gap' | 'generating' | 'complete' | 'changed';

interface Intent {
  id: string;
  target?: Target;
  duration: number;
  retries: { resumed: boolean; rebuilt: boolean; loaded: boolean };
}

interface QueueOptions {
  sync(): void;
  continuous(): boolean;
  permitsNewPlayback(): boolean;
  follows(): boolean;
  canLocate(): boolean;
  changed(value: Playback): void;
  debug(event: string): void;
}

export class PlaybackQueue {
  private adapter: ChatGPTAdapter;
  private index: ConversationIndex;
  private engine: AudioEngine;
  private options: QueueOptions;
  private serial = 0;
  private currentTicket?: Ticket;
  private recent = new Map<string, Ticket>();
  private operation?: AbortController;
  private intent?: Intent;
  private waiting?: 'generating' | 'locate' | 'gap';
  private forward?: { controller: AbortController; manual: boolean };
  private searched?: { ticket: Ticket; evidence: string };
  private scheduled?: Ticket;
  private revision = 0;
  private lastPhase?: Playback['phase'];
  notice?: Notice;

  constructor(adapter: ChatGPTAdapter, index: ConversationIndex, engine: AudioEngine, options: QueueOptions) {
    this.adapter = adapter;
    this.index = index;
    this.engine = engine;
    this.options = options;
  }

  get trackId(): string | undefined { return this.intent?.id; }
  get media(): Playback { return this.engine.snapshot; }

  ticketFor(nativeId?: string): Ticket | undefined {
    if (!nativeId) return this.currentTicket;
    if (this.currentTicket && (!this.currentTicket.nativeId || this.currentTicket.nativeId === nativeId
        || this.currentTicket.nativeIds?.includes(nativeId))) return this.currentTicket;
    return this.recent.get(nativeId);
  }

  isCurrent(ticket: Ticket): boolean {
    return this.currentTicket === ticket && this.adapter.id === ticket.conversation;
  }

  reset(): void {
    this.operation?.abort();
    this.operation = undefined;
    this.currentTicket = undefined;
    this.intent = undefined;
    this.notice = this.waiting = undefined;
    this.stopForward();
    this.searched = this.scheduled = undefined;
    this.lastPhase = undefined;
    this.engine.clear();
    this.publish();
  }

  open(id: string, target?: Target, duration = 0): void {
    const value = this.engine.snapshot;
    if (this.intent?.id === id && target && ['playing', 'paused', 'buffering', 'blocked'].includes(value.phase)) {
      const position = 'seconds' in target ? target.seconds : target.fraction * value.duration;
      if (position >= 0 && ('seconds' in target || value.duration) && value.seekEnd > position + 0.2) {
        this.engine.seek(position);
        if (value.phase === 'paused' || value.phase === 'blocked') this.engine.resume();
        return;
      }
    }
    if (this.intent?.id === id && !target && this.engine.snapshot.phase !== 'ended'
        && ['playing', 'paused', 'blocked', 'buffering', 'loading'].includes(this.engine.snapshot.phase)) {
      if (this.engine.snapshot.phase === 'paused' || this.engine.snapshot.phase === 'blocked') this.engine.resume();
      return;
    }
    void this.start({ id, target, duration, retries: { resumed: false, rebuilt: false, loaded: false } }, true);
  }

  private async start(intent: Intent, allowLocate: boolean, preparedButton?: HTMLElement): Promise<void> {
    this.options.sync();
    this.reset();
    if (!this.options.permitsNewPlayback()) return;
    this.intent = intent;
    const controller = new AbortController();
    this.operation = controller;
    let row = this.index.get(intent.id);
    if (!this.adapter.id || row?.answer?.state === 'generating') {
      this.notice = 'generating'; this.publish(); return;
    }
    // Checkpoint and inbox IDs may be older than the observed window.
    if (!this.adapter.isMounted(intent.id)) {
      if (!allowLocate) { this.notice = 'missing'; this.publish(); return; }
      this.notice = 'locating';
      this.publish();
      const found = await this.adapter.navigation.locate(intent.id, controller.signal, () => this.relative(intent.id), () => this.options.sync());
      if (controller.signal.aborted) return;
      if (!found) { this.notice = 'missing'; this.publish(); return; }
      this.options.sync();
      row = this.index.get(intent.id);
    }
    if (controller.signal.aborted) return;
    const answer = row?.answer;
    if (!answer || answer.id !== intent.id || answer.state !== 'ready') {
      this.notice = answer?.state === 'generating' ? 'generating' : 'missing';
      this.publish();
      return;
    }
    let button = preparedButton?.isConnected ? preparedButton : this.adapter.readButton(intent.id);
    if (!button) {
      this.notice = 'locating';
      this.publish();
      button = await this.adapter.resolveReadButton(intent.id, controller.signal);
    }
    if (controller.signal.aborted || !this.options.permitsNewPlayback()) return;
    if (!button?.isConnected || !this.adapter.isMounted(intent.id)) {
      this.notice = 'missing'; this.publish(); return;
    }
    this.begin(answer.id, answer.nativeId, intent);
    if (!controller.signal.aborted && this.engine.snapshot.phase === 'loading') button.click();
  }

  nativeClick(id: string, stop: boolean): void {
    if (stop) {
      if (this.trackId === id) this.pause();
      return;
    }
    this.options.sync();
    const answer = this.index.get(id)?.answer;
    if (!answer || answer.state !== 'ready') return;
    this.reset();
    const intent = { id, duration: 0, retries: { resumed: false, rebuilt: false, loaded: false } };
    this.intent = intent;
    this.begin(id, answer.nativeId, intent);
  }

  private begin(id: string, nativeId: string | undefined, intent: Intent): void {
    const conversation = this.adapter.id;
    if (!conversation) return;
    this.notice = undefined;
    const nativeIds = this.index.get(id)?.answer?.nativeIds;
    const ticket = { serial: ++this.serial, conversation, id, nativeId, nativeIds };
    this.currentTicket = ticket;
    this.revision = this.index.revision;
    for (const key of nativeIds ?? (nativeId ? [nativeId] : [])) this.recent.set(key, ticket);
    while (this.recent.size > 12) this.recent.delete(this.recent.keys().next().value!);
    this.engine.begin(ticket, intent.target, intent.duration);
  }

  relative(id: string): { direction: number; ratio?: number } {
    const target = this.index.get(id);
    const mounted = this.adapter.members().map(key => this.index.get(key)).filter((row): row is Row => Boolean(row && row.group === target?.group));
    if (!target || !mounted.length) return { direction: 0 };
    const earliest = Math.min(...mounted.map(row => row.rank));
    const latest = Math.max(...mounted.map(row => row.rank));
    const direction = target.rank < earliest ? -1 : target.rank > latest ? 1 : 0;
    const ratio = this.index.complete && this.index.rows.length > 1 ? target.rank / (this.index.rows.length - 1) : undefined;
    return { direction, ratio };
  }

  refresh(): void {
    if (this.intent && this.index.invalidated(this.intent.id, this.revision) && this.notice !== 'locating') {
      this.reset();
      this.notice = 'changed';
      this.publish();
      return;
    }
    const ticket = this.currentTicket;
    if (!ticket || !this.waiting || this.forward || this.engine.snapshot.phase !== 'ended'
        || !this.options.continuous() || !this.options.permitsNewPlayback()) return;
    const next = this.index.step(ticket.id, 1);
    const needsLocate = next.kind === 'gap' || next.kind === 'track' && !next.row.mounted;
    const ready = next.kind === 'track' && next.row.mounted && this.adapter.readButton(next.row.id);
    if (ready || next.kind === 'end'
        || (needsLocate || next.kind === 'track') && this.options.canLocate() && this.searchChanged(ticket)
        || (this.waiting === 'generating' && next.kind !== 'generating')) this.scheduleAdvance(ticket);
  }

  onModeChange(): void {
    const ticket = this.currentTicket;
    if (!this.options.continuous()) {
      if (this.forward?.manual) return;
      this.stopForward();
      if (this.waiting) {
        this.waiting = this.notice = undefined;
        this.publish();
      }
      return;
    }
    if (ticket && this.engine.snapshot.phase === 'ended') {
      this.searched = undefined;
      this.scheduleAdvance(ticket);
    }
  }

  private scheduleAdvance(ticket: Ticket): void {
    if (!this.options.continuous() || this.scheduled === ticket) return;
    this.scheduled = ticket;
    queueMicrotask(() => {
      if (this.scheduled !== ticket) return;
      this.scheduled = undefined;
      if (this.isCurrent(ticket) && this.engine.snapshot.phase === 'ended' && this.options.continuous()) this.advance(1, false);
    });
  }

  onMedia(value: Playback): void {
    if (!value.ticket || !this.isCurrent(value.ticket)) return;
    this.options.changed(value);
    if (!this.isCurrent(value.ticket) || this.engine.snapshot.phase !== value.phase) return;
    if (this.lastPhase === value.phase) return;
    this.lastPhase = value.phase;
    this.options.debug(value.fault ? `${value.phase}/${value.fault}` : value.phase);
    if (value.phase === 'ended') {
      if (this.options.continuous()) this.waiting = 'gap';
      this.scheduleAdvance(value.ticket);
    }
    if (value.phase === 'error') {
      const ticket = value.ticket;
      queueMicrotask(() => this.recover(ticket));
    }
  }

  private recover(ticket: Ticket): void {
    this.options.sync();
    const value = this.engine.snapshot;
    const intent = this.intent;
    if (!intent || !this.isCurrent(ticket) || value.phase !== 'error' || value.fault === 'position'
        || !this.options.permitsNewPlayback()) return;
    const retries = intent.retries;
    if (!retries.resumed && (value.fault === 'network' || value.fault === 'interrupted')) {
      retries.resumed = true;
      if (this.engine.recoverExisting()) return;
    }
    if (!retries.rebuilt && value.fault !== 'truncated') {
      retries.rebuilt = true;
      if (this.engine.rebuild()) return;
    }
    if (!retries.loaded && (this.adapter.isMounted(intent.id) || this.options.follows())) {
      retries.loaded = true;
      void this.start({
        ...intent, duration: Math.max(value.duration, intent.duration),
        target: value.position > 0.05 ? { seconds: value.position } : intent.target,
      }, this.options.follows());
    }
  }

  advance(direction: -1 | 1, manual = true): void {
    if (manual && direction === -1 && this.forward) this.cancelLocate();
    this.advanceFromCurrent(direction, manual, true);
  }

  private advanceFromCurrent(direction: -1 | 1, manual: boolean, allowSearch: boolean): void {
    if (this.forward) return;
    const id = this.intent?.id;
    if (!id) return;
    this.options.sync();
    if (id !== this.intent?.id || (!manual && !this.options.permitsNewPlayback())) return;
    const step = this.index.step(id, direction);
    if (step.kind === 'track') {
      if (step.row.mounted && this.adapter.readButton(step.row.id) || manual && direction < 0) {
        this.open(step.row.id);
      } else {
        this.notice = 'next-locate'; this.waiting = 'locate'; this.publish();
        const ticket = this.currentTicket;
        if (ticket && allowSearch && (manual || this.options.canLocate()) && (manual || this.searchChanged(ticket))) {
          void this.searchForward(ticket, manual, step.row.id);
        }
      }
      return;
    }
    const ticket = this.currentTicket;
    if (direction === 1 && ticket && allowSearch && (manual || this.searchChanged(ticket))
        && (manual || this.options.canLocate()) && step.kind === 'gap') {
      void this.searchForward(ticket, manual);
      return;
    }
    if (direction < 0 && step.kind === 'end') return;
    this.notice = step.kind === 'generating' ? 'generating' : step.kind === 'end' ? 'complete' : 'next-gap';
    this.waiting = step.kind === 'generating' ? 'generating' : step.kind === 'gap' ? 'gap' : undefined;
    this.publish();
  }

  private searchChanged(ticket: Ticket): boolean {
    return this.searched?.ticket !== ticket || this.searched.evidence !== this.coverageKey;
  }

  private get coverageKey(): string {
    const controls = this.adapter.members().filter(id => this.adapter.readButton(id));
    return this.index.evidenceKey + JSON.stringify(controls);
  }

  private async searchForward(ticket: Ticket, manual: boolean, target?: string): Promise<void> {
    const controller = new AbortController();
    this.forward = { controller, manual };
    this.searched = { ticket, evidence: this.coverageKey };
    this.waiting = 'gap';
    this.notice = 'next-scan';
    this.publish();
    let button: HTMLElement | undefined;
    try {
      const sample = () => {
        if (!manual && !this.options.canLocate()) this.cancelLocate();
        else this.options.sync();
      };
      if (target) {
        const found = await this.adapter.navigation.locate(target, controller.signal, () => this.relative(target), sample);
        if (found && !controller.signal.aborted) button = await this.adapter.resolveReadButton(target, controller.signal);
      }
      else await this.adapter.navigation.seekFollowing(ticket.id, controller.signal, sample, () => {
        const step = this.index.step(ticket.id, 1);
        return step.kind === 'track' || step.kind === 'generating';
      }, () => this.relative(ticket.id));
    } finally {
      if (this.forward?.controller === controller) this.forward = undefined;
    }
    if (controller.signal.aborted || !this.isCurrent(ticket) || (!manual && !this.options.continuous())) return;
    // Remember the final coverage, so an idle refresh cannot start the same scan again.
    // A new window, response state or history page can wake this waiting ticket later.
    this.searched = { ticket, evidence: this.coverageKey };
    if (target && button?.isConnected && this.index.get(target)?.answer?.state === 'ready') {
      void this.start({ id: target, duration: 0, retries: { resumed: false, rebuilt: false, loaded: false } }, false, button);
      return;
    }
    this.advanceFromCurrent(1, manual, false);
  }

  private stopForward(): void {
    this.forward?.controller.abort();
    this.forward = undefined;
  }

  pause(): void {
    this.stopForward();
    this.scheduled = undefined;
    this.waiting = undefined;
    this.notice = undefined;
    if (this.engine.snapshot.phase === 'idle' && this.operation) {
      this.operation.abort();
      this.operation = undefined;
      this.publish();
      return;
    }
    if (this.engine.snapshot.phase === 'ended') this.publish();
    else this.engine.pause();
  }

  toggle(): boolean {
    const phase = this.engine.snapshot.phase;
    if (!this.intent) return false;
    if (phase === 'playing' || phase === 'loading' || phase === 'buffering' || this.locating) {
      this.pause();
    } else if (phase === 'blocked' || phase === 'paused') {
      this.engine.resume();
    } else if (this.waiting) {
      this.advance(1);
    } else if (phase === 'ended') {
      this.open(this.intent.id);
    } else this.retry();
    return true;
  }

  get locating(): boolean { return this.notice === 'locating' || Boolean(this.forward); }

  retry(): void {
    const intent = this.intent;
    if (!intent) return;
    if (this.engine.snapshot.phase === 'blocked') { this.engine.resume(); return; }
    if (this.waiting) { this.advance(1); return; }
    const value = this.engine.snapshot;
    if (value.phase === 'error' && this.engine.recoverExisting()) return;
    void this.start({
      id: intent.id, duration: value.duration || intent.duration,
      target: value.position > 0.05 ? { seconds: value.position } : intent.target,
      retries: { resumed: true, rebuilt: false, loaded: true },
    }, true);
  }

  cancelLocate(): void {
    if (this.forward) {
      this.stopForward();
      this.notice = 'next-gap';
      this.publish();
      return;
    }
    if (this.notice !== 'locating') return;
    this.operation?.abort();
    this.notice = 'missing';
    this.publish();
  }

  download(name: string): boolean { return this.engine.download(name); }
  rate(rate: number): void { this.engine.setRate(rate); }
  seek(value: number): void { this.engine.seek(value); }

  private publish(): void { this.options.changed(this.engine.snapshot); }
}
