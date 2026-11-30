export type NavigationTarget = 'previous' | 'next' | 'start' | 'end';
export type Direction = -1 | 1;
export type NavigationResult = 'found' | 'edge' | 'incomplete';
type Sample = () => void;

export const POSITION_MARGIN = 18;
const STEP_DELAY = 90;
const OLDER_SETTLE = 3_600;
const NEWER_SETTLE = 320;
const NAVIGATION_BUDGET = 55_000;
const CONTINUATION_BUDGET = 9_000;

export interface ScrollPosition {
  element: HTMLElement;
  reverse: boolean;
  max: number;
  logical: number;
  top: number;
  height: number;
}

interface Prompt {
  id: string;
  body: HTMLElement;
}

interface Source {
  viewport(): ScrollPosition | undefined;
  readingInset(position: ScrollPosition): number;
  prompts(): Prompt[];
  windowKey(): string;
  coversViewport(position: ScrollPosition): boolean;
  body(id: string): HTMLElement | undefined;
}

interface Frame {
  position: ScrollPosition;
  key: string;
}

export function scrollPosition(element: HTMLElement): ScrollPosition {
  const reverse = getComputedStyle(element).flexDirection === 'column-reverse';
  const height = element.clientHeight;
  const max = Math.max(0, element.scrollHeight - height);
  const logical = Math.max(0, Math.min(max, reverse ? max + element.scrollTop : element.scrollTop));
  const top = element === document.scrollingElement ? 0 : element.getBoundingClientRect().top + element.clientTop;
  return { element, reverse, max, logical, top, height };
}

