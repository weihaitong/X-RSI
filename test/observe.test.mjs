import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { observe } from '../src/observe.ts';

const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');

function freshRunDir() {
  return mkdtempSync(join(tmpdir(), 'ersi-observe-'));
}

function withEnv(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return fn().finally(() => {
    for (const k of Object.keys(env)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test('serial order snapshot→metrics→topo→params', async () => {
  await withEnv({ LLM_RSI: fakeRoot }, async () => {
    const runDir = freshRunDir();
    const log = join(runDir, 'calls.log');
    await withEnv({ FAKE_LOG: log }, () => observe(runDir));
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => c[0]), ['snapshot', 'metrics', 'topo', 'params']);
  });
});

test('artifacts written to observe/', async () => {
  await withEnv({ LLM_RSI: fakeRoot }, async () => {
    const runDir = freshRunDir();
    const obs = await observe(runDir);
    assert.equal(obs.files.length, 4);
    for (const name of ['snapshot', 'metrics', 'topo', 'params']) {
      const f = join(runDir, 'observe', `${name}.json`);
      assert.ok(existsSync(f), `${name}.json exists`);
      assert.ok(readFileSync(f, 'utf8').includes('ok'));
    }
    assert.deepEqual(obs.errors, []);
  });
});

test('single failure recorded, others continue', async () => {
  await withEnv({ LLM_RSI: fakeRoot }, async () => {
    const runDir = freshRunDir();
    const obs = await withEnv({ FAKE_FAIL_ON: 'topo' }, () => observe(runDir));
    assert.equal(obs.errors.length, 1);
    assert.equal(obs.errors[0].cmd, 'topo');
    assert.equal(obs.files.length, 3);
    assert.ok(!existsSync(join(runDir, 'observe', 'topo.json')));
  });
});

test('truncated treated as failure, no file', async () => {
  await withEnv({ LLM_RSI: fakeRoot }, async () => {
    const runDir = freshRunDir();
    const obs = await withEnv({ FAKE_TRUNCATE_ON: 'snapshot' }, () => observe(runDir));
    assert.ok(obs.errors.some((e) => e.cmd === 'snapshot' && e.error.includes('truncated')));
    assert.ok(!existsSync(join(runDir, 'observe', 'snapshot.json')));
    assert.equal(obs.files.length, 3);
  });
});
