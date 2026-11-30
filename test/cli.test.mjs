import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { buildPlan, approvePlan } from '../src/plan.ts';
import { sha256File } from '../src/config.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const ersi = join(repoRoot, 'bin', 'ersi');
const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');
const fakeBin = resolve(import.meta.dirname, 'fixtures/fake-bin');
const nodeDir = dirname(process.execPath);

function run(args, env = {}) {
  return spawnSync(ersi, args, {
    encoding: 'utf8',
    env: { ...process.env, ERSI_LLM_RSI: fakeRoot, PATH: `${fakeBin}:${nodeDir}:/usr/bin:/bin`, HOME: homedir(), ...env },
  });
}

function fakeHomeWithEas() {
  const home = mkdtempSync(join(tmpdir(), 'ersi-home-'));
  const easDir = join(home, '.local', 'state', 'llm-rsi');
  mkdirSync(easDir, { recursive: true });
  const eas = join(easDir, 'eas.json');
  writeFileSync(eas, '{}');
  chmodSync(eas, 0o600);
  return home;
}

async function setupRun({ isolated = true } = {}) {
  const experiments = join(fakeRoot, 'experiments');
  const runId = `20261130-000000-cli`;
  const runDir = join(experiments, runId);
  mkdirSync(runDir, { recursive: true });
  const workload = join(runDir, 'workload.json');
  writeFileSync(workload, '{}');
  const profile = { name: 'dsv41flash', llmRsiYaml: 'config/targets/dsv41flash.yaml', isolated };
  const plan = await buildPlan({
    runId, target: 'dsv41flash', profile,
    yamlSha256: await sha256File(join(fakeRoot, 'config/targets/dsv41flash.yaml')),
    candidates: [{ id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' }],
    maxRounds: 1, workloadPath: workload,
  });
  await approvePlan(runDir, plan);
  return { runId, runDir };
}

test('unknown subcommand → exit 2', () => {
  const r = run(['frobnicate']);
  assert.equal(r.status, 2);
});

test('run --auto on production profile → exit 3', async () => {
  const { runId } = await setupRun({ isolated: false });
  const r = run(['run', '--plan', runId, '--auto']);
  assert.equal(r.status, 3);
  assert.ok(r.stderr.includes('production target'));
});

test('doctor all ok → exit 0, no credential values', () => {
  const home = fakeHomeWithEas();
  const r = run(['doctor'], { HOME: home });
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('eas.json'), 'eas.json status shown');
  assert.ok(!r.stdout.includes('"token"'), 'no credential values printed');
});

test('doctor without eas.json → exit 0 in terminal mode (WARN only)', () => {
  const home = mkdtempSync(join(tmpdir(), 'ersi-home-noeas-'));
  const r = run(['doctor'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('eas.json'), 'eas.json status shown');
});

test('doctor missing pi → exit 1', () => {
  const r = run(['doctor'], { PATH: `${nodeDir}:/usr/bin:/bin` });
  assert.equal(r.status, 1);
  assert.ok(r.stdout.includes('pi: MISSING'));
});

test('plan --candidates missing file → exit 2', () => {
  const r = run(['plan', '--target', 'dsv41flash', '--candidates', '/nonexistent/c.json', '--workload', '/tmp/x.json']);
  assert.equal(r.status, 2);
});

test('help lists all subcommands', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  for (const s of ['plan', 'approve', 'run', 'approve-run', 'status', 'watch', 'resume', 'report', 'doctor']) {
    assert.ok(r.stdout.includes(s), `help mentions ${s}`);
  }
});

test('approve-run digest mismatch → exit 3', async () => {
  const { runId } = await setupRun();
  const r = run(['approve-run', runId, '1', 'deadbeef']);
  assert.equal(r.status, 3);
});

test('status shows run state', async () => {
  const { runId } = await setupRun();
  const r = run(['status', runId]);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('phase'));
});

test('report generates SUMMARY.md + pareto.html', async () => {
  const { runId, runDir } = await setupRun();
  const st = { runId, phase: 'completed', round: 1, step: 'baseline', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null };
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(st));
  const r = run(['report', runId]);
  assert.equal(r.status, 0);
  assert.ok(existsSync(join(runDir, 'SUMMARY.md')));
  assert.ok(existsSync(join(runDir, 'pareto.html')));
});

test('watch prints and exits on terminal phase', async () => {
  const { runId, runDir } = await setupRun();
  const st = { runId, phase: 'completed', round: 1, step: 'baseline', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null };
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(st));
  const r = run(['watch', runId, '--interval', '50']);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('completed'));
});

