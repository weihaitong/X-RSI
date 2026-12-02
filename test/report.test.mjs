import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { renderParetoHtml, renderSummary } from '../src/report.ts';

const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');

function fixtureRunDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-report-'));
  const round = (n, verdict, { ttft = 1800, tps = 900, kv = 33_000_000, restored = false } = {}) => {
    const rd = join(dir, 'rounds', String(n));
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(rd, 'candidate.bench.json'), JSON.stringify({ ttft_ms: { p50: ttft }, output_tokens_per_s: tps }));
    writeFileSync(join(rd, 'candidate.metrics.json'), JSON.stringify({ cache: { kvCapacityTokens: kv } }));
    writeFileSync(join(rd, 'judge.json'), JSON.stringify({ verdict, deltas: [{ metric: 'prefillMsPer1k', pctChange: -17.88 }] }));
    return { round: n, candidateId: `c${n}`, verdict, restored };
  };
  const state = {
    runId: '20261130-000000-demo',
    phase: 'completed',
    round: 4,
    step: 'baseline',
    queue: [],
    winsInARow: {},
    pendingConfirm: null,
    paused: null,
    rounds: [round(1, 'STRONG_ACCEPT'), round(2, 'ROLLBACK', { restored: true }), round(3, 'WIN')],
  };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  return dir;
}

test('summary lists rounds with verdicts', async () => {
  const md = await renderSummary(fixtureRunDir());
  assert.ok(md.includes('STRONG ACCEPT'));
  assert.ok(md.includes('ROLLBACK'));
  assert.ok(md.includes('ACCEPT (1/2)'), 'WIN rendered as ACCEPT (1/2)');
  assert.ok(md.includes('-17.88%'));
  assert.ok(md.includes('completed'));
});

test('pareto html single-file offline', async () => {
  const { path } = await renderParetoHtml(fixtureRunDir(), fakeRoot);
  const html = readFileSync(path, 'utf8');
  assert.ok(html.includes('<canvas'), 'has canvas');
  assert.ok(!/src\s*=\s*["']https?:\/\//.test(html), 'no network script src');
  assert.ok(html.includes('ChartStub'), 'chart.js inlined');
});

test('pareto html has three series', async () => {
  const { path } = await renderParetoHtml(fixtureRunDir(), fakeRoot);
  const html = readFileSync(path, 'utf8');
  assert.ok(html.includes('TTFT p50'));
  assert.ok(html.includes('吞吐'));
  assert.ok(html.includes('KV 容量'));
});

test('pareto html escapes script-breaking content (candidate id / runId XSS)', async () => {
  const dir = fixtureRunDir();
  // 恶意候选 id（可经 Pi 提议进入 plan）与恶意 runId
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  state.runId = '20261130-000000-<script>alert(1)</script>';
  state.rounds[0].candidateId = '</script><script>alert(2)</script>';
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const { path } = await renderParetoHtml(dir, fakeRoot);
  const html = readFileSync(path, 'utf8');
  assert.ok(!html.includes('</script><script>'), 'no script-break via candidate id');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'no script injection via runId');
  assert.ok(html.includes('\\u003c/script>'), 'labels escaped as \\u003c');
});
