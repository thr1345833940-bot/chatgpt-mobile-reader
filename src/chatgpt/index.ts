import { keepObservedMessages, ObservedWindows, turnReplaced } from './windows.ts';

export interface Message {
  id: string;
  nativeId?: string;
  nativeIds?: string[];
  text: string;
  state: 'ready' | 'generating' | 'unavailable';
}

export interface Turn {
  key: string;
  order?: number;
  user?: Message;
  answer?: Message;
}

export interface BranchMessage extends Message {
  role: 'user' | 'assistant';
}

export interface Row {
  id: string;
  userId?: string;
  answer?: Message;
  title: string;
  number: number;
  group: number;
  order?: number;
  rank: number;
  mounted: boolean;
}

type JsonRecord = Record<string, unknown>;

export function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined;
}

export function summarize(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 130 ? clean.slice(0, 129) + '…' : clean;
}

function visibleMessage(message: JsonRecord | undefined, id: string): BranchMessage | undefined {
  const role = record(message?.author)?.role;
  const metadata = record(message?.metadata);
  if ((role !== 'user' && role !== 'assistant') || metadata?.is_visually_hidden_from_conversation
      || metadata?.is_user_system_message || (message?.recipient && message.recipient !== 'all')
      || (message?.channel && message.channel !== 'final')) return;
  const parts = record(message?.content)?.parts;
  let sample = '';
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (typeof part === 'string') sample += part.slice(0, 650 - sample.length) + ' ';
      if (sample.length >= 650) break;
    }
  }
  const text = summarize(sample);
  if (role === 'assistant' && !text) return;
  const status = message?.status;
  const state = status === 'in_progress' || status === 'streaming' ? 'generating'
    : status === 'failed' || status === 'cancelled' ? 'unavailable' : 'ready';
  return { id, nativeId: id, text, role, state };
}

export interface MessagePage {
  before: string | null;
  earlier?: string | null;
  messages: BranchMessage[];
}

export type HistoryUpdate =
  | { kind: 'branch'; branch: BranchMessage[] }
  | { kind: 'page'; page: MessagePage };

/** Accept the older-page cursor and the explicit end flag used by the native message list. */
export function parseMessagePage(value: unknown, before: string | null): MessagePage | undefined {
  const wrapper = record(value);
  const page = record(wrapper?.data) ?? wrapper;
  if (!Array.isArray(page?.messages) || page.messages.length > 6_000) return;
  const info = record(page.page_info ?? page.pageInfo);
  if (!info) return;
  const hasEarlier = info.has_previous_page ?? info.hasPreviousPage;
  const cursor = info.start_cursor ?? info.startCursor;
  const earlier = hasEarlier === false ? null
    : hasEarlier === true && typeof cursor === 'string' && cursor && cursor !== before ? cursor : undefined;
  const entries = page.messages.flatMap(raw => {
    const message = record(raw);
    if (typeof message?.id !== 'string' || !message.id) return [];
    const parsed = visibleMessage(message, message.id);
    return parsed ? [{ parsed, time: message.create_time }] : [];
  });
  if (entries.every(entry => typeof entry.time === 'number' && Number.isFinite(entry.time))) {
    entries.sort((a, b) => Number(a.time) - Number(b.time));
  }
  return { before, earlier, messages: entries.map(entry => entry.parsed) };
}

interface NativePath {
  branch: BranchMessage[];
  positions: Map<string, number>;
  complete: boolean;
}

function nativePath(branch: BranchMessage[], complete: boolean): NativePath {
  return { branch, positions: new Map(branch.map((message, index) => [message.id, index])), complete };
}

function joinMessagePages(pages: Map<string | null, MessagePage>): NativePath | undefined {
  const chain: MessagePage[] = [];
  const visited = new Set<string | null>();
  let cursor: string | null = null;
  let complete = false;
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const page = pages.get(cursor);
    if (!page) break;
    chain.push(page);
    if (page.earlier === null) { complete = true; break; }
    if (page.earlier === undefined) break;
    cursor = page.earlier;
  }
  const branch: BranchMessage[] = [];
  const ids = new Set<string>();
  for (const page of chain.reverse()) {
    for (const message of page.messages) {
      if (ids.has(message.id)) continue;
      ids.add(message.id);
      branch.push(message);
      if (branch.length >= 12_000) return nativePath(branch, false);
    }
  }
  return branch.length ? nativePath(branch, complete) : undefined;
}

