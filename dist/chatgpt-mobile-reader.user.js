// ==UserScript==
// @name         ChatGPT Mobile Reader
// @namespace    chatgpt-mobile-reader
// @version      0.1.0
// @description  ChatGPT 原生朗读、连续播放、对话目录和阅读暂存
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
  // src/chatgpt/index.ts
  function record(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  }
  function summarize(text2) {
    const clean = text2.replace(/\s+/g, " ").trim();
    return clean.length > 130 ? clean.slice(0, 129) + "…" : clean;
  }
  function parseBranch(value) {
    const envelope = record(value);
    const graph = record(envelope?.data) ?? record(envelope?.conversation) ?? envelope;
    const mapping = record(graph?.mapping);
    const current = graph?.current_node ?? graph?.currentNode;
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
      const role = record(message?.author)?.role;
      const hidden = record(message?.metadata)?.is_visually_hidden_from_conversation;
      const content = record(message?.content);
      let sample = "";
      if (Array.isArray(content?.parts)) {
        for (const part of content.parts) {
          if (typeof part === "string") sample += part.slice(0, 650 - sample.length) + " ";
          if (sample.length >= 650) break;
        }
      }
      const text2 = summarize(sample);
      const display = !hidden && (!message?.recipient || message.recipient === "all") && (!message?.channel || message.channel === "final");
      if (display && (role === "user" || role === "assistant" && text2)) {
        const id = typeof message?.id === "string" ? message.id : key;
        const status = message?.status;
        const state = status === "in_progress" || status === "streaming" ? "generating" : status === "failed" || status === "cancelled" ? "unavailable" : "ready";
        branch.push({ id, nativeId: id, text: text2, role, state });
      }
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
          title: item.user.text || "附件或空白提问",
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
          title: latestUser?.title || item.answer.text || "回答",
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
  function changed(before, after) {
    if (before.key !== after.key) return true;
    if (before.user && after.user && (before.user.id !== after.user.id || before.user.text !== after.user.text)) return true;
    if (!before.answer || !after.answer) return Boolean(before.answer && after.user);
    if (before.answer.id !== after.answer.id) return true;
    return before.answer.state === "ready" && after.answer.state === "ready" && before.answer.text !== after.answer.text;
  }
  var ConversationIndex = class {
    observed = /* @__PURE__ */ new Map();
    branch;
    graphPositions;
    invalid = /* @__PURE__ */ new Map();
    lastConfirmed;
    revision = 0;
    rows = [];
    complete = false;
    busy = false;
    reset() {
      this.observed.clear();
      this.branch = this.graphPositions = void 0;
      this.invalid.clear();
      this.lastConfirmed = void 0;
      this.revision = 0;
      this.rows = [];
      this.complete = this.busy = false;
    }
    offer(branch) {
      this.branch = branch;
      this.graphPositions = new Map(branch.map((message, index) => [message.id, index]));
    }
    update(turns, busy, newest) {
      this.busy = busy;
      const visible = turns.flatMap((turn) => [turn.user, turn.answer].filter((item) => Boolean(item)));
      const ids = new Set(visible.map((message) => message.id));
      const ordered = turns.every((turn, index) => turn.order !== void 0 && (index === 0 || turn.order > turns[index - 1].order));
      if (ordered) {
        const changedAt = turns.find((turn) => {
          const previous = this.observed.get(turn.order);
          return previous && changed(previous, turn);
        })?.order;
        if (changedAt !== void 0) {
          this.revision++;
          const stillMounted = new Set(turns.map((turn) => turn.order));
          const visibleById = new Map(visible.map((message) => [message.id, message]));
          for (const [position, old] of this.observed) {
            if (position < changedAt) continue;
            const current = old.answer && visibleById.get(old.answer.id);
            if (old.answer && (!current || old.answer.state === "ready" && old.answer.text !== current.text)) {
              this.invalid.set(old.answer.id, this.revision);
              if (old.answer.id === this.lastConfirmed) this.lastConfirmed = void 0;
            }
            if (!stillMounted.has(position)) this.observed.delete(position);
          }
          this.branch = this.graphPositions = void 0;
        }
        for (const turn of turns) this.observed.set(turn.order, turn);
        while (this.observed.size > 4e3) this.observed.delete(this.observed.keys().next().value);
        while (this.invalid.size > 4e3) this.invalid.delete(this.invalid.keys().next().value);
      }
      if (newest && !busy && turns.length) this.lastConfirmed = [...turns].reverse().find((turn) => turn.answer)?.answer?.id;
      const positions = this.graphPositions;
      const matches = visible.map((message) => positions?.get(message.nativeId ?? message.id) ?? -1);
      const aligned = matches.length > 0 && matches.every((position, index) => position >= 0 && (index === 0 || position > matches[index - 1]));
      if (positions && visible.some((message, index) => message.nativeId && matches[index] < 0)) {
        this.branch = this.graphPositions = void 0;
      }
      this.complete = Boolean(this.branch && aligned && !busy);
      if (this.complete && this.branch) {
        const byId = new Map(visible.map((message) => [message.id, message]));
        const path = this.branch.map((message, order) => ({
          key: message.id,
          order,
          [message.role === "user" ? "user" : "answer"]: byId.get(message.id) ?? message
        }));
        this.rows = addRows(path, ids, busy);
        return;
      }
      const source = ordered && this.observed.size ? [...this.observed.values()].sort((first, second) => first.order - second.order) : turns;
      this.rows = addRows(source, ids, busy);
    }
    get(id) {
      return this.rows.find((row) => row.id === id || row.userId === id);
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
        if (candidate.answer?.state === "generating" || !candidate.answer && this.busy) return { kind: "generating" };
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
          if (!capture.hooks.isCurrent(ticket)) {
            return Promise.reject(new DOMException("Read Aloud was replaced", "AbortError"));
          }
          return capture.fetchSpeech(input, init, ticket, (value, options) => nativeFetch.call(this, value, options));
        }
        const historyId = url.origin === location.origin ? url.pathname.match(/^\/backend-api\/conversation\/([\w-]+)\/?$/)?.[1] : void 0;
        const response = nativeFetch.call(this, input, init);
        if (historyId) void response.then((value) => capture.readHistory(historyId, value)).catch(() => {
        });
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
      if (isMediaSource) this.mediaSources.set(object, source);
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
    async readHistory(id, response) {
      if (!response.ok || !/json/i.test(response.headers.get("content-type") ?? "") || !response.body) return;
      this.historyJobs.get(id)?.abort();
      for (const [other, job] of this.historyJobs) {
        if (other !== id) {
          job.abort();
          this.historyJobs.delete(other);
        }
      }
      const controller = new AbortController();
      this.historyJobs.set(id, controller);
      const timeout = window.setTimeout(() => controller.abort(), 9e3);
      try {
        const blob = await readBody(response.clone(), HISTORY_LIMIT, controller.signal);
        const branch = parseBranch(JSON.parse(await blob.text()));
        if (branch?.length && !controller.signal.aborted) this.hooks.history(id, branch);
      } catch {
      } finally {
        clearTimeout(timeout);
        if (this.historyJobs.get(id) === controller) this.historyJobs.delete(id);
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
    constructor(capture, changed2) {
      this.capture = capture;
      this.changed = changed2;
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
        rate: this.rate,
        download: Boolean(session && this.blob(session))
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
      for (const event of ["timeupdate", "durationchange", "progress", "loadedmetadata", "canplay", "seeked", "playing"]) {
        audio.addEventListener(event, () => {
          if (!active()) return;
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
      audio.addEventListener("pause", () => {
        if (!active() || !session.wanted || audio.ended) return;
        window.setTimeout(() => {
          if (active() && session.wanted && audio.paused && !audio.ended && !session.building) this.fail("interrupted");
        }, 350);
      }, options);
      audio.addEventListener("ended", () => {
        if (!active() || !session.wanted || !audio.ended) return;
        this.measure(session);
        const source = session.native;
        const final = this.finalDuration(session);
        const complete = session.ownsAudio || source?.direct || this.verified(source);
        if (!audio.error && !session.target && !source?.object?.endError && endedNormally(audio.currentTime, final, session.expected, Boolean(complete))) {
          session.wanted = false;
          this.update("ended");
        } else this.fail("truncated");
      }, options);
      audio.addEventListener("error", () => {
        if (active() && session.wanted) {
          const network = audio.error?.code === MediaError.MEDIA_ERR_NETWORK || session.native?.object?.endError === "network";
          this.fail(network ? "network" : "decoder");
        }
      }, options);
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
    started = false;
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
      if (this.currentTicket && (!this.currentTicket.nativeId || this.currentTicket.nativeId === nativeId)) return this.currentTicket;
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
      this.started = false;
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
    async start(intent, allowLocate) {
      this.options.sync();
      this.reset();
      this.intent = intent;
      this.started = false;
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
        const found = await this.adapter.locate(intent.id, controller.signal, () => this.relative(intent.id));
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
      let button2 = this.adapter.readButton(intent.id);
      if (!button2) {
        this.notice = "locating";
        this.publish();
        button2 = await this.adapter.resolveReadButton(intent.id, controller.signal);
      }
      if (controller.signal.aborted) return;
      if (!button2?.isConnected || !this.adapter.isMounted(intent.id)) {
        this.notice = "missing";
        this.publish();
        return;
      }
      this.begin(answer.id, answer.nativeId, intent);
      button2.click();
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
      const ticket = { serial: ++this.serial, conversation, id, nativeId };
      this.currentTicket = ticket;
      this.revision = this.index.revision;
      if (nativeId) this.recent.set(nativeId, ticket);
      while (this.recent.size > 12) this.recent.delete(this.recent.keys().next().value);
      this.engine.begin(ticket, intent.target, intent.duration);
    }
    relative(id) {
      const target = this.index.get(id);
      const mounted = this.adapter.members().map((key) => this.index.get(key)).filter((row) => Boolean(row));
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
      if (!this.intent || !this.waiting || this.engine.snapshot.phase !== "ended") return;
      const next = this.index.step(this.intent.id, 1);
      if (this.waiting === "generating" && next.kind === "track" && this.options.continuous()) {
        this.waiting = void 0;
        queueMicrotask(() => {
          if (this.engine.snapshot.phase === "ended" && this.options.continuous()) this.advance(1, false);
        });
      }
    }
    onMedia(value) {
      if (!value.ticket || !this.isCurrent(value.ticket)) return;
      this.options.changed(value);
      if (this.lastPhase === value.phase) return;
      this.lastPhase = value.phase;
      this.options.debug(value.fault ? `${value.phase}/${value.fault}` : value.phase);
      if (value.phase === "playing") this.started = true;
      if (value.phase === "ended" && this.started && this.options.continuous()) {
        const ticket = value.ticket;
        queueMicrotask(() => {
          if (this.isCurrent(ticket) && this.engine.snapshot.phase === "ended" && this.options.continuous()) this.advance(1, false);
        });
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
      if (!intent || !this.isCurrent(ticket) || value.phase !== "error" || value.fault === "position") return;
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
      const id = this.intent?.id;
      if (!id) return;
      this.options.sync();
      if (id !== this.intent?.id) return;
      const step = this.index.step(id, direction);
      if (step.kind === "track") {
        if (manual || step.row.mounted || this.options.follows()) {
          this.open(step.row.id);
        } else {
          this.notice = "next-locate";
          this.waiting = "locate";
          this.publish();
        }
        return;
      }
      if (direction < 0 && step.kind === "end") return;
      this.notice = step.kind === "generating" ? "generating" : step.kind === "end" ? "complete" : "next-gap";
      this.waiting = step.kind === "generating" ? "generating" : step.kind === "gap" ? "gap" : void 0;
      this.publish();
    }
    pause() {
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
      if (phase === "playing" || phase === "loading" || phase === "buffering" || this.notice === "locating") {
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

  // src/chatgpt/site.ts
  var TURN = '[data-turn-key], [data-testid^="conversation-turn-"], [data-turn-id]';
  var USER = '[data-user-message-bubble], [data-message-author-role="user"]';
  var BODY = '[data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"]';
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
  var EDITOR = '#prompt-textarea, textarea[data-testid="prompt-textarea"], [contenteditable][data-testid="prompt-textarea"]';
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
    const key = shell.querySelector(`[${SEARCH_UNIT}]`)?.getAttribute(SEARCH_UNIT) ?? "";
    const ordinal = explicit ?? key.match(/(?:^|-)turn-(\d+)/)?.[1] ?? shell.dataset.testid?.match(/^conversation-turn-(\d+)$/)?.[1];
    if (ordinal != null && /^\d+$/.test(ordinal)) return Number(ordinal);
    return void 0;
  }
  function scrollPosition(element2) {
    const reverse = getComputedStyle(element2).flexDirection === "column-reverse";
    const max = Math.max(0, element2.scrollHeight - element2.clientHeight);
    const logical = Math.max(0, Math.min(max, reverse ? max + element2.scrollTop : element2.scrollTop));
    return { element: element2, reverse, max, logical };
  }
  function scrollToLogical({ element: element2, reverse, max }, value) {
    element2.scrollTop = Math.max(0, Math.min(max, value)) - (reverse ? max : 0);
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
  var ChatGPTAdapter = class {
    current = conversationId();
    oldKeys = /* @__PURE__ */ new Set();
    shellKeys = /* @__PURE__ */ new Set();
    root;
    mounted = /* @__PURE__ */ new Map();
    answerIds = /* @__PURE__ */ new Set();
    bodyCache = /* @__PURE__ */ new WeakMap();
    menuOwner;
    observer;
    schedule;
    bodyDirty = /* @__PURE__ */ new WeakSet();
    get id() {
      return this.current;
    }
    watch(route, changed2) {
      let timer;
      const checkRoute = () => {
        const id = conversationId();
        if (id === this.current) return;
        if (this.shellKeys.size) this.oldKeys = this.shellKeys;
        this.shellKeys = /* @__PURE__ */ new Set();
        this.current = id;
        this.root = void 0;
        this.mounted.clear();
        this.menuOwner = void 0;
        route();
      };
      this.schedule = () => {
        checkRoute();
        if (timer !== void 0) return;
        timer = window.setTimeout(() => {
          timer = void 0;
          changed2();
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
        for (const mutation of records) {
          const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
          if (target?.closest("chatgpt-mobile-reader")) continue;
          const body = target?.closest(`${USER},${BODY}`);
          if (body) this.bodyDirty.add(body);
        }
        this.schedule?.();
      });
      this.observe();
    }
    observe() {
      this.observer?.disconnect();
      const main = this.root?.closest("main") ?? document.querySelector("main");
      const scope = main?.parentElement ?? document.body;
      if (!scope) return;
      this.observer?.observe(scope, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: OBSERVED_ATTRIBUTES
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
        const conversation = shell.closest("[data-conversation-id]")?.getAttribute("data-conversation-id") ?? shell.querySelector(`[${CONVERSATION}]`)?.getAttribute(CONVERSATION);
        if (conversation ? conversation !== this.current : this.oldKeys.has(key)) continue;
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
      const entry = this.mounted.get(id);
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
      const body = [...shell.querySelectorAll(selector)].filter(isVisible).at(-1);
      if (!body) return;
      const unit = body.closest(`[${SEARCH_UNIT}]`) ?? shell.querySelector(`[${SEARCH_UNIT}$=":${role}"]`);
      const identity = body.closest("[data-message-id]");
      const nativeId = identity?.dataset.messageId ?? body.getAttribute("data-chatgpt-selection-message-id") ?? unit?.getAttribute(SEARCH_IDS)?.trim().split(/\s+/)[0];
      const cached = this.bodyCache.get(body);
      const text2 = cached !== void 0 && !this.bodyDirty.has(body) ? cached : excerpt(body);
      this.bodyCache.set(body, text2);
      this.bodyDirty.delete(body);
      const actionRoot = unit?.querySelector(`${NATIVE_READ},${NATIVE_STOP}`) ? unit : shell;
      const button2 = role === "assistant" ? [...actionRoot.querySelectorAll(NATIVE_READ)].find(isVisible) : void 0;
      return {
        id: nativeId || `${key}:${role}`,
        nativeId: nativeId || void 0,
        text: text2,
        state: role === "user" ? "ready" : readiness(shell, button2),
        body,
        shell,
        button: button2
      };
    }
    compact({ id, nativeId, text: text2, state }) {
      return { id, nativeId, text: text2, state };
    }
    body(id) {
      const body = this.mounted.get(id)?.body;
      return body?.isConnected && isVisible(body) ? body : void 0;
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
      const entry = this.mounted.get(id);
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
      const anchor = (window.visualViewport?.height ?? window.innerHeight) * 0.38;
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
      if (center) element2.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      else {
        element2.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
        const scroll = this.scroller();
        if (scroll) scrollToLogical(scroll, scroll.logical - 18);
      }
      return true;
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
    async locate(id, signal, relative) {
      if (signal.aborted) return false;
      const scroll = this.scroller();
      if (!scroll) return this.isMounted(id);
      let stuck = 0;
      for (let attempt = 0; attempt < 64 && !signal.aborted; attempt++) {
        if (this.isMounted(id)) return true;
        const position = this.scroller();
        if (!position || position.element !== scroll.element) return false;
        const { direction, ratio } = relative();
        const stride = Math.max(220, position.element.clientHeight * 0.88);
        const next = attempt === 0 && ratio !== void 0 ? position.max * ratio : position.logical + (direction || (stuck >= 3 ? 1 : -1)) * stride;
        scrollToLogical(position, next);
        await wait(next <= 1 || next >= position.max - 1 ? 320 : 105, signal);
        if (signal.aborted) return false;
        const after = this.scroller();
        stuck = after && Math.abs(position.logical - after.logical) < 2 && position.max === after.max ? stuck + 1 : 0;
        if (stuck > 6) break;
      }
      return !signal.aborted && this.isMounted(id);
    }
    async loadOlder(signal) {
      let stalled = 0;
      for (let attempt = 0; attempt < 70 && !signal.aborted; attempt++) {
        const position = this.scroller();
        if (!position) return;
        const before = this.members()[0];
        const next = Math.max(0, position.logical - Math.max(220, position.element.clientHeight * 0.9));
        scrollToLogical(position, next);
        await wait(next === 0 ? 420 : 115, signal);
        const after = this.scroller();
        if (!after || position.element !== after.element) return;
        if (next === 0 && after.max === position.max && before === this.members()[0]) stalled++;
        else stalled = 0;
        if (stalled >= 3) break;
      }
    }
    editor() {
      return [...document.querySelectorAll(EDITOR)].filter(isVisible).at(-1);
    }
    composer() {
      const editor = this.editor();
      return editor?.closest('[data-testid="composer-background"], form') ?? editor;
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
  function combineQuestions(items) {
    return items.map((item, index) => [
      `${index + 1}. ${item.title}${item.seconds !== void 0 ? `（${timeLabel(item.seconds)}）` : ""}`,
      item.quote ? item.quote.exact.split("\n").map((line) => `> ${line}`).join("\n") : item.approximation ? `（估算段落）${item.approximation}` : "",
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

  // src/reading/storage.ts
  var PREFIX = "chatgpt-mobile-reader:v1:";
  var RATES = [0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3];
  var defaults = { continuous: false, follow: "answer", rate: 1, debug: false };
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
      return {
        continuous: value?.continuous === true,
        follow: value?.follow === "off" || value?.follow === "paragraph" ? value.follow : defaults.follow,
        rate: RATES.includes(rate) ? rate : defaults.rate,
        debug: value?.debug === true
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
  var reader_default = ":host {\n  --surface: #f8f9f6;\n  --control: #e9eeea;\n  --ink: #192622;\n  --muted: #4e625b;\n  --line: #d3dfd8;\n  --accent: #235b4a;\n  --accent-ink: #fff;\n  --danger: #9b3034;\n  --shadow: 0 10px 32px #132c2530;\n  --vw: 100vw;\n  --vh: 100dvh;\n  --vx: 0px;\n  --vb: 0px;\n  --dock: 0px;\n  color-scheme: light;\n  font: 14px/1.45 system-ui, -apple-system, sans-serif;\n  color: var(--ink);\n}\n:host([data-dark]) {\n  --surface: #202a26;\n  --control: #303e38;\n  --ink: #edf4ef;\n  --muted: #b5c5bd;\n  --line: #495b52;\n  --accent: #a1dfc6;\n  --accent-ink: #14372b;\n  --danger: #ffabb0;\n  --shadow: 0 10px 32px #0006;\n  color-scheme: dark;\n}\n*, *::before, *::after { box-sizing: border-box; }\n[hidden] { display: none !important; }\nbutton, select, textarea, input { font: inherit; }\nbutton, select {\n  touch-action: manipulation;\n  border: 0;\n  border-radius: 11px;\n  background: var(--control);\n  color: var(--ink);\n  cursor: pointer;\n  min-inline-size: 44px;\n  min-block-size: 44px;\n  padding: 0 10px;\n}\nbutton:disabled { opacity: .45; cursor: default; }\nbutton:focus-visible, select:focus-visible, textarea:focus-visible, input:focus-visible {\n  outline: 2px solid var(--accent);\n  outline-offset: 2px;\n}\nbutton.primary { background: var(--accent); color: var(--accent-ink); font-weight: 680; }\nbutton.plain { background: transparent; }\nbutton.danger { color: var(--danger); }\n.bar, .selection, .toast {\n  position: fixed;\n  left: calc(var(--vx) + var(--vw) / 2);\n  transform: translateX(-50%);\n  z-index: 48;\n  width: min(calc(var(--vw) - 16px), 34rem);\n  max-width: calc(var(--vw) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 12px);\n}\n.bar {\n  bottom: calc(max(var(--dock), env(safe-area-inset-bottom, 0px)) + 7px);\n  border: 1px solid var(--line);\n  border-radius: 17px;\n  box-shadow: var(--shadow);\n  background: var(--surface);\n  overflow: hidden;\n}\n.compact {\n  display: grid;\n  grid-template-columns: minmax(0, 1fr) 44px auto auto;\n  align-items: center;\n  gap: 4px;\n  padding: 5px;\n}\n.compact .title {\n  display: flex;\n  flex-direction: column;\n  justify-content: center;\n  text-align: start;\n  min-width: 0;\n}\n.title strong, .title small { display: block; max-width: 100%; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }\n.title strong { font-size: 14px; }\nsmall, .scope, .meta, .status, .time, .empty { color: var(--muted); }\n.title small { font-size: 11px; }\n.compact .main-play { border-radius: 50%; padding: 0; font-size: 15px; }\n.compact .entry { padding: 0 7px; font-size: 12px; font-weight: 620; }\n.progress-mini { position: absolute; inset: auto 0 0; height: 3px; background: var(--line); }\n.progress-mini > span { display: block; height: 100%; background: var(--accent); width: 0; }\n.expanded {\n  border-bottom: 1px solid var(--line);\n  overflow-y: auto;\n  overscroll-behavior: contain;\n  padding: 8px 11px 10px;\n  max-height: min(19rem, calc(var(--vh) - var(--dock) - 79px));\n}\n.seek { display: block; width: 100%; height: 44px; padding: 0; margin: 0; accent-color: var(--accent); }\n.time { display: flex; justify-content: space-between; margin-top: -4px; font-size: 12px; font-variant-numeric: tabular-nums; }\n.transport { display: grid; grid-template-columns: repeat(5, minmax(44px, 1fr)); gap: 4px; margin: 8px 0; }\n.transport button { padding: 0 3px; font-size: 12px; }\n.options, .secondary, .batch, .inline-actions {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 5px;\n}\n.options button, .options select, .secondary button { font-size: 12px; }\n.options label { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--muted); }\n.secondary { margin-top: 5px; }\n.status { margin: 4px 0; font-size: 12px; overflow-wrap: anywhere; }\n.status:empty { display: none; }\n.setting-debug { margin-inline-start: auto; display: inline-flex; align-items: center; min-height: 44px; gap: 4px; color: var(--muted); font-size: 12px; }\n.setting-debug input { accent-color: var(--accent); }\n.selection, .toast {\n  width: max-content;\n  max-width: min(calc(var(--vw) - 18px), 34rem);\n  bottom: var(--above-bar, calc(var(--dock) + 66px));\n  box-shadow: var(--shadow);\n  background: var(--surface);\n  border: 1px solid var(--line);\n  border-radius: 13px;\n  padding: 4px;\n  display: flex;\n  gap: 4px;\n  align-items: center;\n}\n.selection { z-index: 49; }\n.toast { padding: 8px 13px; margin: 0; font-size: 13px; z-index: 50; }\n.sheet {\n  position: fixed;\n  inset: auto auto var(--vb) calc(var(--vx) + var(--vw) / 2);\n  transform: translateX(-50%);\n  padding: 0;\n  margin: 0;\n  width: min(var(--vw), 40rem);\n  max-width: 100%;\n  max-height: min(calc(var(--vh) - 9px), 38rem);\n  border: 1px solid var(--line);\n  border-radius: 20px 20px 0 0;\n  background: var(--surface);\n  color: var(--ink);\n  box-shadow: var(--shadow);\n  overflow: hidden;\n}\n.sheet::backdrop { background: #07161272; }\n.sheet-inner { display: flex; flex-direction: column; max-height: min(calc(var(--vh) - 12px), 38rem); min-height: min(19rem, 62dvh); padding-bottom: env(safe-area-inset-bottom, 0px); }\n.sheet-head {\n  padding: 7px 11px 3px 15px;\n  display: flex;\n  justify-content: space-between;\n  align-items: center;\n  gap: 10px;\n  flex: none;\n}\nh2 { font-size: 18px; margin: 0; letter-spacing: .01em; }\n.sheet-body { display: flex; flex-direction: column; min-height: 0; flex: 1; }\n.scope { display: flex; justify-content: space-between; align-items: center; gap: 5px; padding: 0 10px 6px 15px; font-size: 12px; flex: none; }\n.scope button { font-size: 12px; }\n.sheet-scroll {\n  min-height: 0;\n  flex: 1;\n  overflow: auto;\n  overscroll-behavior: contain;\n  padding: 0 9px 7px;\n  scrollbar-width: thin;\n}\n.row {\n  display: grid;\n  grid-template-columns: minmax(0, 1fr) 49px;\n  gap: 5px;\n  border-top: 1px solid var(--line);\n  align-items: center;\n}\n.row > button { padding: 6px; }\n.row .jump { display: grid; grid-template-columns: 2ch minmax(0, 1fr); text-align: start; align-items: center; gap: 10px; background: transparent; }\n.row .ordinal { color: var(--muted); font-size: 12px; align-self: start; margin-top: 1px; font-variant-numeric: tabular-nums; }\n.row-title { overflow-wrap: anywhere; }\n.row .row-state { display: block; color: var(--muted); font-size: 11px; }\n.row[data-playing] { background: var(--control); }\n.row[data-playing] .row-state { color: var(--accent); font-weight: 650; }\n.row[data-browsing] .ordinal { color: var(--accent); font-weight: 730; }\n.row .row-play { font-size: 12px; }\n.batch { flex: none; border-top: 1px solid var(--line); padding: 4px 8px; }\n.batch button, .inline-actions button { font-size: 12px; }\n.inbox-card { display: grid; grid-template-columns: 44px minmax(0, 1fr); gap: 3px; border-top: 1px solid var(--line); padding: 7px 0; }\n.check { display: grid; place-items: center; width: 44px; height: 44px; }\n.check input { width: 19px; height: 19px; accent-color: var(--accent); }\n.inbox-content { min-width: 0; }\n.inbox-content p { margin: 0 0 4px; overflow-wrap: anywhere; }\n.inbox-content .meta { font-size: 11px; }\n.inbox-content blockquote {\n  margin: 5px 0;\n  border-inline-start: 2px solid var(--line);\n  padding: 0 8px;\n  overflow: auto;\n  max-height: 10rem;\n  white-space: pre-wrap;\n  overflow-wrap: anywhere;\n}\ntextarea {\n  display: block;\n  width: 100%;\n  min-height: 44px;\n  resize: vertical;\n  padding: 6px 8px;\n  border: 1px solid var(--line);\n  border-radius: 8px;\n  color: var(--ink);\n  background: transparent;\n}\n.empty { margin: 12px 8px; padding: 12px 0; }\n.sheet-status { margin: 0; padding: 0 14px; }\n.inline-actions { margin-top: 5px; }\n.manual { padding: 6px 10px; }\n@media (max-height: 440px) {\n  .expanded { max-height: max(68px, calc(var(--vh) - var(--dock) - 69px)); }\n  .sheet-head { padding-top: 2px; }\n}\n";

  // src/ui/mobile.ts
  var HISTORY_PANEL = "__chatgptMobileReaderPanel";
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
    host = document.createElement("chatgpt-mobile-reader");
    root = this.host.attachShadow({ mode: "open" });
    panelId = crypto.randomUUID();
    bar;
    expanded;
    dialog;
    toc;
    inbox;
    sheetTitle;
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
    composer;
    measure = new ResizeObserver(() => this.layout(this.composer));
    constructor(actions) {
      this.actions = actions;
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
      choiceLabel(seek, "播放进度");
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
      titleControl.append(element("strong", "", "阅读器"), element("small", "", "展开播放器"));
      compactRow.append(titleControl);
      const progress = element("div", "progress-mini");
      progress.setAttribute("aria-hidden", "true");
      progress.append(element("span"));
      bar.append(expanded, compactRow, progress);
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
      this.root.append(bar, sheet, selection, toast);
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
        this.layout(this.composer);
      });
      const compact = this.read(".compact");
      const toggle = button("▶", this.actions.toggle, "main-play primary");
      choiceLabel(toggle, "播放");
      compact.append(
        toggle,
        button("目录", () => this.open("toc"), "entry toc-button"),
        button("暂存", () => this.open("inbox"), "entry inbox-button")
      );
      const transport = this.read(".transport");
      transport.append(
        button("上一条", () => this.actions.move(-1), "previous"),
        button("−10 秒", () => this.actions.seek((this.view?.state.position ?? 0) - 10), "back10"),
        button("播放", this.actions.toggle, "center-play primary"),
        button("+10 秒", () => this.actions.seek((this.view?.state.position ?? 0) + 10), "ahead10"),
        button("下一条", () => this.actions.move(1), "next")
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
      choiceLabel(rate, "播放倍速");
      for (const speed of RATES) selectOption(rate, `${speed}×`, String(speed));
      rate.addEventListener("change", () => this.actions.rate(Number(rate.value)));
      const follow = document.createElement("select");
      follow.className = "follow";
      choiceLabel(follow, "朗读跟随");
      selectOption(follow, "跟随回答", "answer");
      selectOption(follow, "跟随段落（估算）", "paragraph");
      selectOption(follow, "关闭跟随", "off");
      follow.addEventListener("change", () => this.actions.follow(follow.value));
      const mode = button("单条朗读", this.actions.continuous, "mode");
      mode.setAttribute("aria-pressed", "false");
      options.append(rate, mode, follow);
      const secondary = this.read(".secondary");
      const debug = document.createElement("label");
      debug.className = "setting-debug";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "debug";
      check.addEventListener("change", () => this.actions.debug(check.checked));
      debug.append(check, "调试");
      secondary.append(
        button("回到朗读", this.actions.returnTo, "return"),
        button("标记", this.actions.mark, "mark"),
        button("下载音频", this.actions.download, "download"),
        button("重试", this.actions.retry, "retry"),
        debug
      );
      this.closeButton = button("关闭", () => this.close(), "plain");
      this.read(".sheet-head").append(this.closeButton);
      this.read(".scope", this.toc).append(button("加载更早", this.actions.scan, "scan"));
      this.dialog.addEventListener("click", (event) => {
        if (event.target === this.dialog) this.close();
      });
      this.dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        this.close();
      });
      this.selectPlayButton = button("从此处附近朗读", this.actions.selectPlay);
      this.selectionBar.append(button("暂存选中文字", this.actions.selectSave, "primary"), this.selectPlayButton);
      this.selectionBar.addEventListener("pointerdown", (event) => event.preventDefault());
      window.addEventListener("popstate", () => this.onBack());
      this.measure.observe(this.bar);
      window.addEventListener("resize", () => this.layout(this.composer), { passive: true });
      window.visualViewport?.addEventListener("resize", () => this.layout(this.composer), { passive: true });
      window.visualViewport?.addEventListener("scroll", () => this.layout(this.composer), { passive: true });
      document.addEventListener("focusin", () => this.layout(this.composer));
      document.addEventListener("focusout", () => requestAnimationFrame(() => this.layout(this.composer)));
      document.body.append(this.host);
    }
    read(selector, from = this.root) {
      return from.querySelector(selector);
    }
    get hasPanel() {
      return Boolean(this.panel);
    }
    owns(event) {
      return event.composedPath().includes(this.host);
    }
    layout(composer) {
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
      this.bar.hidden = !this.view?.id || width < 760 && nativeInput || obstruction > height * 0.72;
      this.host.style.setProperty("--vw", `${width}px`);
      this.host.style.setProperty("--vh", `${height}px`);
      this.host.style.setProperty("--vx", `${x}px`);
      this.host.style.setProperty("--vb", `${bottom}px`);
      this.host.style.setProperty("--dock", `${Math.max(bottom, obstruction)}px`);
      const barTop = this.bar.hidden ? innerHeight - Math.max(bottom, obstruction) : this.bar.getBoundingClientRect().top;
      this.host.style.setProperty("--above-bar", `${Math.min(innerHeight - 55, Math.max(8, innerHeight - barTop + 6))}px`);
      const pageMode = document.documentElement.dataset.theme ?? document.body?.dataset.theme;
      const classes = document.documentElement.classList;
      this.host.toggleAttribute("data-dark", pageMode === "dark" || classes.contains("dark") || pageMode !== "light" && !classes.contains("light") && matchMedia("(prefers-color-scheme: dark)").matches);
    }
    render(view) {
      const previous = this.view;
      this.view = view;
      if (previous?.id !== view.id) {
        this.selected.clear();
        this.rowKey = this.drawerKey = "";
        if (this.panel) this.dismiss();
        this.layout(this.composer);
      }
      const state = view.state;
      const live = ["playing", "loading", "buffering"].includes(state.phase);
      const action = live ? "暂停" : view.canRetry || state.phase === "blocked" ? "继续" : "播放";
      text(this.read(".title strong"), view.title);
      text(this.read(".title small"), view.status || (state.ticket ? timeLabel(state.position) : "展开播放器"));
      const mini = this.read(".main-play");
      text(mini, live ? "Ⅱ" : "▶");
      choiceLabel(mini, action);
      mini.disabled = !view.canStart;
      const center = this.read(".center-play");
      text(center, action);
      center.disabled = !view.canStart;
      this.read(".previous").disabled = !view.playing;
      this.read(".next").disabled = !view.playing;
      this.read(".return").disabled = !view.canReturn;
      text(this.read(".return"), view.suspended ? "回到朗读 · 恢复跟随" : "回到朗读");
      this.read(".mark").disabled = !state.ticket || state.position < 0.05;
      this.read(".download").disabled = !state.download;
      this.read(".retry").hidden = !view.canRetry;
      text(this.read(".retry"), state.phase === "blocked" ? "点按继续" : state.phase === "ended" ? "查找并继续" : "原位置重试");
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
      text(this.read(".inbox-button"), view.items.length ? `暂存 ${view.items.length}` : "暂存");
      this.read(".rate").value = String(view.settings.rate);
      this.read(".follow").value = view.settings.follow;
      this.read(".debug").checked = view.settings.debug;
      const mode = this.read(".mode");
      mode.setAttribute("aria-pressed", String(view.settings.continuous));
      text(mode, view.settings.continuous ? "连续朗读" : "单条朗读");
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
      text(this.sheetTitle, panel === "toc" ? "对话目录" : "阅读暂存");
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
      const summary = view.complete ? `当前分支 · ${view.rows.length} 条问答` : `已索引 ${view.rows.length} 条 · 可能还有历史消息`;
      text(this.read(".scope span", this.toc), summary);
      const scan = this.read(".scan", this.toc);
      scan.hidden = view.complete;
      text(scan, view.scanning ? "停止加载" : "加载更早");
      if (view.rows !== this.rowSource) {
        this.rowSource = view.rows;
        this.signature = JSON.stringify(view.rows.map((row) => [row.id, row.title, row.answer?.state]));
      }
      const key = this.signature;
      if (key !== this.rowKey) {
        this.rowKey = key;
        this.drawerKey = "";
        const content = document.createDocumentFragment();
        if (!view.rows.length) {
          const empty = document.createElement("p");
          empty.className = "empty";
          empty.textContent = "页面还没有可索引的问答。";
          content.append(empty);
        }
        for (const row of view.rows) {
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
          summary2.append(row.title, indicator);
          title.append(number, summary2);
          const play = button("朗读", () => this.close(() => this.actions.play(row)), "row-play");
          choiceLabel(play, `朗读第 ${row.number} 条`);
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
            playing ? "朗读位置" : "",
            reading ? "浏览中" : "",
            status === "generating" ? "生成中" : ""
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
        empty.textContent = view.storageAvailable ? "选中回答文字或标记音频时间，暂存后可集中处理。" : "本地存储不可用，新增记录可能随页面关闭而丢失。";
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
        choiceLabel(box, `选择 ${item.title}`);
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
        metadata.textContent = `${new Date(item.created).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}` + (item.seconds === void 0 ? "" : ` · 音频 ${timeLabel(item.seconds)}`);
        content.append(title, metadata);
        if (item.quote || item.approximation) {
          const quote = document.createElement("blockquote");
          quote.textContent = item.quote?.exact ?? `估算段落 · ${item.approximation}`;
          content.append(quote);
        }
        const note = document.createElement("textarea");
        note.value = item.note;
        note.rows = 1;
        note.maxLength = 1e3;
        note.placeholder = "添加批注或问题";
        choiceLabel(note, `批注 ${item.title}`);
        note.addEventListener("input", () => {
          item.note = note.value;
          this.rowKey = JSON.stringify(view.items.map((entry) => [entry.id, entry.note])) + view.storageAvailable;
          this.actions.note(item, note.value);
        });
        const links = document.createElement("div");
        links.className = "inline-actions";
        links.append(button("返回原文", () => this.close(() => this.actions.openItem(item, false))));
        if (item.seconds !== void 0) links.append(button("从标记播放", () => this.close(() => this.actions.openItem(item, true))));
        links.append(button("删除", () => this.actions.remove([item.id]), "plain danger"));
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
      const select = button(all ? "取消全选" : "全选", () => {
        this.selected = new Set(all ? [] : items.map((item) => item.id));
        this.rowKey = "";
        if (this.view) this.renderInbox(this.view);
      });
      const copy = button("复制问题", () => this.actions.copy(chosen()));
      const fill = button("填入输入框", () => this.close(() => this.actions.fill(chosen())), "primary");
      const remove = button("删除所选", () => this.actions.remove(chosen().map((item) => item.id)), "danger");
      const clear = button(this.clearArmed ? "确认清空" : "清空", () => {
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
      if (this.clearArmed) controls.append(button("取消", () => {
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
      choiceLabel(box, "手动复制的问题列表");
      this.bodyStatus.before(box);
      box.focus();
      box.select();
      this.dialog.addEventListener("close", () => box.remove(), { once: true });
      this.message("长按选中文本并复制。");
    }
  };

  // src/main.ts
  var FAULT = {
    startup: "站点尚未启动朗读，请原位置重试。",
    interrupted: "朗读意外停止，已保留播放位置。",
    network: "网络或缓冲超时，已保留播放位置。",
    decoder: "音频解码失败，已保留播放位置。",
    source: "原音频已卸载，点按可重试。",
    truncated: "音频可能提前结束，已保留位置。",
    position: "该音频未能定位到保存位置。"
  };
  var NOTICE = {
    locating: "正在定位原文和原生朗读按钮…",
    missing: "回答或原生朗读入口暂时无法定位。",
    "next-locate": "下一条尚未挂载，点按定位并继续。",
    "next-gap": "当前索引缺少相邻回答，请加载历史或滚动后重查。",
    generating: "正在等待回答生成或准备好朗读。",
    complete: "已播到当前分支末尾。",
    changed: "当前对话分支已变化，请重新选择回答。"
  };
  var MobileReader = class {
    adapter = new ChatGPTAdapter();
    index = new ConversationIndex();
    storage = new StorageAdapter();
    inbox = new ReadingInbox(this.storage);
    mapper = new TextAudioMapper();
    settings = this.storage.settings();
    follow = new FollowReading(this.adapter, this.mapper, () => this.settings.follow);
    capture = new NativeAudioCapture({
      ticket: (messageId2) => this.queue.ticketFor(messageId2),
      isCurrent: (ticket) => this.queue.isCurrent(ticket),
      attach: (media) => this.engine.attach(media),
      rejected: (ticket, audio, error) => this.engine.rejected(ticket, audio, error),
      history: (id, branch) => this.nativeHistory(id, branch)
    });
    engine = new AudioEngine(this.capture, (value) => this.queue.onMedia(value));
    queue = new PlaybackQueue(this.adapter, this.index, this.engine, {
      sync: () => this.refresh(),
      continuous: () => this.settings.continuous,
      follows: () => this.follow.enabled && !this.ui?.hasPanel,
      changed: (value) => this.changed(value),
      debug: (event) => {
        if (this.settings.debug) console.debug("[ChatGPT Mobile Reader] " + event);
      }
    });
    ui;
    snapshot = this.engine.snapshot;
    pendingBranches = /* @__PURE__ */ new Map();
    items = [];
    reading;
    syncing = false;
    frame;
    selectionTimer;
    selection;
    movement;
    scanning = false;
    lastPositionSaved = 0;
    saveKey;
    mediaControls = false;
    mediaPhase;
    constructor() {
      this.capture.install();
      if (document.body) this.mount();
      else document.addEventListener("DOMContentLoaded", () => this.mount(), { once: true });
    }
    mount() {
      this.ui = new MobileUI({
        toggle: () => this.toggle(),
        move: (delta) => {
          this.stopMovement();
          this.queue.advance(delta);
        },
        seek: (seconds) => this.queue.seek(seconds),
        rate: (rate) => {
          this.updateSettings({ rate });
          this.queue.rate(rate);
        },
        continuous: () => this.updateSettings({ continuous: !this.settings.continuous }),
        follow: (follow) => {
          this.updateSettings({ follow });
          if (follow !== "off" && this.queue.trackId) void this.returnTo();
          else if (follow === "off") this.follow.reset();
        },
        debug: (debug) => this.updateSettings({ debug }),
        returnTo: () => void this.returnTo(),
        retry: () => {
          this.stopMovement();
          this.queue.retry();
        },
        download: () => {
          const row = this.queue.trackId && this.index.get(this.queue.trackId);
          if (!this.queue.download(row ? `ChatGPT-回答-${row.number}` : "ChatGPT-朗读")) this.ui?.message("音频还未完整留存。");
        },
        mark: () => this.mark(),
        selectSave: () => this.saveSelection(),
        selectPlay: () => this.playSelection(),
        jump: (row) => void this.jump(row.userId ?? row.id),
        play: (row) => {
          if (row.answer) this.openTrack(row.answer.id);
        },
        scan: () => void this.scan(),
        openItem: (item, play) => this.openItem(item, play),
        note: (item, note) => this.note(item, note),
        remove: (ids) => this.remove(ids),
        copy: (items) => void this.copy(items),
        fill: (items) => {
          if (this.adapter.fillDraft(combineQuestions(items))) this.ui?.message("已填入草稿。");
          else this.ui?.message("当前页面没有可写入的输入框，请使用复制问题。");
        }
      });
      this.adapter.watch(() => this.routeChanged(), () => this.refresh());
      this.reloadItems();
      this.queue.rate(this.settings.rate);
      this.refresh();
      this.installInteractionListeners();
    }
    installInteractionListeners() {
      document.addEventListener("click", (event) => {
        if (!event.isTrusted || !this.adapter.id || this.ui?.owns(event)) return;
        const action = this.adapter.clickedAction(event);
        if (action) {
          this.refresh();
          this.stopMovement();
          this.queue.nativeClick(action.id, action.stop);
        }
      }, true);
      document.addEventListener("selectionchange", () => this.syncSelection());
      const suspend = (event) => {
        if (this.ui?.owns(event) || this.ui?.hasPanel) return;
        this.follow.suspend();
        this.stopMovement();
        this.queue.cancelLocate();
        this.render();
      };
      document.addEventListener("wheel", suspend, { capture: true, passive: true });
      let start;
      document.addEventListener("touchstart", (event) => {
        const touch = event.touches[0];
        start = touch ? { x: touch.clientX, y: touch.clientY } : void 0;
      }, { passive: true });
      document.addEventListener("touchmove", (event) => {
        const touch = event.touches[0];
        if (start && touch && Math.hypot(touch.clientY - start.y, touch.clientX - start.x) > 12) {
          start = void 0;
          suspend(event);
        }
      }, { passive: true });
      document.addEventListener("keydown", (event) => {
        if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(event.key) && !(event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]'))) suspend(event);
      });
      document.addEventListener("scroll", () => this.render(), { capture: true, passive: true });
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) this.savePosition(this.snapshot, true);
        else this.refresh();
      });
      window.addEventListener("pagehide", () => {
        this.savePosition(this.snapshot, true);
        this.queue.reset();
        this.stopMovement();
      });
      window.addEventListener("storage", (event) => {
        if (this.adapter.id && this.storage.matchesStorageChange(this.adapter.id, event.key)) this.reloadItems();
      });
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.ui?.layout(this.adapter.composer()));
    }
    nativeHistory(id, branch) {
      this.pendingBranches.set(id, branch);
      while (this.pendingBranches.size > 2) this.pendingBranches.delete(this.pendingBranches.keys().next().value);
      if (id === this.adapter.id) this.refresh();
    }
    routeChanged() {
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
        const branch = this.pendingBranches.get(this.adapter.id);
        if (branch) {
          this.index.offer(branch);
          this.pendingBranches.delete(this.adapter.id);
        }
        const page2 = this.adapter.snapshot();
        this.index.update(page2.turns, page2.busy, page2.newest);
        this.queue.refresh();
        this.ui?.layout(this.adapter.composer());
        this.render();
      } finally {
        this.syncing = false;
      }
    }
    changed(value) {
      this.snapshot = value;
      if (!this.ui?.hasPanel) this.follow.update(value);
      this.savePosition(value);
      this.updateMediaControls(value);
      this.render();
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
            if (this.queue.media.phase !== "playing") this.queue.toggle();
          },
          pause: () => this.queue.pause(),
          seekbackward: (action) => this.queue.seek(this.queue.media.position - (action.seekOffset ?? 10)),
          seekforward: (action) => this.queue.seek(this.queue.media.position + (action.seekOffset ?? 10)),
          seekto: (action) => {
            if (action.seekTime !== void 0) this.queue.seek(action.seekTime);
          },
          previoustrack: () => this.queue.advance(-1),
          nexttrack: () => this.queue.advance(1)
        };
        for (const [action, handler] of Object.entries(handlers)) {
          try {
            session.setActionHandler(action, handler);
          } catch {
          }
        }
        if (typeof MediaMetadata !== "undefined") session.metadata = new MediaMetadata({ title: "ChatGPT 朗读" });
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
      if (this.queue.notice) return NOTICE[this.queue.notice];
      if (value.phase === "blocked") return "浏览器需要一次点按才能继续播放。";
      if (value.fault) return FAULT[value.fault];
      if (value.phase === "loading") return "正在载入原生音频…";
      if (value.phase === "buffering") return "正在缓冲…";
      if (value.phase === "ended") return "本条朗读结束。";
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
        const title = row ? `${row.number}. ${row.title}` : track || bookmark ? "历史回答" : "阅读器";
        const value = this.snapshot;
        const canRetry = ["error", "blocked"].includes(value.phase) || ["missing", "next-locate", "next-gap"].includes(this.queue.notice ?? "");
        this.ui?.render({
          id,
          title,
          state: value,
          settings: this.settings,
          status: this.currentStatus() || (bookmark ? `继续上次播放 · ${timeLabel(bookmark.seconds)}` : ""),
          canRetry,
          canReturn: Boolean(track),
          canStart: Boolean(track || bookmark || this.index.rows.some((entry) => entry.answer?.state === "ready")),
          suspended: this.follow.suspended && this.settings.follow !== "off",
          rows: this.index.rows,
          playing: track,
          browsing: this.reading,
          complete: this.index.complete,
          scanning: this.scanning,
          items: this.items,
          storageAvailable: this.storage.available
        });
      });
    }
    toggle() {
      const id = this.adapter.id;
      if (!id) return;
      this.stopMovement();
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
      this.queue.open(id, target, duration);
    }
    updateSettings(change) {
      this.settings = { ...this.settings, ...change };
      this.storage.saveSettings(this.settings);
      this.render();
    }
    stopMovement() {
      this.movement?.abort();
      this.movement = void 0;
      this.scanning = false;
    }
    async scan() {
      if (this.scanning) {
        this.stopMovement();
        this.render();
        return;
      }
      this.stopMovement();
      this.scanning = true;
      const controller = new AbortController();
      this.movement = controller;
      this.render();
      try {
        await this.adapter.loadOlder(controller.signal);
        if (!controller.signal.aborted) this.ui?.message("已更新目录中的可见历史。");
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
      this.ui?.message("正在滚动查找原文…");
      const found = await this.adapter.locate(id, controller.signal, () => this.queue.relative(id));
      if (controller.signal.aborted) return false;
      this.movement = void 0;
      if (!found) this.ui?.message("暂时找不到原文。请加载更早消息或切换回原来的分支。");
      return found;
    }
    async jump(id, item) {
      this.follow.suspend();
      this.render();
      const found = await this.position(id);
      if (!found) return false;
      const body = this.adapter.body(id);
      const target = body && item?.quote ? quoteElement(body, item.quote) : body && item?.seconds !== void 0 && this.snapshot.ticket?.id === id ? this.mapper.at(body, item.seconds, this.snapshot.duration)?.element : void 0;
      this.adapter.reveal(id, target, Boolean(target));
      if (item?.quote && !target) this.ui?.message("已回到原回答，选区文字可能已修改。");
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
      this.ui?.message(saved.truncated ? "已暂存选区前 6000 个字符。" : "已暂存选中文字。");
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
      this.ui?.message(`已标记 ${timeLabel(value.position)}。`);
    }
    title(id) {
      return this.index.get(id)?.title ?? "历史回答";
    }
    reloadItems() {
      this.items = this.adapter.id ? this.storage.items(this.adapter.id) : [];
      this.render();
    }
    note(item, note) {
      if (!this.adapter.id) return;
      this.follow.suspend();
      this.storage.saveItem(this.adapter.id, { ...item, note });
      if (!this.storage.available) this.ui?.message("批注暂时只能保存在当前页面。");
    }
    remove(ids) {
      if (!this.adapter.id) return;
      this.storage.removeItems(this.adapter.id, ids);
      this.reloadItems();
      this.ui?.message(`已删除 ${ids.length} 条暂存。`);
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
      const value = combineQuestions(items);
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        this.ui?.message("已复制问题列表。");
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
