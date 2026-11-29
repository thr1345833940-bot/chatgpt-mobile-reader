import { translator } from '../src/i18n/index.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationIndex, parseBranch, type BranchMessage, type Turn } from '../src/chatgpt/index.ts';
import { endedNormally } from '../src/audio/engine.ts';
import { readBody } from '../src/audio/capture.ts';
import { combineQuestions, quoteOffset, timeLabel } from '../src/reading/inbox.ts';
import { speechWeight } from '../src/reading/mapper.ts';

function turn(order: number, suffix = ''): Turn {
  const user = 'question-' + order;
  const id = 'answer-' + order + suffix;
  return { order, key: String(order), user: { id: user, nativeId: user, text: user, state: 'ready' },
    answer: { id, nativeId: id, text: id, state: 'ready' } };
}

test('uses the active parent chain and rejects missing or cyclic ancestry', () => {
  const mapping = {
    root: { parent: null },
    prompt: { parent: 'root', message: { author: { role: 'user' }, content: { parts: ['问题'] } } },
    assistant: { parent: 'prompt', message: { author: { role: 'assistant' }, content: { parts: ['答案'] } } },
    other: { parent: 'prompt', message: { author: { role: 'assistant' }, content: { parts: ['另一分支'] } } },
  };
  assert.deepEqual(parseBranch({ mapping, current_node: 'assistant' })?.map(message => message.id), ['prompt', 'assistant']);
  assert.equal(parseBranch({ mapping: { ...mapping, root: { parent: 'assistant' } }, current_node: 'assistant' }), undefined);
  assert.equal(parseBranch({ mapping: { assistant: mapping.assistant }, current_node: 'assistant' }), undefined);
});

test('keeps unmounted turns in sequence, refuses to jump a gap, and invalidates changed suffix', () => {
  const index = new ConversationIndex();
  index.update([turn(4), turn(5)], false, false);
  index.update([turn(16), turn(17)], false, true);
  assert.deepEqual(index.rows.map(row => row.id), ['answer-4', 'answer-5', 'answer-16', 'answer-17']);
  assert.deepEqual(index.step('answer-5', 1), { kind: 'gap' });
  assert.deepEqual(index.step('answer-17', 1), { kind: 'end' });
  index.update([turn(5, '-edit'), turn(6, '-edit')], false, false);
  assert.deepEqual(index.rows.map(row => row.id), ['answer-4', 'answer-5-edit', 'answer-6-edit']);
  assert.equal(index.invalidated('answer-17', 0), true);
  assert.equal(index.invalidated('answer-4', 0), false);
});

test('only labels an already fetched graph as complete when the DOM verifies the active branch', () => {
  const index = new ConversationIndex();
  const turns = Array.from({ length: 120 }, (_, id) => turn(id));
  const branch = turns.flatMap(({ user, answer }): BranchMessage[] => [
    { ...user!, role: 'user' }, { ...answer!, role: 'assistant' },
  ]);
  index.offer(branch);
  index.update(turns.slice(-5), false, true);
  assert.equal(index.complete, true);
  assert.equal(index.rows.length, 120);
  assert.deepEqual(index.step('answer-118', 1), { kind: 'track', row: index.rows[119] });
  index.update([turn(118), turn(119, '-branch')], false, true);
  assert.equal(index.complete, false);
  assert.equal(index.get('answer-119'), undefined);
});

test('completion needs a trustworthy EOF and does not accept a shortened track', () => {
  assert.equal(endedNormally(618, 618, 618, true), true);
  assert.equal(endedNormally(33, 33, 618, true), false);
  assert.equal(endedNormally(33, 33, 0, false), false);
  assert.equal(endedNormally(23, 45, 45, true), false);
  assert.equal(endedNormally(0.3, 0.3, 0, true), true);
});

test('stream retention rejects short declared length and leaves the native tee readable on copy cancel', async () => {
  const wrongSize = new Response('123', { headers: { 'Content-Length': '4' } });
  await assert.rejects(readBody(wrongSize, 1024, new AbortController().signal), /incomplete/);
  const source = new Response('retained independently');
  const controller = new AbortController();
  const retained = readBody(source.clone(), 1024, controller.signal);
  controller.abort();
  await assert.rejects(retained, { name: 'AbortError' });
  assert.equal(await source.text(), 'retained independently');
});

test('a repeated quote prefers its original context and question exports include annotations', () => {
  const excerpt = '片段';
  const text = '开始片段一，中间有一段文字，另一处片段二';
  assert.equal(quoteOffset(text, { exact: excerpt, offset: 0, before: '另一处', after: '二' }), text.lastIndexOf(excerpt));
  assert.equal(timeLabel(3723), '1:02:03');
  assert.equal(combineQuestions([{ id: 'a', answerId: 'answer', title: '问题', note: '我的批注',
    created: 12, seconds: 75, quote: { exact: excerpt, offset: 0, before: '', after: '' } }], translator('zh-CN')),
  '1. 问题（1:15）\n> 片段\n我的批注');
});

test('paragraph weights account for multilingual text, digits and pauses', () => {
  assert.equal(speechWeight(''), 0);
  assert.ok(speechWeight('中文。日本語？') > speechWeight('中文'));
  assert.ok(speechWeight('123,567.') > speechWeight('123'));
  assert.ok(speechWeight('an explanation') > speechWeight('an'));
});
