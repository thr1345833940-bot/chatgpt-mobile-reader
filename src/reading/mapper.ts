const BLOCKS = 'p,li,blockquote,h1,h2,h3,h4,h5,h6,dd,dt';
const SKIP = 'pre,table,button,[aria-hidden="true"],[hidden]';

interface Segment { element: HTMLElement; start: number; end: number; text: string }

export function speechWeight(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const latin = text.match(/[\p{Script=Latin}]+(?:['’-][\p{Script=Latin}]+)*/gu) ?? [];
  const numbers = text.match(/\p{Number}+/gu) ?? [];
  const pauses = text.match(/[.!?。！？；;：:\n]/g)?.length ?? 0;
  const clauses = text.match(/[,，、]/g)?.length ?? 0;
  return cjk + latin.reduce((weight, word) => weight + Math.max(1.32, word.length * 0.38), 0)
    + numbers.reduce((weight, number) => weight + Math.max(1.8, number.length * 0.84), 0)
    + pauses * 2.7 + clauses * 1.35;
}

export class TextAudioMapper {
  private cache = new WeakMap<HTMLElement, Segment[]>();

  private segments(body: HTMLElement): Segment[] {
    const cached = this.cache.get(body);
    if (cached?.every(segment => body.contains(segment.element))) return cached;
    const blocks = [...body.querySelectorAll<HTMLElement>(BLOCKS)]
      .filter(element => !element.closest(SKIP) && !element.querySelector(BLOCKS));
    let total = 0;
    const segments: Segment[] = [];
    for (const element of blocks.length ? blocks : [body]) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
        acceptNode: node => node.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
      });
      const chunks: string[] = [];
      while (walker.nextNode()) chunks.push(walker.currentNode.textContent ?? '');
      const text = chunks.join(' ').trim();
      if (!text) continue;
      const weight = Math.max(1, speechWeight(text)) + 1.5;
      segments.push({ element, start: total, end: total + weight, text });
      total += weight;
    }
    if (total > 0) for (const segment of segments) { segment.start /= total; segment.end /= total; }
    this.cache.set(body, segments);
    return segments;
  }

  at(body: HTMLElement, seconds: number, duration: number): Segment | undefined {
    if (!(duration > 0) || !Number.isFinite(seconds)) return;
    const segments = this.segments(body);
    const ratio = Math.max(0, Math.min(1, seconds / duration));
    return segments.find(segment => ratio < segment.end) ?? segments.at(-1);
  }

  fromSelection(body: HTMLElement, node: Node): number | undefined {
    const target = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    return this.segments(body).find(segment => target && segment.element.contains(target))?.start;
  }
}