/** Use only a proven parent chain on the current native branch. */
export function parseBranch(value: unknown): BranchMessage[] | undefined {
  const envelope = record(value);
  const graph = record(envelope?.data) ?? record(envelope?.conversation) ?? envelope;
  const mapping = record(graph?.mapping);
  const current = graph?.current_node ?? graph?.currentNode ?? graph?.current_node_id;
  if (!mapping || typeof current !== 'string') return;

  const branch: BranchMessage[] = [];
  const seen = new Set<string>();
  let key: string | null = current;
  while (key !== null) {
    if (seen.has(key) || seen.size >= 12_000 || !Object.hasOwn(mapping, key)) return;
    seen.add(key);
    const node: JsonRecord | undefined = record(mapping[key]);
    if (!node || (node.parent !== null && typeof node.parent !== 'string')) return;
    const message = record(node.message);
    const parsed = visibleMessage(message, typeof message?.id === 'string' ? message.id : key);
    if (parsed) branch.push(parsed);
    key = node.parent;
  }
  return branch.reverse();
}

function addRows(items: Turn[], mounted: Set<string>, busy: boolean): Row[] {
  const rows: Row[] = [];
  let group = 0;
  let previousOrder: number | undefined;
  let latestUser: Row | undefined;
  for (const item of items) {
    if (previousOrder !== undefined && item.order !== undefined && item.order > previousOrder + 1) {
      group++;
      latestUser = undefined;
    }
    previousOrder = item.order;
    if (item.user) {
      latestUser = {
        id: item.user.id, userId: item.user.id, title: item.user.text,
        number: rows.length + 1, group, order: item.order, rank: rows.length,
        mounted: mounted.has(item.user.id),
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
        id: item.answer.id, answer: item.answer, userId: latestUser?.userId,
        title: latestUser?.title ?? item.answer.text,
        number: rows.length + 1, group, order: item.order, rank: rows.length,
        mounted: mounted.has(item.answer.id),
      });
    }
  }
  if (busy) {
    const latest = rows.at(-1);
    if (latest?.answer?.state === 'unavailable' && mounted.has(latest.id)) {
      latest.answer = { ...latest.answer, state: 'generating' };
    }
  }
  return rows;
}

export class ConversationIndex {
  private observed = new Map<number, Turn>();
  private windows = new ObservedWindows();
  private graph?: NativePath;
  private pages = new Map<string | null, MessagePage>();
  private paged?: NativePath;
  private invalid = new Map<string, number>();
  private lastConfirmed?: string;
  revision = 0;
  rows: Row[] = [];
  complete = false;
  busy = false;

  reset(): void {
    this.observed.clear();
    this.windows.clear();
    this.dropNativeHistory();
    this.invalid.clear();
    this.lastConfirmed = undefined;
    this.revision = 0;
    this.rows = [];
    this.complete = this.busy = false;
  }

  offer(branch: BranchMessage[]): void {
    this.graph = nativePath(branch, true);
  }

  offerPage(page: MessagePage): void {
    this.pages.set(page.before, page);
    if (this.pages.size > 64) {
      const oldestRequest = [...this.pages.keys()].find(cursor => cursor !== null);
      if (oldestRequest !== undefined) this.pages.delete(oldestRequest);
    }
    this.paged = joinMessagePages(this.pages);
  }

  private dropNativeHistory(): void {
    this.graph = this.paged = undefined;
    this.pages.clear();
  }

  private invalidate(removed: Iterable<Turn>, visible: Message[]): void {
    this.revision++;
    const visibleById = new Map(visible.map(message => [message.id, message]));
    for (const old of removed) {
      const current = old.answer && visibleById.get(old.answer.id);
      if (old.answer && (!current || (old.answer.state === 'ready' && old.answer.text !== current.text))) {
        this.invalid.set(old.answer.id, this.revision);
        if (old.answer.id === this.lastConfirmed) this.lastConfirmed = undefined;
      }
    }
    while (this.invalid.size > 4000) this.invalid.delete(this.invalid.keys().next().value!);
    this.dropNativeHistory();
  }

