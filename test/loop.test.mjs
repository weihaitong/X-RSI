import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runLoop } from '../src/loop.ts';
import { approvePlan, buildPlan } from '../src/plan.ts';
import { loadState } from '../src/state.ts';
import { sha256File } from '../src/config.ts';

const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');
const yamlPath = join(fakeRoot, 'config/targets/dsv41flash.yaml');
const REMOTE_DIR = '/mnt/remote';
const RESULT = `${REMOTE_DIR}/r1.result.jsonl`;

const benchOk = { success_rate: 1, success: { ok: 7500, total: 7500 }, error_breakdown: null, tpot_ms: { p50: 25 }, ttft_ms: { p50: 2380 }, sample_count: 7500 };
const metricsOk = { missingFamilies: [], cache: { kvUsagePct: 20 }, counters: { preemptions: 0 }, kvTransfer: { failedTransfers: 0 } };
const planOut = JSON.stringify({ runId: 'r1', remoteScript: 'echo loadgen-start', manifest: { client: { remoteDir: REMOTE_DIR } } });

function cand(over = {}) {
  return { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'improve ttft', rationale: 'test', ...over };
}

function scripted() {
  const entries = [];
  const calls = [];
  return {
    on(when, opts) {
      const e = { when, ...opts, used: false };
      entries.push(e);
      return this;
    },
    async run(opts) {
      const e = entries.find((x) => !x.used && x.when(opts.bin, opts.args));
      if (!e) throw new Error(`unexpected call: ${opts.bin} ${opts.args.join(' ')}`);
      e.used = true;
      calls.push(`${opts.bin} ${opts.args.join(' ')}`);
      if (e.action) await e.action(opts);
      const stdout = typeof e.stdout === 'function' ? e.stdout() : (e.stdout ?? '');
      return { exitCode: e.exitCode ?? 0, stdout, stderr: '', truncated: e.truncated ?? false, receiptPath: join(opts.runDir, 'logs', 'x.receipt.json') };
    },
    calls,
    unconsumed: () => entries.filter((e) => !e.used),
  };
}

const fakePi = async () => ({ ok: true, output: { narrative: 'deterministic' }, sessionId: 's', logPath: '/tmp/x.log' });

async function setupPlan({ confirmRuns = 2, isolated = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-loop-'));
  const runDir = join(dir, 'run');
  mkdirSync(runDir, { recursive: true });
  const workload = join(dir, 'workload.json');
  writeFileSync(workload, '{}');
  const profile = { name: 'dsv41flash', llmRsiYaml: 'config/targets/dsv41flash.yaml', isolated, thresholds: { confirmRuns } };
  const plan = await buildPlan({
    runId: 'r1', target: 'dsv41flash', profile,
    yamlSha256: await sha256File(yamlPath),
    candidates: [cand()], maxRounds: 2, workloadPath: workload,
  });
  await approvePlan(runDir, plan);
  return { dir, runDir, plan, workload };
}

function deps(over = {}) {
  return { now: () => new Date('2026-11-30T22:00:00'), pi: fakePi, sleepMs: 1, approvalTimeoutMs: 1000, ...over };
}

/** 单臂压测标准脚本序列（每臂注册一份，条目按调用顺序消费）。 */
function benchArm(s, curlValue) {
  s.on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'plan', { stdout: planOut })
    .on((b, a) => b === 'llmrsi' && a[0] === 'gate', { stdout: 'allowed' })
    .on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('loadgen-start'), { stdout: 'started pid 42' })
    .on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('ls -t'), { stdout: `${RESULT}\n` })
    .on((b, a) => b === 'wbterm' && a[0] === 'files', { stdout: 'ok' })
    .on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'record', {
      stdout: '{}',
      action: async (o) => {
        const out = o.args[o.args.indexOf('--out') + 1];
        writeFileSync(join(out, 'r1.bench.json'), JSON.stringify(benchOk));
      },
    })
    .on((b, a) => b === 'llmrsi' && a[0] === 'metrics', { stdout: JSON.stringify(metricsOk) })
    .on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('curl'), {
      stdout: `vllm:prefill_time_per_1000_uncached_tokens ${curlValue}\n`,
    });
}

function applySequence(s, applyStatus = 'APPLIED') {
  s.on((b, a) => b === 'llmrsi' && a[0] === 'apply' && a.includes('--dry-run'), {
    stdout: JSON.stringify({ requestDigest: 'abc123' }),
    action: async (o) => {
      const out = o.args[o.args.indexOf('--out') + 1];
      writeFileSync(join(out, 'script.before.sh'), 'echo restore-baseline\n');
    },
  }).on((b, a) => b === 'llmrsi' && a[0] === 'apply' && a.some((x) => x.startsWith('--confirm-digest')), {
    stdout: '{}',
    action: async (o) => {
      const out = o.args[o.args.indexOf('--out') + 1];
      writeFileSync(join(out, 'apply.json'), JSON.stringify({ status: applyStatus }));
    },
  });
}

