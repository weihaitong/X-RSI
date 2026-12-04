import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { runLoop, windowRemainingMinutes } from '../src/loop.ts';
import { approvePlan, buildPlan } from '../src/plan.ts';
import { loadState } from '../src/state.ts';
import { sha256File } from '../src/config.ts';
import { withEnv } from './helpers.mjs';

const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');
const yamlPath = join(fakeRoot, 'config/targets/dsv41flash.yaml');

const benchOk = { success_rate: 1, success: { ok: 7500, total: 7500 }, error_breakdown: null, tpot_ms: { p50: 25 }, ttft_ms: { p50: 2380 }, sample_count: 7500 };
const metricsFrame = { missingFamilies: [], cache: { kvUsagePct: 20 }, counters: { preemptions: 0 }, kvTransfer: { failedTransfers: 0 } };
const promFrame = (sum, iter) => `vllm:request_prefill_time_seconds_sum ${sum}\nvllm:iteration_tokens_total_sum ${iter}\n`;
const planOut = JSON.stringify({ runId: 'arm', remoteScript: 'nohup python3 ./emul.py -m dsv41flash -s 1.0 > smoke.log 2>&1 &', manifest: { client: { remoteDir: '/ignored' } }, preflight: { ok: true } });

function cand(over = {}) {
  return { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'improve ttft', rationale: 'test', ...over };
}

function scripted() {
  const entries = [];
  const calls = [];
  const envs = [];
  return {
    on(when, opts) {
      const e = { when, ...opts, used: false };
      entries.push(e);
      return this;
    },
    async run(opts) {
      const e = entries.find((x) => (x.reuse || !x.used) && x.when(opts.bin, opts.args));
      if (!e) throw new Error(`unexpected call: ${opts.bin} ${opts.args.join(' ')}`);
      if (!e.reuse) e.used = true;
      calls.push(`${opts.bin} ${opts.args.join(' ')}`);
      envs.push(opts.env);
      if (e.action) await e.action(opts);
      const stdout = typeof e.stdout === 'function' ? e.stdout(opts) : (e.stdout ?? '');
      const exitCode = typeof e.exitCode === 'function' ? e.exitCode(opts) : (e.exitCode ?? 0);
      return { exitCode, stdout, stderr: '', truncated: e.truncated ?? false, receiptPath: join(opts.runDir, 'logs', 'x.receipt.json') };
    },
    calls,
    envs,
  };
}


/** Decode the base64 payload from `wbterm exec "echo '<b64>' | base64 -d ..."`. */
function execScriptText(cmd) {
  const m = /echo '([^']+)' \| base64 -d/.exec(cmd);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : '';
}
function calledScript(s, needle) {
  return s.calls.some((c) => execScriptText(c).includes(needle));
}

const fakePi = async () => ({ ok: true, output: { narrative: 'deterministic' }, sessionId: 's', logPath: '/tmp/x.log' });

async function runLoopSafe({ runDir, plan, auto, llmRsiPath, s, over = {}, rejects = false, onHome } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ersi-home-'));
  if (onHome) onHome(home);
  const d = deps({ run: s.run, ...over });
  const p = withEnv({ HOME: home }, () => runLoop({ runDir, plan, auto, llmRsiPath, deps: d }));
  return rejects ? assert.rejects(p) : p;
}

/** 模拟人工为 llm-rsi 写审批（per-round 模式：loadgen + apply 由人批准） */
function humanApproval(home) {
  const dir = join(home, '.local', 'state', 'llm-rsi');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'approval.json'), JSON.stringify({ action: 'loadgen', approvedBy: 'human', expiresAt: '2026-11-30T23:59:00Z' }));
}

