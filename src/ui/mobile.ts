import type { Playback } from '../audio/engine.ts';
import type { Row } from '../chatgpt/index.ts';
import { timeLabel } from '../reading/inbox.ts';
import { RATES, type InboxItem, type Settings } from '../reading/storage.ts';
import styles from './reader.css';

const HISTORY_PANEL = '__chatgptMobileReaderPanel';
type Panel = 'toc' | 'inbox';

interface Actions {
  toggle(): void;
  move(delta: -1 | 1): void;
  seek(seconds: number): void;
  rate(value: number): void;
  continuous(): void;
  follow(mode: Settings['follow']): void;
  debug(on: boolean): void;
  returnTo(): void;
  retry(): void;
  download(): void;
  mark(): void;
  selectSave(): void;
  selectPlay(): void;
  jump(row: Row): void;
  play(row: Row): void;
  scan(): void;
  openItem(item: InboxItem, play: boolean): void;
  note(item: InboxItem, note: string): void;
  remove(ids: string[]): void;
  copy(items: InboxItem[]): void;
  fill(items: InboxItem[]): void;
}

export interface View {
  id?: string;
  title: string;
  state: Playback;
  settings: Settings;
  status: string;
  canRetry: boolean;
  canReturn: boolean;
  canStart: boolean;
  suspended: boolean;
  rows: Row[];
  playing?: string;
  browsing?: string;
  complete: boolean;
  scanning: boolean;
  items: InboxItem[];
  storageAvailable: boolean;
}

function button(label: string, action: () => void, className = ''): HTMLButtonElement {
  const node = document.createElement('button');
  node.textContent = label;
  node.type = 'button';
  node.className = className;
  node.addEventListener('click', action);
  return node;
}