test('plan with candidates file → draft written, exit 0', () => {
  const candidates = [{ id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' }];
  const dir = mkdtempSync(join(tmpdir(), 'ersi-cli-'));
  const cf = join(dir, 'candidates.json');
  writeFileSync(cf, JSON.stringify(candidates));
  const wf = join(dir, 'workload.json');
  writeFileSync(wf, '{}');
  const r = run(['plan', '--target', 'dsv41flash', '--candidates', cf, '--workload', wf]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('approve'), 'next step hinted');
  const runs = readdirSync(join(fakeRoot, 'experiments')).filter((d) => d.startsWith('2026'));
  assert.ok(runs.length >= 1);
  const runDir = join(fakeRoot, 'experiments', runs[runs.length - 1]);
  assert.ok(existsSync(join(runDir, 'candidates.draft.json')));
});

// ---- Pass 3（复查修复）新增 ----

function draftSetup(home) {
  const experiments = join(fakeRoot, 'experiments');
  const runId = '20261130-000100-cli';
  const runDir = join(experiments, runId);
  mkdirSync(runDir, { recursive: true });
  const candidates = [
    { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' },
    { id: 'c2', delta: '--max-num-batched-tokens=8192', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' },
  ];
  writeFileSync(join(runDir, 'candidates.draft.json'), JSON.stringify({ target: 'dsv41flash', maxRounds: 2, candidates }));
  return { runId, runDir, candidates };
}

test('approve re-validates from draft.md: deleted candidate dropped', () => {
  const { runId, runDir, candidates } = draftSetup();
  // 人工删掉 c2：md 只剩 c1 的 ✅ 行
  writeFileSync(join(runDir, 'candidates.draft.md'), '- ✅ c1 --max-num-seqs=224（prefill）— t\n- ❌ c2 已删除\n');
  const wf = join(runDir, 'workload.json');
  writeFileSync(wf, '{}');
  const r = run(['approve', runId, '--workload', wf]);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.candidates.map((c) => c.id), ['c1']);
});

test('approve rejects mixed pod roles in one plan', () => {
  const { runId, runDir } = draftSetup();
  writeFileSync(
    join(runDir, 'candidates.draft.json'),
    JSON.stringify({
      target: 'dsv41flash',
      maxRounds: 2,
      candidates: [
        { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' },
        { id: 'c2', delta: '--max-num-seqs=192', kind: 'single', pod: 'decode', engramClass: false, expected: 'x', rationale: 't' },
      ],
    }),
  );
  writeFileSync(join(runDir, 'candidates.draft.md'), '- ✅ c1\n- ✅ c2\n');
  const wf = join(runDir, 'workload.json');
  writeFileSync(wf, '{}');
  const r = run(['approve', runId, '--workload', wf]);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('pod'));
});

test('plan --pi strips markdown fences from pi output', () => {
  const home = mkdtempSync(join(tmpdir(), 'ersi-cli-pi-'));
  const wf = join(home, 'workload.json');
  writeFileSync(wf, '{}');
  const r = run(['plan', '--target', 'dsv41flash', '--pi', '--workload', wf], { HOME: home, FAKE_PI_CASE: 'markdown' });
  assert.equal(r.status, 0, r.stderr);
  const runs = readdirSync(join(fakeRoot, 'experiments')).filter((d) => d.startsWith('2026'));
  const runDir = join(fakeRoot, 'experiments', runs[runs.length - 1]);
  const draft = JSON.parse(readFileSync(join(runDir, 'candidates.draft.json'), 'utf8'));
  assert.equal(draft.candidates.length, 1);
});

test('plan --max-rounds invalid → exit 2', () => {
  const r = run(['plan', '--target', 'dsv41flash', '--candidates', '/tmp/x.json', '--max-rounds', 'abc']);
  assert.equal(r.status, 2);
});

test('approve-run writes real llm-rsi approval (per-round human approval)', async () => {
  const { runId } = await setupRun({ isolated: false });
  const home = mkdtempSync(join(tmpdir(), 'ersi-home-apr-'));
  const r = run(['approve-run', runId, '1', 'placeholder'], { HOME: home });
  // digest 必错 → exit 3，不写审批
  assert.equal(r.status, 3);
  // 正确 digest → 写 roundDir 标记 + llm-rsi approval.json（action apply-params）
  const planText = readFileSync(join(fakeRoot, 'experiments', runId, 'plan.json'), 'utf8');
  const plan = JSON.parse(planText);
  const digest = (await import('../src/plan.ts')).planDigest(plan);
  const r2 = run(['approve-run', runId, '1', digest], { HOME: home });
  assert.equal(r2.status, 0, r2.stderr);
  const approval = join(home, '.local', 'state', 'llm-rsi', 'approval.json');
  assert.ok(existsSync(approval), 'llm-rsi approval written');
  assert.equal(JSON.parse(readFileSync(approval, 'utf8')).action, 'apply-params');
});