async function setupPlan({ confirmRuns = 2, isolated = true, candidates = [cand()] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-loop-'));
  const runDir = join(dir, 'run');
  mkdirSync(runDir, { recursive: true });
  const workload = join(dir, 'workload.json');
  writeFileSync(workload, JSON.stringify({ runId: 'orig', client: {} }));
  const profile = {
    name: 'dsv41flash', llmRsiYaml: 'config/targets/dsv41flash.yaml', isolated,
    thresholds: { confirmRuns }, pods: { prefill: 'test_p', decode: 'test_d' }, benchMinutes: 20, applyMinutes: 30,
    emulatorExtraArgs: ['--multiplier', '1.55', '--agent'],
  };
  const plan = await buildPlan({
    runId: 'r1', target: 'dsv41flash', profile,
    yamlSha256: await sha256File(yamlPath),
    candidates, maxRounds: 2, workloadPath: workload,
  });
  await approvePlan(runDir, plan);
  return { dir, runDir, plan, workload };
}

function deps(over = {}) {
  return {
    now: () => new Date('2026-11-30T22:00:00'),
    pi: fakePi,
    sleepMs: 1,
    approvalTimeoutMs: 1000,
    warmupMs: 1,
    cooldownMs: 1,
    ...over,
  };
}

/** 单臂压测序列：严格按 loop 的命令顺序注册（plan→gate→metrics起→curl起→exec→ls→files→record→metrics终→curl终）。 */
function benchArm(s, endSum, iterTokens = 100, endMissing = false) {
  const gate = (b, a) => b === 'llmrsi' && a[0] === 'gate';
  s.on(gate, {
    // 真实契约：无审批 → exit 3；homedir() 在调用时解析（withEnv 注入的临时 HOME）
    exitCode: () => (existsSync(join(homedir(), '.local', 'state', 'llm-rsi', 'approval.json')) ? 0 : 3),
    stdout: 'allowed',
  });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'plan', {
    stdout: planOut,
    action: () => {
      // 审批物化契约：gate 前 E-RSI 必须已写 llm-rsi 审批文件
      const approval = join(homedir(), '.local', 'state', 'llm-rsi', 'approval.json');
      s.approvalAtPlan = existsSync(approval);
    },
  });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'metrics', { stdout: JSON.stringify(metricsFrame) });
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('curl -s -o /tmp/ersi-') && a[1].includes('.prom'), { stdout: 'ok' });
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('emul.py'), { stdout: 'started pid 42' });
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('[e]mul.py'), { stdout: 'DONE\n' });
  s.on((b, a) => b === 'wbterm' && a[0] === 'files' && a[1] === 'list', {
    reuse: true,
    stdout: JSON.stringify({ files: [{ name: '20_PaNormalSet_x.jsonl', path: '/tmp/ersi-arm/evaluation/models_results/20_PaNormalSet_x.jsonl', size: 2_000_000, modifyMillis: 1 }] }),
  });
  const promFile = (b, a) => b === 'wbterm' && a[0] === 'files' && String(a[2]).endsWith('.prom');
  s.on(promFile, { action: (o) => writeFileSync(o.args[3], promFrame(0, 0)) });
  s.on(promFile, { action: (o) => writeFileSync(o.args[3], endMissing ? '' : promFrame(endSum, iterTokens)) });
  s.on((b, a) => b === 'wbterm' && a[0] === 'files', { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'record', {
    stdout: '{}',
    action: async (o) => {
      const manifest = o.args[o.args.indexOf('--manifest') + 1];
      const armRunId = JSON.parse(readFileSync(manifest, 'utf8')).runId;
      const out = o.args[o.args.indexOf('--out') + 1];
      writeFileSync(join(out, `${armRunId}.bench.json`), JSON.stringify(benchOk));
      s.recordManifests = [...(s.recordManifests ?? []), manifest];
    },
  });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'metrics', { stdout: JSON.stringify(metricsFrame) });
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && a[1].includes('curl -s -o /tmp/ersi-') && a[1].includes('.prom'), { stdout: 'ok' });
}

