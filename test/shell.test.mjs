import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from '../src/shell.ts';

const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');

function freshRunDir() {
  return mkdtempSync(join(tmpdir(), 'ersi-shell-'));
}

test('captures stdout and exit code', async () => {
  const r = await runCli({ bin: 'llmrsi', args: ['metrics', '--json'], runDir: freshRunDir(), env: { LLM_RSI: fakeRoot } });
  assert.equal(r.exitCode, 0);
  assert.ok(r.stdout.includes('ok'));
});

test('propagates nonzero exit', async () => {
  const r = await runCli({ bin: 'llmrsi', args: [], runDir: freshRunDir(), env: { LLM_RSI: fakeRoot, FAKE_LLMRSI_CASE: 'exit3' } });
  assert.equal(r.exitCode, 3);
});

test('detects truncated flag', async () => {
  const r = await runCli({ bin: 'llmrsi', args: [], runDir: freshRunDir(), env: { LLM_RSI: fakeRoot, FAKE_LLMRSI_CASE: 'truncated' } });
  assert.equal(r.truncated, true);
});

test('receipt has no credential values', async () => {
  const r = await runCli({ bin: 'llmrsi', args: [], runDir: freshRunDir(), env: { LLM_RSI: fakeRoot, FAKE_SECRET: 's3cr3t' } });
  const receipt = readFileSync(r.receiptPath, 'utf8');
  assert.ok(receipt.includes('FAKE_SECRET'), 'receipt records env key name');
  assert.ok(!receipt.includes('s3cr3t'), 'receipt must not contain credential value');
});

test('timeout kills process', async () => {
  const r = await runCli({ bin: 'llmrsi', args: [], runDir: freshRunDir(), env: { LLM_RSI: fakeRoot, FAKE_LLMRSI_CASE: 'hang' }, timeoutMs: 300 });
  assert.equal(r.exitCode, 'timeout');
});
