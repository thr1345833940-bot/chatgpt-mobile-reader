export interface Message {
  id: string;
  nativeId?: string;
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

/** Use only a proven parent chain on the current native branch. */
export function parseBranch(value: unknown): BranchMessage[] | undefined {
  const envelope = record(value);
  const graph = record(envelope?.data) ?? record(envelope?.conversation) ?? envelope;
  const mapping = record(graph?.mapping);
  const current = graph?.current_node ?? graph?.currentNode;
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
    const role = record(message?.author)?.role;
    const hidden = record(message?.metadata)?.is_visually_hidden_from_conversation;
    const content = record(message?.content);
    let sample = '';
    if (Array.isArray(content?.parts)) {
      for (const part of content.parts) {
        if (typeof part === 'string') sample += part.slice(0, 650 - sample.length) + ' ';
        if (sample.length >= 650) break;
      }
    }
    const text = summarize(sample);
    const display = !hidden && (!message?.recipient || message.recipient === 'all')
      && (!message?.channel || message.channel === 'final');
    if (display && (role === 'user' || (role === 'assistant' && text))) {
      const id = typeof message?.id === 'string' ? message.id : key;
      const status = message?.status;
      const state = status === 'in_progress' || status === 'streaming' ? 'generating'
        : status === 'failed' || status === 'cancelled' ? 'unavailable' : 'ready';
      branch.push({ id, nativeId: id, text, role, state });
    }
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
        id: item.user.id, userId: item.user.id, title: item.user.text || '附件或空白提问',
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
        title: latestUser?.title || item.answer.text || '回答',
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

function changed(before: Turn, after: Turn): boolean {
  if (before.key !== after.key) return true;
  if (before.user && after.user && (before.user.id !== after.user.id || before.user.text !== after.user.text)) return true;
  if (!before.answer || !after.answer) return Boolean(before.answer && after.user);
  if (before.answer.id !== after.answer.id) return true;
  return before.answer.state === 'ready' && after.answer.state === 'ready'
    && before.answer.text !== after.answer.text;
}

export class ConversationIndex {
  private observed = new Map<number, Turn>();
  private branch?: BranchMessage[];
  private graphPositions?: Map<string, number>;
  private invalid = new Map<string, number>();
  private lastConfirmed?: string;
  revision = 0;
  rows: Row[] = [];
  complete = false;
  newest = false;
  busy = false;

  reset(): void {
    this.observed.clear();
    this.branch = this.graphPositions = undefined;
    this.invalid.clear();
    this.lastConfirmed = undefined;
    this.revision = 0;
    this.rows = [];
    this.complete = this.newest = this.busy = false;
  }

  offer(branch: BranchMessage[]): void {
    this.branch = branch;
    this.graphPositions = new Map(branch.map((message, index) => [message.id, index]));
  }

  update(turns: Turn[], busy: boolean, newest: boolean): void {
    this.busy = busy;
    this.newest = newest;
    const visible = turns.flatMap(turn => [turn.user, turn.answer].filter((item): item is Message => Boolean(item)));
    const ids = new Set(visible.map(message => message.id));
    const ordered = turns.every((turn, index) => turn.order !== undefined
      && (index === 0 || turn.order > turns[index - 1].order!));
    if (ordered) {
      const changedAt = turns.find(turn => {
        const previous = this.observed.get(turn.order!);
        return previous && changed(previous, turn);
      })?.order;
      if (changedAt !== undefined) {
        this.revision++;
        const stillMounted = new Set(turns.map(turn => turn.order));
        const visibleById = new Map(visible.map(message => [message.id, message]));
        for (const [position, old] of this.observed) {
          if (position < changedAt) continue;
          const current = old.answer && visibleById.get(old.answer.id);
          if (old.answer && (!current || (old.answer.state === 'ready' && old.answer.text !== current.text))) {
            this.invalid.set(old.answer.id, this.revision);
            if (old.answer.id === this.lastConfirmed) this.lastConfirmed = undefined;
          }
          if (!stillMounted.has(position)) this.observed.delete(position);
        }
        this.branch = this.graphPositions = undefined;
      }
      for (const turn of turns) this.observed.set(turn.order!, turn);
      // Limit stale, detached metadata in exceptionally large chats.
      while (this.observed.size > 4000) this.observed.delete(this.observed.keys().next().value!);
      while (this.invalid.size > 4000) this.invalid.delete(this.invalid.keys().next().value!);
    }

    if (newest && !busy && turns.length) this.lastConfirmed = [...turns].reverse().find(turn => turn.answer)?.answer?.id;
    const positions = this.graphPositions;
    const matches = visible.map(message => positions?.get(message.nativeId ?? message.id) ?? -1);
    const aligned = matches.length > 0 && matches.every((position, index) => position >= 0
      && (index === 0 || position > matches[index - 1]));
    if (positions && visible.some((message, index) => message.nativeId && matches[index] < 0)) {
      this.branch = this.graphPositions = undefined;
    }

    this.complete = Boolean(this.branch && aligned && !busy);
    if (this.complete && this.branch) {
      const byId = new Map(visible.map(message => [message.id, message]));
      const path = this.branch.map((message, order): Turn => ({
        key: message.id, order,
        [message.role === 'user' ? 'user' : 'answer']: byId.get(message.id) ?? message,
      }));
      this.rows = addRows(path, ids, busy);
      return;
    }

    const source = ordered && this.observed.size
      ? [...this.observed.values()].sort((first, second) => first.order! - second.order!) : turns;
    this.rows = addRows(source, ids, busy);
  }

  get(id: string): Row | undefined {
    return this.rows.find(row => row.id === id || row.userId === id);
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
      if (candidate.answer?.state === 'generating' || (!candidate.answer && this.busy)) return { kind: 'generating' };
      // A visible answer with no supported native Read Aloud action deserves an explicit stop.
      if (candidate.answer?.state === 'unavailable') return { kind: 'gap' };
    }
    if (direction === 1 && this.busy) return { kind: 'generating' };
    if (this.complete || (direction === 1 && row.id === this.lastConfirmed)) return { kind: 'end' };
    return { kind: 'gap' };
  }
}