function applySequence(s, applyStatus = 'APPLIED') {
  s.on((b, a) => b === 'llmrsi' && a[0] === 'apply' && a.includes('--dry-run'), {
    stdout: JSON.stringify({ requestDigest: 'abc123' }),
    action: async (o) => {
      const out = o.args[o.args.indexOf('--out') + 1];
      writeFileSync(join(out, 'script.before.sh'), 'echo restore-baseline\n'); // 本地模板副本（不再作为恢复源）
    },
  });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'apply' && a.some((x) => x.startsWith('--confirm-digest')), {
    stdout: '{}',
    action: async (o) => {
      const out = o.args[o.args.indexOf('--out') + 1];
      const script = 'echo restore-baseline\n';
      const sha = createHash('sha256').update(script).digest('hex');
      mkdirSync(join(out, 'rollback'), { recursive: true });
      writeFileSync(join(out, 'rollback', 'launch.before.sh'), script); // 真实远端备份（恢复源）
      writeFileSync(join(out, 'apply.json'), JSON.stringify({ status: applyStatus, backup: { scriptSha256: sha } }));
    },
  });
}

test('R3a accept path: verdict STRONG_ACCEPT, baseline restored (v1 收敛语义)', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.equal(state.rounds[0].verdict, 'STRONG_ACCEPT');
  assert.equal(state.rounds[0].restored, true, 'v1: every round restores frozen baseline');
  assert.ok(s.approvalAtPlan, 'llm-rsi approval materialized before gate');
  const execCall = s.calls.find((c) => c.startsWith('wbterm exec') && execScriptText(c).includes('emul.py'));
  assert.ok(execCall && execScriptText(execCall).includes('--multiplier 1.55 --agent'), 'emulator extra args injected into rendered script');
  assert.ok(calledScript(s, 'restore-baseline'));
  assert.ok(s.calls.filter((c) => c.startsWith('llmrsi metrics')).every((c) => c.includes('--source terminal')), 'metrics via terminal source');
  assert.ok(s.calls.some((c) => c.startsWith('llmrsi health') && c.includes('--source terminal')), 'health via terminal source');
});

test('loop 子进程 env 带 WBTERM_NO_BRING_TO_FRONT=1（自动化执行不抢前台）', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  assert.ok(s.envs.length > 0, 'loop spawned subprocesses');
  assert.ok(
    s.envs.every((e) => e?.WBTERM_NO_BRING_TO_FRONT === '1'),
    'every loop subprocess must run with the front-gate env (wbterm exec 每次都会抢前台)',
  );
});

test('R1 rollback path: judge ROLLBACK → restore from rollback backup + health', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 34.51);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const state = await loadState(runDir);
  assert.equal(state.rounds[0].verdict, 'ROLLBACK');
  assert.equal(state.rounds[0].restored, true);
  assert.ok(s.calls.some((c) => c.startsWith('llmrsi health')), 'health checked after restore');
});

test('restore backup sha256 mismatch → failed before restart', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 34.51);
  applySequence(s);
  s.on((b, a) => b === 'llmrsi' && a[0] === 'apply' && a.some((x) => x.startsWith('--confirm-digest')), {
    stdout: '{}',
    action: async (o) => {
      const out = o.args[o.args.indexOf('--out') + 1];
      writeFileSync(join(out, 'apply.json'), JSON.stringify({ status: 'APPLIED', backup: { scriptSha256: 'deadbeef'.repeat(8) } }));
    },
  });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s, rejects: true });
  assert.ok(!calledScript(s, 'restore-baseline'), 'mismatched backup never executed');
});

test('apply ROLLED-BACK → verdict ROLLBACK, bench skipped, no restore', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s, 'ROLLED-BACK');

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const state = await loadState(runDir);
  assert.equal(state.rounds[0].verdict, 'ROLLBACK');
  assert.equal(state.rounds[0].restored, false);
  assert.equal(s.calls.filter((c) => c.includes('bench plan')).length, 1, 'candidate bench never planned');
});

test('plan digest tampered → fail before any remote command', async () => {
  const { runDir, plan } = await setupPlan();
  const tampered = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  tampered.candidates.push(cand({ id: 'c2' }));
  writeFileSync(join(runDir, 'plan.json'), JSON.stringify(tampered));
  const s = scripted();

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s, rejects: true });
  assert.equal(s.calls.length, 0, 'no remote command before digest check');
});

