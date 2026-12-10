import { summarize, type Message, type Turn } from './index.ts';
import { READER_HIDDEN, type PageChrome } from './chrome.ts';
import { ConversationNavigation, POSITION_MARGIN, scrollPosition, scrollToLogical, wait, type ScrollPosition } from './navigation.ts';

const TURN = '[data-turn-key], [data-testid^="conversation-turn-"], [data-turn-id]';
const USER = '[data-user-message-bubble], [data-message-author-role="user"]';
const BODY = '[data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"]';
const SEARCH_UNIT = 'data-chatgpt-search-unit-key';
const SEARCH_IDS = 'data-chatgpt-search-message-ids';
const CONVERSATION = 'data-chatgpt-selection-conversation-id';
const NATIVE_READ = [
  '[data-testid="voice-play-turn-action-button"]', '[data-testid="read-aloud-button"]',
  '[data-testid="read-aloud-turn-action-button"]', 'button[aria-label="Read aloud" i]',
  'button[aria-label="朗读"]', 'button[aria-label="朗讀"]', 'button[aria-label="読み上げ"]',
].join(',');
const NATIVE_STOP = [
  '[data-testid="voice-stop-turn-action-button"]', '[data-testid="stop-read-aloud-button"]',
  'button[aria-label="Stop reading aloud" i]', 'button[aria-label="Pause read aloud" i]', 'button[aria-label="停止朗读"]',
  'button[aria-label="停止朗讀"]', 'button[aria-label="読み上げを停止"]',
].join(',');
const MORE = 'button[data-testid="more-turn-action-button"],button[data-testid="turn-actions-menu"],button[aria-haspopup="menu"]';
const GENERATING = '[data-testid="stop-button"], [data-testid="stop-generating-button"]';
const HIDDEN = '[hidden], [inert], [aria-hidden="true"], [data-state="inactive"]';
const EDITOR = '#prompt-textarea, textarea[data-testid="prompt-textarea"], [contenteditable][data-testid="prompt-textarea"], [contenteditable="true"][role="textbox"]';
const THREAD_FOOTER = '#thread-bottom-container, [data-testid="thread-bottom-container"], .thread-bottom-container';
const PAGE_HEADER = '#page-header, [data-testid="chat-header"], [data-testid="conversation-header"], main header, [role="banner"]';
const OBSERVED_ATTRIBUTES = [
  'data-message-id', 'data-turn-id', 'data-turn-key', 'data-turn-index', SEARCH_IDS,
  'data-talvt-turn-state', 'data-is-streaming', 'aria-label', 'aria-hidden', 'hidden',
  'inert', 'data-state', 'disabled', 'aria-disabled',
];

interface MountedMessage extends Message {
  body: HTMLElement;
  shell: HTMLElement;
  button?: HTMLElement;
}
export interface PageSnapshot {
  turns: Turn[];
  busy: boolean;
  newest: boolean;
}

export function conversationId(pathname = location.pathname): string | undefined {
  const match = pathname.match(/(?:^|\/)c\/([a-zA-Z0-9_-]+)(?:\/|$)/);
  return match?.[1];
}

export function isVisible(element: HTMLElement): boolean {
  return !element.closest(HIDDEN) && element.getClientRects().length > 0
    && getComputedStyle(element).visibility !== 'hidden';
}

function hiddenForReading(element: HTMLElement): boolean {
  return Boolean(element.closest(READER_HIDDEN) && !element.closest(HIDDEN));
}

function excerpt(root: HTMLElement): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '';
  while (text.length < 520 && walker.nextNode()) text += walker.currentNode.textContent?.slice(0, 520 - text.length);
  return summarize(text);
}

function readiness(shell: HTMLElement, button?: HTMLElement): Message['state'] {
  const stateNode = shell.closest('[data-talvt-turn-state]') ?? shell.querySelector('[data-talvt-turn-state]');
  const state = stateNode?.getAttribute('data-talvt-turn-state');
  if ((state && /generating|streaming|in.progress/.test(state))
      || shell.matches('[data-is-streaming="true"]')
      || shell.querySelector('[data-is-streaming="true"], .result-streaming')) return 'generating';
  if (state === 'cancelled' || state === 'error' || state === 'failed') return 'unavailable';
  if (button || shell.querySelector(NATIVE_STOP) || state === 'complete'
      || shell.querySelector('[data-testid="copy-turn-action-button"]')) return 'ready';
  return 'unavailable';
}

