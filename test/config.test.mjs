import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultThresholds, loadProfile, resolveLlmRsiPath, sha256File, sha256Text } from '../src/config.ts';

test('default thresholds pinned to M5 spec', () => {
  const t = defaultThresholds();
  assert.equal(t.noisePct, 2);
  assert.deepEqual(t.adopt, { prefillPct: 4, engramPct: 3, decodePct: 2 });
  assert.deepEqual(t.rollbackPct, { prefill: 5, decode: 2 });
  assert.equal(t.confirmRuns, 2);
  assert.deepEqual(t.hardFloor, { successRate: 0.99, kvUsageMax: 0.85, crossSideDegradationMaxPct: 5 });
});

test('resolveLlmRsiPath env override and default', () => {
  assert.equal(resolveLlmRsiPath({ ERSI_LLM_RSI: '/x' }), '/x');
  const def = resolveLlmRsiPath({});
  assert.ok(def.endsWith('/llm-rsi'), 'default resolves to ../llm-rsi absolutized');
  assert.ok(!def.startsWith('..'), 'default is absolute');
});

test('loadProfile loads sample and rejects unknown', () => {
  const p = loadProfile('dsv41flash');
  assert.equal(p.name, 'dsv41flash');
  assert.equal(p.isolated, true);
  // 真实三件套靶机（llm-rsi docs/topology-pd-dsv41flash.md §服务表）
  assert.deepEqual(p.pods, { prefill: 'test_dsv41flash_prefill_99', decode: 'test_dsv41flash_decode_99' });
  assert.equal(p.benchMinutes, 20);
  assert.equal(p.metricsSource, 'terminal');
  assert.deepEqual(p.emulatorExtraArgs, ['--multiplier', '1.55', '--agent']);
  assert.equal(p.piModel, 'wizard-local/gpt-6-luna');
  assert.throws(() => loadProfile('no-such-target'));
});

test('sha256File stable and differs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-sha-'));
  const f = join(dir, 'a.txt');
  writeFileSync(f, 'hello');
  const h1 = await sha256File(f);
  const h2 = await sha256File(f);
  assert.equal(h1, h2);
  writeFileSync(f, 'hello!');
  assert.notEqual(await sha256File(f), h1);
});

test('sha256Text deterministic', () => {
  assert.equal(sha256Text('abc'), sha256Text('abc'));
  assert.notEqual(sha256Text('abc'), sha256Text('abd'));
  assert.equal(sha256Text('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