test('truncated=true → step fails, state failed', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  s.on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'plan', { stdout: '{"truncated":true}', truncated: true });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s, rejects: true });
  const state = await loadState(runDir);
  assert.equal(state.phase, 'failed');
});

test('bench preflight FAIL (exit 3 + JSON) → arm fails, no loadgen', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  s.on((b, a) => b === 'llmrsi' && a[0] === 'bench' && a[1] === 'plan', {
    exitCode: 3,
    stdout: JSON.stringify({ runId: 'arm', remoteScript: 'echo x', preflight: { ok: false } }),
  });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s, rejects: true });
  assert.ok(!s.calls.some((c) => c.includes('gate')), 'loadgen gate never consulted after preflight fail');
});

test('window: 21:00–04:00 spans midnight', () => {
  assert.equal(windowRemainingMinutes('21:00', '04:00', 20 * 60 + 59), null);
  assert.equal(windowRemainingMinutes('21:00', '04:00', 21 * 60), 7 * 60);
  assert.equal(windowRemainingMinutes('21:00', '04:00', 0), 4 * 60);
  assert.equal(windowRemainingMinutes('21:00', '04:00', 3 * 60 + 30), 30);
  assert.equal(windowRemainingMinutes('21:00', '04:00', 4 * 60), null);
  assert.equal(windowRemainingMinutes('21:00', '24:00', 23 * 60), 60);
});

test('window: 00:00–24:00 全天窗口剩余恒为全天（长预算任务深夜不误停）', () => {
  assert.equal(windowRemainingMinutes('00:00', '24:00', 22 * 60), 1440);
  assert.equal(windowRemainingMinutes('00:00', '24:00', 23 * 60 + 59), 1440);
  assert.equal(windowRemainingMinutes('00:00', '24:00', 0), 1440);
});

test('window: 20:30 → exit before any remote, state paused(window)', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  const d = deps({ now: () => new Date('2026-11-30T20:30:00'), run: s.run });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s, over: { now: d.now } });

  const state = await loadState(runDir);
  assert.equal(state.phase, 'paused');
  assert.deepEqual(state.paused, { reason: 'window' });
  assert.equal(s.calls.length, 0);
});

test('loop 步骤迁移累加 steps；终态写 finishedAt', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const state = await loadState(runDir);
  // 单轮 ACCEPT 路径迁移 6 次：filter→baseline→apply→candidate→judge→converge→baseline(轮推进后队列空退出)
  assert.equal(state.steps, 6, '每处步骤迁移点自增');
  assert.ok(typeof state.finishedAt === 'string' && !Number.isNaN(Date.parse(state.finishedAt)), 'finishedAt 为可解析 ISO 时间');
});

test('resume at candidate: idempotent artifacts skipped', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const roundDir = join(runDir, 'rounds', '1');
  mkdirSync(roundDir, { recursive: true });
  writeFileSync(join(roundDir, 'baseline.bench.json'), JSON.stringify(benchOk));
  const restoreScript = 'echo restore-baseline\n';
  mkdirSync(join(roundDir, 'rollback'), { recursive: true });
  writeFileSync(join(roundDir, 'rollback', 'launch.before.sh'), restoreScript);
  writeFileSync(
    join(roundDir, 'apply.json'),
    JSON.stringify({ status: 'APPLIED', backup: { scriptSha256: createHash('sha256').update(restoreScript).digest('hex') } }),
  );
  for (const frame of ['start', 'end']) {
    writeFileSync(join(roundDir, `baseline.${frame}.metrics.json`), JSON.stringify(metricsFrame));
    writeFileSync(join(roundDir, `baseline.${frame}.raw.prom`), promFrame(0, frame === 'start' ? 0 : 100));
  }
  const state = { runId: 'r1', phase: 'paused', round: 1, step: 'candidate', queue: ['c1'], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null, steps: 5 };
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));

  const s = scripted();
  benchArm(s, 21.321);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const st = await loadState(runDir);
  assert.equal(st.phase, 'completed');
  assert.ok(!s.calls.some((c) => c.includes('apply')), 'apply skipped on resume');
  assert.equal(s.calls.filter((c) => c.includes('bench plan')).length, 1, 'baseline arm skipped on resume');
  assert.equal(st.steps, 8, 'resume 续跑继续累加不重计（candidate→judge→converge→baseline 三次迁移）');
});