test('R3a accept path: full round → STRONG_ACCEPT, no restore', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const s = scripted();
  benchArm(s, 259.65);
  benchArm(s, 213.21);
  applySequence(s);
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: deps({ run: s.run }) });

  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.equal(state.rounds[0].verdict, 'STRONG_ACCEPT');
  assert.equal(state.rounds[0].restored, false);
  assert.ok(!s.calls.some((c) => c.includes('restore-baseline')), 'no restore executed');
});

test('R1 rollback path: judge ROLLBACK → restore invoked', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  benchArm(s, 259.65);
  benchArm(s, 345.1);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: deps({ run: s.run }) });

  const state = await loadState(runDir);
  assert.equal(state.rounds[0].verdict, 'ROLLBACK');
  assert.equal(state.rounds[0].restored, true);
  assert.ok(s.calls.some((c) => c.includes('restore-baseline')), 'restore script executed via wbterm');
  assert.ok(s.calls.some((c) => c.startsWith('llmrsi health')), 'health checked after restore');
});

test('apply ROLLED-BACK → verdict ROLLBACK, bench skipped, no restore', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  benchArm(s, 259.65);
  benchArm(s, 213.21);
  applySequence(s, 'ROLLED-BACK');

  await runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: deps({ run: s.run }) });

  const state = await loadState(runDir);
  assert.equal(state.rounds[0].verdict, 'ROLLBACK');
  assert.equal(state.rounds[0].restored, false);
  const benchPlanCount = s.calls.filter((c) => c.includes('bench plan')).length;
  assert.equal(benchPlanCount, 1, 'candidate bench never planned');
  assert.ok(!s.calls.some((c) => c.includes('restore-baseline')));
});

test('plan digest tampered → fail before any remote command', async () => {
  const { runDir, plan } = await setupPlan();
  const tampered = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  tampered.candidates.push(cand({ id: 'c2' }));
  writeFileSync(join(runDir, 'plan.json'), JSON.stringify(tampered));
  const s = scripted();

  await assert.rejects(runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: deps() }));
  assert.equal(s.calls.length, 0, 'no remote command before digest check');
});

test('truncated=true → step fails, state failed', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  s.on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'plan', { stdout: '{"truncated":true}', truncated: true });

  await assert.rejects(runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: deps() }));
  const state = await loadState(runDir);
  assert.equal(state.phase, 'failed');
});

test('window: 20:30 → exit before any apply, state paused(window)', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  const d = deps({ now: () => new Date('2026-11-30T20:30:00') });

  await runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: { ...d, run: s.run } });

  const state = await loadState(runDir);
  assert.equal(state.phase, 'paused');
  assert.deepEqual(state.paused, { reason: 'window' });
  assert.equal(s.calls.length, 0, 'nothing ran before the window check');
});

test('resume: idempotent artifacts skipped, loop continues', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const roundDir = join(runDir, 'rounds', '1');
  mkdirSync(roundDir, { recursive: true });
  writeFileSync(join(roundDir, 'baseline.bench.json'), JSON.stringify(benchOk));
  writeFileSync(join(roundDir, 'apply.json'), JSON.stringify({ status: 'APPLIED' }));
  writeFileSync(join(roundDir, 'baseline.metrics.json'), JSON.stringify(metricsOk));
  writeFileSync(join(roundDir, 'baseline.raw.prom'), 'vllm:prefill_time_per_1000_uncached_tokens 259.65\n');
  const state = { runId: 'r1', phase: 'paused', round: 1, step: 'candidate', queue: ['c1'], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null };
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));

  const s = scripted();
  benchArm(s, 213.21);

  await runLoop({ runDir, plan, auto: true, llmRsiPath: fakeRoot, deps: deps({ run: s.run }) });

  const st = await loadState(runDir);
  assert.equal(st.phase, 'completed');
  assert.ok(!s.calls.some((c) => c.includes('apply')), 'apply skipped on resume');
  assert.equal(s.calls.filter((c) => c.includes('bench plan')).length, 1, 'baseline bench skipped on resume');
});

test('per-round mode: approval file present → apply proceeds', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1, isolated: false });
  const roundDir = join(runDir, 'rounds', '1');
  mkdirSync(roundDir, { recursive: true });
  writeFileSync(join(roundDir, 'approval.json'), '{}');

  const s = scripted();
  benchArm(s, 259.65);
  benchArm(s, 213.21);
  applySequence(s);

  await runLoop({ runDir, plan, auto: false, llmRsiPath: fakeRoot, deps: deps({ run: s.run }) });
  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.ok(s.calls.some((c) => c.includes('--confirm-digest')), 'apply executed after approval');
});

test('per-round mode: no approval → round SKIPPED with record', async () => {
  const { runDir, plan } = await setupPlan({ isolated: false });
  const s = scripted();
  benchArm(s, 259.65);
  applySequence(s);

  await runLoop({ runDir, plan, auto: false, llmRsiPath: fakeRoot, deps: deps({ run: s.run, approvalTimeoutMs: 50 }) });

  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.equal(state.rounds[0].verdict, 'SKIPPED');
  assert.ok(!s.calls.some((c) => c.includes('--confirm-digest')), 'apply never confirmed');
});
