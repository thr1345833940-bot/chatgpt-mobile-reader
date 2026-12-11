import type { Turn } from './index.ts';

const MAX_WINDOWS = 8;
const MAX_TURNS = 4_000;

export function turnReplaced(before: Turn, after: Turn): boolean {
  if (before.key !== after.key) return true;
  if (before.user && after.user && (before.user.id !== after.user.id || before.user.text !== after.user.text)) return true;
  if (!before.answer || !after.answer) return false;
  if (before.answer.id !== after.answer.id && !before.answer.nativeIds?.includes(after.answer.id)
      && !after.answer.nativeIds?.includes(before.answer.id)) return true;
  return before.answer.state === 'ready' && after.answer.state === 'ready'
    && before.answer.text !== after.answer.text;
}

export function keepObservedMessages(before: Turn | undefined, after: Turn): Turn {
  if (!before || turnReplaced(before, after)) return after;
  return { ...after, user: after.user ?? before.user, answer: after.answer ?? before.answer };
}

function merge(previous: Turn[], next: Turn[], offset: number) {
  let conflict = -1;
  for (let index = Math.max(0, offset); index < Math.min(previous.length, offset + next.length); index++) {
    if (turnReplaced(previous[index], next[index - offset])) {
      conflict = index;
      break;
    }
  }
  const prefix = offset > 0 ? previous.slice(0, offset) : [];
  const suffix = conflict < 0 ? previous.slice(offset + next.length) : [];
  const overlap = next.map((turn, index) => {
    const position = index + offset;
    return conflict >= 0 && position >= conflict ? turn : keepObservedMessages(previous[position], turn);
  });
  return { turns: [...prefix, ...overlap, ...suffix], discarded: conflict < 0 ? [] : previous.slice(conflict) };
}

/** Mounted windows with no global ordinals can only be joined through a shared turn. */
export class ObservedWindows {
  private windows: Turn[][] = [];
  current: Turn[] = [];

  get segments(): readonly Turn[][] { return this.windows; }

  clear(): void {
    this.windows = [];
    this.current = [];
  }

  observe(turns: Turn[]): Turn[] {
    if (!turns.length) return [];
    let current = turns;
    const remaining = [...this.windows];
    let discarded: Turn[] = [];
    while (remaining.length) {
      const positions = new Map(current.map((turn, index) => [turn.key, index]));
      const index = remaining.findIndex(window => window.some(turn => positions.has(turn.key)));
      if (index < 0) break;
      const [previous] = remaining.splice(index, 1);
      const common = previous.findIndex(turn => positions.has(turn.key));
      const offset = common - positions.get(previous[common].key)!;
      const result = merge(previous, current, offset);
      current = result.turns;
      if (result.discarded.length) {
        discarded = [...result.discarded, ...remaining.flat()];
        remaining.length = 0;
      }
    }
    // Keep the vicinity of the live window if a chat is larger than the cache.
    if (current.length > MAX_TURNS) {
      const start = Math.max(0, Math.min(current.length - MAX_TURNS,
        current.findIndex(turn => turn.key === turns[0].key) - Math.floor(MAX_TURNS / 2)));
      current = current.slice(start, start + MAX_TURNS);
    }
    this.windows = [...remaining.slice(1 - MAX_WINDOWS), current];
    this.current = current;
    return discarded;
  }
}
