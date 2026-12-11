// ==UserScript==
// @name         ChatGPT Mobile Reader · 运行诊断
// @namespace    chatgpt-mobile-reader/research
// @version      0.1.0
// @description  在本页内记录去标识的目录、会话与媒体事件，点「诊断」查看或复制。
// @match        https://chatgpt.com/*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// @noframes
// ==/UserScript==
(() => {
  'use strict';
  if (window.top !== window || document.querySelector('cmr-audit-panel')) return;
  const log = [];
  const counters = new Map();
  const aliases = new Map();
  const rootNumbers = new WeakMap();
  const windows = new WeakMap();
  const observedAudio = new WeakSet();
  const unit = '[data-chatgpt-search-message-ids]';
  const ownership = 'data-chatgpt-selection-conversation-id';
  const shell = '[data-turn-key],[data-turn-id],[data-testid^="conversation-turn-"]';
  let nextRoot = 0, nextAudio = 0, dropped = 0, epoch = 0;
  let route, lastShape, timer;
  const anon = (kind, value) => {
    if (!value) return null;
    const key = kind + ':' + value;
    if (!aliases.has(key)) {
      const n = (counters.get(kind) || 0) + 1;
      counters.set(kind, n);
      if (aliases.size >= 3000) aliases.delete(aliases.keys().next().value);
      aliases.set(key, kind + n);
    }
    return aliases.get(key);
  };
  const chat = () => location.pathname.match(/\/c\/([\w-]+)(?:\/|$)/)?.[1] || '';
  function record(type, data = {}) {
    const current = chat();
    const at = Math.round(performance.now());
    function append(event) {
      if (log.length >= 180) { log.shift(); dropped++; }
      log.push(event);
    }
    if (current !== route) {
      route = current;
      append({ at, type: 'route', epoch: ++epoch, chat: anon('C', current) });
    }
    append({ at, epoch, type, ...data });
  }

  function shape(force = false) {
    const current = chat();
    const roots = [...document.querySelectorAll('.thread-scroll-container')];
    const reader = document.querySelector('chatgpt-mobile-reader')?.shadowRoot;
    const samples = roots.slice(-4).map(root => {
      if (!rootNumbers.has(root)) rootNumbers.set(root, ++nextRoot);
      const turns = [...root.querySelectorAll(shell)].filter(el => !el.parentElement?.closest(shell));
      const keys = new Set(turns.map(t => t.dataset.turnKey || t.dataset.turnId || t.dataset.testid));
      const previous = windows.get(root);
      let match = 0, foreign = 0, missing = 0;
      for (const t of turns) {
        const owner = t.closest('[data-conversation-id]')?.dataset.conversationId || t.querySelector('[' + ownership + ']')?.getAttribute(ownership);
        if (!owner) missing++;
        else if (owner === current) match++;
        else foreign++;
      }
      const ends = [...keys];
      const sample = { root: rootNumbers.get(root), visible: root.getBoundingClientRect().height > 0,
        turns: turns.length, match, foreign, missing, first: anon('T', ends[0]), last: anon('T', ends.at(-1)) };
      if (previous && (previous.size !== keys.size || [...keys].some(key => !previous.has(key)))) {
        sample.overlap = [...keys].filter(key => previous.has(key)).length;
      }
      windows.set(root, keys);
      return sample;
    });
    const sheet = reader?.querySelector('.sheet');
    const state = { rootCount: roots.length, samples, reader: !!reader, documentAudio: document.querySelectorAll('audio').length };
    if (sheet && sheet.getBoundingClientRect().height > 0 && sheet.querySelector('.scan')) state.tocRows = sheet.querySelectorAll('.row').length;
    const signature = JSON.stringify([current, state]);
    if (force || lastShape !== signature) { lastShape = signature; record('dom', state); }
  }
  function schedule() {
    if (timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; shape(); }, 110);
  }
  new MutationObserver(schedule).observe(document, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['data-turn-key', 'data-turn-id', 'data-conversation-id', ownership, 'data-chatgpt-search-message-ids', 'hidden', 'style', 'class'] });
  window.addEventListener('popstate', () => shape(true));
  window.addEventListener('pageshow', () => shape(true));
  window.addEventListener('pagehide', () => record('pagehide'));
  document.addEventListener('visibilitychange', () => record('visibility', { visible: !document.hidden }));
  document.addEventListener('click', event => {
    const button = event.target instanceof Element && event.target.closest('button,[role=menuitem]');
    if (!button) return;
    const label = (button.getAttribute('aria-label') || '') + ' ' + (button.dataset.testid || '');
    if (!/read.aloud|voice-play|朗[讀读]|読み上げ|stop.reading/i.test(label)) return;
    const turn = button.closest(shell);
    const units = turn ? [...turn.querySelectorAll(unit)].filter(el =>
      /assistant/.test(el.getAttribute('data-chatgpt-search-unit-key') || '') || el.matches('[data-markdown-text-style]')) : [];
    const candidates = units.flatMap(el => (el.getAttribute('data-chatgpt-search-message-ids') || '').split(/\s+/)).filter(Boolean);
    const marks = turn ? [...turn.querySelectorAll('[data-chatgpt-selection-message-id]')].slice(-8) : [];
    record('read-button', { trusted: event.isTrusted, turn: anon('T', turn?.dataset.turnKey || turn?.dataset.turnId || turn?.dataset.testid),
      candidates: candidates.slice(0, 8).map(id => anon('M', id)),
      selection: marks.map(el => anon('M', el.dataset.chatgptSelectionMessageId)),
      owner: anon('C', turn?.closest('[data-conversation-id]')?.dataset.conversationId || turn?.querySelector('[' + ownership + ']')?.getAttribute(ownership)) });
  }, true);

  try {
    const observer = new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        const u = new URL(e.name);
        if (u.origin !== location.origin) continue;
        const history = u.pathname.match(/^\/backend-api\/(conversation|conversations)\/([\w-]+)(\/messages)?\/?$/);
        const speech = /^\/backend-api\/(?:anonym\/)?(?:synthesize|speech\/generation)\/?$/.test(u.pathname);
        if (!history && !speech) continue;
        const common = { start: Math.round(e.startTime), ms: Math.round(e.duration), status: e.responseStatus };
        if (speech) record('speech-resource', { ...common, message: anon('M', u.searchParams.get('message_id') || u.searchParams.get('messageId')) });
        else record('history-resource', { ...common, chat: anon('C', history[2]), page: !!history[3],
          before: u.searchParams.has('before'), after: u.searchParams.has('after') });
      }
    });
    observer.observe({ type: 'resource', buffered: true });
  } catch { record('resource-observer-unavailable'); }

  function observeMedia(audio) {
    if (!(audio instanceof HTMLAudioElement) || observedAudio.has(audio)) return;
    observedAudio.add(audio);
    const media = ++nextAudio;
    const report = type => record(type, { media, mounted: audio.isConnected, rate: audio.playbackRate,
      ended: audio.ended, time: Math.round(audio.currentTime) || 0, duration: Number.isFinite(audio.duration) ? Math.round(audio.duration) : null,
      error: audio.error?.code });
    for (const type of ['loadedmetadata', 'playing', 'pause', 'ended', 'ratechange', 'error']) audio.addEventListener(type, () => report(type));
    report('audio-seen');
  }
  const originalPlay = HTMLMediaElement.prototype.play;
  try {
    HTMLMediaElement.prototype.play = function (...args) {
      try { observeMedia(this); } catch { /* keep native call semantics */ }
      return Reflect.apply(originalPlay, this, args);
    };
  } catch { record('play-observer-unavailable'); }
  document.addEventListener('play', event => observeMedia(event.target), true);

  function mount() {
    const host = document.createElement('cmr-audit-panel');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>:host{position:fixed;bottom:max(3px,env(safe-area-inset-bottom));left:4px;z-index:2147483647;font:14px system-ui;color:CanvasText}section{background:Canvas;padding:8px;border:1px solid GrayText}textarea{display:block;width:min(83vw,540px);height:34vh;font:12px monospace}button{font:inherit;min-height:34px}</style><section hidden><textarea aria-label="诊断记录" readonly></textarea><button type="button">复制记录</button></section><button type="button">诊断</button>';
    const section = shadow.querySelector('section'), area = shadow.querySelector('textarea');
    function snapshot() {
      shape(true);
      let settings = {};
      try {
        const s = JSON.parse(localStorage.getItem('chatgpt-mobile-reader:v1:settings') || '{}');
        settings = { rate: Number.isFinite(s.rate) ? s.rate : null, continuous: typeof s.continuous === 'boolean' ? s.continuous : null,
          follow: ['off', 'answer', 'paragraph'].includes(s.follow) ? s.follow : null };
      } catch { /* storage may be unavailable */ }
      area.value = JSON.stringify({ version: 1, dropped, settings, events: log }, null, 1);
    }
    shadow.lastElementChild.onclick = () => { section.hidden = !section.hidden; if (!section.hidden) snapshot(); };
    section.querySelector('button').onclick = async () => {
      snapshot();
      try { await navigator.clipboard.writeText(area.value); }
      catch { area.focus(); area.select(); }
    };
    document.body.append(host);
    shape(true);
  }
  record('start', { documentState: document.readyState });
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
