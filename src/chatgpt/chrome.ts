import { scrollPosition, scrollToLogical } from './navigation.ts';

const HIDDEN_CONTROL = 'data-cmr-hidden-control';
const READING_SCROLL = 'data-cmr-reading-scroll';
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

  constructor() {
    const style = document.createElement('style');
    style.textContent = `
      ${READER_HIDDEN} { display: none !important; }
      [${READING_SCROLL}] { scroll-padding-block: 0 !important; }
      [${READING_SCROLL}="positioned"] { inset-block: 0 !important; }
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
}
