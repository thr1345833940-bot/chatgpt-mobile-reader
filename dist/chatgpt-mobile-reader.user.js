// ==UserScript==
// @name         ChatGPT Mobile Reader
// @namespace    chatgpt-mobile-reader
// @version      0.7.0-beta.3
// @description  A mobile-first reader for ChatGPT with native audio, continuous playback, conversation navigation, and a reading inbox.
// @description:zh-CN ChatGPT 原生朗读、连续播放、对话目录和阅读暂存
// @description:zh-TW ChatGPT 原生朗讀、連續播放、對話目錄和閱讀暫存
// @description:ja ChatGPT の読み上げに連続再生、会話の目次、読書メモを追加
// @homepageURL  https://github.com/thr1345833940-bot/chatgpt-mobile-reader
// @supportURL   https://github.com/thr1345833940-bot/chatgpt-mobile-reader/issues
// @match        https://chatgpt.com/*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// @noframes
// @license      MIT
// ==/UserScript==

/*
ChatGPT Mobile Reader
MIT License

Copyright (c) 2026 ChatGPT Mobile Reader contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Audio retention and MSE fallback adapted from Infoxica / ChatGPT Audio Controls
1.4.2 candidate at a4e909f9f6516845881350046fdcf13b3d6ab2b7.
https://github.com/infoxica/chatgpt-audio-controls

MIT License

Copyright (c) 2026 Infoxica

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
"use strict";
(() => {
  // src/chatgpt/windows.ts
  var MAX_WINDOWS = 8;
  var MAX_TURNS = 4e3;
  function turnReplaced(before, after) {
    if (before.key !== after.key) return true;
    if (before.user && after.user && (before.user.id !== after.user.id || before.user.text !== after.user.text)) return true;
    if (!before.answer || !after.answer) return false;
    if (before.answer.id !== after.answer.id && !before.answer.nativeIds?.includes(after.answer.id) && !after.answer.nativeIds?.includes(before.answer.id)) return true;
    return before.answer.state === "ready" && after.answer.state === "ready" && before.answer.text !== after.answer.text;
  }
  function keepObservedMessages(before, after) {
    if (!before || turnReplaced(before, after)) return after;
    return { ...after, user: after.user ?? before.user, answer: after.answer ?? before.answer };
  }
  function merge(previous, next, offset) {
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
  var ObservedWindows = class {
    windows = [];
    current = [];
    get segments() {
      return this.windows;
    }
    clear() {
      this.windows = [];
      this.current = [];
    }
    observe(turns) {
      if (!turns.length) return [];
      let current = turns;
      const remaining = [...this.windows];
      let discarded = [];
      while (remaining.length) {
        const positions = new Map(current.map((turn, index2) => [turn.key, index2]));
        const index = remaining.findIndex((window2) => window2.some((turn) => positions.has(turn.key)));
        if (index < 0) break;
        const [previous] = remaining.splice(index, 1);
        const common = previous.findIndex((turn) => positions.has(turn.key));
        const offset = common - positions.get(previous[common].key);
        const result = merge(previous, current, offset);
        current = result.turns;
        if (result.discarded.length) {
          discarded = [...result.discarded, ...remaining.flat()];
          remaining.length = 0;
        }
      }
      if (current.length > MAX_TURNS) {
        const start = Math.max(0, Math.min(
          current.length - MAX_TURNS,
          current.findIndex((turn) => turn.key === turns[0].key) - Math.floor(MAX_TURNS / 2)
        ));
        current = current.slice(start, start + MAX_TURNS);
      }
      this.windows = [...remaining.slice(1 - MAX_WINDOWS), current];
      this.current = current;
      return discarded;
    }
  };

  // src/chatgpt/index.ts
  function record(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  }
  function summarize(text2) {
    const clean = text2.replace(/\s+/g, " ").trim();
    return clean.length > 130 ? clean.slice(0, 129) + "…" : clean;
  }
  function visibleMessage(message, id) {
    const role = record(message?.author)?.role;
    const metadata = record(message?.metadata);
    if (role !== "user" && role !== "assistant" || metadata?.is_visually_hidden_from_conversation || metadata?.is_user_system_message || message?.recipient && message.recipient !== "all" || message?.channel && message.channel !== "final") return;
    const parts = record(message?.content)?.parts;
    let sample = "";
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (typeof part === "string") sample += part.slice(0, 650 - sample.length) + " ";
        if (sample.length >= 650) break;
      }
    }
    const text2 = summarize(sample);
    if (role === "assistant" && !text2) return;
    const status = message?.status;
    const state = status === "in_progress" || status === "streaming" ? "generating" : status === "failed" || status === "cancelled" ? "unavailable" : "ready";
    return { id, nativeId: id, text: text2, role, state };
  }
  function parseMessagePage(value, before) {
    const wrapper = record(value);
    const page2 = record(wrapper?.data) ?? wrapper;
    if (!Array.isArray(page2?.messages) || page2.messages.length > 6e3) return;
    const info = record(page2.page_info ?? page2.pageInfo);
    if (!info) return;
    const hasEarlier = info.has_previous_page ?? info.hasPreviousPage;
    const cursor = info.start_cursor ?? info.startCursor;
    const earlier = hasEarlier === false ? null : hasEarlier === true && typeof cursor === "string" && cursor && cursor !== before ? cursor : void 0;
    const entries = page2.messages.flatMap((raw) => {
      const message = record(raw);
      if (typeof message?.id !== "string" || !message.id) return [];
      const parsed = visibleMessage(message, message.id);
      return parsed ? [{ parsed, time: message.create_time }] : [];
    });
    if (entries.every((entry) => typeof entry.time === "number" && Number.isFinite(entry.time))) {
      entries.sort((a, b) => Number(a.time) - Number(b.time));
    }
    return { before, earlier, messages: entries.map((entry) => entry.parsed) };
  }
  function nativePath(branch, complete) {
    return { branch, positions: new Map(branch.map((message, index) => [message.id, index])), complete };
  }
  function joinMessagePages(pages) {
    const chain = [];
    const visited = /* @__PURE__ */ new Set();
    let cursor = null;
    let complete = false;
    while (!visited.has(cursor)) {
      visited.add(cursor);
      const page2 = pages.get(cursor);
      if (!page2) break;
      chain.push(page2);
      if (page2.earlier === null) {
        complete = true;
        break;
      }
      if (page2.earlier === void 0) break;
      cursor = page2.earlier;
    }
    const branch = [];
    const ids = /* @__PURE__ */ new Set();
    for (const page2 of chain.reverse()) {
      for (const message of page2.messages) {
        if (ids.has(message.id)) continue;
        ids.add(message.id);
        branch.push(message);
        if (branch.length >= 12e3) return nativePath(branch, false);
      }
    }
    return branch.length ? nativePath(branch, complete) : void 0;
  }
  function parseBranch(value) {
    const envelope = record(value);
    const graph = record(envelope?.data) ?? record(envelope?.conversation) ?? envelope;
    const mapping = record(graph?.mapping);
    const current = graph?.current_node ?? graph?.currentNode ?? graph?.current_node_id;
    if (!mapping || typeof current !== "string") return;
    const branch = [];
    const seen = /* @__PURE__ */ new Set();
    let key = current;
    while (key !== null) {
      if (seen.has(key) || seen.size >= 12e3 || !Object.hasOwn(mapping, key)) return;
      seen.add(key);
      const node = record(mapping[key]);
      if (!node || node.parent !== null && typeof node.parent !== "string") return;
      const message = record(node.message);
      const parsed = visibleMessage(message, typeof message?.id === "string" ? message.id : key);
      if (parsed) branch.push(parsed);
      key = node.parent;
    }
    return branch.reverse();
  }
  function addRows(items, mounted, busy) {
    const rows = [];
    let group = 0;
    let previousOrder;
    let latestUser;
    for (const item of items) {
      if (previousOrder !== void 0 && item.order !== void 0 && item.order > previousOrder + 1) {
        group++;
        latestUser = void 0;
      }
      previousOrder = item.order;
      if (item.user) {
        latestUser = {
          id: item.user.id,
          userId: item.user.id,
          title: item.user.text,
          number: rows.length + 1,
          group,
          order: item.order,
          rank: rows.length,
          mounted: mounted.has(item.user.id)
        };
        rows.push(latestUser);
      }
      if (!item.answer) continue;
      if (latestUser && !latestUser.answer) {
        latestUser.id = item.answer.id;
        latestUser.answer = item.answer;
        latestUser.order = item.order;
        latestUser.mounted = mounted.has(item.answer.id);
      } else {
        rows.push({
          id: item.answer.id,
          answer: item.answer,
          userId: latestUser?.userId,
          title: latestUser?.title ?? item.answer.text,
          number: rows.length + 1,
          group,
          order: item.order,
          rank: rows.length,
          mounted: mounted.has(item.answer.id)
        });
      }
    }
    if (busy) {
      const latest = rows.at(-1);
      if (latest?.answer?.state === "unavailable" && mounted.has(latest.id)) {
        latest.answer = { ...latest.answer, state: "generating" };
      }
    }
    return rows;
  }
  var ConversationIndex = class {
    observed = /* @__PURE__ */ new Map();
    windows = new ObservedWindows();
    graph;
    pages = /* @__PURE__ */ new Map();
    paged;
    invalid = /* @__PURE__ */ new Map();
    lastConfirmed;
    revision = 0;
    rows = [];
    complete = false;
    busy = false;
    reset() {
      this.observed.clear();
      this.windows.clear();
      this.dropNativeHistory();
      this.invalid.clear();
      this.lastConfirmed = void 0;
      this.revision = 0;
      this.rows = [];
      this.complete = this.busy = false;
    }
    offer(branch) {
      this.graph = nativePath(branch, true);
    }
    offerPage(page2) {
      this.pages.set(page2.before, page2);
      if (this.pages.size > 64) {
        const oldestRequest = [...this.pages.keys()].find((cursor) => cursor !== null);
        if (oldestRequest !== void 0) this.pages.delete(oldestRequest);
      }
      this.paged = joinMessagePages(this.pages);
    }
    dropNativeHistory() {
      this.graph = this.paged = void 0;
      this.pages.clear();
    }
    invalidate(removed, visible) {
      this.revision++;
      const visibleById = new Map(visible.map((message) => [message.id, message]));
      for (const old of removed) {
        const current = old.answer && visibleById.get(old.answer.id);
        if (old.answer && (!current || old.answer.state === "ready" && old.answer.text !== current.text)) {
          this.invalid.set(old.answer.id, this.revision);
          if (old.answer.id === this.lastConfirmed) this.lastConfirmed = void 0;
        }
      }
      while (this.invalid.size > 4e3) this.invalid.delete(this.invalid.keys().next().value);
      this.dropNativeHistory();
    }
    update(turns, busy, newest) {
      this.busy = busy;
      const visible = turns.flatMap((turn) => [turn.user, turn.answer].filter((item) => Boolean(item)));
      const ids = new Set(visible.map((message) => message.id));
      const ordered = turns.length > 0 && turns.every((turn, index) => turn.order !== void 0 && (index === 0 || turn.order > turns[index - 1].order));
      if (ordered) {
        const changedAt = turns.find((turn) => {
          const previous = this.observed.get(turn.order);
          return previous && turnReplaced(previous, turn);
        })?.order;
        if (changedAt !== void 0) {
          const stillMounted = new Set(turns.map((turn) => turn.order));
          const replaced = [];
          for (const [position, old] of this.observed) {
            if (position < changedAt) continue;
            replaced.push(old);
            if (!stillMounted.has(position)) this.observed.delete(position);
          }
          this.invalidate(replaced, visible);
        }
        for (const turn of turns) {
          const position = turn.order;
          const old = changedAt !== void 0 && position >= changedAt ? void 0 : this.observed.get(position);
          this.observed.set(position, keepObservedMessages(old, turn));
        }
        while (this.observed.size > 4e3) this.observed.delete(this.observed.keys().next().value);
      } else if (turns.length) {
        const discarded = this.windows.observe(turns);
        if (discarded.length) this.invalidate(discarded, visible);
      }
      if (!visible.length) {
        this.rows = this.rows.map((row) => ({ ...row, mounted: false }));
        return;
      }
      const source = ordered ? [...this.observed.values()].sort((first, second) => first.order - second.order) : this.windows.segments.flat();
      const positionIn = (path2, message) => [message.nativeId ?? message.id, ...message.nativeIds ?? []].map((id) => path2.positions.get(id)).find((position) => position !== void 0);
      if (this.graph && visible.some((message) => message.nativeId && positionIn(this.graph, message) === void 0)) {
        this.graph = void 0;
      }
      const path = [this.graph, this.paged].find((candidate) => {
        if (!candidate) return false;
        let previous = -1;
        return visible.every((message) => {
          const position = positionIn(candidate, message);
          if (position === void 0 || position <= previous) return false;
          previous = position;
          return true;
        });
      });
      this.complete = Boolean(path?.complete && !busy);
      this.lastConfirmed = !busy && path ? [...path.branch].reverse().find((message) => message.role === "assistant")?.id : void 0;
      if (path && !busy && (path.complete || source.every((turn) => [turn.user, turn.answer].every((message) => !message || path.positions.has(message.nativeId ?? message.id))))) {
        const byId = new Map(visible.flatMap((message) => [message.id, ...message.nativeIds ?? []].map((id) => [id, message])));
        const pathTurns = path.branch.map((message, order) => ({
          key: message.id,
          order,
          [message.role === "user" ? "user" : "answer"]: { ...byId.get(message.id) ?? message, id: message.id, nativeId: message.id }
        }));
        this.rows = addRows(pathTurns, new Set(byId.keys()), busy);
        return;
      }
      if (ordered) this.rows = addRows(source, ids, busy);
      else {
        this.rows = [];
        for (const [segment, window2] of this.windows.segments.entries()) {
          for (const row of addRows(window2, ids, busy)) {
            this.rows.push({ ...row, group: segment, number: this.rows.length + 1, rank: this.rows.length });
          }
        }
      }
    }
    get evidenceKey() {
      return JSON.stringify([this.complete, this.busy, this.rows.map((row) => [row.id, row.group, row.mounted, row.answer?.state])]);
    }
    get(id) {
      return this.rows.find((row) => row.id === id || row.userId === id || row.answer?.nativeIds?.includes(id));
    }
    invalidated(id, since) {
      return (this.invalid.get(id) ?? 0) > since;
    }
    step(id, direction) {
      const row = this.get(id);
      if (!row) return { kind: "gap" };
      for (let index = row.rank + direction; index >= 0 && index < this.rows.length; index += direction) {
        const candidate = this.rows[index];
        if (row.group !== candidate.group) return { kind: "gap" };
        if (candidate.answer?.state === "ready") return { kind: "track", row: candidate };
        if (candidate.answer?.state === "generating" || !candidate.answer) return { kind: "generating" };
        if (candidate.answer?.state === "unavailable") return { kind: "gap" };
      }
      if (direction === 1 && this.busy) return { kind: "generating" };
      if (this.complete || direction === 1 && row.id === this.lastConfirmed) return { kind: "end" };
      return { kind: "gap" };
    }
  };

  // src/audio/capture.ts
  var AUDIO_LIMIT = 32 * 1024 * 1024;
  var HISTORY_LIMIT = 20 * 1024 * 1024;
  var IDLE_LIMIT = 6e4;
  var PREFIX_LENGTH = 2048;
  function parseUrl(input) {
    try {
      return new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
    } catch {
      return void 0;
    }
  }
  function speechUrl(url) {
    return Boolean(url?.origin === location.origin && /^\/backend-api\/(?:anonym\/)?(?:synthesize|speech\/generation)\/?$/.test(url.pathname));
  }
  function messageId(url) {
    return url.searchParams.get("message_id") ?? url.searchParams.get("messageId") ?? void 0;
  }
  function declaredLength(response) {
    const length = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding");
    return length && (!encoding || encoding === "identity") ? Number(length) : 0;
  }
  var IncompleteBody = class extends Error {
  };
  async function readBody(response, limit, signal, chunk) {
    const expected = declaredLength(response);
    if (!response.body || expected > limit) {
      void response.body?.cancel().catch(() => {
      });
      throw new Error("Body exceeds retention limit");
    }
    const reader = response.body.getReader();
    const cancel = () => {
      void reader.cancel().catch(() => {
      });
    };
    signal.addEventListener("abort", cancel, { once: true });
    let size = 0;
    const parts = [];
    try {
      while (true) {
        signal.throwIfAborted();
        let result;
        try {
          result = await reader.read();
        } catch {
          throw new IncompleteBody("Speech transport ended before EOF");
        }
        signal.throwIfAborted();
        if (result.done) break;
        size += result.value.byteLength;
        if (size > limit) {
          cancel();
          throw new Error("Body exceeds retention limit");
        }
        if (result.value.byteLength) chunk?.(result.value);
        parts.push(result.value);
      }
      if (!size || expected && size !== expected) throw new IncompleteBody("Speech body is incomplete");
      return new Blob(parts, { type: response.headers.get("content-type") || "application/octet-stream" });
    } finally {
      if (signal.aborted) cancel();
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
  }
  function appendPrefix(prefix, data) {
    const length = Math.min(data.length, PREFIX_LENGTH - prefix.length);
    if (!length) return prefix;
    const result = new Uint8Array(prefix.length + length);
    result.set(prefix);
    result.set(data.subarray(0, length), prefix.length);
    return result;
  }
  function matchesPrefix(prefix, transfer) {
    return prefix.length >= 256 && transfer.prefix.length >= prefix.length && prefix.every((byte, index) => transfer.prefix[index] === byte);
  }
  function audioType(value) {
    return /^(audio\/|application\/(?:ogg|octet-stream))/i.test(value);
  }
  var NativeAudioCapture = class {
    transfers = /* @__PURE__ */ new Set();
    objects = /* @__PURE__ */ new Map();
    mediaSources = /* @__PURE__ */ new WeakMap();
    buffers = /* @__PURE__ */ new WeakMap();
    blobTransfers = /* @__PURE__ */ new WeakMap();
    retainedObjects = /* @__PURE__ */ new WeakSet();
    resolving = /* @__PURE__ */ new WeakMap();
    historyJobs = /* @__PURE__ */ new Map();
    historyRequests = /* @__PURE__ */ new Map();
    historySerial = 0;
    nativePlay = HTMLMediaElement.prototype.play;
    hooks;
    constructor(hooks) {
      this.hooks = hooks;
    }
    install() {
      const capture = this;
      const nativeFetch = window.fetch;
      window.fetch = function(input, init) {
        const url = parseUrl(input);
        if (!url) return nativeFetch.call(this, input, init);
        if (speechUrl(url)) {
          const ticket = capture.hooks.ticket(messageId(url));
          if (!ticket) return nativeFetch.call(this, input, init);
          const conversation = url.searchParams.get("conversation_id");
          if (conversation && conversation !== ticket.conversation) return nativeFetch.call(this, input, init);
          if (!capture.hooks.isCurrent(ticket)) {
            return Promise.reject(new DOMException("Read Aloud was replaced", "AbortError"));
          }
          return capture.fetchSpeech(input, init, ticket, (value, options) => nativeFetch.call(this, value, options));
        }
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        const history2 = url.origin === location.origin && method.toUpperCase() === "GET";
        const graph = history2 && url.pathname.match(/^\/backend-api\/conversation\/([\w-]+)\/?$/)?.[1];
        const paged = history2 && !url.searchParams.has("after") && url.pathname.match(/^\/backend-api\/conversations\/([\w-]+)\/messages\/?$/)?.[1];
        const response = nativeFetch.call(this, input, init);
        const historyId = graph || paged;
        if (historyId) {
          const before = graph ? void 0 : url.searchParams.get("before");
          const token = capture.hooks.historyToken?.(historyId);
          if (token !== void 0) {
            const key = JSON.stringify([token, historyId, graph ? "graph" : "page", before]);
            const serial = ++capture.historySerial;
            capture.historyJobs.get(key)?.abort();
            capture.historyRequests.delete(key);
            capture.historyRequests.set(key, serial);
            while (capture.historyRequests.size > 64) capture.historyRequests.delete(capture.historyRequests.keys().next().value);
            const current = () => capture.hooks.historyToken?.(historyId) === token && capture.historyRequests.get(key) === serial;
            void response.then((value) => capture.readHistory(historyId, value, before, key, current)).catch(() => {
            });
          }
        }
        return response;
      };
      const create = URL.createObjectURL;
      const revoke = URL.revokeObjectURL;
      URL.createObjectURL = function(object) {
        const url = create.call(this, object);
        if (!capture.retainedObjects.has(object)) capture.registerObject(object, url);
        return url;
      };
      URL.revokeObjectURL = function(url) {
        capture.objects.delete(url);
        return revoke.call(this, url);
      };
      this.installMse();
      HTMLMediaElement.prototype.play = function() {
        let media;
        if (this instanceof HTMLAudioElement) {
          try {
            media = capture.resolve(this);
          } catch {
          }
        }
        if (media && (!capture.hooks.isCurrent(media.capture.ticket) || !capture.hooks.attach(media))) return Promise.resolve();
        if (!media && this instanceof HTMLAudioElement) {
          const source = capture.objects.get(this.src || this.currentSrc);
          if (source && source.candidates.length > 1) return capture.resolveWhileMuted(this, source);
        }
        const result = capture.nativePlay.call(this);
        if (media) void result.catch((error) => capture.hooks.rejected(media.capture.ticket, media.audio, error));
        return result;
      };
      document.addEventListener("play", (event) => {
        const audio = event.target;
        if (!(audio instanceof HTMLAudioElement) || this.resolving.has(audio)) return;
        const media = this.resolve(audio);
        if (media && (!this.hooks.isCurrent(media.capture.ticket) || !this.hooks.attach(media))) audio.pause();
      }, true);
    }
    activity(ticket) {
      return Math.max(0, ...[...this.transfers].filter((transfer) => transfer.ticket === ticket).map((transfer) => transfer.activity));
    }
    nativeResume(audio) {
      return this.nativePlay.call(audio);
    }
    localSource(object) {
      this.retainedObjects.add(object);
      return URL.createObjectURL(object);
    }
    stop(ticket) {
      for (const transfer of this.transfers) {
        if (transfer.ticket !== ticket) continue;
        clearTimeout(transfer.idle);
        transfer.detach();
        transfer.cancelled = true;
        transfer.copy.abort();
        transfer.request.abort();
        transfer.blob = void 0;
        if (transfer.completion === "pending") transfer.completion = "unavailable";
      }
      for (const object of this.objects.values()) {
        const owner = object.transfer ?? (object.candidates.length === 1 ? object.candidates[0] : void 0);
        if (owner?.ticket === ticket) object.blob = void 0;
      }
    }
    async fetchSpeech(input, options, ticket, fetch) {
      const host = options?.signal !== void 0 ? options.signal ?? void 0 : input instanceof Request ? input.signal : void 0;
      if (host?.aborted) return fetch(input, options);
      const request = new AbortController();
      const copy = new AbortController();
      const transfer = {
        ticket,
        request,
        copy,
        host,
        hold: false,
        completion: "pending",
        activity: performance.now(),
        prefix: new Uint8Array(),
        claimed: false,
        detach: () => {
        }
      };
      const abort = () => {
        if (!transfer.hold || transfer.completion !== "pending") request.abort(host?.reason);
      };
      host?.addEventListener("abort", abort, { once: true });
      transfer.detach = () => host?.removeEventListener("abort", abort);
      this.transfers.add(transfer);
      while (this.transfers.size > 8) {
        const old = this.transfers.values().next().value;
        this.stop(old.ticket);
        this.transfers.delete(old);
      }
      this.progress(transfer);
      let response;
      try {
        response = await fetch(input, { ...options, signal: request.signal });
      } catch (error) {
        this.finish(transfer, request.signal.aborted ? "unavailable" : "truncated");
        throw error;
      }
      transfer.activity = performance.now();
      if (!response.ok || response.status === 206 || !audioType(response.headers.get("content-type") ?? "application/octet-stream")) {
        this.finish(transfer, response.ok ? "unavailable" : "truncated");
        return response;
      }
      try {
        if (transfer.completion === "pending") {
          void readBody(response.clone(), AUDIO_LIMIT, copy.signal, (part) => {
            transfer.prefix = appendPrefix(transfer.prefix, part);
            this.progress(transfer);
          }).then((blob) => this.finish(transfer, "complete", blob), (error) => {
            this.finish(transfer, error instanceof IncompleteBody && !copy.signal.aborted ? "truncated" : "unavailable");
          });
        }
        const originalBlob = response.blob.bind(response);
        response.blob = async () => {
          const blob = await originalBlob();
          this.blobTransfers.set(blob, transfer);
          return blob;
        };
      } catch {
        this.finish(transfer, "unavailable");
      }
      return response;
    }
    progress(transfer) {
      transfer.activity = performance.now();
      clearTimeout(transfer.idle);
      transfer.idle = window.setTimeout(() => this.finish(transfer, "unavailable"), IDLE_LIMIT);
    }
    finish(transfer, completion, blob) {
      if (transfer.completion !== "pending") return;
      clearTimeout(transfer.idle);
      transfer.completion = completion;
      transfer.blob = blob;
      if (completion !== "complete") transfer.copy.abort();
      if (transfer.host?.aborted) transfer.request.abort(transfer.host.reason);
    }
    registerObject(object, url) {
      const isMediaSource = typeof MediaSource !== "undefined" && object instanceof MediaSource;
      const blob = object instanceof Blob ? object : void 0;
      const tagged = blob && this.blobTransfers.get(blob);
      if (!isMediaSource && !tagged && (!blob || !audioType(blob.type))) return;
      const now = performance.now();
      const candidates = tagged ? [tagged] : [...this.transfers].filter((transfer) => !transfer.claimed && (!transfer.cancelled || transfer.prefix.length > 0) && now - transfer.activity < IDLE_LIMIT);
      if (!isMediaSource && !candidates.length) return;
      const source = { candidates, transfer: tagged, streaming: isMediaSource, verifiedFile: Boolean(tagged && blob?.size) };
      if (tagged && blob?.size && blob.size <= AUDIO_LIMIT && !tagged.cancelled) source.blob = blob;
      if (!tagged && blob && candidates.length > 1) {
        void blob.slice(0, PREFIX_LENGTH).arrayBuffer().then((bytes) => {
          source.prefix = new Uint8Array(bytes);
        }).catch(() => {
        });
      }
      if (isMediaSource) {
        this.mediaSources.set(object, source);
        object.addEventListener("sourceended", () => {
          source.ended = true;
        });
      }
      this.objects.set(url, source);
      while (this.objects.size > 12) this.objects.delete(this.objects.keys().next().value);
    }
    installMse() {
      if (typeof MediaSource === "undefined" || typeof SourceBuffer === "undefined") return;
      const capture = this;
      const add = MediaSource.prototype.addSourceBuffer;
      const append = SourceBuffer.prototype.appendBuffer;
      const end = MediaSource.prototype.endOfStream;
      MediaSource.prototype.addSourceBuffer = function(type) {
        const buffer = add.call(this, type);
        const source = capture.mediaSources.get(this);
        if (source && audioType(type)) capture.buffers.set(buffer, source);
        return buffer;
      };
      SourceBuffer.prototype.appendBuffer = function(data) {
        append.call(this, data);
        const source = capture.buffers.get(this);
        if (!source || (source.prefix?.length ?? 0) >= PREFIX_LENGTH) return;
        const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        source.prefix = appendPrefix(source.prefix ?? new Uint8Array(), bytes);
      };
      MediaSource.prototype.endOfStream = function(error) {
        end.call(this, error);
        const source = capture.mediaSources.get(this);
        if (source) {
          source.ended = true;
          source.endError = error;
        }
      };
    }
    resolve(audio) {
      const url = audio.getAttribute("src") ? audio.src : audio.currentSrc;
      if (!url) return;
      const object = this.objects.get(url);
      if (object) {
        if (!object.candidates.length && !object.blob) {
          object.candidates = [...this.transfers].filter((transfer) => !transfer.claimed && (!transfer.cancelled || transfer.prefix.length > 0) && performance.now() - transfer.activity < IDLE_LIMIT);
        }
        if (!object.transfer) {
          const candidates = object.prefix ? object.candidates.filter((transfer) => matchesPrefix(object.prefix, transfer)) : [];
          if (candidates.length === 1) object.transfer = candidates[0];
          else if (object.candidates.length === 1) {
            const only = object.candidates[0];
            if (!object.prefix || object.prefix.length < 256 || only.prefix.length < object.prefix.length) object.transfer = only;
          }
        }
        if (!object.transfer) return;
        object.transfer.claimed = true;
        return { audio, url, object, capture: object.transfer, direct: false };
      }
      const path = parseUrl(url);
      if (!path || !speechUrl(path)) return;
      const ticket = this.hooks.ticket(messageId(path));
      if (!ticket) return;
      return { audio, url, capture: { ticket, completion: "unavailable", hold: false, activity: performance.now() }, direct: true };
    }
    /**
     * MSE may create its URL before any bytes identify the source. If a switch
     * left two candidates, decode muted until the prefix can prove the owner.
     */
    resolveWhileMuted(audio, source) {
      const pending = this.resolving.get(audio);
      if (pending) return pending;
      if (source.candidates.every((candidate) => !this.hooks.isCurrent(candidate.ticket))) return Promise.resolve();
      const url = audio.src || audio.currentSrc;
      const initialMute = audio.muted;
      audio.muted = true;
      const play = this.nativeResume(audio).then(async () => {
        for (let attempt = 0; attempt < 14 && (audio.src || audio.currentSrc) === url; attempt++) {
          const media = this.resolve(audio);
          if (media) {
            if (!this.hooks.isCurrent(media.capture.ticket)) audio.pause();
            audio.muted = initialMute;
            if (!this.hooks.isCurrent(media.capture.ticket) || !this.hooks.attach(media)) audio.pause();
            return;
          }
          await new Promise((resolve) => window.setTimeout(resolve, 35));
        }
        if ((audio.src || audio.currentSrc) !== url) return;
        const prefix = source.prefix;
        const unrelated = prefix && prefix.length >= 256 && source.candidates.every((candidate) => candidate.prefix.length >= prefix.length && !matchesPrefix(prefix, candidate));
        if (!unrelated) audio.pause();
        audio.muted = initialMute;
      }, (error) => {
        if ((audio.src || audio.currentSrc) === url) {
          audio.muted = initialMute;
          const media = this.resolve(audio);
          if (media && this.hooks.isCurrent(media.capture.ticket) && this.hooks.attach(media)) {
            this.hooks.rejected(media.capture.ticket, audio, error);
          }
        }
        throw error;
      }).finally(() => this.resolving.delete(audio));
      this.resolving.set(audio, play);
      return play;
    }
    resetHistory() {
      for (const controller of this.historyJobs.values()) controller.abort();
      this.historyJobs.clear();
      this.historyRequests.clear();
    }
    async readHistory(id, response, before, key, current) {
      if (!current() || !response.ok || !/json/i.test(response.headers.get("content-type") ?? "") || !response.body) return;
      this.historyJobs.get(key)?.abort();
      this.historyJobs.delete(key);
      const controller = new AbortController();
      this.historyJobs.set(key, controller);
      while (this.historyJobs.size > 6) {
        const oldest = this.historyJobs.keys().next().value;
        this.historyJobs.get(oldest)?.abort();
        this.historyJobs.delete(oldest);
      }
      const timeout = window.setTimeout(() => controller.abort(), 9e3);
      try {
        const blob = await readBody(response.clone(), HISTORY_LIMIT, controller.signal);
        const json = JSON.parse(await blob.text());
        if (controller.signal.aborted || !current()) return;
        if (before === void 0) {
          const branch = parseBranch(json);
          if (branch?.length) this.hooks.history(id, { kind: "branch", branch });
        } else {
          const page2 = parseMessagePage(json, before);
          if (page2) this.hooks.history(id, { kind: "page", page: page2 });
        }
      } catch {
      } finally {
        clearTimeout(timeout);
        if (this.historyJobs.get(key) === controller) this.historyJobs.delete(key);
      }
    }
  };

  // src/audio/retained.ts
  function ready(audio, signal, start) {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const args = { once: true, signal: controller.signal };
      function finish(error) {
        controller.abort();
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        if (error) reject(error);
        else resolve();
      }
      const aborted = () => finish(new DOMException("Session changed", "AbortError"));
      const timeout = () => finish(new Error("Metadata unavailable"));
      const timer = window.setTimeout(timeout, 12e3);
      audio.addEventListener("loadedmetadata", () => finish(), args);
      audio.addEventListener("error", timeout, args);
      if (signal.aborted) {
        aborted();
        return;
      }
      signal.addEventListener("abort", aborted, { once: true });
      try {
        start();
      } catch {
        timeout();
      }
    });
  }
  async function loadRetained(audio, blob, signal, capture, setUrl) {
    try {
      await ready(audio, signal, () => setUrl(capture.localSource(blob)));
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (typeof MediaSource === "undefined" || !MediaSource.isTypeSupported(blob.type)) throw error;
    }
    const bytes = await blob.arrayBuffer();
    signal.throwIfAborted();
    const source = new MediaSource();
    const listeners = new AbortController();
    const options = { once: true, signal: listeners.signal };
    try {
      await ready(audio, signal, () => {
        const failed = () => audio.dispatchEvent(new Event("error"));
        source.addEventListener("sourceopen", () => {
          try {
            const buffer = source.addSourceBuffer(blob.type);
            buffer.addEventListener("error", failed, options);
            buffer.addEventListener("updateend", () => {
              try {
                if (!buffer.buffered.length) throw new Error("Empty audio");
                source.duration = buffer.buffered.end(buffer.buffered.length - 1);
                source.endOfStream();
              } catch {
                failed();
              }
            }, options);
            buffer.appendBuffer(bytes);
          } catch {
            failed();
          }
        }, options);
        setUrl(capture.localSource(source));
      });
    } finally {
      listeners.abort();
    }
  }
  function downloadExtension(type) {
    switch (type.split(";")[0].toLowerCase()) {
      case "audio/aac":
      case "audio/aacp":
      case "audio/x-aac":
        return "aac";
      case "audio/mpeg":
      case "audio/mp3":
        return "mp3";
      case "audio/mp4":
      case "audio/x-m4a":
        return "m4a";
      case "audio/wav":
      case "audio/x-wav":
      case "audio/wave":
        return "wav";
      case "audio/ogg":
      case "application/ogg":
        return "ogg";
      case "audio/opus":
        return "opus";
      case "audio/webm":
        return "webm";
      case "audio/flac":
        return "flac";
      default:
        return "audio";
    }
  }

  // src/audio/engine.ts
  function durationOf(audio) {
    return audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  }
  function lastRange(ranges) {
    return ranges?.length ? ranges.end(ranges.length - 1) : 0;
  }
  function endedNormally(position, duration, expected, complete) {
    if (!complete || !(duration > 0) || !Number.isFinite(position)) return false;
    const tolerance = Math.min(1.25, Math.max(0.15, duration * 0.015));
    return position > 0 && position >= duration - tolerance && duration >= expected - tolerance;
  }
  var AudioEngine = class {
    capture;
    changed;
    session;
    rate = 1;
    phase = "idle";
    fault;
    constructor(capture, changed) {
      this.capture = capture;
      this.changed = changed;
    }
    get snapshot() {
      const session = this.session;
      const audio = session?.audio;
      const duration = session ? this.finalDuration(session) : 0;
      const seekEnd = session?.target ? 0 : Math.max(
        lastRange(audio?.seekable),
        lastRange(audio?.buffered),
        session?.ownsAudio ? duration : 0
      );
      return {
        ticket: session?.ticket,
        phase: this.phase,
        fault: this.fault,
        position: session?.position ?? 0,
        duration,
        seekEnd: Number.isFinite(seekEnd) ? seekEnd : 0,
        rate: audio?.playbackRate ?? this.rate,
        download: Boolean(session && this.blob(session)),
        checkingEnd: Boolean(session?.checkingEnd)
      };
    }
    begin(ticket, target, expected = 0) {
      this.clear();
      const timestamp = performance.now();
      const session = {
        ticket,
        abort: new AbortController(),
        ownsAudio: false,
        wanted: true,
        playAttempt: 0,
        rateCorrections: 0,
        position: target && "seconds" in target ? target.seconds : 0,
        expected,
        knownDuration: expected,
        target,
        requestedAt: timestamp,
        progressedAt: timestamp,
        building: false,
        awaitingCopy: false
      };
      this.session = session;
      this.update("loading");
      this.monitor(session);
    }
    attach(media) {
      const session = this.session;
      if (!session || media.capture.ticket !== session.ticket || session.ownsAudio) return false;
      if (session.audio === media.audio && session.native?.url === media.url) return session.wanted;
      if (session.audio && session.audio !== media.audio) {
        session.listeners?.abort();
        session.audio.pause();
        this.restoreMute(session);
        if (session.position > 0) session.target = { seconds: session.position };
      }
      session.checkingEnd = void 0;
      session.native = media;
      session.audio = media.audio;
      session.progressedAt = performance.now();
      this.tune(media.audio);
      if (session.target) this.muteForSeek(session);
      this.watch(session, media.audio);
      this.monitor(session);
      this.update(session.wanted ? "loading" : void 0);
      return session.wanted;
    }
    rejected(ticket, media, error) {
      const session = this.session;
      if (!session || !session.wanted || session.ticket !== ticket || session.audio !== media) return;
      this.playRejected(session, error);
    }
    playRejected(session, error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        session.wanted = false;
        this.update("blocked");
      } else if (error instanceof DOMException && error.name === "AbortError") {
        this.fail("interrupted");
      } else this.fail("decoder");
    }
    pause() {
      const session = this.session;
      if (!session) return;
      this.measure(session);
      session.wanted = false;
      session.playAttempt++;
      session.checkingEnd = void 0;
      if (session.native) session.native.capture.hold = true;
      session.audio?.pause();
      this.update("paused");
    }
    resume() {
      const session = this.session;
      if (!session || session.wanted && (this.phase === "playing" || this.phase === "loading" || this.phase === "buffering")) return;
      session.wanted = true;
      this.monitor(session);
      session.progressedAt = performance.now();
      if (session.building) {
        this.update("loading");
        return;
      }
      const audio = session.audio;
      if (audio && !audio.error && !audio.ended && this.sourcePresent(session) && !session.awaitingCopy) {
        if (!session.target && session.position > 0.5 && Math.abs(audio.currentTime - session.position) > 0.6) {
          session.target = { seconds: session.position };
          this.muteForSeek(session);
        }
        this.update("buffering");
        this.play(session, audio);
      } else if (!this.rebuild()) {
        if (session.native?.capture.completion === "pending") {
          session.awaitingCopy = true;
          this.update("loading");
        } else this.fail("source");
      }
    }
    rebuild() {
      const session = this.session;
      const blob = session && this.blob(session);
      if (!session || !blob || session.building) return false;
      session.listeners?.abort();
      session.audio?.pause();
      this.restoreMute(session);
      if (session.ownsAudio) this.dropOwned(session);
      const audio = new Audio();
      session.audio = audio;
      session.ownsAudio = true;
      session.awaitingCopy = false;
      session.checkingEnd = void 0;
      session.building = true;
      session.wanted = true;
      this.monitor(session);
      session.target ??= { seconds: session.position };
      session.progressedAt = performance.now();
      this.tune(audio);
      this.muteForSeek(session);
      this.update("loading");
      void loadRetained(audio, blob, session.abort.signal, this.capture, (url) => {
        if (session.url) URL.revokeObjectURL(session.url);
        session.url = url;
        audio.src = url;
        audio.load();
      }).then(() => {
        if (this.session !== session) return;
        session.building = false;
        this.watch(session, audio);
        this.applyTarget(session);
        if (session.wanted) this.play(session, audio);
      }, () => {
        if (this.session !== session) return;
        session.building = false;
        this.fail("decoder");
      });
      return true;
    }
    recoverExisting() {
      const session = this.session;
      if (!session?.audio || !this.sourcePresent(session) || session.audio.error || session.audio.ended) return false;
      this.resume();
      return true;
    }
    seek(seconds) {
      const session = this.session;
      const audio = session?.audio;
      const max = this.snapshot.seekEnd;
      if (!session || !audio || !max || !Number.isFinite(seconds)) return;
      const position = Math.min(max, Math.max(0, seconds));
      try {
        audio.currentTime = position;
        session.position = position;
        session.progressedAt = performance.now();
        this.update();
      } catch {
      }
    }
    setRate(rate) {
      if (!Number.isFinite(rate)) return;
      this.rate = Math.max(0.5, Math.min(3, rate));
      if (this.session) this.session.rateCorrections = 0;
      if (this.session?.audio) this.tune(this.session.audio);
      this.update();
    }
    tune(audio) {
      audio.defaultPlaybackRate = audio.playbackRate = this.rate;
    }
    download(name) {
      const blob = this.session && this.blob(this.session);
      if (!blob) return false;
      const anchor = document.createElement("a");
      const url = this.capture.localSource(blob);
      anchor.href = url;
      anchor.download = `${name}.${downloadExtension(blob.type)}`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 15e3);
      return true;
    }
    clear() {
      const session = this.session;
      this.session = void 0;
      this.phase = "idle";
      this.fault = void 0;
      if (!session) return;
      clearInterval(session.tick);
      session.abort.abort();
      session.listeners?.abort();
      session.audio?.pause();
      this.restoreMute(session);
      if (session.ownsAudio) this.dropOwned(session);
      this.capture.stop(session.ticket);
    }
    dropOwned(session) {
      session.audio?.removeAttribute("src");
      session.audio?.load();
      if (session.url) URL.revokeObjectURL(session.url);
      session.url = void 0;
    }
    watch(session, audio) {
      session.listeners?.abort();
      const listener = new AbortController();
      session.listeners = listener;
      const options = { signal: listener.signal };
      const active = () => this.session === session && session.audio === audio;
      for (const event of ["timeupdate", "durationchange", "progress", "loadedmetadata", "canplay", "seeked", "playing", "ratechange"]) {
        audio.addEventListener(event, () => {
          if (!active()) return;
          if ((event === "playing" || event === "loadedmetadata" || event === "ratechange") && session.wanted && audio.playbackRate !== this.rate && session.rateCorrections < 3) {
            session.rateCorrections++;
            this.tune(audio);
          }
          this.applyTarget(session);
          if (session.target && session.wanted) {
            this.update("buffering");
            return;
          }
          this.measure(session);
          if (session.wanted && !audio.paused && !audio.ended && !audio.seeking && (event === "playing" || event === "timeupdate" || event === "seeked") && audio.readyState >= 2) {
            this.update("playing");
          } else this.update();
        }, options);
      }
      for (const event of ["waiting", "stalled", "emptied"]) {
        audio.addEventListener(event, () => {
          if (active() && session.wanted && !audio.ended && !session.building) this.update("buffering");
        }, options);
      }
      const beforeSiteCleanup = { ...options, capture: true };
      const observeEnd = () => {
        if (!active() || !session.wanted || session.checkingEnd || !audio.ended) return;
        const end = this.readEnd(session, audio);
        if (!end) {
          this.fail("truncated");
          return;
        }
        session.checkingEnd = { ...end, deadline: performance.now() + 2800 };
        this.confirmEnd(session);
      };
      audio.addEventListener("pause", () => {
        if (!active() || !session.wanted) return;
        if (audio.ended) {
          observeEnd();
          return;
        }
        window.setTimeout(() => {
          if (active() && session.wanted && !session.checkingEnd && audio.paused && !audio.ended && !session.building) this.fail("interrupted");
        }, 350);
      }, beforeSiteCleanup);
      audio.addEventListener("ended", observeEnd, beforeSiteCleanup);
      audio.addEventListener("error", () => {
        if (active() && session.wanted) {
          const network = audio.error?.code === MediaError.MEDIA_ERR_NETWORK || session.native?.object?.endError === "network";
          this.fail(network ? "network" : "decoder");
        }
      }, options);
    }
    readEnd(session, audio) {
      if (audio.error || session.target || session.native?.object?.endError || !this.sourcePresent(session)) return;
      this.measure(session);
      const duration = durationOf(audio) || session.knownDuration;
      const position = audio.currentTime;
      return endedNormally(position, duration, session.expected, true) ? { position, duration } : void 0;
    }
    confirmEnd(session) {
      const end = session.checkingEnd;
      if (!end || !session.wanted) return;
      const native = session.native;
      if (native?.object?.endError || native?.capture.completion === "truncated") {
        this.fail("truncated");
        return;
      }
      if (session.ownsAudio || native?.direct || this.verified(native)) {
        session.checkingEnd = void 0;
        session.position = end.position;
        session.knownDuration = end.duration;
        session.wanted = false;
        this.update("ended");
        return;
      }
      const mayStillSettle = native?.capture.completion === "pending" || native?.object?.streaming && native.capture.completion === "complete" && !native.object.ended;
      if (mayStillSettle && performance.now() < end.deadline) this.update("buffering");
      else this.fail("truncated");
    }
    play(session, audio) {
      const attempt = ++session.playAttempt;
      void this.capture.nativeResume(audio).catch((error) => {
        if (this.session === session && session.wanted && session.playAttempt === attempt) this.playRejected(session, error);
      });
    }
    sourcePresent(session) {
      const audio = session.audio;
      if (!audio) return false;
      const source = audio.getAttribute("src") ? audio.src : audio.currentSrc;
      if (!source) return false;
      if (session.native && !session.ownsAudio && !audio.getAttribute("src") && !audio.querySelector("source")) return false;
      return session.ownsAudio ? source === session.url : source === session.native?.url;
    }
    verified(native) {
      if (!native || native.capture.completion === "truncated") return false;
      if (native.object?.streaming) return Boolean(native.object.ended && native.capture.completion === "complete");
      return Boolean(native.object?.verifiedFile || native.capture.completion === "complete");
    }
    finalDuration(session) {
      const release = session.ownsAudio || session.native?.direct || this.verified(session.native);
      const duration = release && this.sourcePresent(session) ? durationOf(session.audio) : 0;
      return duration || session.knownDuration;
    }
    blob(session) {
      const native = session.native;
      if (native?.capture.completion === "truncated") return;
      return native?.capture.blob ?? (this.verified(native) ? native?.object?.blob : void 0);
    }
    measure(session) {
      const audio = session.audio;
      if (!audio || session.target || session.building || !this.sourcePresent(session)) return;
      if (Number.isFinite(audio.currentTime) && (audio.currentTime > 0 || session.position < 0.5 || audio.seeking)) {
        if (Math.abs(audio.currentTime - session.position) > 0.035) session.progressedAt = performance.now();
        session.position = audio.currentTime;
      }
      const duration = this.finalDuration(session);
      session.knownDuration = Math.max(session.knownDuration, duration);
      session.expected = Math.max(session.expected, duration, lastRange(audio.buffered));
    }
    muteForSeek(session) {
      if (!session.audio || session.originalMuted !== void 0) return;
      session.originalMuted = session.audio.muted;
      session.audio.muted = true;
    }
    restoreMute(session) {
      if (session.audio && session.originalMuted !== void 0) session.audio.muted = session.originalMuted;
      session.originalMuted = void 0;
    }
    applyTarget(session) {
      const { audio, target } = session;
      if (!audio || !target || audio.readyState < 1 || session.building) return;
      const availableDuration = session.ownsAudio || this.verified(session.native) || session.native?.direct ? durationOf(audio) : 0;
      if ("fraction" in target && !availableDuration) return;
      const desired = "seconds" in target ? target.seconds : availableDuration * target.fraction;
      if (availableDuration && desired >= availableDuration - 0.08 && desired > 0) {
        this.fail("position");
        return;
      }
      const available = Math.max(lastRange(audio.seekable), lastRange(audio.buffered), session.ownsAudio ? availableDuration : 0);
      if (desired > available + 0.03) return;
      if (session.desiredSeek !== desired && Math.abs(audio.currentTime - desired) > 0.045) {
        try {
          audio.currentTime = desired;
          session.desiredSeek = desired;
        } catch {
          return;
        }
      }
      if (audio.seeking) return;
      session.target = void 0;
      session.desiredSeek = void 0;
      session.position = audio.currentTime;
      session.progressedAt = performance.now();
      this.restoreMute(session);
    }
    monitor(session) {
      session.tick ??= window.setInterval(() => this.check(session), 1100);
    }
    check(session) {
      if (this.session !== session || session.building) return;
      if (!session.wanted) {
        if (session.native?.capture.completion !== "pending") {
          clearInterval(session.tick);
          session.tick = void 0;
        }
        this.update();
        return;
      }
      if (session.checkingEnd) {
        this.confirmEnd(session);
        return;
      }
      if (session.awaitingCopy) {
        if (this.rebuild()) return;
        if (session.native?.capture.completion !== "pending") {
          this.fail("source");
          return;
        }
      }
      this.applyTarget(session);
      this.measure(session);
      if (!session.wanted) return;
      const now = performance.now();
      const received = this.capture.activity(session.ticket);
      const activity = Math.max(session.requestedAt, session.progressedAt, received);
      const patience = session.target || session.awaitingCopy || !session.audio && received > 0 ? 64e3 : 25e3;
      if (now - activity > patience) {
        this.fail(!session.audio ? "startup" : session.target ? "position" : "network");
        return;
      }
      this.update();
    }
    fail(fault) {
      const session = this.session;
      if (!session?.wanted) return;
      session.wanted = false;
      session.checkingEnd = void 0;
      this.measure(session);
      if (session.native) session.native.capture.hold = true;
      session.audio?.pause();
      this.update("error", fault);
    }
    update(phase, fault) {
      if (phase) {
        this.phase = phase;
        this.fault = fault;
      }
      this.changed(this.snapshot);
    }
  };

  // src/audio/sleep.ts
  var MAX_SLEEP_MINUTES = 720;
  function validSleepMinutes(minutes) {
    return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_SLEEP_MINUTES;
  }
  function isActivePlayback(phase) {
    return phase === "playing" || phase === "buffering" || phase === "loading";
  }
  var SleepTimer = class {
    state = { kind: "off" };
    get counting() {
      return this.state.kind === "countdown";
    }
    get allowsAutomatic() {
      return this.state.kind === "off" || this.counting;
    }
    start(minutes, mode, now = Date.now()) {
      if (!validSleepMinutes(minutes)) return false;
      this.state = { kind: "countdown", deadline: now + minutes * 6e4, mode };
      return true;
    }
    clear() {
      this.state = { kind: "off" };
    }
    view(now = Date.now()) {
      const state = this.state;
      return state.kind === "countdown" ? { kind: "countdown", seconds: Math.max(0, Math.ceil((state.deadline - now) / 1e3)) } : { kind: state.kind };
    }
    /** Return true when the caller must cancel pending queue work and pause. */
    observe(value, now = Date.now()) {
      const state = this.state;
      if (state.kind === "countdown" && now >= state.deadline) {
        if (state.mode === "finish" && value.ticket && isActivePlayback(value.phase)) {
          this.state = { kind: "finishing", serial: value.ticket.serial };
          return false;
        }
        this.state = { kind: "stopped" };
        return true;
      }
      if (state.kind === "finishing" && (value.ticket?.serial !== state.serial || !isActivePlayback(value.phase))) {
        this.state = { kind: "stopped" };
      }
      return false;
    }
  };

  // src/audio/queue.ts
  var PlaybackQueue = class {
    adapter;
    index;
    engine;
    options;
    serial = 0;
    currentTicket;
    recent = /* @__PURE__ */ new Map();
    operation;
    intent;
    waiting;
    forward;
    searched;
    scheduled;
    revision = 0;
    lastPhase;
    notice;
    constructor(adapter, index, engine, options) {
      this.adapter = adapter;
      this.index = index;
      this.engine = engine;
      this.options = options;
    }
    get trackId() {
      return this.intent?.id;
    }
    get media() {
      return this.engine.snapshot;
    }
    ticketFor(nativeId) {
      if (!nativeId) return this.currentTicket;
      if (this.currentTicket && (!this.currentTicket.nativeId || this.currentTicket.nativeId === nativeId || this.currentTicket.nativeIds?.includes(nativeId))) return this.currentTicket;
      return this.recent.get(nativeId);
    }
    isCurrent(ticket) {
      return this.currentTicket === ticket && this.adapter.id === ticket.conversation;
    }
    reset() {
      this.operation?.abort();
      this.operation = void 0;
      this.currentTicket = void 0;
      this.intent = void 0;
      this.notice = this.waiting = void 0;
      this.stopForward();
      this.searched = this.scheduled = void 0;
      this.lastPhase = void 0;
      this.engine.clear();
      this.publish();
    }
    open(id, target, duration = 0) {
      const value = this.engine.snapshot;
      if (this.intent?.id === id && target && ["playing", "paused", "buffering", "blocked"].includes(value.phase)) {
        const position = "seconds" in target ? target.seconds : target.fraction * value.duration;
        if (position >= 0 && ("seconds" in target || value.duration) && value.seekEnd > position + 0.2) {
          this.engine.seek(position);
          if (value.phase === "paused" || value.phase === "blocked") this.engine.resume();
          return;
        }
      }
      if (this.intent?.id === id && !target && this.engine.snapshot.phase !== "ended" && ["playing", "paused", "blocked", "buffering", "loading"].includes(this.engine.snapshot.phase)) {
        if (this.engine.snapshot.phase === "paused" || this.engine.snapshot.phase === "blocked") this.engine.resume();
        return;
      }
      void this.start({ id, target, duration, retries: { resumed: false, rebuilt: false, loaded: false } }, true);
    }
    async start(intent, allowLocate, preparedButton) {
      this.options.sync();
      this.reset();
      if (!this.options.permitsNewPlayback()) return;
      this.intent = intent;
      const controller = new AbortController();
      this.operation = controller;
      let row = this.index.get(intent.id);
      if (!this.adapter.id || row?.answer?.state === "generating") {
        this.notice = "generating";
        this.publish();
        return;
      }
      if (!this.adapter.isMounted(intent.id)) {
        if (!allowLocate) {
          this.notice = "missing";
          this.publish();
          return;
        }
        this.notice = "locating";
        this.publish();
        const found = await this.adapter.navigation.locate(intent.id, controller.signal, () => this.relative(intent.id), () => this.options.sync());
        if (controller.signal.aborted) return;
        if (!found) {
          this.notice = "missing";
          this.publish();
          return;
        }
        this.options.sync();
        row = this.index.get(intent.id);
      }
      if (controller.signal.aborted) return;
      const answer = row?.answer;
      if (!answer || answer.id !== intent.id || answer.state !== "ready") {
        this.notice = answer?.state === "generating" ? "generating" : "missing";
        this.publish();
        return;
      }
      let button2 = preparedButton?.isConnected ? preparedButton : this.adapter.readButton(intent.id);
      if (!button2) {
        this.notice = "locating";
        this.publish();
        button2 = await this.adapter.resolveReadButton(intent.id, controller.signal);
      }
      if (controller.signal.aborted || !this.options.permitsNewPlayback()) return;
      if (!button2?.isConnected || !this.adapter.isMounted(intent.id)) {
        this.notice = "missing";
        this.publish();
        return;
      }
      this.begin(answer.id, answer.nativeId, intent);
      if (!controller.signal.aborted && this.engine.snapshot.phase === "loading") button2.click();
    }
    nativeClick(id, stop) {
      if (stop) {
        if (this.trackId === id) this.pause();
        return;
      }
      this.options.sync();
      const answer = this.index.get(id)?.answer;
      if (!answer || answer.state !== "ready") return;
      this.reset();
      const intent = { id, duration: 0, retries: { resumed: false, rebuilt: false, loaded: false } };
      this.intent = intent;
      this.begin(id, answer.nativeId, intent);
    }
    begin(id, nativeId, intent) {
      const conversation = this.adapter.id;
      if (!conversation) return;
      this.notice = void 0;
      const nativeIds = this.index.get(id)?.answer?.nativeIds;
      const ticket = { serial: ++this.serial, conversation, id, nativeId, nativeIds };
      this.currentTicket = ticket;
      this.revision = this.index.revision;
      for (const key of nativeIds ?? (nativeId ? [nativeId] : [])) this.recent.set(key, ticket);
      while (this.recent.size > 12) this.recent.delete(this.recent.keys().next().value);
      this.engine.begin(ticket, intent.target, intent.duration);
    }
    relative(id) {
      const target = this.index.get(id);
      const mounted = this.adapter.members().map((key) => this.index.get(key)).filter((row) => Boolean(row && row.group === target?.group));
      if (!target || !mounted.length) return { direction: 0 };
      const earliest = Math.min(...mounted.map((row) => row.rank));
      const latest = Math.max(...mounted.map((row) => row.rank));
      const direction = target.rank < earliest ? -1 : target.rank > latest ? 1 : 0;
      const ratio = this.index.complete && this.index.rows.length > 1 ? target.rank / (this.index.rows.length - 1) : void 0;
      return { direction, ratio };
    }
    refresh() {
      if (this.intent && this.index.invalidated(this.intent.id, this.revision) && this.notice !== "locating") {
        this.reset();
        this.notice = "changed";
        this.publish();
        return;
      }
      const ticket = this.currentTicket;
      if (!ticket || !this.waiting || this.forward || this.engine.snapshot.phase !== "ended" || !this.options.continuous() || !this.options.permitsNewPlayback()) return;
      const next = this.index.step(ticket.id, 1);
      const needsLocate = next.kind === "gap" || next.kind === "track" && !next.row.mounted;
      const ready2 = next.kind === "track" && next.row.mounted && this.adapter.readButton(next.row.id);
      if (ready2 || next.kind === "end" || (needsLocate || next.kind === "track") && this.options.canLocate() && this.searchChanged(ticket) || this.waiting === "generating" && next.kind !== "generating") this.scheduleAdvance(ticket);
    }
    onModeChange() {
      const ticket = this.currentTicket;
      if (!this.options.continuous()) {
        if (this.forward?.manual) return;
        this.stopForward();
        if (this.waiting) {
          this.waiting = this.notice = void 0;
          this.publish();
        }
        return;
      }
      if (ticket && this.engine.snapshot.phase === "ended") {
        this.searched = void 0;
        this.scheduleAdvance(ticket);
      }
    }
    scheduleAdvance(ticket) {
      if (!this.options.continuous() || this.scheduled === ticket) return;
      this.scheduled = ticket;
      queueMicrotask(() => {
        if (this.scheduled !== ticket) return;
        this.scheduled = void 0;
        if (this.isCurrent(ticket) && this.engine.snapshot.phase === "ended" && this.options.continuous()) this.advance(1, false);
      });
    }
    onMedia(value) {
      if (!value.ticket || !this.isCurrent(value.ticket)) return;
      this.options.changed(value);
      if (!this.isCurrent(value.ticket) || this.engine.snapshot.phase !== value.phase) return;
      if (this.lastPhase === value.phase) return;
      this.lastPhase = value.phase;
      this.options.debug(value.fault ? `${value.phase}/${value.fault}` : value.phase);
      if (value.phase === "ended") {
        if (this.options.continuous()) this.waiting = "gap";
        this.scheduleAdvance(value.ticket);
      }
      if (value.phase === "error") {
        const ticket = value.ticket;
        queueMicrotask(() => this.recover(ticket));
      }
    }
    recover(ticket) {
      this.options.sync();
      const value = this.engine.snapshot;
      const intent = this.intent;
      if (!intent || !this.isCurrent(ticket) || value.phase !== "error" || value.fault === "position" || !this.options.permitsNewPlayback()) return;
      const retries = intent.retries;
      if (!retries.resumed && (value.fault === "network" || value.fault === "interrupted")) {
        retries.resumed = true;
        if (this.engine.recoverExisting()) return;
      }
      if (!retries.rebuilt && value.fault !== "truncated") {
        retries.rebuilt = true;
        if (this.engine.rebuild()) return;
      }
      if (!retries.loaded && (this.adapter.isMounted(intent.id) || this.options.follows())) {
        retries.loaded = true;
        void this.start({
          ...intent,
          duration: Math.max(value.duration, intent.duration),
          target: value.position > 0.05 ? { seconds: value.position } : intent.target
        }, this.options.follows());
      }
    }
    advance(direction, manual = true) {
      if (manual && direction === -1 && this.forward) this.cancelLocate();
      this.advanceFromCurrent(direction, manual, true);
    }
    advanceFromCurrent(direction, manual, allowSearch) {
      if (this.forward) return;
      const id = this.intent?.id;
      if (!id) return;
      this.options.sync();
      if (id !== this.intent?.id || !manual && !this.options.permitsNewPlayback()) return;
      const step = this.index.step(id, direction);
      if (step.kind === "track") {
        if (step.row.mounted && this.adapter.readButton(step.row.id) || manual && direction < 0) {
          this.open(step.row.id);
        } else {
          this.notice = "next-locate";
          this.waiting = "locate";
          this.publish();
          const ticket2 = this.currentTicket;
          if (ticket2 && allowSearch && (manual || this.options.canLocate()) && (manual || this.searchChanged(ticket2))) {
            void this.searchForward(ticket2, manual, step.row.id);
          }
        }
        return;
      }
      const ticket = this.currentTicket;
      if (direction === 1 && ticket && allowSearch && (manual || this.searchChanged(ticket)) && (manual || this.options.canLocate()) && step.kind === "gap") {
        void this.searchForward(ticket, manual);
        return;
      }
      if (direction < 0 && step.kind === "end") return;
      this.notice = step.kind === "generating" ? "generating" : step.kind === "end" ? "complete" : "next-gap";
      this.waiting = step.kind === "generating" ? "generating" : step.kind === "gap" ? "gap" : void 0;
      this.publish();
    }
    searchChanged(ticket) {
      return this.searched?.ticket !== ticket || this.searched.evidence !== this.coverageKey;
    }
    get coverageKey() {
      const controls = this.adapter.members().filter((id) => this.adapter.readButton(id));
      return this.index.evidenceKey + JSON.stringify(controls);
    }
    async searchForward(ticket, manual, target) {
      const controller = new AbortController();
      this.forward = { controller, manual };
      this.searched = { ticket, evidence: this.coverageKey };
      this.waiting = "gap";
      this.notice = "next-scan";
      this.publish();
      let button2;
      try {
        const sample = () => {
          if (!manual && !this.options.canLocate()) this.cancelLocate();
          else this.options.sync();
        };
        if (target) {
          const found = await this.adapter.navigation.locate(target, controller.signal, () => this.relative(target), sample);
          if (found && !controller.signal.aborted) button2 = await this.adapter.resolveReadButton(target, controller.signal);
        } else await this.adapter.navigation.seekFollowing(ticket.id, controller.signal, sample, () => {
          const step = this.index.step(ticket.id, 1);
          return step.kind === "track" || step.kind === "generating";
        }, () => this.relative(ticket.id));
      } finally {
        if (this.forward?.controller === controller) this.forward = void 0;
      }
      if (controller.signal.aborted || !this.isCurrent(ticket) || !manual && !this.options.continuous()) return;
      this.searched = { ticket, evidence: this.coverageKey };
      if (target && button2?.isConnected && this.index.get(target)?.answer?.state === "ready") {
        void this.start({ id: target, duration: 0, retries: { resumed: false, rebuilt: false, loaded: false } }, false, button2);
        return;
      }
      this.advanceFromCurrent(1, manual, false);
    }
    stopForward() {
      this.forward?.controller.abort();
      this.forward = void 0;
    }
    pause() {
      this.stopForward();
      this.scheduled = void 0;
      this.waiting = void 0;
      this.notice = void 0;
      if (this.engine.snapshot.phase === "idle" && this.operation) {
        this.operation.abort();
        this.operation = void 0;
        this.publish();
        return;
      }
      if (this.engine.snapshot.phase === "ended") this.publish();
      else this.engine.pause();
    }
    toggle() {
      const phase = this.engine.snapshot.phase;
      if (!this.intent) return false;
      if (phase === "playing" || phase === "loading" || phase === "buffering" || this.locating) {
        this.pause();
      } else if (phase === "blocked" || phase === "paused") {
        this.engine.resume();
      } else if (this.waiting) {
        this.advance(1);
      } else if (phase === "ended") {
        this.open(this.intent.id);
      } else this.retry();
      return true;
    }
    get locating() {
      return this.notice === "locating" || Boolean(this.forward);
    }
    retry() {
      const intent = this.intent;
      if (!intent) return;
      if (this.engine.snapshot.phase === "blocked") {
        this.engine.resume();
        return;
      }
      if (this.waiting) {
        this.advance(1);
        return;
      }
      const value = this.engine.snapshot;
      if (value.phase === "error" && this.engine.recoverExisting()) return;
      void this.start({
        id: intent.id,
        duration: value.duration || intent.duration,
        target: value.position > 0.05 ? { seconds: value.position } : intent.target,
        retries: { resumed: true, rebuilt: false, loaded: true }
      }, true);
    }
    cancelLocate() {
      if (this.forward) {
        this.stopForward();
        this.notice = "next-gap";
        this.publish();
        return;
      }
      if (this.notice !== "locating") return;
      this.operation?.abort();
      this.notice = "missing";
      this.publish();
    }
    download(name) {
      return this.engine.download(name);
    }
    rate(rate) {
      this.engine.setRate(rate);
    }
    seek(value) {
      this.engine.seek(value);
    }
    publish() {
      this.options.changed(this.engine.snapshot);
    }
  };

  // src/chatgpt/navigation.ts
  var POSITION_MARGIN = 18;
  var STEP_DELAY = 90;
  var OLDER_SETTLE = 3600;
  var NEWER_SETTLE = 320;
  var NAVIGATION_BUDGET = 55e3;
  var CONTINUATION_BUDGET = 9e3;
  function scrollPosition(element2) {
    const reverse = getComputedStyle(element2).flexDirection === "column-reverse";
    const height = element2.clientHeight;
    const max = Math.max(0, element2.scrollHeight - height);
    const logical = Math.max(0, Math.min(max, reverse ? max + element2.scrollTop : element2.scrollTop));
    const top = element2 === document.scrollingElement ? 0 : element2.getBoundingClientRect().top + element2.clientTop;
    return { element: element2, reverse, max, logical, top, height };
  }
  function scrollToLogical({ element: element2, reverse, max }, value) {
    element2.scrollTo({ top: Math.max(0, Math.min(max, value)) - (reverse ? max : 0), behavior: "instant" });
  }
  function wait(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = window.setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }
  function atEdge(position, direction) {
    return direction < 0 ? position.logical <= 2 : position.max - position.logical <= 2;
  }
  function stride(position) {
    return Math.max(1, position.height * 0.8);
  }
  function windowChanged(before, after) {
    return before.key !== after.key || Math.abs(before.position.max - after.position.max) > 2;
  }
  var ConversationNavigation = class {
    source;
    focus;
    constructor(source) {
      this.source = source;
    }
    clearFocus() {
      this.focus = void 0;
    }
    frame(element2) {
      const position = this.source.viewport();
      if (!position || position.height < 1 || element2 && position.element !== element2) return;
      return { position, key: this.source.windowKey() };
    }
    async materialize(element2, signal, sample) {
      let frame;
      for (let attempt = 0; attempt < 4; attempt++) {
        await wait(STEP_DELAY, signal);
        if (signal.aborted) return;
        sample();
        frame = this.frame(element2);
        if (!frame || this.source.coversViewport(frame.position)) return frame;
      }
      return frame;
    }
    async go(target, signal, sample, knownEdge) {
      const deadline = performance.now() + NAVIGATION_BUDGET;
      if (target === "previous" || target === "next") {
        return this.adjacent(target === "previous" ? -1 : 1, deadline, signal, sample);
      }
      this.clearFocus();
      const reached = await this.holdEdge(target === "start" ? -1 : 1, deadline, signal, sample, knownEdge);
      return reached && this.source.windowKey() ? "edge" : "incomplete";
    }
    async adjacent(direction, deadline, signal, sample) {
      let frame = this.frame();
      if (!frame || signal.aborted) return "incomplete";
      const element2 = frame.position.element;
      const focus = this.focus;
      const focused = focus?.element === element2 && Math.abs(focus.logical - frame.position.logical) < 3 ? this.source.body(focus.id) : void 0;
      const originInset = atEdge(frame.position, -1) ? POSITION_MARGIN : this.source.readingInset(frame.position);
      const origin = focused?.getBoundingClientRect().top ?? frame.position.top + originInset;
      const exclude = new Set(this.source.prompts().filter((prompt) => (prompt.body.getBoundingClientRect().top - origin) * direction <= 6).map((prompt) => prompt.id));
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
          if (final) this.focus = { id: candidate.id, element: element2, logical: final.logical };
          return "found";
        }
        const edge = atEdge(position, direction);
        if (edge && performance.now() - lastChange >= (direction < 0 ? OLDER_SETTLE : NEWER_SETTLE)) return "edge";
        scrollToLogical(position, position.logical + direction * stride(position));
        const observed = await this.materialize(element2, signal, sample);
        if (!observed) break;
        const growth = observed.position.max - position.max;
        if (direction < 0 && edge && growth > stride(position) && atEdge(observed.position, direction)) {
          scrollToLogical(observed.position, growth);
          const anchored = await this.materialize(element2, signal, sample);
          if (!anchored) break;
          frame = anchored;
        } else frame = observed;
        if (!edge || windowChanged(before, frame) || growth > 2 || Math.abs(frame.position.logical - position.logical) > 2) lastChange = performance.now();
      }
      return "incomplete";
    }
    promptInView(position, direction, excluded) {
      let nearest;
      let best = Infinity;
      for (const prompt of this.source.prompts()) {
        if (excluded.has(prompt.id)) continue;
        const top = prompt.body.getBoundingClientRect().top - position.top;
        if (top < -2 || top >= position.height) continue;
        if (top * direction < best) {
          best = top * direction;
          nearest = prompt;
        }
      }
      return nearest;
    }
    /** Stay at the native edge until prepends stop. Native scroll anchoring can move the edge. */
    async holdEdge(direction, deadline, signal, sample, stop) {
      let frame = this.frame();
      if (!frame) return false;
      const element2 = frame.position.element;
      let lastChange = performance.now();
      while (!signal.aborted && performance.now() < deadline) {
        const { position } = frame;
        if (atEdge(position, direction) && (stop() || performance.now() - lastChange >= (direction < 0 ? OLDER_SETTLE : NEWER_SETTLE))) return true;
        scrollToLogical(position, direction < 0 ? 0 : position.max);
        await wait(STEP_DELAY, signal);
        if (signal.aborted) break;
        sample();
        const next = this.frame(element2);
        if (!next) return false;
        if (!atEdge(position, direction) || windowChanged(frame, next)) lastChange = performance.now();
        frame = next;
      }
      return false;
    }
    async locate(id, signal, relative, sample, budget = NAVIGATION_BUDGET) {
      if (signal.aborted) return false;
      if (this.source.body(id)) return true;
      let frame = this.frame();
      if (!frame) return false;
      const element2 = frame.position.element;
      const deadline = performance.now() + budget;
      let fallback = -1;
      let ratioUsed = false;
      let stuckSince = performance.now();
      while (!signal.aborted && performance.now() < deadline) {
        if (this.source.body(id)) return true;
        const { position } = frame;
        const hint = relative();
        const direction = hint.direction < 0 ? -1 : hint.direction > 0 ? 1 : fallback;
        if (!ratioUsed && hint.ratio !== void 0) {
          ratioUsed = true;
          scrollToLogical(position, position.max * hint.ratio);
        } else if (atEdge(position, direction) && performance.now() - stuckSince >= (direction < 0 ? OLDER_SETTLE : NEWER_SETTLE)) {
          if (hint.direction || fallback > 0) break;
          fallback = 1;
          stuckSince = performance.now();
          continue;
        } else scrollToLogical(position, position.logical + direction * stride(position));
        const next = await this.materialize(element2, signal, sample);
        if (!next) return false;
        if (windowChanged(frame, next) || Math.abs(position.logical - next.position.logical) > 2) stuckSince = performance.now();
        frame = next;
      }
      return !signal.aborted && Boolean(this.source.body(id));
    }
    /** Probe the next mounted window from the reply that just finished. */
    async seekFollowing(id, signal, sample, ready2, relative) {
      if (signal.aborted || ready2()) return;
      const deadline = performance.now() + CONTINUATION_BUDGET;
      if (!await this.locate(id, signal, relative, sample, 4e3)) return;
      const source = this.source.body(id);
      let frame = this.frame();
      if (!source || !frame || signal.aborted) return;
      const element2 = frame.position.element;
      const nearTail = source.getBoundingClientRect().bottom - frame.position.top - frame.position.height * 0.55;
      if (nearTail > 3) {
        scrollToLogical(frame.position, frame.position.logical + nearTail);
        frame = await this.materialize(element2, signal, sample);
      }
      let changedAt = performance.now();
      while (frame && !signal.aborted && performance.now() < deadline && !ready2()) {
        const position = frame.position;
        const step = Math.max(1, Math.min(180, position.height * 0.45));
        scrollToLogical(position, position.logical + step);
        const next = await this.materialize(element2, signal, sample);
        if (!next) return;
        if (windowChanged(frame, next) || Math.abs(next.position.logical - position.logical) > 2) changedAt = performance.now();
        else if (performance.now() - changedAt >= 900) return;
        frame = next;
      }
    }
    /** Materialize earlier pages, then sample overlapping viewports and put the reader back. */
    async scan(anchor, signal, sample, complete, relative) {
      const start = this.frame();
      if (!start || signal.aborted) return;
      this.clearFocus();
      const element2 = start.position.element;
      const anchorTop = anchor ? this.source.body(anchor)?.getBoundingClientRect().top : void 0;
      const distanceFromEnd = start.position.max - start.position.logical;
      const deadline = performance.now() + NAVIGATION_BUDGET;
      const oldest = await this.holdEdge(-1, deadline, signal, sample, complete);
      if (signal.aborted) return;
      let frame = this.frame(element2);
      let stalled = 0;
      while (frame && oldest && !signal.aborted && !complete() && performance.now() < deadline) {
        const { position } = frame;
        if (atEdge(position, 1) || stalled >= 3) break;
        scrollToLogical(position, position.logical + stride(position));
        const next = await this.materialize(element2, signal, sample);
        if (!next) return;
        stalled = !windowChanged(frame, next) && Math.abs(next.position.logical - position.logical) < 2 ? stalled + 1 : 0;
        frame = next;
      }
      if (!frame || signal.aborted) return;
      scrollToLogical(frame.position, frame.position.max - distanceFromEnd);
      if (!await this.materialize(element2, signal, sample)) return;
      if (anchor === void 0 || anchorTop === void 0) return;
      if (!await this.locate(anchor, signal, () => relative(anchor), sample, 4e3)) return;
      const restored = this.frame(element2);
      const body = this.source.body(anchor);
      if (restored && body) {
        scrollToLogical(restored.position, restored.position.logical + body.getBoundingClientRect().top - anchorTop);
      }
    }
  };

  // src/chatgpt/chrome.ts
  var HIDDEN_CONTROL = "data-cmr-hidden-control";
  var READING_SCROLL = "data-cmr-reading-scroll";
  var READING_SURFACE = "data-cmr-reading-surface";
  var READER_HIDDEN = `[${HIDDEN_CONTROL}]`;
  var ReadingChrome = class {
    hidden;
    surfaces = /* @__PURE__ */ new Set();
    fades = /* @__PURE__ */ new Set();
    constructor() {
      const style = document.createElement("style");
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
    update(page2, hide, anchor, removeMasks = hide) {
      const { header, composer, scroller } = page2;
      const previous = this.hidden;
      const next = hide && header && composer && scroller ? { header, composer, scroller } : void 0;
      this.updateFades(removeMasks ? page2 : {});
      if (next?.header === previous?.header && next?.composer === previous?.composer && next?.scroller === previous?.scroller) {
        return Boolean(next);
      }
      const before = scroller && scrollPosition(scroller);
      const body = before && anchor?.();
      const top = body?.getBoundingClientRect().top;
      for (const part of ["header", "composer"]) {
        if (previous?.[part] === next?.[part]) continue;
        previous?.[part].removeAttribute(HIDDEN_CONTROL);
        next?.[part].setAttribute(HIDDEN_CONTROL, "");
      }
      if (previous?.scroller !== next?.scroller) {
        previous?.scroller.removeAttribute(READING_SCROLL);
        if (next) {
          const position = getComputedStyle(next.scroller).position;
          next.scroller.setAttribute(READING_SCROLL, position === "absolute" || position === "fixed" ? "positioned" : "");
        }
      }
      this.hidden = next;
      if (before) {
        const after = scrollPosition(before.element);
        if (before.max - before.logical <= 2) scrollToLogical(after, after.max);
        else if (before.logical <= 2) scrollToLogical(after, 0);
        else if (body?.isConnected && top !== void 0) {
          scrollToLogical(after, after.logical + body.getBoundingClientRect().top - top);
        }
      }
      return Boolean(next);
    }
    updateFades({ scroller, header }) {
      const surfaces = /* @__PURE__ */ new Set();
      const fades = /* @__PURE__ */ new Set();
      const box = scroller?.getBoundingClientRect();
      let node = scroller;
      for (let depth = 0; node && box && depth < 6; depth++, node = node.parentElement ?? void 0) {
        if (node === document.body || node === document.documentElement) break;
        surfaces.add(node);
        for (const child of node.children) {
          if (!(child instanceof HTMLElement) || child.contains(scroller) || child.textContent?.trim() || child.querySelector("button,a,input,textarea,[contenteditable]")) continue;
          const style = getComputedStyle(child);
          if (!/gradient/.test(style.backgroundImage) || !/^(absolute|fixed)$/.test(style.position) || style.pointerEvents !== "none") continue;
          if (this.fades.has(child)) {
            fades.add(child);
            continue;
          }
          const rect = child.getBoundingClientRect();
          if (rect.width >= box.width * 0.75 && rect.height > 0 && rect.height <= 180 && Math.abs(rect.top - box.top) <= 96) fades.add(child);
        }
      }
      if (header) surfaces.add(header);
      for (const transcript of scroller?.querySelectorAll("[data-rail-chat-transcript]") ?? []) surfaces.add(transcript);
      for (const old of this.surfaces) if (!surfaces.has(old)) old.removeAttribute(READING_SURFACE);
      for (const next of surfaces) if (!this.surfaces.has(next)) next.setAttribute(READING_SURFACE, "");
      for (const old of this.fades) if (!fades.has(old)) old.removeAttribute(HIDDEN_CONTROL);
      for (const next of fades) if (!this.fades.has(next)) next.setAttribute(HIDDEN_CONTROL, "");
      this.surfaces = surfaces;
      this.fades = fades;
    }
  };

  // src/chatgpt/site.ts
  var TURN = '[data-turn-key], [data-testid^="conversation-turn-"], [data-turn-id]';
  var USER = '[data-user-message-bubble], [data-message-author-role="user"]';
  var BODY = '[data-chatgpt-assistant-response][data-final-response], [data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"]';
  var SEARCH_UNIT = "data-chatgpt-search-unit-key";
  var SEARCH_IDS = "data-chatgpt-search-message-ids";
  var CONVERSATION = "data-chatgpt-selection-conversation-id";
  var NATIVE_READ = [
    '[data-testid="voice-play-turn-action-button"]',
    '[data-testid="read-aloud-button"]',
    '[data-testid="read-aloud-turn-action-button"]',
    'button[aria-label="Read aloud" i]',
    'button[aria-label="朗读"]',
    'button[aria-label="朗讀"]',
    'button[aria-label="読み上げ"]'
  ].join(",");
  var NATIVE_STOP = [
    '[data-testid="voice-stop-turn-action-button"]',
    '[data-testid="stop-read-aloud-button"]',
    'button[aria-label="Stop reading aloud" i]',
    'button[aria-label="Pause read aloud" i]',
    'button[aria-label="停止朗读"]',
    'button[aria-label="停止朗讀"]',
    'button[aria-label="読み上げを停止"]'
  ].join(",");
  var MORE = 'button[data-testid="more-turn-action-button"],button[data-testid="turn-actions-menu"],button[aria-haspopup="menu"]';
  var GENERATING = '[data-testid="stop-button"], [data-testid="stop-generating-button"]';
  var HIDDEN = '[hidden], [inert], [aria-hidden="true"], [data-state="inactive"]';
  var EDITOR = '#prompt-textarea, textarea[data-testid="prompt-textarea"], [contenteditable][data-testid="prompt-textarea"], [contenteditable="true"][role="textbox"]';
  var THREAD_FOOTER = '#thread-bottom-container, [data-testid="thread-bottom-container"], .thread-bottom-container';
  var PAGE_HEADER = '#page-header, [data-testid="chat-header"], [data-testid="conversation-header"], main header, [role="banner"]';
  var OBSERVED_ATTRIBUTES = [
    "data-message-id",
    "data-turn-id",
    "data-turn-key",
    "data-turn-index",
    SEARCH_IDS,
    "data-talvt-turn-state",
    "data-is-streaming",
    "aria-label",
    "aria-hidden",
    "hidden",
    "inert",
    "data-state",
    "disabled",
    "aria-disabled"
  ];
  function conversationId(pathname = location.pathname) {
    const match = pathname.match(/(?:^|\/)c\/([a-zA-Z0-9_-]+)(?:\/|$)/);
    return match?.[1];
  }
  function isVisible(element2) {
    return !element2.closest(HIDDEN) && element2.getClientRects().length > 0 && getComputedStyle(element2).visibility !== "hidden";
  }
  function hiddenForReading(element2) {
    return Boolean(element2.closest(READER_HIDDEN) && !element2.closest(HIDDEN));
  }
  function excerpt(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text2 = "";
    while (text2.length < 520 && walker.nextNode()) text2 += walker.currentNode.textContent?.slice(0, 520 - text2.length);
    return summarize(text2);
  }
  function readiness(shell, button2) {
    const stateNode = shell.closest("[data-talvt-turn-state]") ?? shell.querySelector("[data-talvt-turn-state]");
    const state = stateNode?.getAttribute("data-talvt-turn-state");
    if (state && /generating|streaming|in.progress/.test(state) || shell.matches('[data-is-streaming="true"]') || shell.querySelector('[data-is-streaming="true"], .result-streaming')) return "generating";
    if (state === "cancelled" || state === "error" || state === "failed") return "unavailable";
    if (button2 || shell.querySelector(NATIVE_STOP) || state === "complete" || shell.querySelector('[data-testid="copy-turn-action-button"]')) return "ready";
    return "unavailable";
  }
  function orderFor(shell) {
    const explicit = shell.dataset.turnIndex;
    const ordinal = explicit ?? shell.dataset.testid?.match(/^conversation-turn-(\d+)$/)?.[1];
    if (ordinal != null && /^\d+$/.test(ordinal)) return Number(ordinal);
    return void 0;
  }
  var ChatGPTAdapter = class {
    current = conversationId();
    owners = /* @__PURE__ */ new WeakMap();
    knownIds = /* @__PURE__ */ new Set();
    transitioning = false;
    visit = 0;
    shellKeys = /* @__PURE__ */ new Set();
    root;
    mounted = /* @__PURE__ */ new Map();
    answerIds = /* @__PURE__ */ new Set();
    bodyCache = /* @__PURE__ */ new WeakMap();
    menuOwner;
    observer;
    structure;
    scope;
    schedule;
    bodyDirty = /* @__PURE__ */ new WeakSet();
    readingObstruction;
    navigation = new ConversationNavigation({
      viewport: () => this.scroller(),
      readingInset: (position) => this.readingInset(position),
      body: (id) => this.body(id),
      prompts: () => [...this.mounted.values()].filter((entry) => !this.answerIds.has(entry.id) && entry.body.isConnected).map(({ id, body }) => ({ id, body })),
      coversViewport: (position) => {
        const midpoint = position.top + position.height / 2;
        return [...this.mounted.values()].some(({ shell }) => {
          const box = shell.getBoundingClientRect();
          return box.top <= midpoint && box.bottom >= midpoint;
        });
      },
      windowKey: () => {
        const keys = [...this.shellKeys];
        return keys.length ? `${keys.length}:${keys[0]}:${keys.at(-1)}` : "";
      }
    });
    constructor(readingObstruction = () => 0) {
      this.readingObstruction = readingObstruction;
    }
    get id() {
      return this.current;
    }
    confirmIds(ids) {
      for (const id of ids) this.knownIds.add(id);
      while (this.knownIds.size > 12e3) this.knownIds.delete(this.knownIds.values().next().value);
    }
    watch(route, changed) {
      let timer;
      const checkRoute = () => {
        const id = conversationId();
        if (id === this.current) return;
        this.visit++;
        this.transitioning = true;
        this.knownIds.clear();
        this.shellKeys = /* @__PURE__ */ new Set();
        this.current = id;
        this.root = void 0;
        this.navigation.clearFocus();
        this.mounted.clear();
        this.menuOwner = void 0;
        route();
      };
      this.schedule = () => {
        checkRoute();
        if (timer !== void 0) return;
        timer = window.setTimeout(() => {
          timer = void 0;
          changed();
        }, 95);
      };
      const adapter = this;
      for (const method of ["pushState", "replaceState"]) {
        const native = history[method];
        history[method] = function(...args) {
          native.apply(this, args);
          adapter.schedule?.();
        };
      }
      window.addEventListener("popstate", this.schedule);
      window.addEventListener("pageshow", this.schedule);
      this.observer = new MutationObserver((records) => {
        let relevant = false;
        for (const mutation of records) {
          const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
          if (target?.closest("chatgpt-mobile-reader")) continue;
          relevant = true;
          const body = target?.closest(`${USER},${BODY}`);
          if (body) this.bodyDirty.add(body);
        }
        if (relevant) this.schedule?.();
      });
      this.structure = new MutationObserver((records) => {
        const changedRoot = records.some((record2) => {
          const target = record2.target;
          if (record2.type === "attributes" && target instanceof Element) {
            return record2.attributeName === CONVERSATION || record2.attributeName === "data-conversation-id" || target.matches("main,.thread-scroll-container") || Boolean(target.querySelector("main,.thread-scroll-container"));
          }
          return [...record2.addedNodes, ...record2.removedNodes].some((node) => node instanceof Element && (node.matches("main,.thread-scroll-container") || node.querySelector("main,.thread-scroll-container")));
        });
        if (!this.scope?.isConnected || changedRoot) this.schedule?.();
      });
      this.structure.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "aria-hidden", CONVERSATION, "data-conversation-id"]
      });
      this.observe();
    }
    observe() {
      this.observer?.disconnect();
      const main = this.root?.closest("main") ?? document.querySelector("main");
      const scope = main?.parentElement ?? document.body;
      if (!scope) return;
      this.scope = scope;
      this.observer?.observe(scope, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          ...OBSERVED_ATTRIBUTES,
          CONVERSATION,
          "data-conversation-id",
          "data-chatgpt-selection-message-id",
          "data-chatgpt-search-unit-key",
          "data-user-message-bubble",
          "data-markdown-text-style",
          "data-final-response",
          "class",
          "style"
        ]
      });
    }
    currentRoot() {
      if (!this.current) return;
      const roots = [...document.querySelectorAll(".thread-scroll-container")].filter((root) => {
        const id = root.getAttribute("data-conversation-id");
        return (!id || id === this.current) && isVisible(root);
      });
      const explicit = roots.filter((root) => root.getAttribute("data-conversation-id") === this.current || [...root.querySelectorAll(`[${CONVERSATION}]`)].some((node) => node.getAttribute(CONVERSATION) === this.current));
      return explicit.at(-1) ?? roots.at(-1) ?? [...document.querySelectorAll("main")].filter(isVisible).at(-1);
    }
    snapshot() {
      const root = this.currentRoot();
      if (this.root !== root) {
        this.root = root;
        this.observe();
      }
      this.mounted.clear();
      this.answerIds.clear();
      this.shellKeys.clear();
      if (!root || !this.current) return { turns: [], busy: false, newest: false };
      const modern = [...root.querySelectorAll("[data-turn-key]")];
      const shells = modern.length ? modern : [...root.querySelectorAll(TURN)];
      const busy = Boolean(root.closest("main")?.querySelector(GENERATING) ?? document.querySelector(GENERATING));
      const turns = [];
      let tail;
      for (const shell of shells) {
        if (!isVisible(shell) || shell.parentElement?.closest(TURN)) continue;
        const key = shell.dataset.turnKey || shell.dataset.turnId || shell.dataset.testid;
        if (!key) continue;
        const conversation = shell.closest("[data-conversation-id]")?.getAttribute("data-conversation-id");
        const labels = [...shell.querySelectorAll(`[${CONVERSATION}]`)].map((node) => node.getAttribute(CONVERSATION));
        if (conversation && conversation !== this.current || labels.some((id) => id && id !== this.current)) continue;
        const explicit = conversation === this.current || labels.includes(this.current);
        const owner = this.owners.get(shell);
        const identified = [...shell.querySelectorAll(`[${SEARCH_IDS}],[data-message-id],[data-chatgpt-selection-message-id]`)].some((node) => [node.getAttribute(SEARCH_IDS), node.getAttribute("data-message-id"), node.getAttribute("data-chatgpt-selection-message-id")].some((value) => value?.split(/\s+/).some((id) => this.knownIds.has(id))));
        if (!explicit && !identified && (owner && owner !== this.current || this.transitioning && owner !== this.current)) continue;
        this.owners.set(shell, this.current);
        const user = this.extract(shell, USER, "user", key);
        const answer = this.extract(shell, BODY, "assistant", key);
        if (!user && !answer) continue;
        this.shellKeys.add(key);
        tail = shell;
        turns.push({ key, order: orderFor(shell), user: user && this.compact(user), answer: answer && this.compact(answer) });
        if (user) this.mounted.set(user.id, user);
        if (answer) {
          this.mounted.set(answer.id, answer);
          this.answerIds.add(answer.id);
        }
      }
      const scroll = this.scroller();
      const viewportTop = scroll?.element === document.scrollingElement ? 0 : scroll?.element.getBoundingClientRect().top ?? 0;
      const tailOffset = tail ? tail.getBoundingClientRect().bottom - viewportTop : 0;
      const unmountedBelow = scroll ? scroll.max - scroll.logical + scroll.element.clientHeight - tailOffset : Infinity;
      const newest = Boolean(tail && scroll && (scroll.max - scroll.logical <= 4 || unmountedBelow < 170));
      return { turns, busy, newest };
    }
    async resolveReadButton(id, signal) {
      let item;
      for (let attempt = 0; attempt < 5 && !signal.aborted; attempt++) {
        item = this.readButton(id);
        if (item) return item;
        await wait(110, signal);
      }
      const entry = this.entry(id);
      const opener = entry?.shell.querySelector(MORE);
      if (signal.aborted || !entry || entry.state !== "ready" || !opener || !isVisible(opener) || opener.matches(':disabled,[aria-disabled="true"]') || opener.getAttribute("aria-expanded") === "true") return;
      const oldMenus = new Set(document.querySelectorAll('[role="menu"]'));
      opener.click();
      for (let attempt = 0; attempt < 6 && !signal.aborted; attempt++) {
        await wait(65, signal);
        const menu = [...document.querySelectorAll('[role="menu"]')].find((element2) => !oldMenus.has(element2) && isVisible(element2));
        item = [...menu?.querySelectorAll('[role="menuitem"]') ?? []].find((action) => action.matches('[data-testid="read-aloud-menu-item"]') || /^(read aloud|朗读|朗讀|読み上げ)$/i.test(action.textContent?.trim() || ""));
        if (item && !signal.aborted && this.isMounted(id)) return item;
      }
      if (opener.getAttribute("aria-expanded") === "true") opener.click();
    }
    extract(shell, selector, role, key) {
      const final = role === "assistant" ? shell.querySelector("[data-chatgpt-assistant-response][data-final-response]") : void 0;
      const body = final && isVisible(final) ? final : [...shell.querySelectorAll(selector)].filter(isVisible).at(-1);
      if (!body) return;
      const unit = body.closest(`[${SEARCH_UNIT}]`) ?? shell.querySelector(`[${SEARCH_UNIT}$=":${role}"]`);
      const identity = body.closest("[data-message-id]");
      const nativeId = identity?.dataset.messageId ?? body.getAttribute("data-chatgpt-selection-message-id") ?? body.querySelector("[data-chatgpt-selection-message-id]")?.dataset.chatgptSelectionMessageId ?? unit?.getAttribute(SEARCH_IDS)?.trim().split(/\s+/)[0];
      const nativeIds = [...new Set([nativeId, ...unit?.getAttribute(SEARCH_IDS)?.trim().split(/\s+/) ?? []].filter((id) => Boolean(id)))];
      const cached = this.bodyCache.get(body);
      const text2 = cached !== void 0 && !this.bodyDirty.has(body) ? cached : excerpt(body);
      this.bodyCache.set(body, text2);
      this.bodyDirty.delete(body);
      const actionRoot = unit?.querySelector(`${NATIVE_READ},${NATIVE_STOP}`) ? unit : shell;
      const button2 = role === "assistant" ? [...actionRoot.querySelectorAll(NATIVE_READ)].find(isVisible) : void 0;
      return {
        id: nativeId || `${key}:${role}`,
        nativeId: nativeId || void 0,
        nativeIds,
        text: text2,
        state: role === "user" ? "ready" : readiness(shell, button2),
        body,
        shell,
        button: button2
      };
    }
    compact({ id, nativeId, nativeIds, text: text2, state }) {
      return { id, nativeId, nativeIds, text: text2, state };
    }
    body(id) {
      const body = this.entry(id)?.body;
      return body?.isConnected && isVisible(body) ? body : void 0;
    }
    entry(id) {
      return this.mounted.get(id) ?? [...this.mounted.values()].find((message) => message.nativeIds?.includes(id));
    }
    members() {
      return [...this.mounted.keys()];
    }
    isMounted(id) {
      return Boolean(this.body(id));
    }
    selectedAnswer(range) {
      for (const id of this.answerIds) {
        const body = this.body(id);
        if (body?.contains(range.startContainer) && body.contains(range.endContainer)) return { id, body };
      }
      return void 0;
    }
    readButton(id) {
      const entry = this.entry(id);
      if (!entry || !this.body(id) || entry.state !== "ready") return;
      const button2 = entry.button;
      if (button2?.isConnected && isVisible(button2) && !button2.matches(':disabled,[aria-disabled="true"]')) return button2;
    }
    /** Resolve native clicks by the active turn or by the opener of its menu. */
    clickedAction(event) {
      const target = event.target instanceof Element ? event.target : void 0;
      if (!target?.closest(`${NATIVE_READ},${NATIVE_STOP},${MORE},[role="menuitem"]`)) return;
      const shell = target.closest(TURN);
      const id = shell && [...this.answerIds].find((key) => this.mounted.get(key)?.shell === shell);
      if (target.closest(MORE)) this.menuOwner = id || void 0;
      const menu = target.closest('[role="menuitem"]');
      const stop = Boolean(target.closest(NATIVE_STOP));
      const start = target.closest(NATIVE_READ) || menu?.matches('[data-testid="read-aloud-menu-item"]') || menu && /^(read aloud|朗读|朗讀|読み上げ)$/i.test(menu.textContent?.trim() || "");
      if (!stop && !start) return;
      const resolved = id || (menu ? this.menuOwner : void 0);
      this.menuOwner = void 0;
      if (resolved && this.isMounted(resolved)) return { id: resolved, stop };
    }
    browsing() {
      const viewport = window.visualViewport;
      const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
      const top = Math.min(bottom, Math.max(viewport?.offsetTop ?? 0, this.readingObstruction()));
      const anchor = top + (bottom - top) * 0.38;
      let closest;
      let distance = Infinity;
      for (const entry of this.mounted.values()) {
        const rect = entry.body.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > innerHeight) continue;
        const delta = Math.max(0, rect.top - anchor, anchor - rect.bottom);
        if (delta < distance) {
          closest = entry.id;
          distance = delta;
        }
        if (delta === 0) break;
      }
      return closest;
    }
    reveal(id, target, center = false) {
      const body = this.body(id);
      if (!body) return false;
      const element2 = target?.isConnected && body.contains(target) ? target : body;
      const scroll = this.scroller();
      if (scroll) {
        const box = element2.getBoundingClientRect();
        const inset = this.readingInset(scroll);
        const centering = center ? Math.max(0, (scroll.height - inset - box.height) / 2) : 0;
        scrollToLogical(scroll, scroll.logical + box.top - scroll.top - inset - centering);
      } else {
        element2.scrollIntoView({ block: center ? "center" : "start", inline: "nearest", behavior: "instant" });
      }
      return true;
    }
    readingInset(position) {
      const maxInset = Math.max(POSITION_MARGIN, position.height - 52);
      return Math.min(maxInset, Math.max(POSITION_MARGIN, this.readingObstruction() - position.top + 8));
    }
    scroller() {
      if (!this.root) return;
      let element2 = this.root;
      while (element2 && element2 !== document.body) {
        if (/(auto|scroll)/.test(getComputedStyle(element2).overflowY)) return scrollPosition(element2);
        element2 = element2.parentElement;
      }
      const documentScroller = document.scrollingElement;
      if (documentScroller instanceof HTMLElement) return scrollPosition(documentScroller);
    }
    editor(includeReadingHidden = false) {
      return [...document.querySelectorAll(EDITOR)].filter((editor) => (!this.root || this.root.contains(editor) || this.root.closest("main")?.contains(editor)) && (isVisible(editor) || includeReadingHidden && hiddenForReading(editor))).at(-1);
    }
    composer(editor, thread) {
      const footer = editor.closest(THREAD_FOOTER);
      if (footer) return footer;
      if (thread.contains(editor)) {
        let overlay;
        for (let node = editor.parentElement; node && node !== thread; node = node.parentElement) {
          if (!thread.contains(node)) break;
          if (/^(absolute|fixed)$/.test(getComputedStyle(node).position)) overlay = node;
        }
        if (overlay) return overlay;
      }
      return editor.closest('#thread-bottom, form, [data-testid="composer-background"]') ?? editor;
    }
    pageChrome() {
      const thread = this.root;
      if (!thread) return {};
      const scroller = this.scroller()?.element;
      const editor = this.editor(true);
      const footer = editor && this.composer(editor, thread);
      return {
        header: this.header(thread, scroller),
        composer: footer?.contains(thread) || scroller && footer?.contains(scroller) ? void 0 : footer,
        scroller,
        thread
      };
    }
    header(thread, scroller) {
      const top = window.visualViewport?.offsetTop ?? 0;
      return [...document.querySelectorAll(PAGE_HEADER)].find((header) => {
        if (header.contains(thread) || scroller && header.contains(scroller)) return false;
        if (hiddenForReading(header)) return true;
        if (header.closest(TURN) || !isVisible(header)) return false;
        const box = header.getBoundingClientRect();
        return box.top <= top + 32 && box.bottom > top && box.bottom < top + 140;
      });
    }
    focusComposer() {
      this.editor()?.focus({ preventScroll: true });
    }
    blurComposer() {
      this.editor(true)?.blur();
    }
    fillDraft(text2) {
      const editor = this.editor();
      if (!editor || !text2) return false;
      editor.focus({ preventScroll: true });
      if (editor instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (!setter) return false;
        setter.call(editor, editor.value.trim() ? `${editor.value}

${text2}` : text2);
        editor.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: text2, inputType: "insertText" }));
        return true;
      }
      if (!editor.isContentEditable) return false;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const payload = editor.textContent?.trim() ? `

${text2}` : text2;
      return document.execCommand("insertText", false, payload);
    }
  };

  // src/reading/follow.ts
  var FollowReading = class {
    adapter;
    map;
    mode;
    track;
    block;
    time = 0;
    previousPosition = 0;
    suspended = false;
    constructor(adapter, map, mode) {
      this.adapter = adapter;
      this.map = map;
      this.mode = mode;
    }
    get enabled() {
      return this.mode() !== "off" && !this.suspended;
    }
    suspend() {
      this.suspended = true;
    }
    reset() {
      this.suspended = false;
      this.track = this.block = void 0;
      this.time = this.previousPosition = 0;
    }
    update(playback) {
      if (!this.enabled || playback.phase !== "playing" || !playback.ticket || document.hidden) return;
      const ticket = playback.ticket;
      const changedTrack = this.track !== ticket.serial;
      const positionJump = Math.abs(this.previousPosition - playback.position) > 2.5;
      const mode = this.mode();
      this.previousPosition = playback.position;
      if (changedTrack) {
        this.track = ticket.serial;
        this.block = void 0;
      }
      if (mode === "answer") {
        if (changedTrack) this.adapter.reveal(ticket.id);
        return;
      }
      const body = this.adapter.body(ticket.id);
      const block = body && this.map.at(body, playback.position, playback.duration)?.element;
      if (!block) {
        if (changedTrack) this.adapter.reveal(ticket.id);
        return;
      }
      if (block === this.block) return;
      const now = performance.now();
      if (!changedTrack && !positionJump && now - this.time < 3400) return;
      const rect = block.getBoundingClientRect();
      const height = window.visualViewport?.height ?? innerHeight;
      const insideReadingArea = rect.bottom >= height * 0.25 && rect.top < height * 0.63;
      if (changedTrack || positionJump || !insideReadingArea) {
        this.adapter.reveal(ticket.id, block, true);
        this.time = now;
      }
      this.block = block;
    }
    returnTo(playback) {
      const id = playback.ticket?.id;
      if (!id) return false;
      this.suspended = false;
      const body = this.adapter.body(id);
      const block = this.mode() === "paragraph" && body ? this.map.at(body, playback.position, playback.duration)?.element : void 0;
      this.block = block || void 0;
      this.track = playback.ticket?.serial;
      this.time = performance.now();
      return this.adapter.reveal(id, block || void 0, Boolean(block));
    }
  };

  // src/reading/inbox.ts
  var MAX_QUOTE = 6e3;
  var CONTEXT = 60;
  function quoteSelection(body, range) {
    const raw = range.toString();
    const exact = raw.trim().slice(0, MAX_QUOTE);
    if (!exact) return;
    const preceding = document.createRange();
    preceding.selectNodeContents(body);
    preceding.setEnd(range.startContainer, range.startOffset);
    const offset = preceding.toString().length + raw.length - raw.trimStart().length;
    const full = body.textContent ?? "";
    return {
      exact,
      offset,
      before: full.slice(Math.max(0, offset - CONTEXT), offset),
      after: full.slice(offset + exact.length, offset + exact.length + CONTEXT)
    };
  }
  function quoteOffset(text2, quote) {
    const { exact, offset, before, after } = quote;
    if (!exact) return -1;
    let best = -1;
    let bestScore = -Infinity;
    let position = text2.indexOf(exact);
    for (let attempt = 0; position >= 0 && attempt < 1500; attempt++) {
      const context = Number(Boolean(before) && text2.slice(Math.max(0, position - before.length), position) === before) + Number(Boolean(after) && text2.slice(position + exact.length, position + exact.length + after.length) === after);
      const score = context * 2 - Math.min(1, Math.abs(position - offset) / Math.max(text2.length, 1));
      if (score > bestScore) {
        best = position;
        bestScore = score;
      }
      if (score === 4) break;
      position = text2.indexOf(exact, position + 1);
    }
    return best;
  }
  function quoteElement(body, quote) {
    let offset = quoteOffset(body.textContent ?? "", quote);
    if (offset < 0) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (offset < node.length) {
        const parent = node.parentElement;
        const block = parent?.closest("p,li,pre,table,blockquote,h1,h2,h3,h4,h5,h6");
        return block && body.contains(block) ? block : parent ?? void 0;
      }
      offset -= node.length;
    }
  }
  function timeLabel(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "—";
    const whole = Math.floor(seconds);
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor(whole / 60) % 60;
    const rest = String(whole % 60).padStart(2, "0");
    return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
  }
  function combineQuestions(items, t) {
    return items.map((item, index) => [
      `${index + 1}. ${item.seconds === void 0 ? item.title : t("episodeExport", { title: item.title, time: timeLabel(item.seconds) })}`,
      item.quote ? item.quote.exact.split("\n").map((line) => `> ${line}`).join("\n") : item.approximation ? t("approxExport", { text: item.approximation }) : "",
      item.note.trim()
    ].filter(Boolean).join("\n")).join("\n\n");
  }
  var ReadingInbox = class {
    storage;
    constructor(storage) {
      this.storage = storage;
    }
    add(conversation, item) {
      const entry = { ...item, id: crypto.randomUUID(), created: Date.now(), note: "" };
      this.storage.saveItem(conversation, entry);
      return entry;
    }
  };

  // src/reading/mapper.ts
  var BLOCKS = "p,li,blockquote,h1,h2,h3,h4,h5,h6,dd,dt";
  var SKIP = 'pre,table,button,[aria-hidden="true"],[hidden]';
  function speechWeight(text2) {
    const cjk = text2.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
    const latin = text2.match(/[\p{Script=Latin}]+(?:['’-][\p{Script=Latin}]+)*/gu) ?? [];
    const numbers = text2.match(new RegExp("\\p{Number}+", "gu")) ?? [];
    const pauses = text2.match(/[.!?。！？；;：:\n]/g)?.length ?? 0;
    const clauses = text2.match(/[,，、]/g)?.length ?? 0;
    return cjk + latin.reduce((weight, word) => weight + Math.max(1.32, word.length * 0.38), 0) + numbers.reduce((weight, number) => weight + Math.max(1.8, number.length * 0.84), 0) + pauses * 2.7 + clauses * 1.35;
  }
  var TextAudioMapper = class {
    cache = /* @__PURE__ */ new WeakMap();
    segments(body) {
      const cached = this.cache.get(body);
      if (cached?.every((segment) => body.contains(segment.element))) return cached;
      const blocks = [...body.querySelectorAll(BLOCKS)].filter((element2) => !element2.closest(SKIP) && !element2.querySelector(BLOCKS));
      let total = 0;
      const segments = [];
      for (const element2 of blocks.length ? blocks : [body]) {
        const walker = document.createTreeWalker(element2, NodeFilter.SHOW_TEXT, {
          acceptNode: (node) => node.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
        });
        const chunks = [];
        while (walker.nextNode()) chunks.push(walker.currentNode.textContent ?? "");
        const text2 = chunks.join(" ").trim();
        if (!text2) continue;
        const weight = Math.max(1, speechWeight(text2)) + 1.5;
        segments.push({ element: element2, start: total, end: total + weight, text: text2 });
        total += weight;
      }
      if (total > 0) for (const segment of segments) {
        segment.start /= total;
        segment.end /= total;
      }
      this.cache.set(body, segments);
      return segments;
    }
    at(body, seconds, duration) {
      if (!(duration > 0) || !Number.isFinite(seconds)) return;
      const segments = this.segments(body);
      const ratio = Math.max(0, Math.min(1, seconds / duration));
      return segments.find((segment) => ratio < segment.end) ?? segments.at(-1);
    }
    fromSelection(body, node) {
      const target = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      return this.segments(body).find((segment) => target && segment.element.contains(target))?.start;
    }
  };

  // src/i18n/en.ts
  var english = {
    language: "Interface language",
    autoLanguage: "Browser language",
    reader: "Reader",
    expand: "Expand player",
    seek: "Playback position",
    play: "Play",
    pause: "Pause",
    resume: "Resume",
    toc: "Contents",
    tocTitle: "Conversation contents",
    inbox: "Inbox",
    inboxCount: "Inbox {count}",
    inboxTitle: "Reading inbox",
    previous: "Prev",
    next: "Next",
    backTen: "−10s",
    forwardTen: "+10s",
    rate: "Playback speed",
    follow: "Follow read-aloud",
    followAnswer: "Follow response",
    followParagraph: "Follow paragraph (approx.)",
    followOff: "Follow off",
    single: "Single response",
    continuous: "Continuous",
    debug: "Debug",
    ask: "Ask / hide input",
    moreSettings: "More settings",
    restoreFullscreen: "Restore fullscreen",
    enterFullscreen: "Fullscreen reading",
    exitFullscreen: "Exit fullscreen",
    fullscreenUnavailable: "Fullscreen was unavailable. Page immersion is active. Tap Fullscreen reading to try again.",
    immersive: "Immersive reading",
    returnAudio: "Back to audio",
    resumeFollow: "Back to audio · Resume follow",
    mark: "Mark",
    download: "Download audio",
    retry: "Retry",
    tapResume: "Tap to resume",
    findNext: "Find & resume",
    retryPosition: "Retry from position",
    close: "Close",
    loadOlder: "Scan history",
    stopLoading: "Stop scanning",
    playNear: "Read from near here",
    saveSelection: "Save selected text",
    branchCount: "Current branch · {count} turns",
    directoryGap: "Unconnected history · order unconfirmed",
    partialCount: "Indexed {count} · Older messages may remain",
    noTurns: "There are no turns to index yet.",
    readAloud: "Read aloud",
    readTurn: "Read turn {number} aloud",
    playPosition: "Audio position",
    browsing: "In view",
    generatingBadge: "Generating",
    inboxEmpty: "Save selected text or mark an audio position to revisit later.",
    storageUnavailable: "Local storage is unavailable. New items may be lost when this page closes.",
    selectItem: "Select {title}",
    audioTime: "Audio {time}",
    approxParagraph: "Approx. paragraph · {text}",
    notePlaceholder: "Add a note or question",
    noteLabel: "Note for {title}",
    jumpSource: "Go to source",
    playMark: "Play from mark",
    delete: "Delete",
    selectAll: "Select all",
    deselectAll: "Deselect all",
    copyQuestions: "Copy questions",
    fillDraft: "Add to draft",
    deleteSelected: "Delete selected",
    confirmClear: "Confirm clear",
    clearAll: "Clear all",
    cancel: "Cancel",
    manualCopyLabel: "Question list for manual copying",
    manualCopy: "Touch and hold to select and copy.",
    attachmentPrompt: "Attachment or empty prompt",
    answer: "Response",
    historyAnswer: "Earlier response",
    episodeExport: "{title} ({time})",
    approxExport: "(Approximate paragraph) {text}",
    downloadName: "ChatGPT-response-{number}",
    readAloudName: "ChatGPT read-aloud",
    noDownload: "The full audio isn't available yet.",
    draftFilled: "Added to the draft.",
    draftMissing: "The draft field is unavailable. Use Copy questions.",
    blocked: "Tap once to let the browser resume playback.",
    loading: "Loading ChatGPT audio…",
    buffering: "Buffering…",
    ended: "This response finished playing.",
    resumePrevious: "Resume from {time}",
    historyUpdated: "Added conversation history from this scan.",
    locateSource: "Scrolling to find the source…",
    sourceMissing: "Source unavailable. Load older messages or switch back to the original branch.",
    quoteChanged: "Opened the original response. The selected text may have changed.",
    savedSelection: "Selection saved.",
    savedPartial: "Saved the first 6,000 characters of the selection.",
    marked: "Marked {time}.",
    noteVolatile: "The note can only be kept on this page for now.",
    removed: "Removed {count} from the inbox.",
    copied: "Questions copied.",
    faultStartup: "Read-aloud didn't start. Retry from the saved position.",
    faultInterrupted: "Playback stopped unexpectedly. The position was saved.",
    faultNetwork: "The network or buffer timed out. The position was saved.",
    faultDecoder: "The audio couldn't be decoded. The position was saved.",
    faultSource: "The source audio was unloaded. Tap to retry.",
    faultTruncated: "The audio may have ended early. The position was saved.",
    faultPosition: "Couldn't seek to the saved audio position.",
    noticeLocating: "Finding the response and its read-aloud control…",
    noticeMissing: "The response or its read-aloud control is unavailable.",
    noticeNextLocate: "The next response is offscreen. Tap to find it and continue.",
    noticeNextGap: "The next response isn't indexed. Load history or scroll and check again.",
    noticeGenerating: "Waiting for the response to be ready for read-aloud.",
    noticeComplete: "Reached the end of the current branch.",
    noticeChanged: "The conversation branch changed. Choose a response again.",
    fontScale: "Interface text size",
    sleepTimer: "Sleep timer",
    timerMinutes: "Minutes",
    timerMode: "When time is up",
    timerImmediate: "Pause immediately",
    timerFinish: "Finish the current response",
    timerStart: "Start timer",
    timerCancel: "Cancel timer",
    timerInvalid: "Enter a whole number from 1 to 720.",
    timerRemaining: "Sleep timer {time}",
    timerFinishing: "Timer elapsed. Finishing this response.",
    timerStopped: "Sleep timer stopped playback",
    navigation: "Jump",
    questionPrevious: "Prev question",
    questionNext: "Next question",
    threadStart: "Start",
    threadEnd: "End",
    stopNavigation: "Stop navigation",
    findingQuestion: "Finding the adjacent question…",
    findingStart: "Loading and moving to the start…",
    findingEnd: "Moving to the end…",
    reachedStart: "Reached the start of the conversation.",
    reachedLoadedStart: "Reached the earliest content available now.",
    reachedEnd: "Reached the end of the conversation.",
    noPreviousQuestion: "No earlier question was found in the available history.",
    noNextQuestion: "No later question was found in the available history.",
    navigationIncomplete: "Navigation did not finish. You can try again.",
    noticeNextScan: "Loading the next response…",
    checkingEnd: "Checking playback completion…",
    collapsePlayer: "Minimize to floating button",
    openPlayer: "Open reader",
    continuousReady: "Continuous is on · Press play"
  };

  // src/i18n/ja.ts
  var japanese = {
    language: "表示言語",
    autoLanguage: "ブラウザーに合わせる",
    reader: "リーダー",
    expand: "プレーヤーを開く",
    seek: "再生位置",
    play: "再生",
    pause: "一時停止",
    resume: "再開",
    toc: "目次",
    tocTitle: "会話の目次",
    inbox: "メモ",
    inboxCount: "メモ {count}",
    inboxTitle: "読書メモ",
    previous: "前の回答",
    next: "次の回答",
    backTen: "−10 秒",
    forwardTen: "+10 秒",
    rate: "再生速度",
    follow: "読み上げに追従",
    followAnswer: "回答に追従",
    followParagraph: "段落に追従（目安）",
    followOff: "追従しない",
    single: "単独再生",
    continuous: "連続再生",
    debug: "デバッグ",
    ask: "入力欄を表示／非表示",
    moreSettings: "詳細設定",
    restoreFullscreen: "全画面に戻る",
    enterFullscreen: "全画面で読む",
    exitFullscreen: "全画面を終了",
    fullscreenUnavailable: "全画面に切り替えられませんでした。ページの没入表示は有効です。「全画面で読む」で再試行できます。",
    immersive: "集中読書",
    returnAudio: "再生位置へ",
    resumeFollow: "再生位置へ戻り追従を再開",
    mark: "マーク",
    download: "音声を保存",
    retry: "再試行",
    tapResume: "タップして再開",
    findNext: "探して再開",
    retryPosition: "同じ位置から再試行",
    close: "閉じる",
    loadOlder: "履歴をスキャン",
    stopLoading: "スキャンを停止",
    playNear: "この付近から読み上げ",
    saveSelection: "選択した文章を保存",
    branchCount: "現在の分岐 · {count} 件",
    directoryGap: "未接続の履歴 · 順序未確認",
    partialCount: "{count} 件を表示 · 過去のメッセージがある場合があります",
    noTurns: "表示できる会話はまだありません。",
    readAloud: "読み上げ",
    readTurn: "第 {number} 件を読み上げ",
    playPosition: "再生位置",
    browsing: "閲覧中",
    generatingBadge: "生成中",
    inboxEmpty: "回答の文章を選択するか、音声の再生位置をマークして保存できます。",
    storageUnavailable: "ローカルストレージを利用できません。ページを閉じると新しいメモが失われる場合があります。",
    selectItem: "{title}を選択",
    audioTime: "音声 {time}",
    approxParagraph: "推定段落 · {text}",
    notePlaceholder: "メモや質問を追加",
    noteLabel: "{title}のメモ",
    jumpSource: "元の文章へ",
    playMark: "マークから再生",
    delete: "削除",
    selectAll: "すべて選択",
    deselectAll: "選択を解除",
    copyQuestions: "質問をコピー",
    fillDraft: "入力欄に追加",
    deleteSelected: "選択した項目を削除",
    confirmClear: "消去を確定",
    clearAll: "すべて消去",
    cancel: "キャンセル",
    manualCopyLabel: "手動コピー用の質問一覧",
    manualCopy: "長押しして文章を選択し、コピーしてください。",
    attachmentPrompt: "添付ファイルまたは空の質問",
    answer: "回答",
    historyAnswer: "過去の回答",
    episodeExport: "{title}（{time}）",
    approxExport: "（推定段落）{text}",
    downloadName: "ChatGPT-回答-{number}",
    readAloudName: "ChatGPT 読み上げ",
    noDownload: "音声全体をまだ保存できません。",
    draftFilled: "入力欄に追加しました。",
    draftMissing: "入力欄が見つかりません。「質問をコピー」を使ってください。",
    blocked: "タップすると再生を再開できます。",
    loading: "ChatGPT の音声を読み込み中…",
    buffering: "バッファリング中…",
    ended: "この回答の再生が終了しました。",
    resumePrevious: "前回の続き · {time}",
    historyUpdated: "今回読み込んだ履歴を目次に追加しました。",
    locateSource: "スクロールして元の文章を検索中…",
    sourceMissing: "元の文章が見つかりません。過去のメッセージを読み込むか、元の分岐に戻ってください。",
    quoteChanged: "元の回答を表示しました。選択した文章は変更された可能性があります。",
    savedSelection: "選択した文章を保存しました。",
    savedPartial: "選択範囲の先頭 6,000 文字を保存しました。",
    marked: "{time} をマークしました。",
    noteVolatile: "メモは一時的にこのページにのみ保存されます。",
    removed: "メモを {count} 件削除しました。",
    copied: "質問一覧をコピーしました。",
    faultStartup: "読み上げが始まりませんでした。保存した位置から再試行してください。",
    faultInterrupted: "読み上げが中断されました。再生位置を保存しました。",
    faultNetwork: "通信またはバッファリングがタイムアウトしました。再生位置を保存しました。",
    faultDecoder: "音声をデコードできませんでした。再生位置を保存しました。",
    faultSource: "元の音声が解除されました。タップして再試行してください。",
    faultTruncated: "音声が途中で終了した可能性があります。再生位置を保存しました。",
    faultPosition: "保存した音声位置へ移動できませんでした。",
    noticeLocating: "元の回答と読み上げボタンを検索中…",
    noticeMissing: "回答または読み上げボタンが見つかりません。",
    noticeNextLocate: "次の回答はまだ表示されていません。タップして探し、再生を続けてください。",
    noticeNextGap: "次の回答が目次にありません。履歴を読み込むかスクロールしてから再確認してください。",
    noticeGenerating: "回答の生成と読み上げの準備を待っています。",
    noticeComplete: "現在の分岐の最後まで再生しました。",
    noticeChanged: "会話の分岐が切り替わりました。回答を選び直してください。",
    fontScale: "文字の大きさ",
    sleepTimer: "スリープタイマー",
    timerMinutes: "分数",
    timerMode: "時間になったら",
    timerImmediate: "すぐに一時停止",
    timerFinish: "この回答の再生後に停止",
    timerStart: "タイマー開始",
    timerCancel: "タイマーを取り消す",
    timerInvalid: "1～720 の整数を入力してください。",
    timerRemaining: "残り {time}",
    timerFinishing: "時間になりました。この回答の再生後に停止します。",
    timerStopped: "タイマーで再生を停止しました",
    navigation: "移動",
    questionPrevious: "前の質問",
    questionNext: "次の質問",
    threadStart: "先頭",
    threadEnd: "末尾",
    stopNavigation: "移動を停止",
    findingQuestion: "隣の質問を検索中…",
    findingStart: "会話の履歴を読み込み、先頭へ移動中…",
    findingEnd: "末尾へ移動中…",
    reachedStart: "会話の先頭に到達しました。",
    reachedLoadedStart: "現在読み込める範囲の先頭に到達しました。",
    reachedEnd: "会話の末尾に到達しました。",
    noPreviousQuestion: "読み込める履歴に前の質問が見つかりませんでした。",
    noNextQuestion: "読み込める履歴に次の質問が見つかりませんでした。",
    navigationIncomplete: "移動が完了しませんでした。もう一度試せます。",
    noticeNextScan: "次の回答を読み込み中…",
    checkingEnd: "読み上げの完了を確認中…",
    collapsePlayer: "フローティングボタンに縮小",
    openPlayer: "リーダーを開く",
    continuousReady: "連続再生オン · 再生をタップ"
  };

  // src/i18n/zh-CN.ts
  var simplified = {
    language: "界面语言",
    autoLanguage: "跟随浏览器",
    reader: "阅读器",
    expand: "展开播放器",
    seek: "播放进度",
    play: "播放",
    pause: "暂停",
    resume: "继续",
    toc: "目录",
    tocTitle: "对话目录",
    inbox: "暂存",
    inboxCount: "暂存 {count}",
    inboxTitle: "阅读暂存",
    previous: "上一条",
    next: "下一条",
    backTen: "−10 秒",
    forwardTen: "+10 秒",
    rate: "播放倍速",
    follow: "朗读跟随",
    followAnswer: "跟随回答",
    followParagraph: "跟随段落（估算）",
    followOff: "关闭跟随",
    single: "单条朗读",
    continuous: "连续朗读",
    debug: "调试",
    ask: "提问／收起输入框",
    moreSettings: "更多设置",
    restoreFullscreen: "恢复全屏",
    enterFullscreen: "全屏阅读",
    exitFullscreen: "退出全屏",
    fullscreenUnavailable: "浏览器未允许全屏，页面沉浸已开启。可再次点「全屏阅读」。",
    immersive: "沉浸阅读",
    returnAudio: "回到朗读",
    resumeFollow: "回到朗读 · 恢复跟随",
    mark: "标记",
    download: "下载音频",
    retry: "重试",
    tapResume: "点按继续",
    findNext: "查找并继续",
    retryPosition: "原位置重试",
    close: "关闭",
    loadOlder: "扫描历史",
    stopLoading: "停止扫描",
    playNear: "从此处附近朗读",
    saveSelection: "暂存选中文字",
    branchCount: "当前分支 · {count} 条问答",
    directoryGap: "此处有未连接的历史，顺序待确认",
    partialCount: "已索引 {count} 条 · 可能还有历史消息",
    noTurns: "页面还没有可索引的问答。",
    readAloud: "朗读",
    readTurn: "朗读第 {number} 条",
    playPosition: "朗读位置",
    browsing: "浏览中",
    generatingBadge: "生成中",
    inboxEmpty: "选中回答文字或标记音频时间，暂存后可集中处理。",
    storageUnavailable: "本地存储不可用，新增记录可能随页面关闭而丢失。",
    selectItem: "选择 {title}",
    audioTime: "音频 {time}",
    approxParagraph: "估算段落 · {text}",
    notePlaceholder: "添加批注或问题",
    noteLabel: "批注 {title}",
    jumpSource: "返回原文",
    playMark: "从标记播放",
    delete: "删除",
    selectAll: "全选",
    deselectAll: "取消全选",
    copyQuestions: "复制问题",
    fillDraft: "填入输入框",
    deleteSelected: "删除所选",
    confirmClear: "确认清空",
    clearAll: "清空",
    cancel: "取消",
    manualCopyLabel: "手动复制的问题列表",
    manualCopy: "长按选中文本并复制。",
    attachmentPrompt: "附件或空白提问",
    answer: "回答",
    historyAnswer: "历史回答",
    episodeExport: "{title}（{time}）",
    approxExport: "（估算段落）{text}",
    downloadName: "ChatGPT-回答-{number}",
    readAloudName: "ChatGPT-朗读",
    noDownload: "音频还未完整留存。",
    draftFilled: "已填入草稿。",
    draftMissing: "当前页面没有可写入的输入框，请使用复制问题。",
    blocked: "浏览器需要一次点按才能继续播放。",
    loading: "正在载入原生音频…",
    buffering: "正在缓冲…",
    ended: "本条朗读结束。",
    resumePrevious: "继续上次播放 · {time}",
    historyUpdated: "已把本次加载的历史加入目录。",
    locateSource: "正在滚动查找原文…",
    sourceMissing: "暂时找不到原文。请加载更早消息或切换回原来的分支。",
    quoteChanged: "已回到原回答，选区文字可能已修改。",
    savedSelection: "已暂存选中文字。",
    savedPartial: "已暂存选区前 6000 个字符。",
    marked: "已标记 {time}。",
    noteVolatile: "批注暂时只能保存在当前页面。",
    removed: "已删除 {count} 条暂存。",
    copied: "已复制问题列表。",
    faultStartup: "站点尚未启动朗读，请原位置重试。",
    faultInterrupted: "朗读意外停止，已保留播放位置。",
    faultNetwork: "网络或缓冲超时，已保留播放位置。",
    faultDecoder: "音频解码失败，已保留播放位置。",
    faultSource: "原音频已卸载，点按可重试。",
    faultTruncated: "音频可能提前结束，已保留位置。",
    faultPosition: "该音频未能定位到保存位置。",
    noticeLocating: "正在定位原文和原生朗读按钮…",
    noticeMissing: "回答或原生朗读入口暂时无法定位。",
    noticeNextLocate: "下一条尚未挂载，点按定位并继续。",
    noticeNextGap: "当前索引缺少相邻回答，请加载历史或滚动后重查。",
    noticeGenerating: "正在等待回答生成或准备好朗读。",
    noticeComplete: "已播到当前分支末尾。",
    noticeChanged: "当前对话分支已变化，请重新选择回答。",
    fontScale: "界面字号",
    sleepTimer: "睡眠定时",
    timerMinutes: "分钟数",
    timerMode: "到点后",
    timerImmediate: "立即暂停",
    timerFinish: "播完当前回复后停止",
    timerStart: "开始定时",
    timerCancel: "取消定时",
    timerInvalid: "请输入 1 到 720 的整数。",
    timerRemaining: "定时剩余 {time}",
    timerFinishing: "定时已到，正在播完当前回复",
    timerStopped: "定时已停止播放",
    navigation: "定位",
    questionPrevious: "上一问",
    questionNext: "下一问",
    threadStart: "开头",
    threadEnd: "末尾",
    stopNavigation: "停止定位",
    findingQuestion: "正在寻找相邻提问…",
    findingStart: "正在加载并前往对话开头…",
    findingEnd: "正在前往对话末尾…",
    reachedStart: "已到对话开头。",
    reachedLoadedStart: "已到当前可加载的开头。",
    reachedEnd: "已到对话末尾。",
    noPreviousQuestion: "当前可加载的范围里没有更早的提问。",
    noNextQuestion: "当前可加载的范围里没有更晚的提问。",
    navigationIncomplete: "定位尚未完成，可以再试一次。",
    noticeNextScan: "正在等待网页加载下一条回答…",
    checkingEnd: "正在确认朗读结束…",
    collapsePlayer: "收起为悬浮球",
    openPlayer: "打开阅读器",
    continuousReady: "连续朗读已开启 · 点播放开始"
  };

  // src/i18n/zh-TW.ts
  var traditional = {
    language: "介面語言",
    autoLanguage: "跟隨瀏覽器",
    reader: "閱讀器",
    expand: "展開播放器",
    seek: "播放進度",
    play: "播放",
    pause: "暫停",
    resume: "繼續",
    toc: "目錄",
    tocTitle: "對話目錄",
    inbox: "暫存",
    inboxCount: "暫存 {count}",
    inboxTitle: "閱讀暫存",
    previous: "上一則",
    next: "下一則",
    backTen: "−10 秒",
    forwardTen: "+10 秒",
    rate: "播放速度",
    follow: "朗讀跟隨",
    followAnswer: "跟隨回答",
    followParagraph: "跟隨段落（估算）",
    followOff: "關閉跟隨",
    single: "單則朗讀",
    continuous: "連續朗讀",
    debug: "偵錯",
    ask: "提問／收起輸入框",
    moreSettings: "更多設定",
    restoreFullscreen: "恢復全螢幕",
    enterFullscreen: "全螢幕閱讀",
    exitFullscreen: "退出全螢幕",
    fullscreenUnavailable: "瀏覽器未允許全螢幕，頁面沉浸已開啟。可再次點「全螢幕閱讀」。",
    immersive: "沉浸閱讀",
    returnAudio: "回到朗讀",
    resumeFollow: "回到朗讀 · 恢復跟隨",
    mark: "標記",
    download: "下載音訊",
    retry: "重試",
    tapResume: "點按繼續",
    findNext: "尋找並繼續",
    retryPosition: "從原位置重試",
    close: "關閉",
    loadOlder: "掃描歷史",
    stopLoading: "停止掃描",
    playNear: "從此處附近朗讀",
    saveSelection: "暫存選取文字",
    branchCount: "目前分支 · {count} 則問答",
    directoryGap: "此處有尚未連接的歷史，順序待確認",
    partialCount: "已索引 {count} 則 · 可能還有歷史訊息",
    noTurns: "頁面還沒有可索引的問答。",
    readAloud: "朗讀",
    readTurn: "朗讀第 {number} 則",
    playPosition: "朗讀位置",
    browsing: "瀏覽中",
    generatingBadge: "產生中",
    inboxEmpty: "選取回答文字或標記音訊時間，暫存後可集中處理。",
    storageUnavailable: "本機儲存空間無法使用，關閉頁面後可能失去新記錄。",
    selectItem: "選取 {title}",
    audioTime: "音訊 {time}",
    approxParagraph: "估算段落 · {text}",
    notePlaceholder: "新增筆記或問題",
    noteLabel: "筆記 {title}",
    jumpSource: "返回原文",
    playMark: "從標記播放",
    delete: "刪除",
    selectAll: "全選",
    deselectAll: "取消全選",
    copyQuestions: "複製問題",
    fillDraft: "填入輸入欄",
    deleteSelected: "刪除所選項目",
    confirmClear: "確認清空",
    clearAll: "清空",
    cancel: "取消",
    manualCopyLabel: "供手動複製的問題清單",
    manualCopy: "長按選取文字並複製。",
    attachmentPrompt: "附件或空白提問",
    answer: "回答",
    historyAnswer: "歷史回答",
    episodeExport: "{title}（{time}）",
    approxExport: "（估算段落）{text}",
    downloadName: "ChatGPT-回答-{number}",
    readAloudName: "ChatGPT-朗讀",
    noDownload: "音訊尚未完整保存。",
    draftFilled: "已填入草稿。",
    draftMissing: "目前頁面沒有可編輯的輸入欄，請複製問題。",
    blocked: "瀏覽器需要點按一下才能繼續播放。",
    loading: "正在載入原生音訊…",
    buffering: "正在緩衝…",
    ended: "這則朗讀已結束。",
    resumePrevious: "從上次位置繼續 · {time}",
    historyUpdated: "已將這次載入的歷史加入目錄。",
    locateSource: "正在捲動尋找原文…",
    sourceMissing: "暫時找不到原文。請載入更早的訊息或切回原本的分支。",
    quoteChanged: "已回到原回答，選取的文字可能已變更。",
    savedSelection: "已暫存選取的文字。",
    savedPartial: "已暫存選取範圍的前 6000 個字元。",
    marked: "已標記 {time}。",
    noteVolatile: "筆記暫時只能保留在目前頁面。",
    removed: "已刪除 {count} 則暫存。",
    copied: "已複製問題清單。",
    faultStartup: "網站尚未啟動朗讀，請從原位置重試。",
    faultInterrupted: "朗讀意外停止，已保留播放位置。",
    faultNetwork: "網路或緩衝逾時，已保留播放位置。",
    faultDecoder: "音訊解碼失敗，已保留播放位置。",
    faultSource: "原音訊已卸載，點按即可重試。",
    faultTruncated: "音訊可能提前結束，已保留位置。",
    faultPosition: "無法將此音訊定位至已儲存的位置。",
    noticeLocating: "正在尋找原文和原生朗讀按鈕…",
    noticeMissing: "暫時找不到回答或原生朗讀按鈕。",
    noticeNextLocate: "下一則尚未載入，點按即可尋找並繼續。",
    noticeNextGap: "目前索引缺少相鄰的回答，請載入歷史訊息或捲動後再查。",
    noticeGenerating: "正在等待回答產生或準備好朗讀。",
    noticeComplete: "已播放到目前分支的結尾。",
    noticeChanged: "目前對話分支已變更，請重新選擇回答。",
    fontScale: "介面字級",
    sleepTimer: "睡眠定時",
    timerMinutes: "分鐘數",
    timerMode: "計時結束時",
    timerImmediate: "立即暫停",
    timerFinish: "播完目前回覆後停止",
    timerStart: "開始定時",
    timerCancel: "取消定時",
    timerInvalid: "請輸入 1 到 720 的整數。",
    timerRemaining: "定時剩餘 {time}",
    timerFinishing: "定時已到，正在播完目前回覆",
    timerStopped: "定時已停止播放",
    navigation: "定位",
    questionPrevious: "上一問",
    questionNext: "下一問",
    threadStart: "開頭",
    threadEnd: "結尾",
    stopNavigation: "停止定位",
    findingQuestion: "正在尋找相鄰提問…",
    findingStart: "正在載入並前往對話開頭…",
    findingEnd: "正在前往對話結尾…",
    reachedStart: "已到對話開頭。",
    reachedLoadedStart: "已到目前可載入的開頭。",
    reachedEnd: "已到對話結尾。",
    noPreviousQuestion: "目前可載入的範圍內沒有更早的提問。",
    noNextQuestion: "目前可載入的範圍內沒有更晚的提問。",
    navigationIncomplete: "定位尚未完成，可以再試一次。",
    noticeNextScan: "正在等待網頁載入下一則回答…",
    checkingEnd: "正在確認朗讀結束…",
    collapsePlayer: "收起為浮動球",
    openPlayer: "開啟閱讀器",
    continuousReady: "連續朗讀已開啟 · 點播放開始"
  };

  // src/i18n/index.ts
  var catalogs = { "zh-CN": simplified, "zh-TW": traditional, en: english, ja: japanese };
  var languageNames = {
    "zh-CN": "简体中文",
    "zh-TW": "繁體中文",
    en: "English",
    ja: "日本語"
  };
  function isLocale(value) {
    return typeof value === "string" && Object.hasOwn(catalogs, value);
  }
  function resolveLocale(preference, languages) {
    if (preference !== "auto") return preference;
    for (const tag of languages) {
      const parts = tag.toLowerCase().split("-");
      switch (parts[0]) {
        case "en":
          return "en";
        case "ja":
          return "ja";
        case "zh": {
          if (parts.includes("hans")) return "zh-CN";
          if (parts.includes("hant") || ["tw", "hk", "mo"].some((region) => parts.includes(region))) return "zh-TW";
          return "zh-CN";
        }
      }
    }
    return "en";
  }
  function translator(locale) {
    const messages = catalogs[locale];
    return (key, values) => {
      const message = messages[key];
      return values ? message.replace(/\{(\w+)\}/g, (placeholder, name) => String(values[name] ?? placeholder)) : message;
    };
  }

  // src/reading/storage.ts
  var PREFIX = "chatgpt-mobile-reader:v1:";
  var RATES = [0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3];
  var FONT_SCALES = [50, 60, 70, 80, 90, 100, 110, 120, 130];
  var defaults = {
    continuous: false,
    follow: "answer",
    rate: 1,
    debug: false,
    language: "auto",
    fontScale: 100,
    sleepMinutes: 30,
    sleepMode: "immediate",
    immersive: true,
    playerMode: "bar",
    ball: { side: "right", fraction: 0.4 }
  };
  function nonnegative(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  }
  function isString(value) {
    return typeof value === "string";
  }
  function parseItem(value) {
    const item = record(value);
    if (!item || !isString(item.id) || !isString(item.answerId) || !isString(item.title) || !nonnegative(item.created) || !isString(item.note)) return;
    const quote = record(item.quote);
    return {
      id: item.id,
      answerId: item.answerId,
      title: item.title,
      created: item.created,
      note: item.note,
      approximation: isString(item.approximation) ? item.approximation : void 0,
      seconds: nonnegative(item.seconds) ? item.seconds : void 0,
      quote: quote && isString(quote.exact) && nonnegative(quote.offset) && isString(quote.before) && isString(quote.after) ? { exact: quote.exact, offset: quote.offset, before: quote.before, after: quote.after } : void 0
    };
  }
  var StorageAdapter = class {
    fallback = /* @__PURE__ */ new Map();
    available = true;
    read(key) {
      try {
        const value = this.fallback.has(key) ? this.fallback.get(key) : localStorage.getItem(key);
        return value == null ? void 0 : JSON.parse(value);
      } catch {
        return void 0;
      }
    }
    write(key, data) {
      const value = data === void 0 ? null : JSON.stringify(data);
      try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
        this.fallback.delete(key);
      } catch {
        this.fallback.set(key, value);
        this.available = false;
      }
    }
    itemPrefix(conversation) {
      return PREFIX + "inbox:" + encodeURIComponent(conversation) + ":";
    }
    checkpointKey(conversation) {
      return PREFIX + "playback:" + encodeURIComponent(conversation);
    }
    settings() {
      const value = record(this.read(PREFIX + "settings"));
      const rate = value?.rate;
      const fontScale = value?.fontScale;
      const sleepMinutes = value?.sleepMinutes;
      const ball = record(value?.ball);
      return {
        continuous: value?.continuous === true,
        follow: value?.follow === "off" || value?.follow === "paragraph" ? value.follow : defaults.follow,
        rate: RATES.includes(rate) ? rate : defaults.rate,
        debug: value?.debug === true,
        language: isLocale(value?.language) ? value.language : defaults.language,
        fontScale: FONT_SCALES.includes(fontScale) ? fontScale : defaults.fontScale,
        sleepMinutes: typeof sleepMinutes === "number" && validSleepMinutes(sleepMinutes) ? sleepMinutes : defaults.sleepMinutes,
        sleepMode: value?.sleepMode === "finish" ? "finish" : defaults.sleepMode,
        immersive: value?.immersive !== false,
        playerMode: value?.playerMode === "ball" ? "ball" : defaults.playerMode,
        ball: {
          side: ball?.side === "left" ? "left" : defaults.ball.side,
          fraction: nonnegative(ball?.fraction) && ball.fraction <= 1 ? ball.fraction : defaults.ball.fraction
        }
      };
    }
    saveSettings(settings) {
      this.write(PREFIX + "settings", settings);
    }
    checkpoint(conversation) {
      const value = record(this.read(this.checkpointKey(conversation)));
      if (typeof value?.answerId === "string" && nonnegative(value.seconds) && nonnegative(value.duration)) {
        return { answerId: value.answerId, seconds: value.seconds, duration: value.duration };
      }
    }
    saveCheckpoint(conversation, value) {
      this.write(this.checkpointKey(conversation), value);
    }
    items(conversation) {
      const prefix = this.itemPrefix(conversation);
      const keys = /* @__PURE__ */ new Set();
      try {
        for (let index = 0; index < localStorage.length; index++) {
          const key = localStorage.key(index);
          if (key?.startsWith(prefix)) keys.add(key);
        }
      } catch {
        this.available = false;
      }
      for (const key of this.fallback.keys()) if (key.startsWith(prefix)) keys.add(key);
      return [...keys].map((key) => parseItem(this.read(key))).filter((item) => Boolean(item)).sort((a, b) => b.created - a.created || b.id.localeCompare(a.id));
    }
    saveItem(conversation, item) {
      this.write(this.itemPrefix(conversation) + item.id, item);
    }
    removeItems(conversation, ids) {
      for (const id of ids) this.write(this.itemPrefix(conversation) + id);
    }
    matchesStorageChange(conversation, key) {
      return key === null || key.startsWith(this.itemPrefix(conversation));
    }
  };

  // src/ui/reader.css
  var reader_default = `:host {
  --surface: #f8f9f6;
  --control: #e9eeea;
  --ink: #192622;
  --muted: #4e625b;
  --line: #d3dfd8;
  --accent: #235b4a;
  --accent-ink: #fff;
  --danger: #9b3034;
  --shadow: 0 10px 32px #132c2530;
  --vw: 100vw;
  --vh: 100dvh;
  --vx: 0px;
  --vy: 0px;
  --vb: 0px;
  --player-top: 58px;
  --player-bottom: 100dvh;
  --control-top: max(var(--player-top), calc(var(--vy) + env(safe-area-inset-top, 0px) + 6px));
  --control-bottom: min(var(--player-bottom), calc(var(--vy) + var(--vh) - env(safe-area-inset-bottom, 0px) - 8px));
  color-scheme: light;
  --font-scale: 1;
  --density: min(1, max(.55, var(--font-scale)));
  --control-size: max(34px, calc(44px * var(--density)));
  --control-gap: calc(5px * var(--density));
  font: calc(14px * var(--font-scale))/1.45 system-ui, -apple-system, sans-serif;
  color: var(--ink);
}
:host([data-dark]) {
  --surface: #202a26;
  --control: #303e38;
  --ink: #edf4ef;
  --muted: #b5c5bd;
  --line: #495b52;
  --accent: #a1dfc6;
  --accent-ink: #14372b;
  --danger: #ffabb0;
  --shadow: 0 10px 32px #0006;
  color-scheme: dark;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
button, select, textarea, input { font: inherit; }
button, select {
  touch-action: manipulation;
  border: 0;
  border-radius: calc(11px * var(--density));
  background: var(--control);
  color: var(--ink);
  cursor: pointer;
  min-inline-size: var(--control-size);
  min-block-size: var(--control-size);
  padding: 0 calc(10px * var(--density));
}
button:disabled { opacity: .45; cursor: default; }
button:focus-visible, select:focus-visible, textarea:focus-visible, input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
button.primary { background: var(--accent); color: var(--accent-ink); font-weight: 680; }
button.plain { background: transparent; }
button.danger { color: var(--danger); }
.bar, .selection, .toast {
  position: fixed;
  left: calc(var(--vx) + var(--vw) / 2);
  transform: translateX(-50%);
  z-index: 48;
  width: min(calc(var(--vw) - 16px), 34rem);
  max-width: calc(var(--vw) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 12px);
}
.bar {
  top: var(--control-top);
  display: flex;
  flex-direction: column;
  max-height: max(0px, calc(var(--control-bottom) - var(--control-top)));
  border: 1px solid var(--line);
  border-radius: calc(17px * var(--density));
  box-shadow: var(--shadow);
  background: var(--surface);
  overflow: hidden;
}
.compact {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px repeat(3, auto) var(--control-size);
  flex: none;
  align-items: center;
  gap: calc(4px * var(--density));
  padding: var(--control-gap);
}
.compact .title {
  display: flex;
  flex-direction: column;
  justify-content: center;
  text-align: start;
  min-width: 0;
}
.title strong, .title small { display: block; max-width: 100%; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.title strong { font-size: calc(14px * var(--font-scale)); }
small, .scope, .meta, .status, .time, .empty { color: var(--muted); }
.title small { font-size: calc(11px * var(--font-scale)); }
.compact .main-play { border-radius: 50%; padding: 0; min-block-size: 44px; font-size: calc(15px * var(--font-scale)); }
.compact .entry { padding: 0 calc(7px * var(--density)); font-size: calc(12px * var(--font-scale)); font-weight: 620; }
.minimize { padding: 0; font-size: 1.15rem; }
.ball {
  position: fixed;
  z-index: 48;
  top: clamp(var(--control-top), var(--ball-top, 40dvh), max(var(--control-top), calc(var(--control-bottom) - 48px)));
  left: calc(var(--vx) + var(--vw) - 54px - env(safe-area-inset-right, 0px));
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 50%;
  background: var(--surface);
  color: var(--accent);
  box-shadow: var(--shadow);
  font-size: 1.3rem;
  touch-action: none;
  user-select: none;
}
.ball[data-side="left"] { left: calc(var(--vx) + env(safe-area-inset-left, 0px) + 6px); }
.ball[data-state="alert"]::after, .ball[data-state="active"]::after {
  content: '';
  position: absolute;
  inset: 8px 8px auto auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.ball[data-state="alert"]::after { background: var(--danger); }
.quick-menu, .bar.floating-details {
  position: fixed;
  z-index: 49;
  left: var(--dock-left);
  top: var(--dock-top);
  transform: translate(-100%, -100%);
  max-height: var(--dock-height);
  max-width: calc(var(--vw) - 12px);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow);
  background: var(--surface);
}
:host([data-dock-side="left"]) .quick-menu,
:host([data-dock-side="left"]) .bar.floating-details { transform: translate(0, -100%); }
:host([data-dock-direction="down"]) .quick-menu,
:host([data-dock-direction="down"]) .bar.floating-details { transform: translate(-100%, 0); }
:host([data-dock-side="left"][data-dock-direction="down"]) .quick-menu,
:host([data-dock-side="left"][data-dock-direction="down"]) .bar.floating-details { transform: none; }
.quick-menu {
  width: max-content;
  min-width: 112px;
  display: flex;
  flex-direction: column-reverse;
  gap: 4px;
  padding: 6px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.quick-menu[data-direction="down"] { flex-direction: column; }
.quick-menu button { flex: none; min-height: 44px; max-width: 180px; text-align: start; padding: 6px 12px; }
.quick-play { color: var(--accent); font-weight: 680; }
.bar.floating-details { width: min(360px, calc(var(--vw) - 12px)); overflow-y: auto; overscroll-behavior: contain; }
.floating-details .expanded { flex: none; max-height: none; overflow: visible; }
.floating-details .compact { grid-template-columns: minmax(0, 1fr) 44px; }
.floating-details .compact > :is(.entry, .main-play) { display: none; }
.floating-details .title { pointer-events: none; }
.floating-details .minimize { min-width: 44px; min-height: 44px; }
.progress-mini { position: absolute; inset: auto 0 0; height: 3px; background: var(--line); }
.progress-mini > span { display: block; height: 100%; background: var(--accent); width: 0; }
.expanded {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: calc(8px * var(--density)) calc(11px * var(--density)) calc(10px * var(--density));
  max-height: 19rem;
}
.seek { display: block; width: 100%; height: var(--control-size); padding: 0; margin: 0; accent-color: var(--accent); }
.time { display: flex; justify-content: space-between; margin-top: -4px; font-size: calc(12px * var(--font-scale)); font-variant-numeric: tabular-nums; }
.transport { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: calc(4px * var(--density)); margin: calc(8px * var(--density)) 0; }
.transport button { padding: 0 3px; font-size: calc(12px * var(--font-scale)); }
.options, .secondary, .batch, .inline-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--control-gap);
}
.options button, .options select, .secondary button { font-size: calc(12px * var(--font-scale)); }
.options label { display: flex; align-items: center; gap: calc(4px * var(--density)); font-size: calc(12px * var(--font-scale)); color: var(--muted); }
.secondary { margin-top: var(--control-gap); }
.status { margin: 4px 0; font-size: calc(12px * var(--font-scale)); overflow-wrap: anywhere; }
.status:empty { display: none; }
.setting-reading, .setting-debug { display: inline-flex; align-items: center; min-height: var(--control-size); gap: calc(4px * var(--density)); color: var(--muted); font-size: calc(12px * var(--font-scale)); }
.setting-debug { margin-inline-start: auto; }
.setting-reading input, .setting-debug input { accent-color: var(--accent); }
.selection, .toast {
  width: max-content;
  max-width: min(calc(var(--vw) - 18px), 34rem);
  bottom: max(var(--hint-bottom, 8px), calc(var(--vb) + env(safe-area-inset-bottom, 0px) + 6px));
  box-shadow: var(--shadow);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: calc(13px * var(--density));
  padding: 4px;
  display: flex;
  gap: calc(4px * var(--density));
  align-items: center;
}
.selection { z-index: 49; }
.toast { padding: calc(8px * var(--density)) calc(13px * var(--density)); margin: 0; font-size: calc(13px * var(--font-scale)); z-index: 50; }
.sheet {
  position: fixed;
  inset: auto auto var(--vb) calc(var(--vx) + var(--vw) / 2);
  transform: translateX(-50%);
  padding: 0;
  margin: 0;
  width: min(var(--vw), 40rem);
  max-width: 100%;
  max-height: min(calc(var(--vh) - 9px), 38rem);
  border: 1px solid var(--line);
  border-radius: calc(20px * var(--density)) calc(20px * var(--density)) 0 0;
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow);
  overflow: hidden;
}
.sheet::backdrop { background: #07161272; }
.sheet-inner { display: flex; flex-direction: column; max-height: min(calc(var(--vh) - 12px), 38rem); min-height: min(calc(19rem * var(--density)), 62dvh); padding-bottom: env(safe-area-inset-bottom, 0px); }
.sheet-head {
  padding: calc(7px * var(--density)) calc(11px * var(--density)) calc(3px * var(--density)) calc(15px * var(--density));
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: calc(10px * var(--density));
  flex: none;
}
h2 { font-size: calc(18px * var(--font-scale)); margin: 0; letter-spacing: .01em; }
.sheet-body { display: flex; flex-direction: column; min-height: 0; flex: 1; }
.scope { display: flex; justify-content: space-between; align-items: center; gap: var(--control-gap); padding: 0 calc(10px * var(--density)) calc(6px * var(--density)) calc(15px * var(--density)); font-size: calc(12px * var(--font-scale)); flex: none; }
.scope button { font-size: calc(12px * var(--font-scale)); }
.sheet-scroll {
  min-height: 0;
  flex: 1;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 0 calc(9px * var(--density)) calc(7px * var(--density));
  scrollbar-width: thin;
}
.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max(var(--control-size), calc(49px * var(--density)));
  gap: var(--control-gap);
  border-top: 1px solid var(--line);
  align-items: center;
}
.row > button { padding: calc(6px * var(--density)); }
.row .jump { display: grid; grid-template-columns: 3ch minmax(0, 1fr); text-align: start; align-items: center; gap: calc(10px * var(--density)); background: transparent; }
.row .ordinal { color: var(--muted); font-size: calc(12px * var(--font-scale)); align-self: start; margin-top: 1px; font-variant-numeric: tabular-nums; }
.row-title { overflow-wrap: anywhere; }
.row .row-state { display: block; color: var(--muted); font-size: calc(11px * var(--font-scale)); }
.row[data-playing] { background: var(--control); }
.row[data-playing] .row-state { color: var(--accent); font-weight: 650; }
.row[data-browsing] .ordinal { color: var(--accent); font-weight: 730; }
.row .row-play { font-size: calc(12px * var(--font-scale)); }
.batch { flex: none; border-top: 1px solid var(--line); padding: calc(4px * var(--density)) calc(8px * var(--density)); }
.batch button, .inline-actions button { font-size: calc(12px * var(--font-scale)); }
.inbox-card { display: grid; grid-template-columns: var(--control-size) minmax(0, 1fr); gap: 3px; border-top: 1px solid var(--line); padding: calc(7px * var(--density)) 0; }
.check { display: grid; place-items: center; width: var(--control-size); height: var(--control-size); }
.check input { width: max(14px, calc(19px * var(--density))); height: max(14px, calc(19px * var(--density))); accent-color: var(--accent); }
.inbox-content { min-width: 0; }
.inbox-content p { margin: 0 0 4px; overflow-wrap: anywhere; }
.inbox-content .meta { font-size: calc(11px * var(--font-scale)); }
.inbox-content blockquote {
  margin: 5px 0;
  border-inline-start: 2px solid var(--line);
  padding: 0 8px;
  overflow: auto;
  max-height: 10rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
textarea {
  display: block;
  width: 100%;
  min-height: var(--control-size);
  resize: vertical;
  padding: calc(6px * var(--density)) calc(8px * var(--density));
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--ink);
  background: transparent;
}
.empty { margin: 12px 8px; padding: 12px 0; }
.sheet-status { margin: 0; padding: 0 14px; }
.inline-actions { margin-top: 5px; }
.manual { padding: 6px 10px; }
@media (max-height: 440px) {

  .sheet-head { padding-top: 2px; }
}

.options select { max-inline-size: 100%; }
.selection { flex-wrap: wrap; }
.selection button { max-inline-size: 100%; }
.language-option { max-inline-size: 100%; flex-wrap: wrap; }

.font-option { max-inline-size: 100%; flex-wrap: wrap; }
.sleep-timer {
  border-top: 1px solid var(--line);
  margin-block-start: 6px;
}
.sleep-timer summary {
  min-block-size: var(--control-size);
  padding: calc(10px * var(--density)) 0;
  cursor: pointer;
  touch-action: manipulation;
}
.timer-summary { margin-inline-start: 8px; }
.timer-form {
  display: flex;
  flex-wrap: wrap;
  gap: var(--control-gap);
}
.timer-form label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--control-gap);
  max-inline-size: 100%;
}
.timer-form select { max-inline-size: 100%; }
.timer-minutes {
  min-block-size: var(--control-size);
  inline-size: 5.5em;
  padding: 0 6px;
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--ink);
  background: var(--surface);
}
.timer-error { align-self: center; color: var(--danger); }
.timer-error:empty { display: none; }

.reading-navigation {
  flex: none;
  padding: var(--control-gap);
  border-block: 1px solid var(--line);
}
.navigation-actions {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--control-gap);
}
.navigation-actions button, .stop-navigation {
  padding: 0 calc(5px * var(--density));
  font-size: calc(12px * var(--font-scale));
}
.navigation-progress {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--control-gap);
  margin-top: var(--control-gap);
}
.navigation-status {
  color: var(--muted);
  margin: 0;
  min-width: 0;
  font-size: calc(12px * var(--font-scale));
}
@media (max-width: 340px) {
  .compact .entry { padding-inline: calc(4px * var(--density)); }
  .compact .title { padding-inline: calc(5px * var(--density)); }
}

.row-gap { padding: 8px 12px; opacity: .75; border-top: 1px dashed currentColor; }
`;

  // src/ui/mobile.ts
  var HISTORY_PANEL = "__chatgptMobileReaderPanel";
  var BALL_SIZE = 48;
  function button(label, action, className = "") {
    const node = document.createElement("button");
    node.textContent = label;
    node.type = "button";
    node.className = className;
    node.addEventListener("click", action);
    return node;
  }
  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function selectOption(select, name, value) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    select.append(option);
  }
  function element(tag, className = "", content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== void 0) node.textContent = content;
    return node;
  }
  function statusElement(className = "status") {
    const status = element("p", className);
    status.setAttribute("role", "status");
    return status;
  }
  function choiceLabel(control, label) {
    control.setAttribute("aria-label", label);
  }
  var MobileUI = class {
    actions;
    locale;
    t;
    host = document.createElement("chatgpt-mobile-reader");
    root = this.host.attachShadow({ mode: "open" });
    panelId = crypto.randomUUID();
    bar;
    ball;
    quick;
    quickOpen = false;
    detailsOpen = false;
    touch;
    expanded;
    dialog;
    toc;
    inbox;
    sheetTitle;
    navigationOpen = false;
    closeButton;
    bodyStatus;
    selectionBar;
    selectPlayButton;
    toast;
    toastTimer;
    panel;
    activeControl;
    afterClose;
    closeTimer;
    view;
    selected = /* @__PURE__ */ new Set();
    clearArmed = false;
    rowKey = "";
    drawerKey = "";
    rowSource;
    signature = "";
    dragging = false;
    chrome = {};
    ballDrag;
    suppressBallClick = false;
    ballBounds = { x: 0, width: 0, top: 0, travel: 0 };
    playerFocus;
    measure = new ResizeObserver(() => this.layout());
    constructor(actions, locale, touch) {
      this.actions = actions;
      this.touch = touch;
      this.locale = locale;
      this.t = translator(locale);
      try {
        const sheet2 = new CSSStyleSheet();
        sheet2.replaceSync(reader_default);
        this.root.adoptedStyleSheets = [sheet2];
      } catch {
        const sheet2 = document.createElement("style");
        sheet2.textContent = reader_default;
        this.root.append(sheet2);
      }
      const bar = element("section", "bar");
      bar.id = "reader-player";
      bar.setAttribute("aria-label", "ChatGPT Mobile Reader");
      bar.hidden = true;
      const expanded = element("div", "expanded");
      expanded.id = "more-controls";
      expanded.hidden = true;
      const seek = element("input", "seek");
      seek.type = "range";
      seek.min = "0";
      seek.max = "0";
      seek.step = "0.1";
      seek.value = "0";
      const times = element("div", "time");
      times.append(element("span", "position", "0:00"), element("span", "duration", "—"));
      expanded.append(
        seek,
        times,
        element("div", "transport"),
        element("div", "options"),
        element("div", "secondary"),
        statusElement()
      );
      const compactRow = element("div", "compact");
      const titleControl = element("button", "title plain");
      titleControl.type = "button";
      titleControl.setAttribute("aria-controls", expanded.id);
      titleControl.setAttribute("aria-expanded", "false");
      titleControl.append(element("strong", "", this.t("reader")), element("small", "", this.t("expand")));
      compactRow.append(titleControl);
      const progress = element("div", "progress-mini");
      progress.setAttribute("aria-hidden", "true");
      progress.append(element("span"));
      bar.append(compactRow, this.makeNavigation(), expanded, progress);
      const ball = button("♫", (event) => {
        if (!this.suppressBallClick || event.detail === 0) {
          this.actions.ballOpen();
          if (this.quickOpen || this.detailsOpen) this.closeFloating();
          else {
            this.quickOpen = true;
            this.layout();
          }
        }
        this.suppressBallClick = false;
      }, "ball");
      ball.hidden = true;
      ball.setAttribute("aria-controls", "reader-quick-menu reader-player");
      ball.setAttribute("aria-expanded", "false");
      this.ball = ball;
      this.quick = element("nav", "quick-menu");
      this.quick.id = "reader-quick-menu";
      this.quick.hidden = true;
      const sheet = element("dialog", "sheet");
      sheet.setAttribute("aria-labelledby", "sheet-title");
      const sheetInner = element("div", "sheet-inner");
      const header = element("header", "sheet-head");
      const heading = element("h2");
      heading.id = "sheet-title";
      header.append(heading);
      const toc = element("section", "sheet-body toc");
      const scope = element("div", "scope");
      scope.append(element("span"));
      toc.append(scope, element("div", "sheet-scroll"));
      const inbox = element("section", "sheet-body inbox");
      inbox.hidden = true;
      inbox.append(element("div", "sheet-scroll"), element("div", "batch"));
      sheetInner.append(header, toc, inbox, statusElement("status sheet-status"));
      sheet.append(sheetInner);
      const selection = element("div", "selection");
      selection.hidden = true;
      const toast = statusElement("toast");
      toast.hidden = true;
      this.root.append(bar, ball, this.quick, sheet, selection, toast);
      this.bar = this.read(".bar");
      this.expanded = this.read(".expanded");
      this.dialog = this.read(".sheet");
      this.sheetTitle = this.read("#sheet-title");
      this.toc = this.read(".toc");
      this.inbox = this.read(".inbox");
      this.bodyStatus = this.read(".sheet-status");
      this.selectionBar = this.read(".selection");
      this.toast = this.read(".toast");
      const title = this.read(".title");
      title.addEventListener("click", () => {
        this.expanded.hidden = !this.expanded.hidden;
        title.setAttribute("aria-expanded", String(!this.expanded.hidden));
        if (this.expanded.hidden) this.navigationOpen = false;
        this.renderNavigation(this.view?.navigating);
        this.layout();
      });
      const compact = this.read(".compact");
      const toggle = button("▶", this.actions.toggle, "main-play primary");
      const navigationToggle = button("", () => {
        if (!this.expanded.hidden) {
          this.expanded.hidden = true;
          title.setAttribute("aria-expanded", "false");
          this.navigationOpen = false;
        } else this.navigationOpen = !this.navigationOpen;
        this.renderNavigation(this.view?.navigating);
        this.layout();
      }, "entry navigation-toggle");
      navigationToggle.setAttribute("aria-controls", "reader-navigation");
      navigationToggle.setAttribute("aria-expanded", "false");
      compact.append(
        toggle,
        navigationToggle,
        button("", () => this.open("toc"), "entry toc-button"),
        button(this.t("inbox"), () => this.open("inbox"), "entry inbox-button"),
        button("−", () => this.changePlayer("ball"), "minimize")
      );
      this.installBallDrag();
      const quickAction = (name, action, close = true) => button("", () => {
        if (close) this.closeFloating();
        action();
      }, `quick-${name}`);
      this.quick.append(
        quickAction("play", this.actions.toggle),
        quickAction("previous", () => this.actions.navigate("previous")),
        quickAction("next", () => this.actions.navigate("next")),
        quickAction("toc", () => this.open("toc")),
        quickAction("return", this.actions.returnTo),
        quickAction("ask", this.actions.ask),
        quickAction("fullscreen", this.actions.fullscreen, false),
        quickAction("inbox", () => this.open("inbox")),
        quickAction("more", () => {
          this.detailsOpen = true;
          this.expanded.hidden = false;
          title.setAttribute("aria-expanded", "true");
          this.renderNavigation(this.view?.navigating);
          this.layout();
        })
      );
      const transport = this.read(".transport");
      transport.append(
        button("", () => this.actions.move(-1), "previous"),
        button("", () => this.actions.seek((this.view?.state.position ?? 0) - 10), "back10"),
        button(this.t("play"), this.actions.toggle, "center-play primary"),
        button("", () => this.actions.seek((this.view?.state.position ?? 0) + 10), "ahead10"),
        button("", () => this.actions.move(1), "next")
      );
      const range = this.read(".seek");
      range.addEventListener("pointerdown", () => {
        this.dragging = true;
      });
      range.addEventListener("input", () => {
        if (this.dragging) text(this.read(".position"), timeLabel(range.valueAsNumber));
        else this.actions.seek(range.valueAsNumber);
      });
      const commit = () => {
        if (!this.dragging) return;
        this.dragging = false;
        this.actions.seek(range.valueAsNumber);
      };
      range.addEventListener("change", commit);
      window.addEventListener("pointerup", commit);
      window.addEventListener("pointercancel", () => {
        this.dragging = false;
      });
      const options = this.read(".options");
      const rate = document.createElement("select");
      rate.className = "rate";
      for (const speed of RATES) selectOption(rate, `${speed}×`, String(speed));
      rate.addEventListener("change", () => this.actions.rate(Number(rate.value)));
      const follow = document.createElement("select");
      follow.className = "follow";
      selectOption(follow, "", "answer");
      selectOption(follow, "", "paragraph");
      selectOption(follow, "", "off");
      follow.addEventListener("change", () => this.actions.follow(follow.value));
      const mode = button(this.t("single"), this.actions.continuous, "mode");
      mode.setAttribute("aria-pressed", "false");
      const language = document.createElement("select");
      language.className = "language";
      selectOption(language, "", "auto");
      for (const [code, name] of Object.entries(languageNames)) selectOption(language, name, code);
      language.addEventListener("change", () => this.actions.language(isLocale(language.value) ? language.value : "auto"));
      const languageOption = element("label", "language-option");
      languageOption.append(element("span", "language-label"), language);
      const font = element("select", "font-scale");
      for (const scale of FONT_SCALES) selectOption(font, `${scale}%`, String(scale));
      font.addEventListener("change", () => {
        const scale = FONT_SCALES.find((value) => String(value) === font.value);
        if (scale !== void 0) this.actions.fontScale(scale);
      });
      const fontOption = element("label", "font-option");
      fontOption.append(element("span", "font-label"), font);
      options.append(rate, mode, follow, languageOption, fontOption);
      const secondary = this.read(".secondary");
      const reading = element("label", "setting-reading");
      reading.hidden = !touch;
      const immersive = element("input", "immersive");
      immersive.type = "checkbox";
      immersive.addEventListener("change", () => this.actions.immersive(immersive.checked));
      reading.append(immersive, element("span", "immersive-label"));
      const debug = document.createElement("label");
      debug.className = "setting-debug";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "debug";
      check.addEventListener("change", () => this.actions.debug(check.checked));
      debug.append(check, element("span", "debug-label"));
      secondary.append(
        button(this.t("returnAudio"), this.actions.returnTo, "return"),
        button("", this.actions.mark, "mark"),
        button("", this.actions.download, "download"),
        button(this.t("retry"), this.actions.retry, "retry"),
        reading,
        button(this.t("enterFullscreen"), this.actions.fullscreen, "fullscreen"),
        debug
      );
      this.expanded.append(this.makeSleepControls());
      this.closeButton = button("", () => this.close(), "plain");
      this.read(".sheet-head").append(this.closeButton);
      this.read(".scope", this.toc).append(button(this.t("loadOlder"), this.actions.scan, "scan"));
      this.dialog.addEventListener("click", (event) => {
        if (event.target === this.dialog) this.close();
      });
      this.dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        this.close();
      });
      this.selectPlayButton = button("", this.actions.selectPlay);
      this.selectionBar.append(button("", this.actions.selectSave, "primary save-selection"), this.selectPlayButton);
      this.selectionBar.addEventListener("pointerdown", (event) => event.preventDefault());
      window.addEventListener("popstate", () => this.onBack());
      this.measure.observe(this.bar);
      window.addEventListener("resize", () => this.layout(), { passive: true });
      window.visualViewport?.addEventListener("resize", () => this.layout(), { passive: true });
      window.visualViewport?.addEventListener("scroll", () => this.layout(), { passive: true });
      document.addEventListener("focusin", () => this.layout());
      document.addEventListener("focusout", () => requestAnimationFrame(() => this.layout()));
      const outside = (event) => {
        if (!this.owns(event)) this.closeFloating();
      };
      document.addEventListener("pointerdown", outside, { capture: true, passive: true });
      document.addEventListener("touchstart", outside, { capture: true, passive: true });
      document.addEventListener("wheel", outside, { capture: true, passive: true });
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !this.panel && (this.quickOpen || this.detailsOpen)) {
          event.preventDefault();
          this.closeFloating();
          this.ball.focus({ preventScroll: true });
        }
      });
      this.localize();
      document.body.append(this.host);
    }
    changePlayer(mode) {
      this.closeFloating();
      if (mode === "ball") {
        this.expanded.hidden = true;
        this.navigationOpen = false;
        this.read(".title").setAttribute("aria-expanded", "false");
      }
      this.playerFocus = mode;
      this.actions.playerMode(mode);
    }
    closeFloating() {
      if (!this.quickOpen && !this.detailsOpen) return;
      this.quickOpen = this.detailsOpen = false;
      this.layout();
      requestAnimationFrame(() => this.actions.viewportReleased());
    }
    get floating() {
      return Boolean(this.touch && this.view?.settings.immersive || this.view?.settings.playerMode === "ball");
    }
    positionBall(position) {
      if (!position) return;
      const { top, travel } = this.ballBounds;
      this.ball.dataset.side = position.side;
      this.ball.style.setProperty("--ball-top", `${top + position.fraction * travel}px`);
    }
    installBallDrag() {
      this.ball.addEventListener("pointerdown", (event) => {
        if (!event.isPrimary || event.button !== 0) return;
        this.suppressBallClick = false;
        this.ballDrag = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          offset: event.clientY - this.ball.getBoundingClientRect().top
        };
        this.ball.setPointerCapture(event.pointerId);
      });
      this.ball.addEventListener("pointermove", (event) => {
        const drag = this.ballDrag;
        if (!drag || drag.id !== event.pointerId || !drag.position && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 7) return;
        this.closeFloating();
        const { x, width, top, travel } = this.ballBounds;
        drag.position = {
          side: event.clientX < x + width / 2 ? "left" : "right",
          fraction: travel ? Math.min(1, Math.max(0, (event.clientY - drag.offset - top) / travel)) : 0
        };
        this.positionBall(drag.position);
      });
      this.ball.addEventListener("pointerup", (event) => {
        const drag = this.ballDrag;
        if (!drag || drag.id !== event.pointerId) return;
        this.ballDrag = void 0;
        if (drag.position) {
          this.suppressBallClick = true;
          this.actions.moveBall(drag.position);
        }
      });
      this.ball.addEventListener("lostpointercapture", () => {
        if (!this.ballDrag) return;
        this.ballDrag = void 0;
        this.positionBall(this.view?.settings.ball);
      });
    }
    makeNavigation() {
      const nav = element("div", "reading-navigation");
      nav.id = "reader-navigation";
      nav.hidden = true;
      const controls = element("div", "navigation-actions");
      const targets = ["start", "previous", "next", "end"];
      for (const target of targets) controls.append(button("", () => {
        this.closeFloating();
        this.actions.navigate(target);
      }, `jump-${target}`));
      const progress = element("div", "navigation-progress");
      progress.hidden = true;
      progress.append(
        statusElement("navigation-status"),
        button("", () => this.actions.stopNavigation(), "stop-navigation")
      );
      nav.append(controls, progress);
      return nav;
    }
    renderNavigation(target) {
      const open = this.navigationOpen || !this.expanded.hidden || target !== void 0;
      this.read(".reading-navigation").hidden = !open;
      this.read(".navigation-toggle").setAttribute("aria-expanded", String(open));
      this.read(".navigation-progress").hidden = !target;
      if (target) {
        const message = target === "start" ? "findingStart" : target === "end" ? "findingEnd" : "findingQuestion";
        text(this.read(".navigation-status"), this.t(message));
      }
    }
    makeSleepControls() {
      const details = element("details", "sleep-timer");
      const summary = element("summary");
      summary.append(element("span", "timer-label"), element("small", "timer-summary"));
      details.append(summary);
      const form = element("form", "timer-form");
      form.noValidate = true;
      const minutes = element("input", "timer-minutes");
      minutes.type = "number";
      minutes.inputMode = "numeric";
      minutes.min = "1";
      minutes.max = String(MAX_SLEEP_MINUTES);
      minutes.step = "1";
      const duration = element("label", "timer-duration");
      duration.append(element("span", "timer-minutes-label"), minutes);
      const mode = element("select", "timer-mode");
      selectOption(mode, "", "immediate");
      selectOption(mode, "", "finish");
      const behavior = element("label", "timer-behavior");
      behavior.append(element("span", "timer-mode-label"), mode);
      const start = element("button", "timer-start primary");
      start.type = "submit";
      const cancel = button("", () => this.actions.cancelSleep(), "timer-cancel");
      const error = element("span", "timer-error");
      error.setAttribute("role", "alert");
      form.append(duration, behavior, start, cancel, error);
      minutes.addEventListener("input", () => text(error, ""));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const value = minutes.valueAsNumber;
        if (!validSleepMinutes(value)) {
          text(error, this.t("timerInvalid"));
          minutes.focus();
          return;
        }
        text(error, "");
        this.actions.startSleep(value, mode.value === "finish" ? "finish" : "immediate");
      });
      details.append(form);
      return details;
    }
    sleepStatus(sleep) {
      if (sleep.kind === "countdown") return this.t("timerRemaining", { time: timeLabel(sleep.seconds) });
      if (sleep.kind === "finishing") return this.t("timerFinishing");
      if (sleep.kind === "stopped") return this.t("timerStopped");
      return "";
    }
    localize() {
      this.host.lang = this.locale;
      const labels = {
        ".toc-button": "toc",
        ".previous": "previous",
        ".next": "next",
        ".quick-previous": "questionPrevious",
        ".quick-next": "questionNext",
        ".quick-toc": "toc",
        ".quick-ask": "ask",
        ".quick-inbox": "inbox",
        ".quick-more": "moreSettings",
        ".navigation-toggle": "navigation",
        ".jump-start": "threadStart",
        ".jump-end": "threadEnd",
        ".jump-previous": "questionPrevious",
        ".jump-next": "questionNext",
        ".stop-navigation": "stopNavigation",
        ".back10": "backTen",
        ".ahead10": "forwardTen",
        ".mark": "mark",
        ".download": "download",
        ".debug-label": "debug",
        ".save-selection": "saveSelection",
        ".language-label": "language",
        ".font-label": "fontScale",
        ".immersive-label": "immersive",
        ".timer-label": "sleepTimer",
        ".timer-minutes-label": "timerMinutes",
        ".timer-mode-label": "timerMode",
        '.timer-mode [value="immediate"]': "timerImmediate",
        '.timer-mode [value="finish"]': "timerFinish",
        ".timer-start": "timerStart",
        ".timer-cancel": "timerCancel",
        '.follow [value="answer"]': "followAnswer",
        '.follow [value="paragraph"]': "followParagraph",
        '.follow [value="off"]': "followOff",
        '.language [value="auto"]': "autoLanguage"
      };
      for (const [selector, key] of Object.entries(labels)) text(this.read(selector), this.t(key));
      choiceLabel(this.read(".seek"), this.t("seek"));
      choiceLabel(this.read(".rate"), this.t("rate"));
      choiceLabel(this.read(".follow"), this.t("follow"));
      choiceLabel(this.read(".language"), this.t("language"));
      choiceLabel(this.read(".font-scale"), this.t("fontScale"));
      const minimize = this.read(".minimize");
      minimize.title = this.t("collapsePlayer");
      choiceLabel(minimize, minimize.title);
      choiceLabel(this.ball, this.t("openPlayer"));
      text(this.read(".timer-error"), "");
      text(this.closeButton, this.t("close"));
      text(this.selectPlayButton, this.t("playNear"));
      if (this.panel) text(this.sheetTitle, this.t(this.panel === "toc" ? "tocTitle" : "inboxTitle"));
    }
    read(selector, from = this.root) {
      return from.querySelector(selector);
    }
    get hasPanel() {
      return Boolean(this.panel) || this.quickOpen || this.detailsOpen;
    }
    get isComposing() {
      return Boolean(this.chrome.composer?.contains(document.activeElement));
    }
    owns(event) {
      return event.composedPath().includes(this.host);
    }
    readingObstruction() {
      if (this.bar.hidden || this.floating) return 0;
      const bottom = this.bar.getBoundingClientRect().bottom;
      if (!this.view?.navigating) return bottom;
      return bottom - Math.max(0, this.read(".navigation-progress").getBoundingClientRect().bottom - this.read(".navigation-actions").getBoundingClientRect().bottom);
    }
    layout(chrome = this.chrome) {
      for (const part of ["composer", "header"]) {
        const prior = this.chrome[part];
        const next = chrome[part];
        if (prior === next) continue;
        if (prior) this.measure.unobserve(prior);
        if (next) this.measure.observe(next);
      }
      this.chrome = chrome;
      const viewport = window.visualViewport;
      const height = viewport?.height ?? innerHeight;
      const width = viewport?.width ?? innerWidth;
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const viewportBottom = y + height;
      const header = chrome.header?.getBoundingClientRect();
      const composer = chrome.composer?.getBoundingClientRect();
      const top = Math.max(y + 6, (header?.height ? header.bottom : y + (chrome.immersive ? 0 : 52)) + 6);
      const bottom = Math.min(viewportBottom, composer && composer.bottom > y ? composer.top : viewportBottom) - 8;
      const floating = this.floating;
      const visible = Boolean(this.view?.id) && bottom - top >= BALL_SIZE + 4 && (floating || width >= 760 || !this.isComposing);
      const focusBall = visible && floating && !this.detailsOpen && this.bar.contains(this.root.activeElement);
      this.bar.classList.toggle("floating-details", floating);
      this.bar.hidden = !visible || floating && !this.detailsOpen;
      this.ball.hidden = !visible || !floating;
      this.quick.hidden = !visible || !floating || !this.quickOpen;
      this.ball.setAttribute("aria-expanded", String(this.quickOpen || this.detailsOpen));
      this.ballBounds = { x, width, top, travel: Math.max(0, bottom - top - BALL_SIZE) };
      this.positionBall(this.ballDrag?.position ?? this.view?.settings.ball);
      this.host.style.setProperty("--vw", `${width}px`);
      this.host.style.setProperty("--vh", `${height}px`);
      this.host.style.setProperty("--vx", `${x}px`);
      this.host.style.setProperty("--vy", `${y}px`);
      this.host.style.setProperty("--vb", `${Math.max(0, innerHeight - viewportBottom)}px`);
      this.host.style.setProperty("--player-top", `${top}px`);
      this.host.style.setProperty("--player-bottom", `${bottom}px`);
      const ballTop = top + ((this.ballDrag?.position ?? this.view?.settings.ball)?.fraction ?? 0.5) * this.ballBounds.travel;
      const above = Math.max(0, ballTop - top - 6);
      const below = Math.max(0, bottom - ballTop - BALL_SIZE - 6);
      const up = above >= Math.min(180, below);
      const side = (this.ballDrag?.position ?? this.view?.settings.ball)?.side ?? "right";
      this.host.dataset.dockSide = side;
      this.host.dataset.dockDirection = up ? "up" : "down";
      this.quick.dataset.direction = up ? "up" : "down";
      this.host.style.setProperty("--dock-left", `${side === "left" ? x + 6 : x + width - 6}px`);
      this.host.style.setProperty("--dock-top", `${up ? ballTop - 6 : ballTop + BALL_SIZE + 6}px`);
      this.host.style.setProperty("--dock-height", `${up ? above : below}px`);
      this.host.style.setProperty("--hint-bottom", `${Math.min(innerHeight - y - 55, Math.max(8, innerHeight - bottom))}px`);
      if (focusBall) this.ball.focus({ preventScroll: true });
      const pageMode = document.documentElement.dataset.theme ?? document.body?.dataset.theme;
      const classes = document.documentElement.classList;
      this.host.toggleAttribute("data-dark", pageMode === "dark" || classes.contains("dark") || pageMode !== "light" && !classes.contains("light") && matchMedia("(prefers-color-scheme: dark)").matches);
    }
    render(view) {
      const previous = this.view;
      this.view = view;
      if (this.locale !== view.locale) {
        this.locale = view.locale;
        this.t = translator(view.locale);
        this.localize();
        this.rowKey = this.drawerKey = "";
        this.toast.hidden = true;
        text(this.bodyStatus, "");
      }
      if (previous?.id !== view.id) {
        this.quickOpen = this.detailsOpen = false;
        this.selected.clear();
        this.rowKey = this.drawerKey = "";
        if (this.panel) this.dismiss();
      }
      const state = view.state;
      const live = view.locating || ["playing", "loading", "buffering"].includes(state.phase);
      const action = live ? this.t("pause") : view.canRetry || state.phase === "blocked" ? this.t("resume") : this.t("play");
      text(this.read(".title strong"), view.title);
      const sleepStatus = this.sleepStatus(view.sleep);
      const status = view.sleep.kind === "stopped" && !state.fault ? sleepStatus : view.status || sleepStatus;
      const elapsed = state.ticket ? timeLabel(state.position) : "";
      const modeStatus = view.settings.continuous ? elapsed ? `${this.t("continuous")} · ${elapsed}` : this.t("continuousReady") : elapsed || this.t("expand");
      text(this.read(".title small"), status || modeStatus);
      this.ball.dataset.state = state.phase === "blocked" || state.fault ? "alert" : live ? "active" : "idle";
      const ballLabel = (view.restoreFullscreen ? this.t("restoreFullscreen") + " · " : "") + this.t("openPlayer");
      choiceLabel(this.ball, ballLabel);
      this.ball.title = status || ballLabel;
      text(this.read(".timer-summary"), sleepStatus);
      this.read(".timer-cancel").disabled = view.sleep.kind === "off";
      if (previous?.settings.sleepMinutes !== view.settings.sleepMinutes) {
        this.read(".timer-minutes").value = String(view.settings.sleepMinutes);
      }
      if (previous?.settings.sleepMode !== view.settings.sleepMode) {
        this.read(".timer-mode").value = view.settings.sleepMode;
      }
      if (previous?.settings.fontScale !== view.settings.fontScale) {
        this.host.style.setProperty("--font-scale", String(view.settings.fontScale / 100));
        this.read(".font-scale").value = String(view.settings.fontScale);
      }
      const mini = this.read(".main-play");
      text(mini, live ? "Ⅱ" : "▶");
      choiceLabel(mini, action);
      mini.disabled = !view.canStart;
      const center = this.read(".center-play");
      text(center, action);
      center.disabled = !view.canStart;
      text(this.read(".quick-play"), (live ? "Ⅱ " : "▶ ") + action);
      this.read(".quick-play").disabled = !view.canStart;
      this.read(".quick-return").disabled = !view.canReturn;
      text(this.read(".quick-return"), view.suspended ? this.t("resumeFollow") : this.t("returnAudio"));
      this.read(".previous").disabled = !view.playing;
      this.read(".next").disabled = !view.playing;
      this.read(".return").disabled = !view.canReturn;
      text(this.read(".return"), view.suspended ? this.t("resumeFollow") : this.t("returnAudio"));
      this.read(".mark").disabled = !state.ticket || state.position < 0.05;
      this.read(".download").disabled = !state.download;
      this.read(".retry").hidden = !view.canRetry;
      text(this.read(".retry"), state.phase === "blocked" ? this.t("tapResume") : state.phase === "ended" ? this.t("findNext") : this.t("retryPosition"));
      text(this.read(".status", this.expanded), view.status.length > 18 ? view.status : "");
      const range = this.read(".seek");
      if (!this.dragging) {
        range.max = String(state.seekEnd);
        range.value = String(Math.min(state.seekEnd, state.position));
        text(this.read(".position"), timeLabel(state.position));
      }
      range.disabled = !state.seekEnd;
      this.read(".back10").disabled = !state.seekEnd;
      this.read(".ahead10").disabled = !state.seekEnd;
      text(this.read(".duration"), state.duration ? timeLabel(state.duration) : "—");
      this.read(".progress-mini > span").style.width = state.duration ? `${Math.min(100, state.position / state.duration * 100)}%` : "0";
      text(this.read(".inbox-button"), view.items.length ? this.t("inboxCount", { count: view.items.length }) : this.t("inbox"));
      this.read(".rate").value = String(view.settings.rate);
      this.read(".follow").value = view.settings.follow;
      this.read(".language").value = view.settings.language;
      this.read(".immersive").checked = view.settings.immersive;
      const fullscreenLabel = this.t(document.fullscreenElement ? "exitFullscreen" : view.restoreFullscreen ? "restoreFullscreen" : "enterFullscreen");
      text(this.read(".fullscreen"), fullscreenLabel);
      text(this.read(".quick-fullscreen"), fullscreenLabel);
      this.read(".debug").checked = view.settings.debug;
      const mode = this.read(".mode");
      mode.setAttribute("aria-pressed", String(view.settings.continuous));
      text(mode, view.settings.continuous ? this.t("continuous") : this.t("single"));
      this.renderNavigation(view.navigating);
      if (previous?.id !== view.id || previous?.settings.playerMode !== view.settings.playerMode || previous?.settings.ball !== view.settings.ball) this.layout();
      if (this.playerFocus) {
        const target = this.playerFocus === "ball" ? this.ball : this.read(".title");
        if (!target.closest("[hidden]")) target.focus({ preventScroll: true });
        this.playerFocus = void 0;
      }
      if (this.panel === "toc") this.renderToc(view);
      if (this.panel === "inbox") this.renderInbox(view);
    }
    selection(show, play) {
      this.selectionBar.hidden = !show || Boolean(this.panel);
      this.selectPlayButton.hidden = !play;
    }
    message(value) {
      clearTimeout(this.toastTimer);
      if (this.panel) text(this.bodyStatus, value);
      else {
        text(this.toast, value);
        this.toast.hidden = false;
      }
      this.toastTimer = window.setTimeout(() => {
        this.toast.hidden = true;
        text(this.bodyStatus, "");
      }, 4500);
    }
    open(panel, fromHistory = false) {
      if (!this.view?.id) return;
      this.closeFloating();
      if (!this.panel) {
        this.activeControl = this.root.activeElement instanceof HTMLElement ? this.root.activeElement : void 0;
        if (!fromHistory) {
          try {
            history.pushState({ ...history.state ?? {}, [HISTORY_PANEL]: { owner: this.panelId, panel, id: this.view.id } }, "", location.href);
          } catch {
          }
        }
      }
      this.panel = panel;
      this.toc.hidden = panel !== "toc";
      this.inbox.hidden = panel !== "inbox";
      text(this.sheetTitle, panel === "toc" ? this.t("tocTitle") : this.t("inboxTitle"));
      text(this.bodyStatus, "");
      this.selectionBar.hidden = true;
      if (!this.dialog.open) this.dialog.showModal();
      this.render(this.view);
      if (panel === "toc") {
        requestAnimationFrame(() => {
          this.toc.querySelector("[data-playing], [data-browsing]")?.scrollIntoView({ block: "center", behavior: "instant" });
        });
      }
    }
    close(after) {
      if (!this.panel) {
        after?.();
        return;
      }
      const owner = history.state?.[HISTORY_PANEL]?.owner;
      this.dismiss();
      if (owner !== this.panelId) {
        after?.();
        return;
      }
      this.afterClose = after;
      clearTimeout(this.closeTimer);
      this.closeTimer = window.setTimeout(() => this.finishClose(), 260);
      history.back();
    }
    dismiss() {
      this.panel = void 0;
      this.dialog.close();
      this.clearArmed = false;
      this.activeControl?.focus({ preventScroll: true });
      this.activeControl = void 0;
    }
    finishClose() {
      clearTimeout(this.closeTimer);
      const callback = this.afterClose;
      this.afterClose = void 0;
      callback?.();
    }
    onBack() {
      const marker = history.state?.[HISTORY_PANEL];
      if (marker?.owner === this.panelId && marker.id === this.view?.id && (marker.panel === "toc" || marker.panel === "inbox")) {
        if (!this.panel) this.open(marker.panel, true);
      } else {
        if (this.panel) this.dismiss();
        this.finishClose();
      }
    }
    renderToc(view) {
      const list = this.read(".sheet-scroll", this.toc);
      const summary = view.complete ? this.t("branchCount", { count: view.rows.length }) : this.t("partialCount", { count: view.rows.length });
      text(this.read(".scope span", this.toc), summary);
      const scan = this.read(".scan", this.toc);
      scan.hidden = view.complete && !view.scanning;
      text(scan, view.scanning ? this.t("stopLoading") : this.t("loadOlder"));
      if (view.rows !== this.rowSource) {
        this.rowSource = view.rows;
        this.signature = JSON.stringify(view.rows.map((row) => [row.id, row.title, row.answer?.state, row.group]));
      }
      const key = this.signature;
      if (key !== this.rowKey) {
        this.rowKey = key;
        this.drawerKey = "";
        const content = document.createDocumentFragment();
        if (!view.rows.length) {
          const empty = document.createElement("p");
          empty.className = "empty";
          empty.textContent = this.t("noTurns");
          content.append(empty);
        }
        let previousGroup;
        for (const row of view.rows) {
          if (previousGroup !== void 0 && previousGroup !== row.group) {
            const gap = document.createElement("p");
            gap.className = "row-gap";
            gap.textContent = this.t("directoryGap");
            content.append(gap);
          }
          previousGroup = row.group;
          const article = document.createElement("div");
          article.className = "row";
          article.dataset.id = row.id;
          const title = button("", () => this.close(() => this.actions.jump(row)), "jump");
          const number = document.createElement("span");
          number.className = "ordinal";
          number.textContent = String(row.number);
          const summary2 = document.createElement("span");
          summary2.className = "row-title";
          const indicator = document.createElement("small");
          indicator.className = "row-state";
          summary2.append(row.title || this.t(row.userId ? "attachmentPrompt" : "answer"), indicator);
          title.append(number, summary2);
          const play = button(this.t("readAloud"), () => this.close(() => this.actions.play(row)), "row-play");
          choiceLabel(play, this.t("readTurn", { number: row.number }));
          play.disabled = row.answer?.state !== "ready";
          article.append(title, play);
          content.append(article);
        }
        list.replaceChildren(content);
      }
      if (this.drawerKey !== key + view.playing + view.browsing) {
        this.drawerKey = key + view.playing + view.browsing;
        const browsing = view.rows.find((row) => row.id === view.browsing || row.userId === view.browsing)?.id;
        const rowsById = new Map(view.rows.map((row) => [row.id, row]));
        for (const article of list.querySelectorAll(".row")) {
          const id = article.dataset.id;
          const playing = id === view.playing;
          const reading = id === browsing;
          article.toggleAttribute("data-playing", playing);
          article.toggleAttribute("data-browsing", reading);
          const status = rowsById.get(id)?.answer?.state;
          text(this.read(".row-state", article), [
            playing ? this.t("playPosition") : "",
            reading ? this.t("browsing") : "",
            status === "generating" ? this.t("generatingBadge") : ""
          ].filter(Boolean).join(" · "));
          if (reading) this.read(".jump", article).setAttribute("aria-current", "location");
          else this.read(".jump", article).removeAttribute("aria-current");
        }
      }
    }
    renderInbox(view) {
      const list = this.read(".sheet-scroll", this.inbox);
      const key = JSON.stringify(view.items.map((item) => [item.id, item.note])) + view.storageAvailable;
      if (this.rowKey === key) return;
      this.rowKey = key;
      const fragment = document.createDocumentFragment();
      const ids = new Set(view.items.map((item) => item.id));
      for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
      if (!view.storageAvailable || !view.items.length) {
        const empty = document.createElement("p");
        empty.className = "empty";
        empty.textContent = view.storageAvailable ? this.t("inboxEmpty") : this.t("storageUnavailable");
        fragment.append(empty);
      }
      for (const item of view.items) {
        const card = document.createElement("article");
        card.className = "inbox-card";
        const label = document.createElement("label");
        label.className = "check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = this.selected.has(item.id);
        choiceLabel(box, this.t("selectItem", { title: item.title }));
        box.addEventListener("change", () => {
          if (box.checked) this.selected.add(item.id);
          else this.selected.delete(item.id);
          this.batch(view.items);
        });
        label.append(box);
        const content = document.createElement("div");
        content.className = "inbox-content";
        const title = document.createElement("p");
        title.textContent = item.title;
        const metadata = document.createElement("p");
        metadata.className = "meta";
        metadata.textContent = `${new Date(item.created).toLocaleString(this.locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}` + (item.seconds === void 0 ? "" : " · " + this.t("audioTime", { time: timeLabel(item.seconds) }));
        content.append(title, metadata);
        if (item.quote || item.approximation) {
          const quote = document.createElement("blockquote");
          quote.textContent = item.quote?.exact ?? this.t("approxParagraph", { text: item.approximation ?? "" });
          content.append(quote);
        }
        const note = document.createElement("textarea");
        note.value = item.note;
        note.rows = 1;
        note.maxLength = 1e3;
        note.placeholder = this.t("notePlaceholder");
        choiceLabel(note, this.t("noteLabel", { title: item.title }));
        note.addEventListener("input", () => {
          item.note = note.value;
          this.rowKey = JSON.stringify(view.items.map((entry) => [entry.id, entry.note])) + view.storageAvailable;
          this.actions.note(item, note.value);
        });
        const links = document.createElement("div");
        links.className = "inline-actions";
        links.append(button(this.t("jumpSource"), () => this.close(() => this.actions.openItem(item, false))));
        if (item.seconds !== void 0) links.append(button(this.t("playMark"), () => this.close(() => this.actions.openItem(item, true))));
        links.append(button(this.t("delete"), () => this.actions.remove([item.id]), "plain danger"));
        content.append(note, links);
        card.append(label, content);
        fragment.append(card);
      }
      list.replaceChildren(fragment);
      this.batch(view.items);
    }
    batch(items) {
      const controls = this.read(".batch", this.inbox);
      const chosen = () => items.filter((item) => this.selected.has(item.id));
      const all = items.length > 0 && this.selected.size === items.length;
      const empty = !chosen().length;
      const select = button(all ? this.t("deselectAll") : this.t("selectAll"), () => {
        this.selected = new Set(all ? [] : items.map((item) => item.id));
        this.rowKey = "";
        if (this.view) this.renderInbox(this.view);
      });
      const copy = button(this.t("copyQuestions"), () => this.actions.copy(chosen()));
      const fill = button(this.t("fillDraft"), () => this.close(() => this.actions.fill(chosen())), "primary");
      const remove = button(this.t("deleteSelected"), () => this.actions.remove(chosen().map((item) => item.id)), "danger");
      const clear = button(this.clearArmed ? this.t("confirmClear") : this.t("clearAll"), () => {
        if (this.clearArmed) {
          this.clearArmed = false;
          this.actions.remove(items.map((item) => item.id));
        } else {
          this.clearArmed = true;
          this.batch(items);
        }
      }, "plain danger");
      select.disabled = clear.disabled = !items.length;
      copy.disabled = fill.disabled = remove.disabled = empty;
      controls.replaceChildren(select, copy, fill, remove, clear);
      if (this.clearArmed) controls.append(button(this.t("cancel"), () => {
        this.clearArmed = false;
        this.batch(items);
      }, "plain"));
    }
    showCopyText(value) {
      if (!this.panel) return;
      const box = document.createElement("textarea");
      box.className = "manual";
      box.value = value;
      box.readOnly = true;
      box.rows = 4;
      choiceLabel(box, this.t("manualCopyLabel"));
      this.bodyStatus.before(box);
      box.focus();
      box.select();
      this.dialog.addEventListener("close", () => box.remove(), { once: true });
      this.message(this.t("manualCopy"));
    }
  };

  // src/main.ts
  var FAULT = {
    startup: "faultStartup",
    interrupted: "faultInterrupted",
    network: "faultNetwork",
    decoder: "faultDecoder",
    source: "faultSource",
    truncated: "faultTruncated",
    position: "faultPosition"
  };
  var NOTICE = {
    locating: "noticeLocating",
    missing: "noticeMissing",
    "next-locate": "noticeNextLocate",
    "next-scan": "noticeNextScan",
    "next-gap": "noticeNextGap",
    generating: "noticeGenerating",
    complete: "noticeComplete",
    changed: "noticeChanged"
  };
  var MobileReader = class {
    adapter = new ChatGPTAdapter(() => this.ui?.readingObstruction() ?? 0);
    index = new ConversationIndex();
    storage = new StorageAdapter();
    inbox = new ReadingInbox(this.storage);
    mapper = new TextAudioMapper();
    settings = this.storage.settings();
    locale = resolveLocale(this.settings.language, navigator.languages);
    t = translator(this.locale);
    follow = new FollowReading(this.adapter, this.mapper, () => this.settings.follow);
    capture = new NativeAudioCapture({
      ticket: (messageId2) => this.queue.ticketFor(messageId2),
      isCurrent: (ticket) => this.queue.isCurrent(ticket),
      attach: (media) => this.engine.attach(media),
      rejected: (ticket, audio, error) => this.engine.rejected(ticket, audio, error),
      history: (id, update) => this.nativeHistory(id, update),
      historyToken: (id) => id === this.adapter.id && id === conversationId() ? `${this.adapter.visit}:${this.index.revision}` : void 0
    });
    sleep = new SleepTimer();
    sleepTick;
    engine = new AudioEngine(this.capture, (value) => this.queue.onMedia(value));
    queue = new PlaybackQueue(this.adapter, this.index, this.engine, {
      sync: () => this.refresh(),
      continuous: () => this.settings.continuous,
      permitsNewPlayback: () => {
        this.observeSleep(this.engine.snapshot);
        return this.sleep.allowsAutomatic;
      },
      follows: () => this.follow.enabled && this.canFollowOnPage,
      canLocate: () => !document.hidden && !this.follow.suspended && this.canFollowOnPage && !this.movement && (window.getSelection()?.isCollapsed ?? true),
      changed: (value) => this.changed(value),
      debug: (event) => {
        if (this.settings.debug) console.debug("[ChatGPT Mobile Reader] " + event);
      }
    });
    ui;
    readingChrome;
    touch = navigator.maxTouchPoints > 0 || matchMedia("(any-pointer: coarse)").matches;
    controlsRevealed = false;
    snapshot = this.engine.snapshot;
    pendingHistory = /* @__PURE__ */ new Map();
    items = [];
    reading;
    syncing = false;
    frame;
    selectionTimer;
    selection;
    movement;
    scanning = false;
    navigating;
    lastPositionSaved = 0;
    saveKey;
    mediaControls = false;
    mediaPhase;
    fullscreenRequest = 0;
    ownsFullscreen = false;
    fullscreenWanted = false;
    fullscreenRestore = false;
    constructor() {
      this.capture.install();
      if (document.body) this.mount();
      else document.addEventListener("DOMContentLoaded", () => this.mount(), { once: true });
    }
    mount() {
      this.readingChrome = new ReadingChrome();
      this.ui = new MobileUI({
        toggle: () => this.toggle(),
        move: (delta) => this.moveTrack(delta),
        seek: (seconds) => this.queue.seek(seconds),
        rate: (rate) => {
          this.updateSettings({ rate });
          this.queue.rate(rate);
        },
        continuous: () => {
          this.updateSettings({ continuous: !this.settings.continuous });
          this.queue.onModeChange();
        },
        follow: (follow) => {
          this.updateSettings({ follow });
          if (follow !== "off" && this.queue.trackId) void this.returnTo();
          else if (follow === "off") this.follow.reset();
        },
        debug: (debug) => this.updateSettings({ debug }),
        language: (language) => this.updateSettings({ language }),
        fontScale: (fontScale) => this.updateSettings({ fontScale }),
        immersive: (immersive) => {
          this.ui?.closeFloating();
          this.updateSettings({ immersive });
          this.showPageControls(!immersive);
          void this.setFullscreen(immersive);
        },
        fullscreen: () => {
          if (document.fullscreenElement) {
            void this.setFullscreen(false, true);
          } else {
            this.updateSettings({ immersive: true });
            this.showPageControls(false);
            void this.setFullscreen(true);
          }
        },
        ballOpen: () => {
          if (this.fullscreenWanted && this.fullscreenRestore && !document.fullscreenElement) void this.setFullscreen(true);
        },
        ask: () => {
          if (this.controlsRevealed) this.adapter.blurComposer();
          this.showPageControls(!this.controlsRevealed);
          if (this.controlsRevealed) this.adapter.focusComposer();
        },
        viewportReleased: () => this.refresh(),
        playerMode: (playerMode) => {
          this.updateSettings({ playerMode });
        },
        moveBall: (ball) => this.updateSettings({ ball }),
        startSleep: (minutes, mode) => this.startSleep(minutes, mode),
        cancelSleep: () => this.cancelSleep(),
        returnTo: () => void this.returnTo(),
        retry: () => {
          this.stopMovement();
          this.beforeManualPlayback();
          this.queue.retry();
        },
        download: () => {
          const row = this.queue.trackId && this.index.get(this.queue.trackId);
          if (!this.queue.download(row ? this.t("downloadName", { number: row.number }) : this.t("readAloudName"))) this.ui?.message(this.t("noDownload"));
        },
        mark: () => this.mark(),
        selectSave: () => this.saveSelection(),
        selectPlay: () => this.playSelection(),
        jump: (row) => void this.jump(row.userId ?? row.id),
        play: (row) => {
          if (row.answer) this.openTrack(row.answer.id);
        },
        scan: () => void this.scan(),
        navigate: (target) => void this.navigate(target),
        stopNavigation: () => {
          this.stopMovement();
          this.render();
        },
        openItem: (item, play) => this.openItem(item, play),
        note: (item, note) => this.note(item, note),
        remove: (ids) => this.remove(ids),
        copy: (items) => void this.copy(items),
        fill: (items) => {
          this.showPageControls(true);
          if (this.adapter.fillDraft(combineQuestions(items, this.t))) this.ui?.message(this.t("draftFilled"));
          else this.ui?.message(this.t("draftMissing"));
        }
      }, this.locale, this.touch);
      this.adapter.watch(() => this.routeChanged(), () => this.refresh());
      this.reloadItems();
      this.queue.rate(this.settings.rate);
      this.refresh();
      this.installInteractionListeners();
    }
    installInteractionListeners() {
      document.addEventListener("click", (event) => {
        if (!event.isTrusted || !this.adapter.id || this.ui?.owns(event)) return;
        if (event.target instanceof Element && event.target.closest('button,[role="menuitem"]')) this.refresh();
        const action = this.adapter.clickedAction(event);
        if (action) {
          this.refresh();
          this.stopMovement();
          if (!action.stop) this.beforeManualPlayback();
          this.queue.nativeClick(action.id, action.stop);
        }
      }, true);
      document.addEventListener("selectionchange", () => this.syncSelection());
      const suspend = (event) => {
        if (this.ui?.owns(event) || this.ui?.hasPanel) return;
        this.follow.suspend();
        this.stopMovement();
        this.adapter.navigation.clearFocus();
        this.queue.cancelLocate();
        this.render();
      };
      document.addEventListener("wheel", suspend, { capture: true, passive: true });
      let start;
      document.addEventListener("touchstart", (event) => {
        const touch = event.touches.length === 1 ? event.touches[0] : void 0;
        start = touch && !this.ui?.owns(event) ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, suspended: false } : void 0;
      }, { passive: true });
      document.addEventListener("touchmove", (event) => {
        const touch = event.touches[0];
        if (!start || event.touches.length !== 1 || touch.identifier !== start.id) return;
        const x = touch.clientX - start.x;
        const y = touch.clientY - start.y;
        if (!start.suspended && Math.hypot(x, y) > 12) {
          start.suspended = true;
          suspend(event);
        }
      }, { passive: true });
      const endTouch = () => {
        start = void 0;
      };
      document.addEventListener("touchend", endTouch, { passive: true });
      document.addEventListener("touchcancel", endTouch, { passive: true });
      document.addEventListener("keydown", (event) => {
        if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(event.key) && !(event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]'))) suspend(event);
      });
      document.addEventListener("scroll", () => this.render(), { capture: true, passive: true });
      document.addEventListener("visibilitychange", () => {
        this.observeSleep(this.engine.snapshot);
        this.render();
        if (document.hidden) {
          if (this.fullscreenWanted && (this.ownsFullscreen || document.fullscreenElement === document.documentElement)) this.fullscreenRestore = true;
          this.ui?.closeFloating();
          this.savePosition(this.snapshot, true);
          this.queue.cancelLocate();
        } else this.refresh();
      });
      document.addEventListener("fullscreenchange", () => {
        if (!document.fullscreenElement) {
          if (this.ownsFullscreen && this.fullscreenWanted) this.fullscreenRestore = true;
          this.ownsFullscreen = false;
        }
        this.refresh();
      });
      window.addEventListener("pagehide", () => {
        this.capture.resetHistory();
        this.pendingHistory.clear();
        this.cancelSleep();
        this.savePosition(this.snapshot, true);
        this.queue.reset();
        this.stopMovement();
      });
      window.addEventListener("languagechange", () => this.updateLocale());
      window.addEventListener("storage", (event) => {
        if (this.adapter.id && this.storage.matchesStorageChange(this.adapter.id, event.key)) this.reloadItems();
      });
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.ui?.layout());
    }
    nativeHistory(id, update) {
      if (id !== this.adapter.id) return;
      this.adapter.confirmIds((update.kind === "branch" ? update.branch : update.page.messages).map((message) => message.id));
      const buffered = this.pendingHistory.get(id) ?? [];
      buffered.push(update);
      this.pendingHistory.delete(id);
      this.pendingHistory.set(id, buffered.slice(-64));
      while (this.pendingHistory.size > 2) this.pendingHistory.delete(this.pendingHistory.keys().next().value);
      if (id === this.adapter.id) this.refresh();
    }
    routeChanged() {
      if (!this.adapter.id) void this.setFullscreen(false);
      this.capture.resetHistory();
      this.pendingHistory.clear();
      this.controlsRevealed = false;
      this.readingChrome?.update({}, false);
      this.savePosition(this.snapshot, true);
      this.queue.reset();
      this.index.reset();
      this.follow.reset();
      this.stopMovement();
      this.lastPositionSaved = 0;
      this.saveKey = void 0;
      this.reading = void 0;
      this.selection = void 0;
      this.ui?.selection(false, false);
      this.reloadItems();
      this.refresh();
    }
    refresh() {
      if (this.syncing || !this.adapter.id) return;
      this.syncing = true;
      try {
        const updates = this.pendingHistory.get(this.adapter.id);
        this.pendingHistory.delete(this.adapter.id);
        for (const update of updates ?? []) {
          if (update.kind === "page") this.index.offerPage(update.page);
          else this.index.offer(update.branch);
        }
        const page2 = this.adapter.snapshot();
        this.index.update(page2.turns, page2.busy, page2.newest);
        this.queue.refresh();
        this.layoutPageControls();
        this.render();
      } finally {
        this.syncing = false;
      }
    }
    showPageControls(show) {
      this.controlsRevealed = show;
      this.layoutPageControls();
      this.render();
    }
    async setFullscreen(enter, explicitExit = false) {
      this.fullscreenWanted = enter;
      if (!enter) this.fullscreenRestore = false;
      const request = ++this.fullscreenRequest;
      const root = document.documentElement;
      try {
        if (!enter) {
          if (document.fullscreenElement && (explicitExit || this.ownsFullscreen && document.fullscreenElement === root)) await document.exitFullscreen();
          return;
        }
        if (document.fullscreenElement) return;
        if (!document.fullscreenEnabled || !root.requestFullscreen) {
          this.ui?.message(this.t("fullscreenUnavailable"));
          return;
        }
        await root.requestFullscreen({ navigationUI: "hide" });
        if (request !== this.fullscreenRequest || !this.settings.immersive || !this.adapter.id) {
          if (document.fullscreenElement === root) await document.exitFullscreen();
          return;
        }
        this.ownsFullscreen = true;
        this.fullscreenRestore = false;
      } catch {
        if (request === this.fullscreenRequest) this.ui?.message(this.t("fullscreenUnavailable"));
      } finally {
        this.refresh();
      }
    }
    layoutPageControls() {
      const page2 = this.adapter.pageChrome();
      const viewport = window.visualViewport;
      const keyboardOpen = Boolean(viewport && innerHeight - viewport.height > Math.max(120, innerHeight * 0.2));
      const hide = this.touch && this.settings.immersive && this.index.rows.length > 0 && !this.controlsRevealed && !(keyboardOpen && page2.composer?.contains(document.activeElement));
      const immersive = this.readingChrome?.update(page2, hide, () => {
        const id = this.adapter.browsing();
        return id ? this.adapter.body(id) : void 0;
      }, this.touch && this.settings.immersive);
      this.ui?.layout({ header: page2.header, composer: page2.composer, immersive });
    }
    changed(value) {
      if (this.observeSleep(value)) value = this.engine.snapshot;
      this.snapshot = value;
      if (this.canFollowOnPage) this.follow.update(value);
      this.savePosition(value);
      this.updateMediaControls(value);
      this.render();
    }
    get canFollowOnPage() {
      return !this.ui?.hasPanel && !this.ui?.isComposing;
    }
    savePosition(value, force = false) {
      const ticket = value.ticket;
      if (!ticket) return;
      if (value.phase === "ended") {
        if (this.storage.checkpoint(ticket.conversation)?.answerId === ticket.id) this.storage.saveCheckpoint(ticket.conversation);
        return;
      }
      if (value.position < 0.1 || !["playing", "paused", "buffering", "error", "blocked"].includes(value.phase)) return;
      const key = `${ticket.serial}:${value.phase}`;
      const now = performance.now();
      if (!force && this.saveKey === key && now - this.lastPositionSaved < 5600) return;
      this.saveKey = key;
      this.lastPositionSaved = now;
      this.storage.saveCheckpoint(ticket.conversation, { answerId: ticket.id, seconds: value.position, duration: value.duration });
    }
    updateMediaControls(value) {
      if (!navigator.mediaSession) return;
      const session = navigator.mediaSession;
      if (value.ticket && !this.mediaControls && value.phase === "playing") {
        this.mediaControls = true;
        const handlers = {
          play: () => {
            if (!isActivePlayback(this.queue.media.phase)) this.toggle();
          },
          pause: () => this.queue.pause(),
          seekbackward: (action) => this.queue.seek(this.queue.media.position - (action.seekOffset ?? 10)),
          seekforward: (action) => this.queue.seek(this.queue.media.position + (action.seekOffset ?? 10)),
          seekto: (action) => {
            if (action.seekTime !== void 0) this.queue.seek(action.seekTime);
          },
          previoustrack: () => this.moveTrack(-1),
          nexttrack: () => this.moveTrack(1)
        };
        for (const [action, handler] of Object.entries(handlers)) {
          try {
            session.setActionHandler(action, handler);
          } catch {
          }
        }
        if (typeof MediaMetadata !== "undefined") session.metadata = new MediaMetadata({ title: this.t("readAloudName") });
      } else if (!value.ticket && !this.queue.trackId && this.mediaControls) {
        for (const action of ["play", "pause", "seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack"]) {
          try {
            session.setActionHandler(action, null);
          } catch {
          }
        }
        this.mediaControls = false;
        this.mediaPhase = void 0;
        session.metadata = null;
        session.playbackState = "none";
      }
      if (this.mediaControls && this.mediaPhase !== value.phase) {
        this.mediaPhase = value.phase;
        session.playbackState = value.phase === "playing" ? "playing" : "paused";
      }
    }
    currentStatus() {
      const value = this.snapshot;
      if (this.queue.notice) return this.t(NOTICE[this.queue.notice]);
      if (value.phase === "blocked") return this.t("blocked");
      if (value.fault) return this.t(FAULT[value.fault]);
      if (value.phase === "loading") return this.t("loading");
      if (value.phase === "buffering") return this.t(value.checkingEnd ? "checkingEnd" : "buffering");
      if (value.phase === "ended") return this.t("ended");
      return "";
    }
    render() {
      if (!this.ui || this.frame !== void 0) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = void 0;
        const id = this.adapter.id;
        this.reading = this.adapter.browsing() ?? this.reading;
        const track = this.queue.trackId;
        const bookmark = id && !track ? this.storage.checkpoint(id) : void 0;
        const row = this.index.get(track ?? bookmark?.answerId ?? this.reading ?? "");
        const title = row ? `${row.number}. ${row.title || this.t(row.userId ? "attachmentPrompt" : "answer")}` : track || bookmark ? this.t("historyAnswer") : this.t("reader");
        const value = this.snapshot;
        const canRetry = ["error", "blocked"].includes(value.phase) || ["missing", "next-locate", "next-gap"].includes(this.queue.notice ?? "");
        this.ui?.render({
          id,
          title,
          state: value,
          settings: this.settings,
          locale: this.locale,
          sleep: this.sleep.view(),
          status: this.currentStatus() || (bookmark ? this.t("resumePrevious", { time: timeLabel(bookmark.seconds) }) : ""),
          canRetry,
          locating: this.queue.locating,
          canReturn: Boolean(track),
          canStart: Boolean(track || bookmark || this.index.rows.some((entry) => entry.answer?.state === "ready")),
          suspended: this.follow.suspended && this.settings.follow !== "off",
          rows: this.index.rows,
          playing: track,
          browsing: this.reading,
          complete: this.index.complete,
          scanning: this.scanning,
          navigating: this.navigating,
          items: this.items,
          storageAvailable: this.storage.available,
          restoreFullscreen: this.fullscreenWanted && this.fullscreenRestore && !document.fullscreenElement
        });
      });
    }
    toggle() {
      const id = this.adapter.id;
      if (!id) return;
      this.stopMovement();
      if (!isActivePlayback(this.engine.snapshot.phase) && !this.queue.locating) this.beforeManualPlayback();
      if (this.queue.toggle()) return;
      const saved = this.storage.checkpoint(id);
      if (saved) {
        this.openTrack(saved.answerId, { seconds: saved.seconds }, saved.duration);
        return;
      }
      this.refresh();
      const viewed = this.reading && this.index.get(this.reading);
      const row = viewed && viewed.answer?.state === "ready" ? viewed : this.index.rows.filter((candidate) => candidate.answer?.state === "ready" && candidate.mounted).at(-1);
      if (row?.answer) this.openTrack(row.answer.id);
    }
    openTrack(id, target, duration) {
      this.stopMovement();
      this.beforeManualPlayback();
      this.queue.open(id, target, duration);
    }
    moveTrack(delta) {
      this.stopMovement();
      this.beforeManualPlayback();
      this.queue.advance(delta);
    }
    startSleep(minutes, mode) {
      if (!this.sleep.start(minutes, mode)) return;
      this.updateSettings({ sleepMinutes: minutes, sleepMode: mode });
      this.sleepTick ??= window.setInterval(() => {
        this.observeSleep(this.engine.snapshot);
        this.render();
      }, 1e3);
    }
    stopSleepTick() {
      clearInterval(this.sleepTick);
      this.sleepTick = void 0;
    }
    cancelSleep() {
      this.sleep.clear();
      this.stopSleepTick();
      this.render();
    }
    beforeManualPlayback() {
      this.follow.reset();
      this.observeSleep(this.engine.snapshot);
      if (!this.sleep.allowsAutomatic) this.cancelSleep();
    }
    observeSleep(value) {
      const pause = this.sleep.observe(value);
      if (!this.sleep.counting && this.sleepTick !== void 0) this.stopSleepTick();
      if (pause) this.queue.pause();
      return pause;
    }
    updateSettings(change) {
      this.settings = { ...this.settings, ...change };
      this.storage.saveSettings(this.settings);
      this.updateLocale();
    }
    updateLocale() {
      const locale = resolveLocale(this.settings.language, navigator.languages);
      if (locale !== this.locale) {
        this.locale = locale;
        this.t = translator(locale);
        if (this.mediaControls && navigator.mediaSession?.metadata) {
          navigator.mediaSession.metadata.title = this.t("readAloudName");
        }
      }
      this.render();
    }
    stopMovement() {
      this.movement?.abort();
      this.movement = void 0;
      this.scanning = false;
      this.navigating = void 0;
    }
    async navigate(target) {
      this.stopMovement();
      this.queue.cancelLocate();
      this.follow.suspend();
      this.refresh();
      const controller = new AbortController();
      this.movement = controller;
      this.navigating = target;
      this.render();
      try {
        const result = await this.adapter.navigation.go(target, controller.signal, () => this.refresh(), () => {
          if (!this.index.complete) return false;
          const row = target === "start" ? this.index.rows[0] : this.index.rows.at(-1);
          const id = target === "start" ? row?.userId ?? row?.id : row?.id;
          return Boolean(id && this.adapter.isMounted(id));
        });
        if (controller.signal.aborted) return;
        if (result === "incomplete") this.ui?.message(this.t("navigationIncomplete"));
        else if (result === "edge") {
          const key = target === "previous" ? "noPreviousQuestion" : target === "next" ? "noNextQuestion" : target === "end" ? "reachedEnd" : this.index.complete ? "reachedStart" : "reachedLoadedStart";
          this.ui?.message(this.t(key));
        }
      } finally {
        if (this.movement === controller) {
          this.stopMovement();
          this.refresh();
        }
      }
    }
    async scan() {
      if (this.scanning) {
        this.stopMovement();
        this.render();
        return;
      }
      this.stopMovement();
      this.queue.cancelLocate();
      this.follow.suspend();
      this.refresh();
      const anchor = this.adapter.browsing();
      this.scanning = true;
      const controller = new AbortController();
      this.movement = controller;
      this.render();
      try {
        await this.adapter.navigation.scan(
          anchor,
          controller.signal,
          () => this.refresh(),
          () => this.index.complete,
          (id) => this.queue.relative(id)
        );
        if (!controller.signal.aborted) this.ui?.message(this.t("historyUpdated"));
      } finally {
        if (this.movement === controller) {
          this.stopMovement();
          this.refresh();
        }
      }
    }
    async position(id) {
      this.stopMovement();
      this.refresh();
      if (this.adapter.isMounted(id)) return true;
      const controller = new AbortController();
      this.movement = controller;
      this.ui?.message(this.t("locateSource"));
      const found = await this.adapter.navigation.locate(id, controller.signal, () => this.queue.relative(id), () => this.refresh());
      if (controller.signal.aborted) return false;
      this.movement = void 0;
      if (!found) this.ui?.message(this.t("sourceMissing"));
      return found;
    }
    async jump(id, item) {
      this.follow.suspend();
      this.render();
      const found = await this.position(id);
      if (!found) return false;
      this.adapter.navigation.clearFocus();
      const body = this.adapter.body(id);
      const target = body && item?.quote ? quoteElement(body, item.quote) : body && item?.seconds !== void 0 && this.snapshot.ticket?.id === id ? this.mapper.at(body, item.seconds, this.snapshot.duration)?.element : void 0;
      this.adapter.reveal(id, target, Boolean(target));
      if (item?.quote && !target) this.ui?.message(this.t("quoteChanged"));
      return true;
    }
    async returnTo() {
      const id = this.queue.trackId;
      if (!id) return;
      if (!await this.position(id) || this.queue.trackId !== id) return;
      if (!this.follow.returnTo(this.snapshot)) this.adapter.reveal(id);
      this.render();
    }
    syncSelection() {
      if (this.ui?.hasPanel || !this.adapter.id) return;
      clearTimeout(this.selectionTimer);
      const selected = window.getSelection();
      const range = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : void 0;
      const answer = range && this.adapter.selectedAnswer(range);
      if (!range || !answer) {
        this.selectionTimer = window.setTimeout(() => {
          this.selection = void 0;
          this.ui?.selection(false, false);
        }, 240);
        return;
      }
      const quote = quoteSelection(answer.body, range);
      if (!quote) return;
      const fraction = this.index.get(answer.id)?.answer?.state === "ready" ? this.mapper.fromSelection(answer.body, range.startContainer) : void 0;
      this.selection = { id: answer.id, quote, fraction, truncated: range.toString().trim().length > quote.exact.length };
      this.follow.suspend();
      this.stopMovement();
      this.queue.cancelLocate();
      this.ui?.selection(true, fraction !== void 0);
      this.render();
    }
    saveSelection() {
      const id = this.adapter.id;
      const saved = this.selection;
      if (!id || !saved) return;
      this.inbox.add(id, { answerId: saved.id, title: this.title(saved.id), quote: saved.quote });
      this.resetSelection();
      this.reloadItems();
      this.ui?.message(saved.truncated ? this.t("savedPartial") : this.t("savedSelection"));
    }
    playSelection() {
      const selected = this.selection;
      if (!selected || selected.fraction === void 0) return;
      this.resetSelection();
      this.openTrack(selected.id, selected.fraction > 0 ? { fraction: selected.fraction } : void 0);
    }
    resetSelection() {
      this.selection = void 0;
      window.getSelection()?.removeAllRanges();
      this.ui?.selection(false, false);
    }
    mark() {
      const value = this.snapshot;
      const id = value.ticket?.id;
      const conversation = this.adapter.id;
      if (!id || !conversation || value.position < 0.05) return;
      const body = this.adapter.body(id);
      const paragraph = body && this.mapper.at(body, value.position, value.duration);
      this.inbox.add(conversation, {
        answerId: id,
        title: this.title(id),
        seconds: value.position,
        approximation: paragraph ? paragraph.text.slice(0, 350) : void 0
      });
      this.reloadItems();
      this.ui?.message(this.t("marked", { time: timeLabel(value.position) }));
    }
    title(id) {
      const row = this.index.get(id);
      if (!row) return this.t("historyAnswer");
      return row.title || this.t(row.userId ? "attachmentPrompt" : "answer");
    }
    reloadItems() {
      this.items = this.adapter.id ? this.storage.items(this.adapter.id) : [];
      this.render();
    }
    note(item, note) {
      if (!this.adapter.id) return;
      this.follow.suspend();
      this.storage.saveItem(this.adapter.id, { ...item, note });
      if (!this.storage.available) this.ui?.message(this.t("noteVolatile"));
    }
    remove(ids) {
      if (!this.adapter.id) return;
      this.storage.removeItems(this.adapter.id, ids);
      this.reloadItems();
      this.ui?.message(this.t("removed", { count: ids.length }));
    }
    openItem(item, play) {
      if (play && item.seconds !== void 0) {
        const conversation = this.adapter.id;
        const seconds = item.seconds;
        void this.jump(item.answerId, item).then((found) => {
          if (found && conversation === this.adapter.id) this.openTrack(item.answerId, { seconds });
        });
      } else void this.jump(item.answerId, item);
    }
    async copy(items) {
      const value = combineQuestions(items, this.t);
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        this.ui?.message(this.t("copied"));
      } catch {
        this.ui?.showCopyText(value);
      }
    }
  };
  var flag = "__chatgptMobileReaderInstalled_v1";
  var page = window;
  if (window === window.top && !page[flag]) {
    Object.defineProperty(page, flag, { value: true });
    new MobileReader();
  }
})();
