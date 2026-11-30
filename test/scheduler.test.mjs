import { test } from 'node:test';
import assert from 'node:assert/strict';
import { schedule } from '../src/scheduler.ts';

const s0 = { queue: ['c1', 'c2'], winsInARow: {}, pendingConfirm: null };

test('WIN keeps candidate at head with pendingConfirm', () => {
  const s = schedule(s0, 'c1', 'WIN');
  assert.deepEqual(s.queue, ['c1', 'c2']);
  assert.equal(s.pendingConfirm, 'c1');
  assert.equal(s.winsInARow['c1'], 1);
  assert.notEqual(s, s0, 'pure: returns new object');
});

test('win then ACCEPT dequeues and clears', () => {
  const s1 = schedule(s0, 'c1', 'WIN');
  const s2 = schedule(s1, 'c1', 'ACCEPT');
  assert.deepEqual(s2.queue, ['c2']);
  assert.equal(s2.pendingConfirm, null);
  assert.equal(s2.winsInARow['c1'], 0);
});

test('win then STRONG_ACCEPT dequeues and clears', () => {
  const s1 = schedule(s0, 'c1', 'WIN');
  const s2 = schedule(s1, 'c1', 'STRONG_ACCEPT');
  assert.deepEqual(s2.queue, ['c2']);
  assert.equal(s2.pendingConfirm, null);
});

test('win then MARGINAL voids pendingConfirm', () => {
  const s1 = schedule(s0, 'c1', 'WIN');
  const s2 = schedule(s1, 'c1', 'MARGINAL');
  assert.deepEqual(s2.queue, ['c2']);
  assert.equal(s2.pendingConfirm, null);
  assert.equal(s2.winsInARow['c1'], 0);
});

test('ROLLBACK dequeues', () => {
  const s = schedule(s0, 'c1', 'ROLLBACK');
  assert.deepEqual(s.queue, ['c2']);
  assert.equal(s.pendingConfirm, null);
});

test('empty queue stays empty', () => {
  const s = schedule({ queue: [], winsInARow: {}, pendingConfirm: null }, 'c1', 'ROLLBACK');
  assert.deepEqual(s.queue, []);
});
