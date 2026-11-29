import type { Translate } from '../i18n/index.ts';
import type { InboxItem, Quote, StorageAdapter } from './storage.ts';

const MAX_QUOTE = 6000;
const CONTEXT = 60;

export function quoteSelection(body: HTMLElement, range: Range): Quote | undefined {
  const raw = range.toString();
  const exact = raw.trim().slice(0, MAX_QUOTE);
  if (!exact) return;
  const preceding = document.createRange();
  preceding.selectNodeContents(body);
  preceding.setEnd(range.startContainer, range.startOffset);
  const offset = preceding.toString().length + raw.length - raw.trimStart().length;
  const full = body.textContent ?? '';
  return {
    exact, offset, before: full.slice(Math.max(0, offset - CONTEXT), offset),
    after: full.slice(offset + exact.length, offset + exact.length + CONTEXT),
  };
}

export function quoteOffset(text: string, quote: Quote): number {
  const { exact, offset, before, after } = quote;
  if (!exact) return -1;
  let best = -1;
  let bestScore = -Infinity;
  let position = text.indexOf(exact);
  for (let attempt = 0; position >= 0 && attempt < 1500; attempt++) {
    const context = Number(Boolean(before) && text.slice(Math.max(0, position - before.length), position) === before)
      + Number(Boolean(after) && text.slice(position + exact.length, position + exact.length + after.length) === after);
    const score = context * 2 - Math.min(1, Math.abs(position - offset) / Math.max(text.length, 1));
    if (score > bestScore) { best = position; bestScore = score; }
    if (score === 4) break;
    position = text.indexOf(exact, position + 1);
  }
  return best;
}

export function quoteElement(body: HTMLElement, quote: Quote): HTMLElement | undefined {
  let offset = quoteOffset(body.textContent ?? '', quote);
  if (offset < 0) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (offset < node.length) {
      const parent = node.parentElement;
      const block = parent?.closest<HTMLElement>('p,li,pre,table,blockquote,h1,h2,h3,h4,h5,h6');
      return block && body.contains(block) ? block : parent ?? undefined;
    }
    offset -= node.length;
  }
}

export function timeLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const rest = String(whole % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

export function combineQuestions(items: InboxItem[], t: Translate): string {
  return items.map((item, index) => [
    `${index + 1}. ${item.seconds === undefined ? item.title : t('episodeExport', { title: item.title, time: timeLabel(item.seconds) })}`,
    item.quote ? item.quote.exact.split('\n').map(line => `> ${line}`).join('\n')
      : item.approximation ? t('approxExport', { text: item.approximation }) : '',
    item.note.trim(),
  ].filter(Boolean).join('\n')).join('\n\n');
}

export class ReadingInbox {
  private storage: StorageAdapter;
  constructor(storage: StorageAdapter) { this.storage = storage; }

  add(conversation: string, item: Pick<InboxItem, 'answerId' | 'title' | 'quote' | 'seconds' | 'approximation'>): InboxItem {
    const entry: InboxItem = { ...item, id: crypto.randomUUID(), created: Date.now(), note: '' };
    this.storage.saveItem(conversation, entry);
    return entry;
  }
}