function orderFor(shell: HTMLElement): number | undefined {
  const explicit = shell.dataset.turnIndex;
  // fallback-turn-N search keys can be recycled when ChatGPT changes the mounted window.
  const ordinal = explicit ?? shell.dataset.testid?.match(/^conversation-turn-(\d+)$/)?.[1];
  if (ordinal != null && /^\d+$/.test(ordinal)) return Number(ordinal);
  return undefined;
}

export class ChatGPTAdapter {
  private current = conversationId();
  private oldKeys = new Set<string>();
  private shellKeys = new Set<string>();
  private root?: HTMLElement;
  private mounted = new Map<string, MountedMessage>();
  private answerIds = new Set<string>();
  private bodyCache = new WeakMap<HTMLElement, string>();
  private menuOwner?: string;
  private observer?: MutationObserver;
  private schedule?: () => void;
  private bodyDirty = new WeakSet<HTMLElement>();
  private readingObstruction: () => number;
  readonly navigation = new ConversationNavigation({
    viewport: () => this.scroller(),
    readingInset: position => this.readingInset(position),
    body: id => this.body(id),
    prompts: () => [...this.mounted.values()]
      .filter(entry => !this.answerIds.has(entry.id) && entry.body.isConnected)
      .map(({ id, body }) => ({ id, body })),
    coversViewport: position => {
      const midpoint = position.top + position.height / 2;
      return [...this.mounted.values()].some(({ shell }) => {
        const box = shell.getBoundingClientRect();
        return box.top <= midpoint && box.bottom >= midpoint;
      });
    },
    windowKey: () => {
      const keys = [...this.shellKeys];
      return keys.length ? `${keys.length}:${keys[0]}:${keys.at(-1)}` : '';
    },
  });

  constructor(readingObstruction: () => number = () => 0) {
    this.readingObstruction = readingObstruction;
  }

  get id(): string | undefined { return this.current; }

