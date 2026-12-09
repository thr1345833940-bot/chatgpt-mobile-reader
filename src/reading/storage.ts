import { validSleepMinutes, type SleepMode } from '../audio/sleep.ts';
import { isLocale, type LanguagePreference } from '../i18n/index.ts';
import { record } from '../chatgpt/index.ts';

const PREFIX = 'chatgpt-mobile-reader:v1:';
const RATES = [0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3] as const;
const FONT_SCALES = [50, 60, 70, 80, 90, 100, 110, 120, 130] as const;
export { RATES, FONT_SCALES };

export interface BallPosition {
  side: 'left' | 'right';
  fraction: number;
}

export interface Settings {
  continuous: boolean;
  follow: 'off' | 'answer' | 'paragraph';
  rate: number;
  debug: boolean;
  language: LanguagePreference;
  fontScale: typeof FONT_SCALES[number];
  sleepMinutes: number;
  sleepMode: SleepMode;
  immersive: boolean;
  playerMode: 'bar' | 'ball';
  ball: BallPosition;
}

export interface Checkpoint {
  answerId: string;
  seconds: number;
  duration: number;
}

export interface Quote { exact: string; offset: number; before: string; after: string }

export interface InboxItem {
  id: string;
  answerId: string;
  title: string;
  created: number;
  quote?: Quote;
  seconds?: number;
  approximation?: string;
  note: string;
}

const defaults: Settings = {
  continuous: false, follow: 'answer', rate: 1, debug: false, language: 'auto',
  fontScale: 100, sleepMinutes: 30, sleepMode: 'immediate',
  immersive: true, playerMode: 'bar', ball: { side: 'right', fraction: 0.4 },
};

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isString(value: unknown): value is string { return typeof value === 'string'; }

function parseItem(value: unknown): InboxItem | undefined {
  const item = record(value);
  if (!item || !isString(item.id) || !isString(item.answerId) || !isString(item.title)
      || !nonnegative(item.created) || !isString(item.note)) return;
  const quote = record(item.quote);
  return {
    id: item.id, answerId: item.answerId, title: item.title, created: item.created, note: item.note,
    approximation: isString(item.approximation) ? item.approximation : undefined,
    seconds: nonnegative(item.seconds) ? item.seconds : undefined,
    quote: quote && isString(quote.exact) && nonnegative(quote.offset) && isString(quote.before) && isString(quote.after)
      ? { exact: quote.exact, offset: quote.offset, before: quote.before, after: quote.after }
      : undefined,
  };
}

export class StorageAdapter {
  private fallback = new Map<string, string | null>();
  available = true;

  private read(key: string): unknown {
    try {
      const value = this.fallback.has(key) ? this.fallback.get(key) : localStorage.getItem(key);
      return value == null ? undefined : JSON.parse(value);
    } catch { return undefined; }
  }

  private write(key: string, data?: unknown): void {
    const value = data === undefined ? null : JSON.stringify(data);
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      this.fallback.delete(key);
    } catch {
      this.fallback.set(key, value);
      this.available = false;
    }
  }

  private itemPrefix(conversation: string): string { return PREFIX + 'inbox:' + encodeURIComponent(conversation) + ':'; }
  private checkpointKey(conversation: string): string { return PREFIX + 'playback:' + encodeURIComponent(conversation); }

  settings(): Settings {
    const value = record(this.read(PREFIX + 'settings'));
    const rate = value?.rate as typeof RATES[number];
    const fontScale = value?.fontScale as Settings['fontScale'];
    const sleepMinutes = value?.sleepMinutes;
    const ball = record(value?.ball);
    return {
      continuous: value?.continuous === true,
      follow: value?.follow === 'off' || value?.follow === 'paragraph' ? value.follow : defaults.follow,
      rate: RATES.includes(rate) ? rate : defaults.rate,
      debug: value?.debug === true,
      language: isLocale(value?.language) ? value.language : defaults.language,
      fontScale: FONT_SCALES.includes(fontScale) ? fontScale : defaults.fontScale,
      sleepMinutes: typeof sleepMinutes === 'number' && validSleepMinutes(sleepMinutes) ? sleepMinutes : defaults.sleepMinutes,
      sleepMode: value?.sleepMode === 'finish' ? 'finish' : defaults.sleepMode,
      immersive: value?.immersive !== false,
      playerMode: value?.playerMode === 'ball' ? 'ball' : defaults.playerMode,
      ball: {
        side: ball?.side === 'left' ? 'left' : defaults.ball.side,
        fraction: nonnegative(ball?.fraction) && ball.fraction <= 1 ? ball.fraction : defaults.ball.fraction,
      },
    };
  }

  saveSettings(settings: Settings): void { this.write(PREFIX + 'settings', settings); }

  checkpoint(conversation: string): Checkpoint | undefined {
    const value = record(this.read(this.checkpointKey(conversation)));
    if (typeof value?.answerId === 'string' && nonnegative(value.seconds) && nonnegative(value.duration)) {
      return { answerId: value.answerId, seconds: value.seconds, duration: value.duration };
    }
  }

  saveCheckpoint(conversation: string, value?: Checkpoint): void { this.write(this.checkpointKey(conversation), value); }

  items(conversation: string): InboxItem[] {
    const prefix = this.itemPrefix(conversation);
    const keys = new Set<string>();
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(prefix)) keys.add(key);
      }
    } catch { this.available = false; }
    for (const key of this.fallback.keys()) if (key.startsWith(prefix)) keys.add(key);
    return [...keys].map(key => parseItem(this.read(key))).filter((item): item is InboxItem => Boolean(item))
      .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id));
  }

  saveItem(conversation: string, item: InboxItem): void { this.write(this.itemPrefix(conversation) + item.id, item); }
  removeItems(conversation: string, ids: Iterable<string>): void {
    for (const id of ids) this.write(this.itemPrefix(conversation) + id);
  }

  matchesStorageChange(conversation: string, key: string | null): boolean {
    return key === null || key.startsWith(this.itemPrefix(conversation));
  }
}