test('resume at converge: verdict reloaded from judge.json, not lost', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const roundDir = join(runDir, 'rounds', '1');
  mkdirSync(roundDir, { recursive: true });
  writeFileSync(join(roundDir, 'judge.json'), JSON.stringify({ verdict: 'STRONG_ACCEPT', rule: 'adopt-threshold', deltas: [], winsInARow: 0 }));
  writeFileSync(join(roundDir, 'apply.json'), JSON.stringify({ status: 'APPLIED', backup: { scriptSha256: createHash('sha256').update('echo restore-baseline\n').digest('hex') } }));
  mkdirSync(join(roundDir, 'rollback'), { recursive: true });
  writeFileSync(join(roundDir, 'rollback', 'launch.before.sh'), 'echo restore-baseline\n');
  const state = { runId: 'r1', phase: 'paused', round: 1, step: 'converge', queue: ['c1'], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null };
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));

  const s = scripted();
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const st = await loadState(runDir);
  assert.equal(st.phase, 'completed');
  assert.equal(st.rounds[0].verdict, 'STRONG_ACCEPT', 'verdict survived resume-at-converge');
  assert.equal(st.rounds[0].restored, true);
});

test('judge unavailable (missing frames) → restore first, then failed', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const s = scripted();
  benchArm(s, 25.965);
  // 候选臂结束帧缺失（curl 输出空）→ 派生量 undefined → JudgeUnavailableError
  benchArm(s, 21.321, 100, true);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s, rejects: true });
  const state = await loadState(runDir);
  assert.equal(state.phase, 'failed');
  assert.ok(calledScript(s, 'restore-baseline'), 'baseline restored before failing');
});

test('per-arm manifest copy: unique runId per arm, record uses arm manifest', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1 });
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  assert.equal(s.recordManifests.length, 2);
  assert.notEqual(s.recordManifests[0], s.recordManifests[1], 'arms use distinct manifest copies');
  const ids = s.recordManifests.map((m) => JSON.parse(readFileSync(m, 'utf8')).runId);
  assert.equal(ids[0], 'r1-r1-baseline');
  assert.equal(ids[1], 'r1-r1-candidate');
  for (const m of s.recordManifests) {
    const mm = JSON.parse(readFileSync(m, 'utf8'));
    assert.match(mm.client.remoteDir, /^\/tmp\/ersi-/, 'arm-unique remoteDir');
  }
});

test('bundle candidate: apply delta normalized to bundle: prefix', async () => {
  const bundleCand = cand({ id: 'c1', kind: 'bundle', delta: 'prefill_deepep_ht_trio' });
  const { runDir, plan } = await setupPlan({ confirmRuns: 1, candidates: [bundleCand] });
  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  assert.ok(s.calls.some((c) => c.includes('--delta=bundle:prefill_deepep_ht_trio')), 'bundle prefix passed to apply');
  const state = await loadState(runDir);
  assert.equal(state.rounds[0].verdict, 'STRONG_ACCEPT');
});

test('two candidates: round1 ACCEPT restores, round2 ROLLBACK restores', async () => {
  const c2 = cand({ id: 'c2', delta: '--max-num-seqs=192' });
  const { runDir, plan } = await setupPlan({ confirmRuns: 1, candidates: [cand(), c2] });
  const s = scripted();
  // 轮 1：ACCEPT（-17.88%）
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });
  // 轮 2：ROLLBACK（+32.9%）
  benchArm(s, 25.965);
  benchArm(s, 34.51);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });

  const state = await loadState(runDir);
  assert.equal(state.rounds.length, 2);
  assert.equal(state.rounds[0].verdict, 'STRONG_ACCEPT');
  assert.equal(state.rounds[0].restored, true);
  assert.equal(state.rounds[1].verdict, 'ROLLBACK');
  assert.equal(state.rounds[1].restored, true);
  assert.equal(s.calls.filter((c) => execScriptText(c).includes('restore-baseline')).length, 2, 'each round restores baseline');
});

