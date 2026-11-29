import type { Playback } from '../audio/engine.ts';
import type { ChatGPTAdapter } from '../chatgpt/site.ts';
import type { TextAudioMapper } from './mapper.ts';
import type { Settings } from './storage.ts';

export class FollowReading {
  private adapter: ChatGPTAdapter;
  private map: TextAudioMapper;
  private mode: () => Settings['follow'];
  private track?: number;
  private block?: Element;
  private time = 0;
  private previousPosition = 0;
  suspended = false;

  constructor(adapter: ChatGPTAdapter, map: TextAudioMapper, mode: () => Settings['follow']) {
    this.adapter = adapter;
    this.map = map;
    this.mode = mode;
  }

  get enabled(): boolean { return this.mode() !== 'off' && !this.suspended; }

  suspend(): void { this.suspended = true; }

  reset(): void {
    this.suspended = false;
    this.track = this.block = undefined;
    this.time = this.previousPosition = 0;
  }

  update(playback: Playback): void {
    if (!this.enabled || playback.phase !== 'playing' || !playback.ticket || document.hidden) return;
    const ticket = playback.ticket;
    const changedTrack = this.track !== ticket.serial;
    const positionJump = Math.abs(this.previousPosition - playback.position) > 2.5;
    const mode = this.mode();
    this.previousPosition = playback.position;
    if (changedTrack) {
      this.track = ticket.serial;
      this.block = undefined;
    }
    if (mode === 'answer') {
      if (changedTrack) this.adapter.reveal(ticket.id);
      return;
    }
    const body = this.adapter.body(ticket.id);
    const block = body && this.map.at(body, playback.position, playback.duration)?.element;
    if (!block) { if (changedTrack) this.adapter.reveal(ticket.id); return; }
    if (block === this.block) return;
    const now = performance.now();
    if (!changedTrack && !positionJump && now - this.time < 3400) return;
    const rect = block.getBoundingClientRect();
    const height = window.visualViewport?.height ?? innerHeight;
    const insideReadingArea = rect.bottom >= height * 0.25 && rect.top < height * 0.63;
    if (changedTrack || positionJump || !insideReadingArea) {
      this.adapter.reveal(ticket.id, block, true);
      this.time = now;
    }
    this.block = block;
  }

  returnTo(playback: Playback): boolean {
    const id = playback.ticket?.id;
    if (!id) return false;
    this.suspended = false;
    const body = this.adapter.body(id);
    const block = this.mode() === 'paragraph' && body
      ? this.map.at(body, playback.position, playback.duration)?.element : undefined;
    this.block = block || undefined;
    this.track = playback.ticket?.serial;
    this.time = performance.now();
    return this.adapter.reveal(id, block || undefined, Boolean(block));
  }
}
