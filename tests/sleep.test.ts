import assert from 'node:assert/strict';
import test from 'node:test';
import type { Playback } from '../src/audio/engine.ts';
import { SleepTimer } from '../src/audio/sleep.ts';

function playback(phase: Playback['phase'] = 'playing', serial = 1): Playback {
  return {
    ticket: { serial, conversation: 'conversation', id: 'response-' + serial },
    phase, position: 12, duration: 40, seekEnd: 40, rate: 1, download: false,
  };
}

test('sleep timeout pauses only when the wall-clock deadline elapses', () => {
  const timer = new SleepTimer();
  assert.equal(timer.start(30, 'immediate', 1_000), true);
  assert.deepEqual(timer.view(1_001), { kind: 'countdown', seconds: 1800 });
  assert.equal(timer.observe(playback(), 1_800_999), false);
  assert.equal(timer.observe(playback(), 1_801_000), true);
  assert.deepEqual(timer.view(), { kind: 'stopped' });
  assert.equal(timer.allowsAutomatic, false);
  assert.equal(timer.observe(playback('paused'), 1_801_010), false);
  timer.clear();
  assert.equal(timer.allowsAutomatic, true);
});

test('finish mode protects only the response active at expiry and disallows the next track', () => {
  const timer = new SleepTimer();
  timer.start(30, 'finish', 0);
  assert.equal(timer.observe(playback('ended', 1), 1_650_000), false);
  assert.equal(timer.allowsAutomatic, true);
  assert.equal(timer.observe(playback('buffering', 2), 1_800_001), false);
  assert.deepEqual(timer.view(), { kind: 'finishing' });
  assert.equal(timer.allowsAutomatic, false);
  assert.equal(timer.observe(playback('playing', 2), 1_810_000), false);
  assert.equal(timer.observe(playback('ended', 2), 1_840_000), false);
  assert.deepEqual(timer.view(), { kind: 'stopped' });
});

test('an expired finish timer cannot continue from a completed or paused response', () => {
  for (const phase of ['ended', 'paused', 'blocked', 'error'] as const) {
    const timer = new SleepTimer();
    timer.start(1, 'finish', 0);
    assert.equal(timer.observe(playback(phase), 60_000), true, phase);
    assert.equal(timer.allowsAutomatic, false);
  }
});

test('invalid and cancelled timers cannot stop playback', () => {
  const timer = new SleepTimer();
  for (const value of [0, -30, 3.5, 721, NaN, Infinity]) {
    assert.equal(timer.start(value, 'finish', 0), false);
  }
  timer.start(720, 'finish', 0);
  timer.clear();
  assert.equal(timer.observe(playback(), Number.MAX_SAFE_INTEGER), false);
  assert.deepEqual(timer.view(), { kind: 'off' });
});
