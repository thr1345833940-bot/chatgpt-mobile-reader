import { MAX_SLEEP_MINUTES, validSleepMinutes, type SleepMode, type SleepView } from '../audio/sleep.ts';
import { isLocale, languageNames, translator, type LanguagePreference, type Locale, type MessageKey, type Translate } from '../i18n/index.ts';
import type { Playback } from '../audio/engine.ts';
import type { NavigationTarget } from '../chatgpt/navigation.ts';
import type { Row } from '../chatgpt/index.ts';
import { timeLabel } from '../reading/inbox.ts';
import { FONT_SCALES, RATES, type InboxItem, type Settings } from '../reading/storage.ts';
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
  language(preference: LanguagePreference): void;
  fontScale(scale: Settings['fontScale']): void;
  startSleep(minutes: number, mode: SleepMode): void;
  cancelSleep(): void;
  returnTo(): void;
  retry(): void;
  download(): void;
  mark(): void;
  selectSave(): void;
  selectPlay(): void;
  jump(row: Row): void;
  play(row: Row): void;
  scan(): void;
  navigate(target: NavigationTarget): void;
  stopNavigation(): void;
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
  locale: Locale;
  sleep: SleepView;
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
  navigating?: NavigationTarget;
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
  private locale: Locale;
  private t: Translate;
  private host = document.createElement('chatgpt-mobile-reader');
  private root = this.host.attachShadow({ mode: 'open' });
  private panelId = crypto.randomUUID();
  private bar!: HTMLElement;
  private expanded!: HTMLElement;
  private dialog!: HTMLDialogElement;
  private toc!: HTMLElement;
  private inbox!: HTMLElement;
  private sheetTitle!: HTMLElement;
  private navigationOpen = false;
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

  constructor(actions: Actions, locale: Locale) {
    this.actions = actions;
    this.locale = locale;
    this.t = translator(locale);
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
    const times = element('div', 'time');
    times.append(element('span', 'position', '0:00'), element('span', 'duration', '—'));
    expanded.append(seek, times, element('div', 'transport'), element('div', 'options'),
      element('div', 'secondary'), statusElement());
    const compactRow = element('div', 'compact');
    const titleControl = element('button', 'title plain');
    titleControl.type = 'button';
    titleControl.setAttribute('aria-controls', expanded.id);
    titleControl.setAttribute('aria-expanded', 'false');
    titleControl.append(element('strong', '', this.t('reader')), element('small', '', this.t('expand')));
    compactRow.append(titleControl);
    const progress = element('div', 'progress-mini');
    progress.setAttribute('aria-hidden', 'true');
    progress.append(element('span'));
    bar.append(expanded, this.makeNavigation(), compactRow, progress);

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
      if (this.expanded.hidden) this.navigationOpen = false;
      this.renderNavigation(this.view?.navigating);
      this.layout(this.composer);
    });
    const compact = this.read('.compact');
    const toggle = button('▶', this.actions.toggle, 'main-play primary');
    const navigationToggle = button('', () => {
      if (!this.expanded.hidden) {
        this.expanded.hidden = true;
        title.setAttribute('aria-expanded', 'false');
        this.navigationOpen = false;
      } else this.navigationOpen = !this.navigationOpen;
      this.renderNavigation(this.view?.navigating);
      this.layout(this.composer);
    }, 'entry navigation-toggle');
    navigationToggle.setAttribute('aria-controls', 'reader-navigation');
    navigationToggle.setAttribute('aria-expanded', 'false');
    compact.append(toggle, navigationToggle, button('', () => this.open('toc'), 'entry toc-button'),
      button(this.t('inbox'), () => this.open('inbox'), 'entry inbox-button'));

    const transport = this.read('.transport');
    transport.append(
      button('', () => this.actions.move(-1), 'previous'),
      button('', () => this.actions.seek((this.view?.state.position ?? 0) - 10), 'back10'),
      button(this.t('play'), this.actions.toggle, 'center-play primary'),
      button('', () => this.actions.seek((this.view?.state.position ?? 0) + 10), 'ahead10'),
      button('', () => this.actions.move(1), 'next'),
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
    for (const speed of RATES) selectOption(rate, `${speed}×`, String(speed));
    rate.addEventListener('change', () => this.actions.rate(Number(rate.value)));
    const follow = document.createElement('select');
    follow.className = 'follow';
    selectOption(follow, '', 'answer');
    selectOption(follow, '', 'paragraph');
    selectOption(follow, '', 'off');
    follow.addEventListener('change', () => this.actions.follow(follow.value as Settings['follow']));
    const mode = button(this.t('single'), this.actions.continuous, 'mode');
    mode.setAttribute('aria-pressed', 'false');
    const language = document.createElement('select');
    language.className = 'language';
    selectOption(language, '', 'auto');
    for (const [code, name] of Object.entries(languageNames)) selectOption(language, name, code);
    language.addEventListener('change', () => this.actions.language(isLocale(language.value) ? language.value : 'auto'));
    const languageOption = element('label', 'language-option');
    languageOption.append(element('span', 'language-label'), language);
    const font = element('select', 'font-scale');
    for (const scale of FONT_SCALES) selectOption(font, `${scale}%`, String(scale));
    font.addEventListener('change', () => {
      const scale = FONT_SCALES.find(value => String(value) === font.value);
      if (scale !== undefined) this.actions.fontScale(scale);
    });
    const fontOption = element('label', 'font-option');
    fontOption.append(element('span', 'font-label'), font);
    options.append(rate, mode, follow, languageOption, fontOption);

    const secondary = this.read('.secondary');
    const debug = document.createElement('label');
    debug.className = 'setting-debug';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'debug';
    check.addEventListener('change', () => this.actions.debug(check.checked));
    debug.append(check, element('span', 'debug-label'));
    secondary.append(
      button(this.t('returnAudio'), this.actions.returnTo, 'return'),
      button('', this.actions.mark, 'mark'),
      button('', this.actions.download, 'download'),
      button(this.t('retry'), this.actions.retry, 'retry'),
      debug,
    );

    this.expanded.append(this.makeSleepControls());

    this.closeButton = button('', () => this.close(), 'plain');
    this.read('.sheet-head').append(this.closeButton);
    this.read('.scope', this.toc).append(button(this.t('loadOlder'), this.actions.scan, 'scan'));
    this.dialog.addEventListener('click', event => { if (event.target === this.dialog) this.close(); });
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    this.selectPlayButton = button('', this.actions.selectPlay);
    this.selectionBar.append(button('', this.actions.selectSave, 'primary save-selection'), this.selectPlayButton);
    this.selectionBar.addEventListener('pointerdown', event => event.preventDefault());
    window.addEventListener('popstate', () => this.onBack());
    this.measure.observe(this.bar);
    window.addEventListener('resize', () => this.layout(this.composer), { passive: true });
    window.visualViewport?.addEventListener('resize', () => this.layout(this.composer), { passive: true });
    window.visualViewport?.addEventListener('scroll', () => this.layout(this.composer), { passive: true });
    document.addEventListener('focusin', () => this.layout(this.composer));
    document.addEventListener('focusout', () => requestAnimationFrame(() => this.layout(this.composer)));
    this.localize();
    document.body.append(this.host);
  }

  private makeNavigation(): HTMLElement {
    const nav = element('div', 'reading-navigation');
    nav.id = 'reader-navigation';
    nav.hidden = true;
    const controls = element('div', 'navigation-actions');
    const targets: NavigationTarget[] = ['start', 'previous', 'next', 'end'];
    for (const target of targets) controls.append(button('', () => this.actions.navigate(target), `jump-${target}`));
    const progress = element('div', 'navigation-progress');
    progress.hidden = true;
    progress.append(statusElement('navigation-status'),
      button('', () => this.actions.stopNavigation(), 'stop-navigation'));
    nav.append(controls, progress);
    return nav;
  }

  private renderNavigation(target?: NavigationTarget): void {
    const open = this.navigationOpen || !this.expanded.hidden || target !== undefined;
    this.read('.reading-navigation').hidden = !open;
    this.read('.navigation-toggle').setAttribute('aria-expanded', String(open));
    this.read('.navigation-progress').hidden = !target;
    if (target) {
      const message = target === 'start' ? 'findingStart' : target === 'end' ? 'findingEnd' : 'findingQuestion';
      text(this.read('.navigation-status'), this.t(message));
    }
  }

  private makeSleepControls(): HTMLDetailsElement {
    const details = element('details', 'sleep-timer');
    const summary = element('summary');
    summary.append(element('span', 'timer-label'), element('small', 'timer-summary'));
    details.append(summary);

    const form = element('form', 'timer-form');
    form.noValidate = true;
    const minutes = element('input', 'timer-minutes');
    minutes.type = 'number';
    minutes.inputMode = 'numeric';
    minutes.min = '1';
    minutes.max = String(MAX_SLEEP_MINUTES);
    minutes.step = '1';
    const duration = element('label', 'timer-duration');
    duration.append(element('span', 'timer-minutes-label'), minutes);

    const mode = element('select', 'timer-mode');
    selectOption(mode, '', 'immediate');
    selectOption(mode, '', 'finish');
    const behavior = element('label', 'timer-behavior');
    behavior.append(element('span', 'timer-mode-label'), mode);

    const start = element('button', 'timer-start primary');
    start.type = 'submit';
    const cancel = button('', () => this.actions.cancelSleep(), 'timer-cancel');
    const error = element('span', 'timer-error');
    error.setAttribute('role', 'alert');
    form.append(duration, behavior, start, cancel, error);
    minutes.addEventListener('input', () => text(error, ''));
    form.addEventListener('submit', event => {
      event.preventDefault();
      const value = minutes.valueAsNumber;
      if (!validSleepMinutes(value)) {
        text(error, this.t('timerInvalid'));
        minutes.focus();
        return;
      }
      text(error, '');
      this.actions.startSleep(value, mode.value === 'finish' ? 'finish' : 'immediate');
    });
    details.append(form);
    return details;
  }

  private sleepStatus(sleep: SleepView): string {
    if (sleep.kind === 'countdown') return this.t('timerRemaining', { time: timeLabel(sleep.seconds) });
    if (sleep.kind === 'finishing') return this.t('timerFinishing');
    if (sleep.kind === 'stopped') return this.t('timerStopped');
    return '';
  }

  private localize(): void {
    this.host.lang = this.locale;
    const labels: Record<string, MessageKey> = {
      '.toc-button': 'toc', '.previous': 'previous', '.next': 'next',
      '.navigation-toggle': 'navigation', '.jump-start': 'threadStart', '.jump-end': 'threadEnd',
      '.jump-previous': 'questionPrevious', '.jump-next': 'questionNext', '.stop-navigation': 'stopNavigation',
      '.back10': 'backTen', '.ahead10': 'forwardTen', '.mark': 'mark',
      '.download': 'download', '.debug-label': 'debug', '.save-selection': 'saveSelection',
      '.language-label': 'language', '.font-label': 'fontScale',
      '.timer-label': 'sleepTimer', '.timer-minutes-label': 'timerMinutes', '.timer-mode-label': 'timerMode',
      '.timer-mode [value="immediate"]': 'timerImmediate', '.timer-mode [value="finish"]': 'timerFinish',
      '.timer-start': 'timerStart', '.timer-cancel': 'timerCancel',
      '.follow [value="answer"]': 'followAnswer', '.follow [value="paragraph"]': 'followParagraph',
      '.follow [value="off"]': 'followOff', '.language [value="auto"]': 'autoLanguage',
    };
    for (const [selector, key] of Object.entries(labels)) text(this.read(selector), this.t(key));
    choiceLabel(this.read('.seek'), this.t('seek'));
    choiceLabel(this.read('.rate'), this.t('rate'));
    choiceLabel(this.read('.follow'), this.t('follow'));
    choiceLabel(this.read('.language'), this.t('language'));
    choiceLabel(this.read('.font-scale'), this.t('fontScale'));
    text(this.read('.timer-error'), '');
    text(this.closeButton, this.t('close'));
    text(this.selectPlayButton, this.t('playNear'));
    if (this.panel) text(this.sheetTitle, this.t(this.panel === 'toc' ? 'tocTitle' : 'inboxTitle'));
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
    if (this.locale !== view.locale) {
      this.locale = view.locale;
      this.t = translator(view.locale);
      this.localize();
      this.rowKey = this.drawerKey = '';
      this.toast.hidden = true;
      text(this.bodyStatus, '');
    }
    if (previous?.id !== view.id) {
      this.selected.clear();
      this.rowKey = this.drawerKey = '';
      if (this.panel) this.dismiss();
      this.layout(this.composer);
    }
    const state = view.state;
    const live = ['playing', 'loading', 'buffering'].includes(state.phase);
    const action = live ? this.t('pause') : view.canRetry || state.phase === 'blocked' ? this.t('resume') : this.t('play');
    text(this.read('.title strong'), view.title);
    const sleepStatus = this.sleepStatus(view.sleep);
    const status = view.sleep.kind === 'stopped' && !state.fault ? sleepStatus : view.status || sleepStatus;
    text(this.read('.title small'), status || (state.ticket ? timeLabel(state.position) : this.t('expand')));
    text(this.read('.timer-summary'), sleepStatus);
    this.read<HTMLButtonElement>('.timer-cancel').disabled = view.sleep.kind === 'off';
    if (previous?.settings.sleepMinutes !== view.settings.sleepMinutes) {
      this.read<HTMLInputElement>('.timer-minutes').value = String(view.settings.sleepMinutes);
    }
    if (previous?.settings.sleepMode !== view.settings.sleepMode) {
      this.read<HTMLSelectElement>('.timer-mode').value = view.settings.sleepMode;
    }
    if (previous?.settings.fontScale !== view.settings.fontScale) {
      this.host.style.setProperty('--font-scale', String(view.settings.fontScale / 100));
      this.read<HTMLSelectElement>('.font-scale').value = String(view.settings.fontScale);
    }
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
    text(this.read('.return'), view.suspended ? this.t('resumeFollow') : this.t('returnAudio'));
    this.read<HTMLButtonElement>('.mark').disabled = !state.ticket || state.position < 0.05;
    this.read<HTMLButtonElement>('.download').disabled = !state.download;
    this.read<HTMLButtonElement>('.retry').hidden = !view.canRetry;
    text(this.read('.retry'), state.phase === 'blocked' ? this.t('tapResume') : state.phase === 'ended' ? this.t('findNext') : this.t('retryPosition'));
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
    text(this.read('.inbox-button'), view.items.length ? this.t('inboxCount', { count: view.items.length }) : this.t('inbox'));
    this.read<HTMLSelectElement>('.rate').value = String(view.settings.rate);
    this.read<HTMLSelectElement>('.follow').value = view.settings.follow;
    this.read<HTMLSelectElement>('.language').value = view.settings.language;
    this.read<HTMLInputElement>('.debug').checked = view.settings.debug;
    const mode = this.read('.mode');
    mode.setAttribute('aria-pressed', String(view.settings.continuous));
    text(mode, view.settings.continuous ? this.t('continuous') : this.t('single'));
    this.renderNavigation(view.navigating);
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
    text(this.sheetTitle, panel === 'toc' ? this.t('tocTitle') : this.t('inboxTitle'));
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
    const summary = view.complete ? this.t('branchCount', { count: view.rows.length })
      : this.t('partialCount', { count: view.rows.length });
    text(this.read('.scope span', this.toc), summary);
    const scan = this.read<HTMLButtonElement>('.scan', this.toc);
    scan.hidden = view.complete && !view.scanning;
    text(scan, view.scanning ? this.t('stopLoading') : this.t('loadOlder'));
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
        empty.textContent = this.t('noTurns');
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
        summary.append(row.title || this.t(row.userId ? 'attachmentPrompt' : 'answer'), indicator);
        title.append(number, summary);
        const play = button(this.t('readAloud'), () => this.close(() => this.actions.play(row)), 'row-play');
        choiceLabel(play, this.t('readTurn', { number: row.number }));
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
          playing ? this.t('playPosition') : '', reading ? this.t('browsing') : '', status === 'generating' ? this.t('generatingBadge') : '',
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
      empty.textContent = view.storageAvailable ? this.t('inboxEmpty')
        : this.t('storageUnavailable');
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
      choiceLabel(box, this.t('selectItem', { title: item.title }));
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
      metadata.textContent = `${new Date(item.created).toLocaleString(this.locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
        + (item.seconds === undefined ? '' : ' · ' + this.t('audioTime', { time: timeLabel(item.seconds) }));
      content.append(title, metadata);
      if (item.quote || item.approximation) {
        const quote = document.createElement('blockquote');
        quote.textContent = item.quote?.exact ?? this.t('approxParagraph', { text: item.approximation ?? '' });
        content.append(quote);
      }
      const note = document.createElement('textarea');
      note.value = item.note;
      note.rows = 1;
      note.maxLength = 1000;
      note.placeholder = this.t('notePlaceholder');
      choiceLabel(note, this.t('noteLabel', { title: item.title }));
      note.addEventListener('input', () => {
        item.note = note.value;
        this.rowKey = JSON.stringify(view.items.map(entry => [entry.id, entry.note])) + view.storageAvailable;
        this.actions.note(item, note.value);
      });
      const links = document.createElement('div');
      links.className = 'inline-actions';
      links.append(button(this.t('jumpSource'), () => this.close(() => this.actions.openItem(item, false))));
      if (item.seconds !== undefined) links.append(button(this.t('playMark'), () => this.close(() => this.actions.openItem(item, true))));
      links.append(button(this.t('delete'), () => this.actions.remove([item.id]), 'plain danger'));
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
    const select = button(all ? this.t('deselectAll') : this.t('selectAll'), () => {
      this.selected = new Set(all ? [] : items.map(item => item.id));
      this.rowKey = '';
      if (this.view) this.renderInbox(this.view);
    });
    const copy = button(this.t('copyQuestions'), () => this.actions.copy(chosen()));
    const fill = button(this.t('fillDraft'), () => this.close(() => this.actions.fill(chosen())), 'primary');
    const remove = button(this.t('deleteSelected'), () => this.actions.remove(chosen().map(item => item.id)), 'danger');
    const clear = button(this.clearArmed ? this.t('confirmClear') : this.t('clearAll'), () => {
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
    if (this.clearArmed) controls.append(button(this.t('cancel'), () => { this.clearArmed = false; this.batch(items); }, 'plain'));
  }

  showCopyText(value: string): void {
    if (!this.panel) return;
    const box = document.createElement('textarea');
    box.className = 'manual';
    box.value = value;
    box.readOnly = true;
    box.rows = 4;
    choiceLabel(box, this.t('manualCopyLabel'));
    this.bodyStatus.before(box);
    box.focus();
    box.select();
    this.dialog.addEventListener('close', () => box.remove(), { once: true });
    this.message(this.t('manualCopy'));
  }
}