test('per-round mode: approval file present → apply proceeds', async () => {
  const { runDir, plan } = await setupPlan({ confirmRuns: 1, isolated: false });
  const roundDir = join(runDir, 'rounds', '1');
  mkdirSync(roundDir, { recursive: true });
  writeFileSync(join(roundDir, 'approval.json'), '{}');

  const s = scripted();
  benchArm(s, 25.965);
  benchArm(s, 21.321);
  applySequence(s);
  s.on((b, a) => b === 'wbterm' && a[0] === 'exec' && execScriptText(a[1]).includes('restore-baseline'), { stdout: 'ok' });
  s.on((b, a) => b === 'llmrsi' && a[0] === 'health', { stdout: 'ok' });

  await runLoopSafe({ runDir, plan, auto: false, llmRsiPath: fakeRoot, s, onHome: humanApproval });
  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.ok(s.calls.some((c) => c.includes('--confirm-digest')));
});

test('per-round mode: no approval → round SKIPPED with record', async () => {
  const { runDir, plan } = await setupPlan({ isolated: false });
  const s = scripted();
  benchArm(s, 25.965);
  applySequence(s);

  await runLoopSafe({ runDir, plan, auto: false, llmRsiPath: fakeRoot, s, over: { approvalTimeoutMs: 50 }, onHome: humanApproval });

  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.equal(state.rounds[0].verdict, 'SKIPPED');
  assert.ok(!s.calls.some((c) => c.includes('--confirm-digest')));
});

test('injectEmulatorArgs: pure injection into emulator line', async () => {
  const { injectEmulatorArgs } = await import('../src/loop.ts');
  const src = 'nohup python3 ./emul.py -m x -s 1.0 > log 2>&1 &';
  assert.equal(injectEmulatorArgs(src, ['--multiplier', '1.55', '--agent']), 'nohup python3 ./emul.py --multiplier 1.55 --agent -m x -s 1.0 > log 2>&1 &');
  assert.equal(injectEmulatorArgs('echo no-emulator', ['--x']), 'echo no-emulator', 'no match → unchanged');
  assert.equal(injectEmulatorArgs(src, []), src, 'empty args → unchanged');
});

test('state.json persisted as running at loop start (web job-card liveness)', async () => {
  const { runDir, plan } = await setupPlan();
  const s = scripted();
  let sawRunning = false;
  // 自定义 gate 条目先注册、先命中：gate 位于 baseline 臂内、saveState(378) 之前
  s.on((b, a) => b === 'llmrsi' && a[0] === 'gate', {
    stdout: 'ok',
    action: async () => {
      assert.ok(existsSync(join(runDir, 'state.json')), 'state.json exists before baseline arm completes');
      const st = await loadState(runDir);
      assert.equal(st.phase, 'running');
      sawRunning = true;
    },
  });
  benchArm(s, 25.965);
  applySequence(s, 'ROLLED-BACK'); // 应用回滚 → 跳过候选臂，循环正常收尾（无窗口纠缠）
  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });
  assert.ok(sawRunning, 'gate assertions actually executed (guard against vacuous pass)');
});

test('resume failed run: failed → running 落盘并走完（侧栏「重试」路径）', async () => {
  const { runDir, plan } = await setupPlan();
  writeFileSync(
    join(runDir, 'state.json'),
    JSON.stringify({ runId: 'r1', phase: 'failed', round: 1, step: 'baseline', queue: ['c1'], winsInARow: {}, pendingConfirm: null, rounds: [], paused: { reason: 'window' } }),
  );
  const s = scripted();
  benchArm(s, 25.965);
  applySequence(s, 'ROLLED-BACK');
  await runLoopSafe({ runDir, plan, auto: true, llmRsiPath: fakeRoot, s });
  const state = await loadState(runDir);
  assert.equal(state.phase, 'completed');
  assert.equal(state.rounds[0].verdict, 'ROLLBACK');
});
