import { scrollPosition, scrollToLogical } from './navigation.ts';

const HIDDEN_CONTROL = 'data-cmr-hidden-control';
const READING_SCROLL = 'data-cmr-reading-scroll';
const READING_SURFACE = 'data-cmr-reading-surface';
export const READER_HIDDEN = `[${HIDDEN_CONTROL}]`;

export interface PageChrome {
  header?: HTMLElement;
  composer?: HTMLElement;
  scroller?: HTMLElement;
  thread?: HTMLElement;
}

export class ReadingChrome {
  private page: PageChrome = {};
  private hidden?: { header: HTMLElement; composer: HTMLElement; scroller: HTMLElement };
  private surfaces = new Set<HTMLElement>();
  private fades = new Set<HTMLElement>();

  constructor() {
    const style = document.createElement('style');
    style.textContent = `
      ${READER_HIDDEN} { display: none !important; }
      [${READING_SCROLL}] { scroll-padding-block: 0 !important; }
      [${READING_SCROLL}="positioned"] { inset-block: 0 !important; }
      [${READING_SURFACE}], [${READING_SURFACE}]::before, [${READING_SURFACE}]::after,
      [${READING_SCROLL}] [data-rail-chat-transcript] {
        mask-image: none !important;
        -webkit-mask-image: none !important;
      }
      [${READING_SURFACE}]::before, [${READING_SURFACE}]::after { background-image: none !important; }
    `;
    document.head.append(style);
  }

  startsInThread(target: EventTarget | null): boolean {
    const { thread, header, composer } = this.page;
    return target instanceof Element && Boolean(thread?.contains(target))
      && !header?.contains(target) && !composer?.contains(target)
      && !target.closest('button, [role="button"], [role="menu"], [role="dialog"], input, textarea, [contenteditable="true"]');
  }

  update(page: PageChrome, hide: boolean, anchor?: () => HTMLElement | undefined): boolean {
    this.page = page;
    const { header, composer, scroller } = page;
    const previous = this.hidden;
    const next = hide && header && composer && scroller ? { header, composer, scroller } : undefined;
    this.updateFades(next?.scroller);
    if (next?.header === previous?.header && next?.composer === previous?.composer && next?.scroller === previous?.scroller) {
      return Boolean(next);
    }

    const before = scroller && scrollPosition(scroller);
    const body = before && anchor?.();
    const top = body?.getBoundingClientRect().top;
    for (const part of ['header', 'composer'] as const) {
      if (previous?.[part] === next?.[part]) continue;
      previous?.[part].removeAttribute(HIDDEN_CONTROL);
      next?.[part].setAttribute(HIDDEN_CONTROL, '');
    }
    if (previous?.scroller !== next?.scroller) {
      previous?.scroller.removeAttribute(READING_SCROLL);
      if (next) {
        const position = getComputedStyle(next.scroller).position;
        next.scroller.setAttribute(READING_SCROLL, position === 'absolute' || position === 'fixed' ? 'positioned' : '');
      }
    }
    this.hidden = next;
    if (before) {
      const after = scrollPosition(before.element);
      if (before.max - before.logical <= 2) scrollToLogical(after, after.max);
      else if (before.logical <= 2) scrollToLogical(after, 0);
      else if (body?.isConnected && top !== undefined) {
        scrollToLogical(after, after.logical + body.getBoundingClientRect().top - top);
      }
    }
    return Boolean(next);
  }

  private updateFades(scroller?: HTMLElement): void {
    const surfaces = new Set<HTMLElement>();
    const fades = new Set<HTMLElement>();
    const box = scroller?.getBoundingClientRect();
    let node = scroller;
    // Fade masks can be on the scroller or a narrow wrapper, and the top overlay
    // can be its sibling. Keep this bounded to the conversation's outer layers.
    for (let depth = 0; node && box && depth < 4; depth++, node = node.parentElement ?? undefined) {
      if (node === document.body || node === document.documentElement || node.getBoundingClientRect().width > box.width + 24) break;
      surfaces.add(node);
      for (const child of node.children) {
        if (!(child instanceof HTMLElement) || child.contains(scroller!) || child.textContent?.trim()
            || child.querySelector('button,a,input,textarea,[contenteditable]')) continue;
        const style = getComputedStyle(child);
        if (!/gradient/.test(style.backgroundImage) || !/^(absolute|fixed)$/.test(style.position)
            || style.pointerEvents !== 'none') continue;
        if (this.fades.has(child)) { fades.add(child); continue; }
        const rect = child.getBoundingClientRect();
        if (rect.width >= box.width * 0.75 && rect.height > 0 && rect.height <= 180
            && Math.abs(rect.top - box.top) <= 96) fades.add(child);
      }
    }
    for (const old of this.surfaces) if (!surfaces.has(old)) old.removeAttribute(READING_SURFACE);
    for (const next of surfaces) if (!this.surfaces.has(next)) next.setAttribute(READING_SURFACE, '');
    for (const old of this.fades) if (!fades.has(old)) old.removeAttribute(HIDDEN_CONTROL);
    for (const next of fades) if (!this.fades.has(next)) next.setAttribute(HIDDEN_CONTROL, '');
    this.surfaces = surfaces;
    this.fades = fades;
  }
}