  update(turns: Turn[], busy: boolean, newest: boolean): void {
    this.busy = busy;
    const visible = turns.flatMap(turn => [turn.user, turn.answer].filter((item): item is Message => Boolean(item)));
    const ids = new Set(visible.map(message => message.id));
    const ordered = turns.length > 0 && turns.every((turn, index) => turn.order !== undefined
      && (index === 0 || turn.order > turns[index - 1].order!));
    if (ordered) {
      const changedAt = turns.find(turn => {
        const previous = this.observed.get(turn.order!);
        return previous && turnReplaced(previous, turn);
      })?.order;
      if (changedAt !== undefined) {
        const stillMounted = new Set(turns.map(turn => turn.order));
        const replaced: Turn[] = [];
        for (const [position, old] of this.observed) {
          if (position < changedAt) continue;
          replaced.push(old);
          if (!stillMounted.has(position)) this.observed.delete(position);
        }
        this.invalidate(replaced, visible);
      }
      for (const turn of turns) {
        const position = turn.order!;
        const old = changedAt !== undefined && position >= changedAt ? undefined : this.observed.get(position);
        this.observed.set(position, keepObservedMessages(old, turn));
      }
      while (this.observed.size > 4000) this.observed.delete(this.observed.keys().next().value!);
    } else if (turns.length) {
      const discarded = this.windows.observe(turns);
      if (discarded.length) this.invalidate(discarded, visible);
    }

    // A virtualizer may temporarily expose no turns between windows.
    if (!visible.length) {
      this.rows = this.rows.map(row => ({ ...row, mounted: false }));
      return;
    }
    const source = ordered ? [...this.observed.values()].sort((first, second) => first.order! - second.order!)
      : this.windows.segments.flat();

    const positionIn = (path: NativePath, message: Message) =>
      [message.nativeId ?? message.id, ...message.nativeIds ?? []].map(id => path.positions.get(id)).find(position => position !== undefined);
    if (this.graph && visible.some(message => message.nativeId && positionIn(this.graph!, message) === undefined)) {
      this.graph = undefined;
    }
    const path = [this.graph, this.paged].find(candidate => {
      if (!candidate) return false;
      let previous = -1;
      return visible.every(message => {
        const position = positionIn(candidate, message);
        if (position === undefined || position <= previous) return false;
        previous = position;
        return true;
      });
    });

    this.complete = Boolean(path?.complete && !busy);
    this.lastConfirmed = !busy && path ? [...path.branch].reverse().find(message => message.role === 'assistant')?.id : undefined;
    // Keep DOM rows if the loaded pages cover less of the branch than the scroll scan.
    if (path && !busy && (path.complete || source.every(turn => [turn.user, turn.answer]
      .every(message => !message || path.positions.has(message.nativeId ?? message.id))))) {
      const byId = new Map(visible.flatMap(message => [message.id, ...message.nativeIds ?? []].map(id => [id, message] as const)));
      const pathTurns = path.branch.map((message, order): Turn => ({
        key: message.id, order,
        [message.role === 'user' ? 'user' : 'answer']: { ...byId.get(message.id) ?? message, id: message.id, nativeId: message.id },
      }));
      this.rows = addRows(pathTurns, new Set(byId.keys()), busy);
      return;
    }
    if (ordered) this.rows = addRows(source, ids, busy);
    else {
      this.rows = [];
      for (const [segment, window] of this.windows.segments.entries()) {
        for (const row of addRows(window, ids, busy)) {
          this.rows.push({ ...row, group: segment, number: this.rows.length + 1, rank: this.rows.length });
        }
      }
    }
  }

  get evidenceKey(): string {
    return JSON.stringify([this.complete, this.busy, this.rows.map(row => [row.id, row.group, row.mounted, row.answer?.state])]);
  }

  get(id: string): Row | undefined {
    return this.rows.find(row => row.id === id || row.userId === id || row.answer?.nativeIds?.includes(id));
  }

  invalidated(id: string, since: number): boolean {
    return (this.invalid.get(id) ?? 0) > since;
  }

  step(id: string, direction: -1 | 1): { kind: 'track'; row: Row } | { kind: 'end' | 'gap' | 'generating' } {
    const row = this.get(id);
    if (!row) return { kind: 'gap' };
    for (let index = row.rank + direction; index >= 0 && index < this.rows.length; index += direction) {
      const candidate = this.rows[index];
      if (row.group !== candidate.group) return { kind: 'gap' };
      if (candidate.answer?.state === 'ready') return { kind: 'track', row: candidate };
      if (candidate.answer?.state === 'generating' || !candidate.answer) return { kind: 'generating' };
      // A visible answer with no supported native Read Aloud action deserves an explicit stop.
      if (candidate.answer?.state === 'unavailable') return { kind: 'gap' };
    }
    if (direction === 1 && this.busy) return { kind: 'generating' };
    if (this.complete || (direction === 1 && row.id === this.lastConfirmed)) return { kind: 'end' };
    return { kind: 'gap' };
  }
}
