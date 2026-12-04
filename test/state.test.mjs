import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, ensureRunDir, loadState, saveState } from '../src/state.ts';

function freshRunDir() {
  return mkdtempSync(join(tmpdir(), 'ersi-state-'));
}

const sampleState = {
  runId: '20261130-000000-demo',
  phase: 'running',
  round: 1,
  step: 'filter',
  queue: ['c1'],
  winsInARow: {},
  pendingConfirm: null,
  rounds: [],
  paused: null,
  steps: 0,
};

test('ensureRunDir creates run dir', async () => {
  const root = freshRunDir();
  const runId = '20261130-000001-demo';
  const dir = await ensureRunDir(root, runId);
  assert.ok(statSync(dir).isDirectory(), 'run dir exists');
  assert.equal(dir, join(root, runId));
});

test('saveState roundtrip', async () => {
  const runDir = await ensureRunDir(freshRunDir(), '20261130-000002-demo');
  await saveState(runDir, sampleState);
  const loaded = await loadState(runDir);
  assert.deepEqual(loaded, sampleState);
});

test('loadState missing file returns null', async () => {
  const runDir = await ensureRunDir(freshRunDir(), '20261130-000003-demo');
  assert.equal(await loadState(runDir), null);
});

test('loadState 旧文件缺 steps/finishedAt → 缺省 0/undefined，不抛错', async () => {
  const runDir = await ensureRunDir(freshRunDir(), '20261130-000004-demo');
  const legacy = {
    runId: 'x',
    phase: 'paused',
    round: 1,
    step: 'filter',
    queue: [],
    winsInARow: {},
    pendingConfirm: null,
    rounds: [],
    paused: null,
  };
  await atomicWrite(join(runDir, 'state.json'), `${JSON.stringify(legacy)}\n`);
  const loaded = await loadState(runDir);
  assert.equal(loaded.steps, 0, 'steps 缺省为 0');
  assert.equal(loaded.finishedAt, undefined, 'finishedAt 缺省为 undefined');
});

test('atomicWrite no partial file on failure', async () => {
  const dir = freshRunDir();
  // 目标路径预先存在为目录 → rename 必失败
  const target = join(dir, 'occupied');
  mkdirSync(target);
  await assert.rejects(atomicWrite(target, 'data'));
  // 无 <file>.tmp 残留
  assert.ok(!existsSync(`${target}.tmp`), 'no tmp residue');
  assert.deepEqual(readdirSync(dir), ['occupied'], 'dir unchanged');
});