function text(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function selectOption(select: HTMLSelectElement, name: string, value: string): void {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = name;
  select.append(option);
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', content?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function statusElement(className = 'status'): HTMLParagraphElement {
  const status = element('p', className);
  status.setAttribute('role', 'status');
  return status;
}

function choiceLabel(control: HTMLElement, label: string): void { control.setAttribute('aria-label', label); }

export class MobileUI {
  private actions: Actions;
  private host = document.createElement('chatgpt-mobile-reader');
  private root = this.host.attachShadow({ mode: 'open' });
  private panelId = crypto.randomUUID();
  private bar!: HTMLElement;
  private expanded!: HTMLElement;
  private dialog!: HTMLDialogElement;
  private toc!: HTMLElement;
  private inbox!: HTMLElement;
  private sheetTitle!: HTMLElement;
  private closeButton!: HTMLButtonElement;
  private bodyStatus!: HTMLElement;
  private selectionBar!: HTMLElement;
  private selectPlayButton!: HTMLButtonElement;
  private toast!: HTMLElement;
  private toastTimer?: number;
  private panel?: Panel;
  private activeControl?: HTMLElement;
  private afterClose?: () => void;
  private closeTimer?: number;
  private view?: View;
  private selected = new Set<string>();
  private clearArmed = false;
  private rowKey = '';
  private drawerKey = '';
  private rowSource?: Row[];
  private signature = '';
  private dragging = false;
  private composer?: HTMLElement;
  private measure = new ResizeObserver(() => this.layout(this.composer));

  constructor(actions: Actions) {
    this.actions = actions;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(styles);
      this.root.adoptedStyleSheets = [sheet];
    } catch {
      const sheet = document.createElement('style');
      sheet.textContent = styles;
      this.root.append(sheet);
    }

    const bar = element('section', 'bar');
    bar.setAttribute('aria-label', 'ChatGPT Mobile Reader');
    bar.hidden = true;
    const expanded = element('div', 'expanded');
    expanded.id = 'more-controls';
    expanded.hidden = true;
    const seek = element('input', 'seek');
    seek.type = 'range'; seek.min = '0'; seek.max = '0'; seek.step = '0.1'; seek.value = '0';
    choiceLabel(seek, '播放进度');
    const times = element('div', 'time');
    times.append(element('span', 'position', '0:00'), element('span', 'duration', '—'));
    expanded.append(seek, times, element('div', 'transport'), element('div', 'options'),
      element('div', 'secondary'), statusElement());
    const compactRow = element('div', 'compact');
    const titleControl = element('button', 'title plain');
    titleControl.type = 'button';
    titleControl.setAttribute('aria-controls', expanded.id);
    titleControl.setAttribute('aria-expanded', 'false');
    titleControl.append(element('strong', '', '阅读器'), element('small', '', '展开播放器'));
    compactRow.append(titleControl);
    const progress = element('div', 'progress-mini');
    progress.setAttribute('aria-hidden', 'true');
    progress.append(element('span'));
    bar.append(expanded, compactRow, progress);

    const sheet = element('dialog', 'sheet');
    sheet.setAttribute('aria-labelledby', 'sheet-title');
    const sheetInner = element('div', 'sheet-inner');
    const header = element('header', 'sheet-head');
    const heading = element('h2');
    heading.id = 'sheet-title';
    header.append(heading);
    const toc = element('section', 'sheet-body toc');
    const scope = element('div', 'scope');
    scope.append(element('span'));
    toc.append(scope, element('div', 'sheet-scroll'));
    const inbox = element('section', 'sheet-body inbox');
    inbox.hidden = true;
    inbox.append(element('div', 'sheet-scroll'), element('div', 'batch'));
    sheetInner.append(header, toc, inbox, statusElement('status sheet-status'));
    sheet.append(sheetInner);
    const selection = element('div', 'selection');
    selection.hidden = true;
    const toast = statusElement('toast');
    toast.hidden = true;
    this.root.append(bar, sheet, selection, toast);
    this.bar = this.read('.bar');
    this.expanded = this.read('.expanded');
    this.dialog = this.read('.sheet');
    this.sheetTitle = this.read('#sheet-title');
    this.toc = this.read('.toc');
    this.inbox = this.read('.inbox');
    this.bodyStatus = this.read('.sheet-status');
    this.selectionBar = this.read('.selection');
    this.toast = this.read('.toast');

    const title = this.read<HTMLButtonElement>('.title');
    title.addEventListener('click', () => {
      this.expanded.hidden = !this.expanded.hidden;
      title.setAttribute('aria-expanded', String(!this.expanded.hidden));
      this.layout(this.composer);
    });
    const compact = this.read('.compact');
    const toggle = button('▶', this.actions.toggle, 'main-play primary');
    choiceLabel(toggle, '播放');
    compact.append(toggle, button('目录', () => this.open('toc'), 'entry toc-button'),
      button('暂存', () => this.open('inbox'), 'entry inbox-button'));

    const transport = this.read('.transport');
    transport.append(
      button('上一条', () => this.actions.move(-1), 'previous'),
      button('−10 秒', () => this.actions.seek((this.view?.state.position ?? 0) - 10), 'back10'),
      button('播放', this.actions.toggle, 'center-play primary'),
      button('+10 秒', () => this.actions.seek((this.view?.state.position ?? 0) + 10), 'ahead10'),
      button('下一条', () => this.actions.move(1), 'next'),
    );

    const range = this.read<HTMLInputElement>('.seek');
    range.addEventListener('pointerdown', () => { this.dragging = true; });
    range.addEventListener('input', () => {
      if (this.dragging) text(this.read('.position'), timeLabel(range.valueAsNumber));
      else this.actions.seek(range.valueAsNumber);
    });
    const commit = () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.actions.seek(range.valueAsNumber);
    };
    range.addEventListener('change', commit);
    window.addEventListener('pointerup', commit);
    window.addEventListener('pointercancel', () => { this.dragging = false; });

    const options = this.read('.options');
    const rate = document.createElement('select');
    rate.className = 'rate';
    choiceLabel(rate, '播放倍速');
    for (const speed of RATES) selectOption(rate, `${speed}×`, String(speed));
    rate.addEventListener('change', () => this.actions.rate(Number(rate.value)));
    const follow = document.createElement('select');
    follow.className = 'follow';
    choiceLabel(follow, '朗读跟随');
    selectOption(follow, '跟随回答', 'answer');
    selectOption(follow, '跟随段落（估算）', 'paragraph');
    selectOption(follow, '关闭跟随', 'off');
    follow.addEventListener('change', () => this.actions.follow(follow.value as Settings['follow']));
    const mode = button('单条朗读', this.actions.continuous, 'mode');
    mode.setAttribute('aria-pressed', 'false');
    options.append(rate, mode, follow);

    const secondary = this.read('.secondary');
    const debug = document.createElement('label');
    debug.className = 'setting-debug';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'debug';
    check.addEventListener('change', () => this.actions.debug(check.checked));
    debug.append(check, '调试');
    secondary.append(
      button('回到朗读', this.actions.returnTo, 'return'),
      button('标记', this.actions.mark, 'mark'),
      button('下载音频', this.actions.download, 'download'),
      button('重试', this.actions.retry, 'retry'),
      debug,
    );

    this.closeButton = button('关闭', () => this.close(), 'plain');
    this.read('.sheet-head').append(this.closeButton);
    this.read('.scope', this.toc).append(button('加载更早', this.actions.scan, 'scan'));
    this.dialog.addEventListener('click', event => { if (event.target === this.dialog) this.close(); });
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    this.selectPlayButton = button('从此处附近朗读', this.actions.selectPlay);
    this.selectionBar.append(button('暂存选中文字', this.actions.selectSave, 'primary'), this.selectPlayButton);
    this.selectionBar.addEventListener('pointerdown', event => event.preventDefault());
    window.addEventListener('popstate', () => this.onBack());
    this.measure.observe(this.bar);
    window.addEventListener('resize', () => this.layout(this.composer), { passive: true });
    window.visualViewport?.addEventListener('resize', () => this.layout(this.composer), { passive: true });
    window.visualViewport?.addEventListener('scroll', () => this.layout(this.composer), { passive: true });
    document.addEventListener('focusin', () => this.layout(this.composer));
    document.addEventListener('focusout', () => requestAnimationFrame(() => this.layout(this.composer)));
    document.body.append(this.host);
  }

  private read<T extends HTMLElement = HTMLElement>(selector: string, from: ParentNode = this.root): T {
    return from.querySelector<T>(selector)!;
  }

  get hasPanel(): boolean { return Boolean(this.panel); }

  owns(event: Event): boolean { return event.composedPath().includes(this.host); }

  layout(composer?: HTMLElement): void {
    if (this.composer !== composer) {
      if (this.composer) this.measure.unobserve(this.composer);
      this.composer = composer;
      if (composer) this.measure.observe(composer);
    }
    const viewport = window.visualViewport;
    const height = viewport?.height ?? innerHeight;
    const width = viewport?.width ?? innerWidth;
    const x = viewport?.offsetLeft ?? 0;
    const bottom = Math.max(0, innerHeight - (viewport?.offsetTop ?? 0) - height);
    const composerTop = composer?.getBoundingClientRect().top ?? innerHeight;
    const nativeInput = Boolean(composer?.contains(document.activeElement));
    const obstruction = composerTop >= 0 ? innerHeight - composerTop : 0;
    this.bar.hidden = !this.view?.id || (width < 760 && nativeInput) || obstruction > height * 0.72;
    this.host.style.setProperty('--vw', `${width}px`);
    this.host.style.setProperty('--vh', `${height}px`);
    this.host.style.setProperty('--vx', `${x}px`);
    this.host.style.setProperty('--vb', `${bottom}px`);
    this.host.style.setProperty('--dock', `${Math.max(bottom, obstruction)}px`);
    const barTop = this.bar.hidden ? innerHeight - Math.max(bottom, obstruction) : this.bar.getBoundingClientRect().top;
    this.host.style.setProperty('--above-bar', `${Math.min(innerHeight - 55, Math.max(8, innerHeight - barTop + 6))}px`);
    const pageMode = document.documentElement.dataset.theme ?? document.body?.dataset.theme;
    const classes = document.documentElement.classList;
    this.host.toggleAttribute('data-dark', pageMode === 'dark' || classes.contains('dark')
      || (pageMode !== 'light' && !classes.contains('light') && matchMedia('(prefers-color-scheme: dark)').matches));
  }

  render(view: View): void {
    const previous = this.view;
    this.view = view;
    if (previous?.id !== view.id) {
      this.selected.clear();
      this.rowKey = this.drawerKey = '';
      if (this.panel) this.dismiss();
      this.layout(this.composer);
    }
    const state = view.state;
    const live = ['playing', 'loading', 'buffering'].includes(state.phase);
    const action = live ? '暂停' : view.canRetry || state.phase === 'blocked' ? '继续' : '播放';
    text(this.read('.title strong'), view.title);
    text(this.read('.title small'), view.status || (state.ticket ? timeLabel(state.position) : '展开播放器'));
    const mini = this.read<HTMLButtonElement>('.main-play');
    text(mini, live ? 'Ⅱ' : '▶');
    choiceLabel(mini, action);
    mini.disabled = !view.canStart;
    const center = this.read<HTMLButtonElement>('.center-play');
    text(center, action);
    center.disabled = !view.canStart;
    this.read<HTMLButtonElement>('.previous').disabled = !view.playing;
    this.read<HTMLButtonElement>('.next').disabled = !view.playing;
    this.read<HTMLButtonElement>('.return').disabled = !view.canReturn;
    text(this.read('.return'), view.suspended ? '回到朗读 · 恢复跟随' : '回到朗读');
    this.read<HTMLButtonElement>('.mark').disabled = !state.ticket || state.position < 0.05;
    this.read<HTMLButtonElement>('.download').disabled = !state.download;
    this.read<HTMLButtonElement>('.retry').hidden = !view.canRetry;
    text(this.read('.retry'), state.phase === 'blocked' ? '点按继续' : state.phase === 'ended' ? '查找并继续' : '原位置重试');
    text(this.read('.status', this.expanded), view.status.length > 18 ? view.status : '');
    const range = this.read<HTMLInputElement>('.seek');
    if (!this.dragging) {
      range.max = String(state.seekEnd);
      range.value = String(Math.min(state.seekEnd, state.position));
      text(this.read('.position'), timeLabel(state.position));
    }
    range.disabled = !state.seekEnd;
    this.read<HTMLButtonElement>('.back10').disabled = !state.seekEnd;
    this.read<HTMLButtonElement>('.ahead10').disabled = !state.seekEnd;
    text(this.read('.duration'), state.duration ? timeLabel(state.duration) : '—');
    this.read('.progress-mini > span').style.width = state.duration ? `${Math.min(100, state.position / state.duration * 100)}%` : '0';
    text(this.read('.inbox-button'), view.items.length ? `暂存 ${view.items.length}` : '暂存');
    this.read<HTMLSelectElement>('.rate').value = String(view.settings.rate);
    this.read<HTMLSelectElement>('.follow').value = view.settings.follow;
    this.read<HTMLInputElement>('.debug').checked = view.settings.debug;
    const mode = this.read('.mode');
    mode.setAttribute('aria-pressed', String(view.settings.continuous));
    text(mode, view.settings.continuous ? '连续朗读' : '单条朗读');
    if (this.panel === 'toc') this.renderToc(view);
    if (this.panel === 'inbox') this.renderInbox(view);
  }

  selection(show: boolean, play: boolean): void {
    this.selectionBar.hidden = !show || Boolean(this.panel);
    this.selectPlayButton.hidden = !play;
  }

  message(value: string): void {
    clearTimeout(this.toastTimer);
    if (this.panel) text(this.bodyStatus, value);
    else {
      text(this.toast, value);
      this.toast.hidden = false;
    }
    this.toastTimer = window.setTimeout(() => {
      this.toast.hidden = true;
      text(this.bodyStatus, '');
    }, 4500);
  }

  private open(panel: Panel, fromHistory = false): void {
    if (!this.view?.id) return;
    if (!this.panel) {
      this.activeControl = this.root.activeElement instanceof HTMLElement ? this.root.activeElement : undefined;
      if (!fromHistory) {
        try {
          history.pushState({ ...(history.state ?? {}), [HISTORY_PANEL]: { owner: this.panelId, panel, id: this.view.id } }, '', location.href);
        } catch { /* The visible close button remains usable. */ }
      }
    }
    this.panel = panel;
    this.toc.hidden = panel !== 'toc';
    this.inbox.hidden = panel !== 'inbox';
    text(this.sheetTitle, panel === 'toc' ? '对话目录' : '阅读暂存');
    text(this.bodyStatus, '');
    this.selectionBar.hidden = true;
    if (!this.dialog.open) this.dialog.showModal();
    this.render(this.view);
    if (panel === 'toc') {
      requestAnimationFrame(() => {
        this.toc.querySelector('[data-playing], [data-browsing]')?.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
    }
  }

  close(after?: () => void): void {
    if (!this.panel) { after?.(); return; }
    const owner = history.state?.[HISTORY_PANEL]?.owner;
    this.dismiss();
    if (owner !== this.panelId) { after?.(); return; }
    this.afterClose = after;
    clearTimeout(this.closeTimer);
    this.closeTimer = window.setTimeout(() => this.finishClose(), 260);
    history.back();
  }

  private dismiss(): void {
    this.panel = undefined;
    this.dialog.close();
    this.clearArmed = false;
    this.activeControl?.focus({ preventScroll: true });
    this.activeControl = undefined;
  }

  private finishClose(): void {
    clearTimeout(this.closeTimer);
    const callback = this.afterClose;
    this.afterClose = undefined;
    callback?.();
  }

  private onBack(): void {
    const marker = history.state?.[HISTORY_PANEL];
    if (marker?.owner === this.panelId && marker.id === this.view?.id && (marker.panel === 'toc' || marker.panel === 'inbox')) {
      if (!this.panel) this.open(marker.panel, true);
    } else {
      if (this.panel) this.dismiss();
      this.finishClose();
    }
  }

  private renderToc(view: View): void {
    const list = this.read('.sheet-scroll', this.toc);
    const summary = view.complete ? `当前分支 · ${view.rows.length} 条问答`
      : `已索引 ${view.rows.length} 条 · 可能还有历史消息`;
    text(this.read('.scope span', this.toc), summary);
    const scan = this.read<HTMLButtonElement>('.scan', this.toc);
    scan.hidden = view.complete;
    text(scan, view.scanning ? '停止加载' : '加载更早');
    if (view.rows !== this.rowSource) {
      this.rowSource = view.rows;
      this.signature = JSON.stringify(view.rows.map(row => [row.id, row.title, row.answer?.state]));
    }
    const key = this.signature;
    if (key !== this.rowKey) {
      this.rowKey = key;
      this.drawerKey = '';
      const content = document.createDocumentFragment();
      if (!view.rows.length) {
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = '页面还没有可索引的问答。';
        content.append(empty);
      }
      for (const row of view.rows) {
        const article = document.createElement('div');
        article.className = 'row';
        article.dataset.id = row.id;
        const title = button('', () => this.close(() => this.actions.jump(row)), 'jump');
        const number = document.createElement('span');
        number.className = 'ordinal';
        number.textContent = String(row.number);
        const summary = document.createElement('span');
        summary.className = 'row-title';
        const indicator = document.createElement('small');
        indicator.className = 'row-state';
        summary.append(row.title, indicator);
        title.append(number, summary);
        const play = button('朗读', () => this.close(() => this.actions.play(row)), 'row-play');
        choiceLabel(play, `朗读第 ${row.number} 条`);
        play.disabled = row.answer?.state !== 'ready';
        article.append(title, play);
        content.append(article);
      }
      list.replaceChildren(content);
    }
    if (this.drawerKey !== key + view.playing + view.browsing) {
      this.drawerKey = key + view.playing + view.browsing;
      const browsing = view.rows.find(row => row.id === view.browsing || row.userId === view.browsing)?.id;
      const rowsById = new Map(view.rows.map(row => [row.id, row]));
      for (const article of list.querySelectorAll<HTMLElement>('.row')) {
        const id = article.dataset.id!;
        const playing = id === view.playing;
        const reading = id === browsing;
        article.toggleAttribute('data-playing', playing);
        article.toggleAttribute('data-browsing', reading);
        const status = rowsById.get(id)?.answer?.state;
        text(this.read('.row-state', article), [
          playing ? '朗读位置' : '', reading ? '浏览中' : '', status === 'generating' ? '生成中' : '',
        ].filter(Boolean).join(' · '));
        if (reading) this.read('.jump', article).setAttribute('aria-current', 'location');
        else this.read('.jump', article).removeAttribute('aria-current');
      }
    }
  }

  private renderInbox(view: View): void {
    const list = this.read('.sheet-scroll', this.inbox);
    const key = JSON.stringify(view.items.map(item => [item.id, item.note])) + view.storageAvailable;
    if (this.rowKey === key) return;
    this.rowKey = key;
    const fragment = document.createDocumentFragment();
    const ids = new Set(view.items.map(item => item.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    if (!view.storageAvailable || !view.items.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = view.storageAvailable ? '选中回答文字或标记音频时间，暂存后可集中处理。'
        : '本地存储不可用，新增记录可能随页面关闭而丢失。';
      fragment.append(empty);
    }
    for (const item of view.items) {
      const card = document.createElement('article');
      card.className = 'inbox-card';
      const label = document.createElement('label');
      label.className = 'check';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = this.selected.has(item.id);
      choiceLabel(box, `选择 ${item.title}`);
      box.addEventListener('change', () => {
        if (box.checked) this.selected.add(item.id);
        else this.selected.delete(item.id);
        this.batch(view.items);
      });
      label.append(box);
      const content = document.createElement('div');
      content.className = 'inbox-content';
      const title = document.createElement('p');
      title.textContent = item.title;
      const metadata = document.createElement('p');
      metadata.className = 'meta';
      metadata.textContent = `${new Date(item.created).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
        + (item.seconds === undefined ? '' : ` · 音频 ${timeLabel(item.seconds)}`);
      content.append(title, metadata);
      if (item.quote || item.approximation) {
        const quote = document.createElement('blockquote');
        quote.textContent = item.quote?.exact ?? `估算段落 · ${item.approximation}`;
        content.append(quote);
      }
      const note = document.createElement('textarea');
      note.value = item.note;
      note.rows = 1;
      note.maxLength = 1000;
      note.placeholder = '添加批注或问题';
      choiceLabel(note, `批注 ${item.title}`);
      note.addEventListener('input', () => {
        item.note = note.value;
        this.rowKey = JSON.stringify(view.items.map(entry => [entry.id, entry.note])) + view.storageAvailable;
        this.actions.note(item, note.value);
      });
      const links = document.createElement('div');
      links.className = 'inline-actions';
      links.append(button('返回原文', () => this.close(() => this.actions.openItem(item, false))));
      if (item.seconds !== undefined) links.append(button('从标记播放', () => this.close(() => this.actions.openItem(item, true))));
      links.append(button('删除', () => this.actions.remove([item.id]), 'plain danger'));
      content.append(note, links);
      card.append(label, content);
      fragment.append(card);
    }
    list.replaceChildren(fragment);
    this.batch(view.items);
  }

  private batch(items: InboxItem[]): void {
    const controls = this.read('.batch', this.inbox);
    const chosen = () => items.filter(item => this.selected.has(item.id));
    const all = items.length > 0 && this.selected.size === items.length;
    const empty = !chosen().length;
    const select = button(all ? '取消全选' : '全选', () => {
      this.selected = new Set(all ? [] : items.map(item => item.id));
      this.rowKey = '';
      if (this.view) this.renderInbox(this.view);
    });
    const copy = button('复制问题', () => this.actions.copy(chosen()));
    const fill = button('填入输入框', () => this.close(() => this.actions.fill(chosen())), 'primary');
    const remove = button('删除所选', () => this.actions.remove(chosen().map(item => item.id)), 'danger');
    const clear = button(this.clearArmed ? '确认清空' : '清空', () => {
      if (this.clearArmed) {
        this.clearArmed = false;
        this.actions.remove(items.map(item => item.id));
      } else {
        this.clearArmed = true;
        this.batch(items);
      }
    }, 'plain danger');
    select.disabled = clear.disabled = !items.length;
    copy.disabled = fill.disabled = remove.disabled = empty;
    controls.replaceChildren(select, copy, fill, remove, clear);
    if (this.clearArmed) controls.append(button('取消', () => { this.clearArmed = false; this.batch(items); }, 'plain'));
  }

  showCopyText(value: string): void {
    if (!this.panel) return;
    const box = document.createElement('textarea');
    box.className = 'manual';
    box.value = value;
    box.readOnly = true;
    box.rows = 4;
    choiceLabel(box, '手动复制的问题列表');
    this.bodyStatus.before(box);
    box.focus();
    box.select();
    this.dialog.addEventListener('close', () => box.remove(), { once: true });
    this.message('长按选中文本并复制。');
  }
}