export function scrollToLogical({ element, reverse, max }: ScrollPosition, value: number): void {
  element.scrollTo({ top: Math.max(0, Math.min(max, value)) - (reverse ? max : 0), behavior: 'instant' });
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = window.setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

function atEdge(position: ScrollPosition, direction: Direction): boolean {
  return direction < 0 ? position.logical <= 2 : position.max - position.logical <= 2;
}

function stride(position: ScrollPosition): number { return Math.max(1, position.height * 0.8); }

function windowChanged(before: Frame, after: Frame): boolean {
  return before.key !== after.key || Math.abs(before.position.max - after.position.max) > 2;
}

export class ConversationNavigation {
  private source: Source;
  private focus?: { id: string; element: HTMLElement; logical: number };

  constructor(source: Source) { this.source = source; }

  clearFocus(): void { this.focus = undefined; }

  private frame(element?: HTMLElement): Frame | undefined {
    const position = this.source.viewport();
    if (!position || position.height < 1 || (element && position.element !== element)) return;
    return { position, key: this.source.windowKey() };
  }

  private async materialize(element: HTMLElement, signal: AbortSignal, sample: Sample): Promise<Frame | undefined> {
    let frame: Frame | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      await wait(STEP_DELAY, signal);
      if (signal.aborted) return;
      sample();
      frame = this.frame(element);
      if (!frame || this.source.coversViewport(frame.position)) return frame;
    }
    return frame;
  }

  async go(target: NavigationTarget, signal: AbortSignal, sample: Sample,
    knownEdge: () => boolean): Promise<NavigationResult> {
    const deadline = performance.now() + NAVIGATION_BUDGET;
    if (target === 'previous' || target === 'next') {
      return this.adjacent(target === 'previous' ? -1 : 1, deadline, signal, sample);
    }
    this.clearFocus();
    const reached = await this.holdEdge(target === 'start' ? -1 : 1, deadline, signal, sample, knownEdge);
    return reached && this.source.windowKey() ? 'edge' : 'incomplete';
  }

  private async adjacent(direction: Direction, deadline: number, signal: AbortSignal, sample: Sample): Promise<NavigationResult> {
    let frame = this.frame();
    if (!frame || signal.aborted) return 'incomplete';
    const element = frame.position.element;
    const focus = this.focus;
    const focused = focus?.element === element && Math.abs(focus.logical - frame.position.logical) < 3
      ? this.source.body(focus.id) : undefined;
    const originInset = atEdge(frame.position, -1) ? POSITION_MARGIN : this.source.readingInset(frame.position);
    const origin = focused?.getBoundingClientRect().top ?? frame.position.top + originInset;
    // The reading position, and prompts already on the opposite side of it, are never selected.
    const exclude = new Set(this.source.prompts().filter(prompt =>
      (prompt.body.getBoundingClientRect().top - origin) * direction <= 6).map(prompt => prompt.id));
    this.clearFocus();
    let lastChange = performance.now();
    while (!signal.aborted && performance.now() < deadline) {
      const before = frame;
      const { position } = before;
      const candidate = this.promptInView(position, direction, exclude);
      if (candidate) {
        const offset = candidate.body.getBoundingClientRect().top - position.top;
        scrollToLogical(position, position.logical + offset - this.source.readingInset(position));
        const final = this.source.viewport();
        if (final) this.focus = { id: candidate.id, element, logical: final.logical };
        return 'found';
      }

      const edge = atEdge(position, direction);
      if (edge && performance.now() - lastChange >= (direction < 0 ? OLDER_SETTLE : NEWER_SETTLE)) return 'edge';
      scrollToLogical(position, position.logical + direction * stride(position));
      const observed = await this.materialize(element, signal, sample);
      if (!observed) break;
      const growth = observed.position.max - position.max;
      // If prepending moved the viewport without preserving its anchor, scan back from that anchor.
      if (direction < 0 && edge && growth > stride(position) && atEdge(observed.position, direction)) {
        scrollToLogical(observed.position, growth);
        const anchored = await this.materialize(element, signal, sample);
        if (!anchored) break;
        frame = anchored;
      } else frame = observed;
      if (!edge || windowChanged(before, frame) || growth > 2
          || Math.abs(frame.position.logical - position.logical) > 2) lastChange = performance.now();
    }
    return 'incomplete';
  }

  private promptInView(position: ScrollPosition, direction: Direction, excluded: Set<string>): Prompt | undefined {
    let nearest: Prompt | undefined;
    let best = Infinity;
    for (const prompt of this.source.prompts()) {
      if (excluded.has(prompt.id)) continue;
      const top = prompt.body.getBoundingClientRect().top - position.top;
      if (top < -2 || top >= position.height) continue;
      if (top * direction < best) { best = top * direction; nearest = prompt; }
    }
    return nearest;
  }

  /** Stay at the native edge until prepends stop. Native scroll anchoring can move the edge. */
  private async holdEdge(direction: Direction, deadline: number, signal: AbortSignal, sample: Sample,
    stop: () => boolean): Promise<boolean> {
    let frame = this.frame();
    if (!frame) return false;
    const element = frame.position.element;
    let lastChange = performance.now();
    while (!signal.aborted && performance.now() < deadline) {
      const { position } = frame;
      if (atEdge(position, direction) && (stop()
        || performance.now() - lastChange >= (direction < 0 ? OLDER_SETTLE : NEWER_SETTLE))) return true;
      scrollToLogical(position, direction < 0 ? 0 : position.max);
      await wait(STEP_DELAY, signal);
      if (signal.aborted) break;
      sample();
      const next = this.frame(element);
      if (!next) return false;
      if (!atEdge(position, direction) || windowChanged(frame, next)) lastChange = performance.now();
      frame = next;
    }
    return false;
  }

  async locate(id: string, signal: AbortSignal, relative: () => { direction: number; ratio?: number },
    sample: Sample, budget = NAVIGATION_BUDGET): Promise<boolean> {
    if (signal.aborted) return false;
    if (this.source.body(id)) return true;
    let frame = this.frame();
    if (!frame) return false;
    const element = frame.position.element;
    const deadline = performance.now() + budget;
    let fallback: Direction = -1;
    let ratioUsed = false;
    let stuckSince = performance.now();
    while (!signal.aborted && performance.now() < deadline) {
      if (this.source.body(id)) return true;
      const { position } = frame;
      const hint = relative();
      const direction = hint.direction < 0 ? -1 : hint.direction > 0 ? 1 : fallback;
      if (!ratioUsed && hint.ratio !== undefined) {
        ratioUsed = true;
        scrollToLogical(position, position.max * hint.ratio);
      } else if (atEdge(position, direction)
          && performance.now() - stuckSince >= (direction < 0 ? OLDER_SETTLE : NEWER_SETTLE)) {
        if (hint.direction || fallback > 0) break;
        fallback = 1;
        stuckSince = performance.now();
        continue;
      } else scrollToLogical(position, position.logical + direction * stride(position));

      const next = await this.materialize(element, signal, sample);
      if (!next) return false;
      if (windowChanged(frame, next) || Math.abs(position.logical - next.position.logical) > 2) stuckSince = performance.now();
      frame = next;
    }
    return !signal.aborted && Boolean(this.source.body(id));
  }

  /** Probe the next mounted window from the reply that just finished. */
  async seekFollowing(id: string, signal: AbortSignal, sample: Sample, ready: () => boolean,
    relative: () => { direction: number; ratio?: number }): Promise<void> {
    if (signal.aborted || ready()) return;
    const deadline = performance.now() + CONTINUATION_BUDGET;
    if (!(await this.locate(id, signal, relative, sample, 4_000))) return;
    const source = this.source.body(id);
    let frame = this.frame();
    if (!source || !frame || signal.aborted) return;
    const element = frame.position.element;
    const nearTail = source.getBoundingClientRect().bottom - frame.position.top - frame.position.height * 0.55;
    if (nearTail > 3) {
      scrollToLogical(frame.position, frame.position.logical + nearTail);
      frame = await this.materialize(element, signal, sample);
    }
    let changedAt = performance.now();
    while (frame && !signal.aborted && performance.now() < deadline && !ready()) {
      const position = frame.position;
      const step = Math.max(1, Math.min(180, position.height * 0.45));
      scrollToLogical(position, position.logical + step);
      const next = await this.materialize(element, signal, sample);
      if (!next) return;
      if (windowChanged(frame, next) || Math.abs(next.position.logical - position.logical) > 2) changedAt = performance.now();
      else if (performance.now() - changedAt >= 900) return;
      frame = next;
    }
  }

  /** Materialize earlier pages, then sample overlapping viewports and put the reader back. */
  async scan(anchor: string | undefined, signal: AbortSignal, sample: Sample, complete: () => boolean,
    relative: (id: string) => { direction: number; ratio?: number }): Promise<void> {
    const start = this.frame();
    if (!start || signal.aborted) return;
    this.clearFocus();
    const element = start.position.element;
    const anchorTop = anchor ? this.source.body(anchor)?.getBoundingClientRect().top : undefined;
    const distanceFromEnd = start.position.max - start.position.logical;
    const deadline = performance.now() + NAVIGATION_BUDGET;
    const oldest = await this.holdEdge(-1, deadline, signal, sample, complete);
    if (signal.aborted) return;
    let frame = this.frame(element);
    let stalled = 0;
    while (frame && oldest && !signal.aborted && !complete() && performance.now() < deadline) {
      const { position } = frame;
      if (atEdge(position, 1) || stalled >= 3) break;
      scrollToLogical(position, position.logical + stride(position));
      const next = await this.materialize(element, signal, sample);
      if (!next) return;
      stalled = !windowChanged(frame, next) && Math.abs(next.position.logical - position.logical) < 2 ? stalled + 1 : 0;
      frame = next;
    }
    if (!frame || signal.aborted) return;
    scrollToLogical(frame.position, frame.position.max - distanceFromEnd);
    if (!(await this.materialize(element, signal, sample))) return;
    if (anchor === undefined || anchorTop === undefined) return;
    if (!(await this.locate(anchor, signal, () => relative(anchor), sample, 4_000))) return;
    const restored = this.frame(element);
    const body = this.source.body(anchor);
    if (restored && body) {
      scrollToLogical(restored.position, restored.position.logical + body.getBoundingClientRect().top - anchorTop);
    }
  }
}
