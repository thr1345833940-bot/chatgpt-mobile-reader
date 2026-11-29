import type { Playback } from './engine.ts';

export const MAX_SLEEP_MINUTES = 720;
export type SleepMode = 'immediate' | 'finish';

export type SleepView =
  | { kind: 'off' | 'finishing' | 'stopped' }
  | { kind: 'countdown'; seconds: number };

type SleepState =
  | { kind: 'off' | 'stopped' }
  | { kind: 'countdown'; deadline: number; mode: SleepMode }
  | { kind: 'finishing'; serial: number };

export function validSleepMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_SLEEP_MINUTES;
}

export function isActivePlayback(phase: Playback['phase']): boolean {
  return phase === 'playing' || phase === 'buffering' || phase === 'loading';
}

/** A wall-clock deadline that also gates queue work when background timers run late. */
export class SleepTimer {
  private state: SleepState = { kind: 'off' };

  get counting(): boolean { return this.state.kind === 'countdown'; }
  get allowsAutomatic(): boolean { return this.state.kind === 'off' || this.counting; }

  start(minutes: number, mode: SleepMode, now = Date.now()): boolean {
    if (!validSleepMinutes(minutes)) return false;
    this.state = { kind: 'countdown', deadline: now + minutes * 60_000, mode };
    return true;
  }

  clear(): void { this.state = { kind: 'off' }; }

  view(now = Date.now()): SleepView {
    const state = this.state;
    return state.kind === 'countdown'
      ? { kind: 'countdown', seconds: Math.max(0, Math.ceil((state.deadline - now) / 1000)) }
      : { kind: state.kind };
  }

  /** Return true when the caller must cancel pending queue work and pause. */
  observe(value: Playback, now = Date.now()): boolean {
    const state = this.state;
    if (state.kind === 'countdown' && now >= state.deadline) {
      if (state.mode === 'finish' && value.ticket && isActivePlayback(value.phase)) {
        this.state = { kind: 'finishing', serial: value.ticket.serial };
        return false;
      }
      this.state = { kind: 'stopped' };
      return true;
    }
    if (state.kind === 'finishing'
      && (value.ticket?.serial !== state.serial || !isActivePlayback(value.phase))) {
      this.state = { kind: 'stopped' };
    }
    return false;
  }
}