  watch(route: () => void, changed: () => void): void {
    let timer: number | undefined;
    const checkRoute = () => {
      const id = conversationId();
      if (id === this.current) return;
      if (this.shellKeys.size) this.oldKeys = this.shellKeys;
      this.shellKeys = new Set();
      this.current = id;
      this.root = undefined;
      this.navigation.clearFocus();
      this.mounted.clear();
      this.menuOwner = undefined;
      route();
    };
    this.schedule = () => {
      checkRoute();
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        changed();
      }, 95);
    };
    const adapter = this;
    for (const method of ['pushState', 'replaceState'] as const) {
      const native = history[method];
      history[method] = function (...args) {
        native.apply(this, args);
        adapter.schedule?.();
      };
    }
    window.addEventListener('popstate', this.schedule);
    window.addEventListener('pageshow', this.schedule);
    this.observer = new MutationObserver(records => {
      for (const mutation of records) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        if (target?.closest('chatgpt-mobile-reader')) continue;
        const body = target?.closest<HTMLElement>(`${USER},${BODY}`);
        if (body) this.bodyDirty.add(body);
      }
      this.schedule?.();
    });
    this.observe();
  }

  private observe(): void {
    this.observer?.disconnect();
    const main = this.root?.closest('main') ?? document.querySelector('main');
    const scope = main?.parentElement ?? document.body;
    if (!scope) return;
    this.observer?.observe(scope, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
  }

  private currentRoot(): HTMLElement | undefined {
    if (!this.current) return;
    const roots = [...document.querySelectorAll<HTMLElement>('.thread-scroll-container')].filter(root => {
      const id = root.getAttribute('data-conversation-id');
      return (!id || id === this.current) && isVisible(root);
    });
    const explicit = roots.filter(root => root.getAttribute('data-conversation-id') === this.current
      || [...root.querySelectorAll(`[${CONVERSATION}]`)].some(node => node.getAttribute(CONVERSATION) === this.current));
    return explicit.at(-1) ?? roots.at(-1) ?? [...document.querySelectorAll<HTMLElement>('main')].filter(isVisible).at(-1);
  }

  snapshot(): PageSnapshot {
    const root = this.currentRoot();
    if (this.root !== root) {
      this.root = root;
      this.observe();
    }
    this.mounted.clear();
    this.answerIds.clear();
    this.shellKeys.clear();
    if (!root || !this.current) return { turns: [], busy: false, newest: false };

    const modern = [...root.querySelectorAll<HTMLElement>('[data-turn-key]')];
    const shells = modern.length ? modern : [...root.querySelectorAll<HTMLElement>(TURN)];
    const busy = Boolean(root.closest('main')?.querySelector(GENERATING) ?? document.querySelector(GENERATING));
    const turns: Turn[] = [];
    let tail: HTMLElement | undefined;
    for (const shell of shells) {
      if (!isVisible(shell) || shell.parentElement?.closest(TURN)) continue;
      const key = shell.dataset.turnKey || shell.dataset.turnId || shell.dataset.testid;
      if (!key) continue;
      const conversation = shell.closest('[data-conversation-id]')?.getAttribute('data-conversation-id')
        ?? shell.querySelector(`[${CONVERSATION}]`)?.getAttribute(CONVERSATION);
      if (conversation ? conversation !== this.current : this.oldKeys.has(key)) continue;
      const user = this.extract(shell, USER, 'user', key);
      const answer = this.extract(shell, BODY, 'assistant', key);
      if (!user && !answer) continue;
      this.shellKeys.add(key);
      tail = shell;
      turns.push({ key, order: orderFor(shell), user: user && this.compact(user), answer: answer && this.compact(answer) });
      if (user) this.mounted.set(user.id, user);
      if (answer) { this.mounted.set(answer.id, answer); this.answerIds.add(answer.id); }
    }
    const scroll = this.scroller();
    const viewportTop = scroll?.element === document.scrollingElement ? 0 : scroll?.element.getBoundingClientRect().top ?? 0;
    const tailOffset = tail ? tail.getBoundingClientRect().bottom - viewportTop : 0;
    const unmountedBelow = scroll ? scroll.max - scroll.logical + scroll.element.clientHeight - tailOffset : Infinity;
    // The active answer may be long enough that following its start leaves the viewport far from the end.
    const newest = Boolean(tail && scroll && (scroll.max - scroll.logical <= 4 || unmountedBelow < 170));
    return { turns, busy, newest };
  }

  async resolveReadButton(id: string, signal: AbortSignal): Promise<HTMLElement | undefined> {
    let item: HTMLElement | undefined;
    for (let attempt = 0; attempt < 5 && !signal.aborted; attempt++) {
      item = this.readButton(id);
      if (item) return item;
      await wait(110, signal);
    }
    const entry = this.mounted.get(id);
    const opener = entry?.shell.querySelector<HTMLElement>(MORE);
    if (signal.aborted || !entry || entry.state !== 'ready' || !opener || !isVisible(opener)
        || opener.matches(':disabled,[aria-disabled="true"]') || opener.getAttribute('aria-expanded') === 'true') return;
    const oldMenus = new Set(document.querySelectorAll('[role="menu"]'));
    opener.click();
    for (let attempt = 0; attempt < 6 && !signal.aborted; attempt++) {
      await wait(65, signal);
      const menu = [...document.querySelectorAll<HTMLElement>('[role="menu"]')]
        .find(element => !oldMenus.has(element) && isVisible(element));
      item = [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find(action =>
        action.matches('[data-testid="read-aloud-menu-item"]') || /^(read aloud|朗读|朗讀|読み上げ)$/i.test(action.textContent?.trim() || ''));
      if (item && !signal.aborted && this.isMounted(id)) return item;
    }
    if (opener.getAttribute('aria-expanded') === 'true') opener.click();
  }

  private extract(shell: HTMLElement, selector: string, role: 'user' | 'assistant', key: string): MountedMessage | undefined {
    const body = [...shell.querySelectorAll<HTMLElement>(selector)].filter(isVisible).at(-1);
    if (!body) return;
    const unit = body.closest<HTMLElement>(`[${SEARCH_UNIT}]`) ?? shell.querySelector<HTMLElement>(`[${SEARCH_UNIT}$=":${role}"]`);
    const identity = body.closest<HTMLElement>('[data-message-id]');
    const nativeId = identity?.dataset.messageId
      ?? body.getAttribute('data-chatgpt-selection-message-id')
      ?? unit?.getAttribute(SEARCH_IDS)?.trim().split(/\s+/)[0];
    const cached = this.bodyCache.get(body);
    const text = cached !== undefined && !this.bodyDirty.has(body) ? cached : excerpt(body);
    this.bodyCache.set(body, text);
    this.bodyDirty.delete(body);
    const actionRoot = unit?.querySelector(`${NATIVE_READ},${NATIVE_STOP}`) ? unit : shell;
    const button = role === 'assistant'
      ? [...actionRoot.querySelectorAll<HTMLElement>(NATIVE_READ)].find(isVisible) : undefined;
    return { id: nativeId || `${key}:${role}`, nativeId: nativeId || undefined,
      text, state: role === 'user' ? 'ready' : readiness(shell, button), body, shell, button };
  }

  private compact({ id, nativeId, text, state }: MountedMessage): Message {
    return { id, nativeId, text, state };
  }

  body(id: string): HTMLElement | undefined {
    const body = this.mounted.get(id)?.body;
    return body?.isConnected && isVisible(body) ? body : undefined;
  }

  members(): string[] { return [...this.mounted.keys()]; }
  isMounted(id: string): boolean { return Boolean(this.body(id)); }

  selectedAnswer(range: Range): { id: string; body: HTMLElement } | undefined {
    for (const id of this.answerIds) {
      const body = this.body(id);
      if (body?.contains(range.startContainer) && body.contains(range.endContainer)) return { id, body };
    }
    return undefined;
  }

  readButton(id: string): HTMLElement | undefined {
    const entry = this.mounted.get(id);
    if (!entry || !this.body(id) || entry.state !== 'ready') return;
    const button = entry.button;
    if (button?.isConnected && isVisible(button) && !button.matches(':disabled,[aria-disabled="true"]')) return button;
  }

  /** Resolve native clicks by the active turn or by the opener of its menu. */
  clickedAction(event: Event): { id: string; stop: boolean } | undefined {
    const target = event.target instanceof Element ? event.target : undefined;
    if (!target?.closest(`${NATIVE_READ},${NATIVE_STOP},${MORE},[role="menuitem"]`)) return;
    const shell = target.closest(TURN);
    const id = shell && [...this.answerIds].find(key => this.mounted.get(key)?.shell === shell);
    if (target.closest(MORE)) this.menuOwner = id || undefined;
    const menu = target.closest('[role="menuitem"]');
    const stop = Boolean(target.closest(NATIVE_STOP));
    const start = target.closest(NATIVE_READ) || menu?.matches('[data-testid="read-aloud-menu-item"]')
      || (menu && /^(read aloud|朗读|朗讀|読み上げ)$/i.test(menu.textContent?.trim() || ''));
    if (!stop && !start) return;
    const resolved = id || (menu ? this.menuOwner : undefined);
    this.menuOwner = undefined;
    if (resolved && this.isMounted(resolved)) return { id: resolved, stop };
  }

  browsing(): string | undefined {
    const viewport = window.visualViewport;
    const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
    const top = Math.min(bottom, Math.max(viewport?.offsetTop ?? 0, this.readingObstruction()));
    const anchor = top + (bottom - top) * 0.38;
    let closest: string | undefined;
    let distance = Infinity;
    for (const entry of this.mounted.values()) {
      const rect = entry.body.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight) continue;
      const delta = Math.max(0, rect.top - anchor, anchor - rect.bottom);
      if (delta < distance) { closest = entry.id; distance = delta; }
      if (delta === 0) break;
    }
    return closest;
  }

  reveal(id: string, target?: Element, center = false): boolean {
    const body = this.body(id);
    if (!body) return false;
    const element = target?.isConnected && body.contains(target) ? target : body;
    const scroll = this.scroller();
    if (scroll) {
      const box = element.getBoundingClientRect();
      const inset = this.readingInset(scroll);
      const centering = center ? Math.max(0, (scroll.height - inset - box.height) / 2) : 0;
      scrollToLogical(scroll, scroll.logical + box.top - scroll.top - inset - centering);
    } else {
      element.scrollIntoView({ block: center ? 'center' : 'start', inline: 'nearest', behavior: 'instant' });
    }
    return true;
  }

  private readingInset(position: ScrollPosition): number {
    const maxInset = Math.max(POSITION_MARGIN, position.height - 52);
    return Math.min(maxInset, Math.max(POSITION_MARGIN, this.readingObstruction() - position.top + 8));
  }

  private scroller(): ScrollPosition | undefined {
    if (!this.root) return;
    let element: HTMLElement | null = this.root;
    while (element && element !== document.body) {
      if (/(auto|scroll)/.test(getComputedStyle(element).overflowY)) return scrollPosition(element);
      element = element.parentElement;
    }
    const documentScroller = document.scrollingElement;
    if (documentScroller instanceof HTMLElement) return scrollPosition(documentScroller);
  }

  private editor(includeReadingHidden = false): HTMLElement | undefined {
    return [...document.querySelectorAll<HTMLElement>(EDITOR)]
      .filter(editor => (!this.root || this.root.contains(editor) || this.root.closest('main')?.contains(editor))
        && (isVisible(editor) || (includeReadingHidden && hiddenForReading(editor)))).at(-1);
  }

  private composer(editor: HTMLElement, thread: HTMLElement): HTMLElement {
    const footer = editor.closest<HTMLElement>(THREAD_FOOTER);
    if (footer) return footer;
    // The current site mounts its ProseMirror editor in an absolutely positioned
    // overlay inside the scroll container. Hiding only the form leaves that
    // overlay (and its bottom spacer) covering the conversation.
    if (thread.contains(editor)) {
      let overlay: HTMLElement | undefined;
      for (let node = editor.parentElement; node && node !== thread; node = node.parentElement) {
        if (!thread.contains(node)) break;
        if (/^(absolute|fixed)$/.test(getComputedStyle(node).position)) overlay = node;
      }
      if (overlay) return overlay;
    }
    return editor.closest<HTMLElement>('#thread-bottom, form, [data-testid="composer-background"]') ?? editor;
  }

  pageChrome(): PageChrome {
    const thread = this.root;
    if (!thread) return {};
    const scroller = this.scroller()?.element;
    const editor = this.editor(true);
    const footer = editor && this.composer(editor, thread);
    return {
      header: this.header(thread, scroller),
      composer: footer?.contains(thread) || (scroller && footer?.contains(scroller)) ? undefined : footer,
      scroller, thread,
    };
  }

  private header(thread: HTMLElement, scroller?: HTMLElement): HTMLElement | undefined {
    const top = window.visualViewport?.offsetTop ?? 0;
    return [...document.querySelectorAll<HTMLElement>(PAGE_HEADER)].find(header => {
      if (header.contains(thread) || (scroller && header.contains(scroller))) return false;
      if (hiddenForReading(header)) return true;
      if (header.closest(TURN) || !isVisible(header)) return false;
      const box = header.getBoundingClientRect();
      return box.top <= top + 32 && box.bottom > top && box.bottom < top + 140;
    });
  }

  fillDraft(text: string): boolean {
    const editor = this.editor();
    if (!editor || !text) return false;
    editor.focus({ preventScroll: true });
    if (editor instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (!setter) return false;
      setter.call(editor, editor.value.trim() ? `${editor.value}\n\n${text}` : text);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
      return true;
    }
    if (!editor.isContentEditable) return false;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const payload = editor.textContent?.trim() ? `\n\n${text}` : text;
    // Standard insertText lets the site's editor consume the same input event as a typed draft.
    return document.execCommand('insertText', false, payload);
  }
}
